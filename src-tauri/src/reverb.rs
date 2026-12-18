//! Laravel Reverb per project: the WebSocket server (`php artisan reverb:start`,
//! run through `queue::Queues`) and its settings, read from the project's `.env`.

use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::path::Path;

/// What the Reverb pane shows. The app secret is never sent to the UI.
#[derive(Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ReverbConfig {
    /// The project has a `.env` file.
    pub has_env: bool,
    pub broadcast_connection: Option<String>,
    pub app_id: Option<String>,
    pub app_key: Option<String>,
    pub has_secret: bool,
    /// Where clients connect (`REVERB_HOST` / `REVERB_PORT` / `REVERB_SCHEME`).
    pub host: Option<String>,
    pub port: Option<String>,
    pub scheme: Option<String>,
    /// Where the server listens in the machine (`REVERB_SERVER_HOST` / `_PORT`).
    pub server_host: String,
    pub server_port: u16,
    /// A local certificate is set (`REVERB_LOCAL_CERT`), so the server speaks TLS.
    pub tls: bool,
}

/// Reads `KEY=value` lines: skips comments and blank lines, strips quotes and
/// `export `, and resolves `${OTHER}` against keys read earlier.
pub fn parse_env(text: &str) -> HashMap<String, String> {
    let mut env: HashMap<String, String> = HashMap::new();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let line = line.strip_prefix("export ").unwrap_or(line);
        let Some((k, v)) = line.split_once('=') else { continue };
        let k = k.trim();
        let mut v = v.trim();
        let quoted = v.len() >= 2 && (v.starts_with('"') && v.ends_with('"') || v.starts_with('\'') && v.ends_with('\''));
        if quoted {
            v = &v[1..v.len() - 1];
        } else if let Some(i) = v.find(" #") {
            v = v[..i].trim_end();
        }
        let mut out = v.to_string();
        while let Some(start) = out.find("${") {
            let Some(len) = out[start..].find('}') else { break };
            let name = &out[start + 2..start + len];
            let val = env.get(name).cloned().unwrap_or_default();
            out.replace_range(start..start + len + 1, &val);
        }
        env.insert(k.to_string(), out);
    }
    env
}

pub fn config_from_env(env: &HashMap<String, String>, has_env: bool) -> ReverbConfig {
    let get = |k: &str| env.get(k).filter(|v| !v.is_empty()).cloned();
    ReverbConfig {
        has_env,
        broadcast_connection: get("BROADCAST_CONNECTION").or_else(|| get("BROADCAST_DRIVER")),
        app_id: get("REVERB_APP_ID"),
        app_key: get("REVERB_APP_KEY"),
        has_secret: get("REVERB_APP_SECRET").is_some(),
        host: get("REVERB_HOST"),
        port: get("REVERB_PORT"),
        scheme: get("REVERB_SCHEME"),
        server_host: get("REVERB_SERVER_HOST").unwrap_or_else(|| "0.0.0.0".into()),
        server_port: get("REVERB_SERVER_PORT").and_then(|p| p.parse().ok()).unwrap_or(8080),
        tls: get("REVERB_LOCAL_CERT").is_some(),
    }
}

pub fn config(dir: &Path) -> ReverbConfig {
    match fs::read_to_string(dir.join(".env")) {
        Ok(text) => config_from_env(&parse_env(&text), true),
        Err(_) => config_from_env(&HashMap::new(), false),
    }
}

/// The `reverb:start` arguments: the port (so a port just moved in `.env`
/// applies before `config:cache` catches up), and debug output, so
/// connections and messages show in the log.
pub fn start_args(port: u16) -> Vec<String> {
    vec!["reverb:start".into(), format!("--port={port}"), "--debug".into()]
}

/// The port to start on: `REVERB_SERVER_PORT` (or 8080) when it's free,
/// otherwise the next one up that isn't in `taken` (ports of Bauxite's other
/// running Reverb servers) or `bound` (in use in the machine). The second
/// value is true when that's a new port, to be written to `.env`.
pub fn pick_port(dir: &Path, taken: &[u16], bound: &[u16]) -> Result<(u16, bool), String> {
    let want = config(dir).server_port;
    let busy = |p: u16| taken.contains(&p) || bound.contains(&p);
    if !busy(want) {
        return Ok((want, false));
    }
    (want.saturating_add(1)..=want.saturating_add(200))
        .find(|p| !busy(*p))
        .map(|p| (p, true))
        .ok_or_else(|| format!("Port {want} and the 200 after it are in use in the machine"))
}

/// Moves the server to `port` in `.env`: sets `REVERB_SERVER_PORT`, and
/// `REVERB_PORT` too when clients connect straight to the server (it's unset
/// or was the old server port), so `VITE_REVERB_PORT=${REVERB_PORT}` follows.
pub fn write_port(dir: &Path, port: u16) -> Result<(), String> {
    let file = dir.join(".env");
    let text = fs::read_to_string(&file).map_err(|e| format!("Couldn't read .env: {e}"))?;
    fs::write(&file, with_port(&text, port)).map_err(|e| format!("Couldn't write .env: {e}"))
}

fn with_port(text: &str, port: u16) -> String {
    let c = config_from_env(&parse_env(text), true);
    let old = c.server_port.to_string();
    let client_follows = c.port.as_deref().is_none_or(|p| p == old);
    let mut keys = vec!["REVERB_SERVER_PORT"];
    if client_follows {
        keys.push("REVERB_PORT");
    }
    let mut set = vec![false; keys.len()];
    let mut out: Vec<String> = text
        .lines()
        .map(|line| {
            let body = line.trim_start().strip_prefix("export ").unwrap_or(line.trim_start());
            let key = body.split_once('=').map(|(k, _)| k.trim());
            match keys.iter().position(|k| Some(*k) == key) {
                Some(i) => {
                    set[i] = true;
                    let prefix = &line[..line.len() - body.len()];
                    format!("{prefix}{}={port}", keys[i])
                }
                None => line.to_string(),
            }
        })
        .collect();
    for (i, k) in keys.iter().enumerate() {
        if !set[i] {
            out.push(format!("{k}={port}"));
        }
    }
    out.join("\n") + "\n"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_env() {
        let env = parse_env(
            "BROADCAST_CONNECTION=reverb\n#REVERB_APP_ID=old\nREVERB_APP_ID=244032\nREVERB_APP_KEY=nm7y # note\nREVERB_APP_SECRET=s\nREVERB_HOST=\"dine.test\"\nREVERB_SERVER_PORT=6001\nREVERB_PORT=6001\nREVERB_SCHEME=https\nREVERB_LOCAL_CERT=\"/mnt/mac/c.crt\"\nVITE_REVERB_HOST=\"${REVERB_HOST}\"\n",
        );
        assert_eq!(env["VITE_REVERB_HOST"], "dine.test");
        let c = config_from_env(&env, true);
        assert_eq!(c.app_id.as_deref(), Some("244032"));
        assert_eq!(c.app_key.as_deref(), Some("nm7y"));
        assert!(c.has_secret);
        assert_eq!(c.host.as_deref(), Some("dine.test"));
        assert_eq!(c.server_port, 6001);
        assert_eq!(c.server_host, "0.0.0.0");
        assert!(c.tls);
        assert_eq!(c.broadcast_connection.as_deref(), Some("reverb"));
    }

    #[test]
    fn moves_the_port() {
        // Clients connect straight to the server: both move; comments and other lines stay.
        let env = "APP_NAME=x\n#REVERB_SERVER_PORT=1\nREVERB_SERVER_PORT=8080\nREVERB_PORT=\"8080\"\nVITE_REVERB_PORT=\"${REVERB_PORT}\"\n";
        assert_eq!(
            with_port(env, 8081),
            "APP_NAME=x\n#REVERB_SERVER_PORT=1\nREVERB_SERVER_PORT=8081\nREVERB_PORT=8081\nVITE_REVERB_PORT=\"${REVERB_PORT}\"\n"
        );
        // Clients go through a proxy on 443: only the server moves.
        assert_eq!(with_port("REVERB_PORT=443\nREVERB_SERVER_PORT=8080\n", 8081), "REVERB_PORT=443\nREVERB_SERVER_PORT=8081\n");
        // Neither set (8080 by default): both added.
        assert_eq!(with_port("A=1", 8081), "A=1\nREVERB_SERVER_PORT=8081\nREVERB_PORT=8081\n");
        assert_eq!(with_port("export REVERB_SERVER_PORT=8080\nREVERB_PORT=8080\n", 8082), "export REVERB_SERVER_PORT=8082\nREVERB_PORT=8082\n");
    }

    #[test]
    fn picks_a_free_port() {
        let d = std::env::temp_dir().join(format!("bauxite-reverb-{}", std::process::id()));
        fs::create_dir_all(&d).unwrap();
        fs::write(d.join(".env"), "REVERB_SERVER_PORT=6001\n").unwrap();
        assert_eq!(pick_port(&d, &[], &[]), Ok((6001, false)));
        assert_eq!(pick_port(&d, &[6002], &[6001, 6003]), Ok((6004, true)));
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn defaults_without_env() {
        let c = config_from_env(&HashMap::new(), false);
        assert_eq!(c.server_port, 8080);
        assert!(!c.has_env && !c.tls && c.app_key.is_none());
    }
}
