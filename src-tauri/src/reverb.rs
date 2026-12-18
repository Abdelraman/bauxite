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

/// The `reverb:start` arguments: debug output, so connections and messages show in the log.
pub fn start_args() -> Vec<String> {
    vec!["reverb:start".into(), "--debug".into()]
}

/// The port Reverb listens on (`REVERB_SERVER_PORT`, or 8080), or why it
/// can't start: another of Bauxite's Reverb servers holds it (`taken`, as
/// port and project name) or something else listens on it in the machine
/// (`bound`). The port is never moved: clients have it built in (Echo's
/// `VITE_REVERB_PORT`), so moving it would mean a rebuild.
pub fn check_port(dir: &Path, taken: &[(u16, String)], bound: &[u16]) -> Result<u16, String> {
    let port = config(dir).server_port;
    if let Some((_, name)) = taken.iter().find(|(p, _)| *p == port) {
        return Err(format!("Port {port} is in use by {name}'s Reverb. Stop it first, or give this project another REVERB_SERVER_PORT in .env"));
    }
    if bound.contains(&port) {
        return Err(format!("Port {port} (REVERB_SERVER_PORT) is already in use in the machine"));
    }
    Ok(port)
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
    fn checks_the_port() {
        let d = std::env::temp_dir().join(format!("bauxite-reverb-{}", std::process::id()));
        fs::create_dir_all(&d).unwrap();
        fs::write(d.join(".env"), "REVERB_SERVER_PORT=6001\n").unwrap();
        assert_eq!(check_port(&d, &[(8080, "dine".into())], &[8080]), Ok(6001));
        assert!(check_port(&d, &[(6001, "dine".into())], &[]).unwrap_err().contains("dine's Reverb"));
        assert!(check_port(&d, &[], &[6001]).unwrap_err().contains("6001"));
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn defaults_without_env() {
        let c = config_from_env(&HashMap::new(), false);
        assert_eq!(c.server_port, 8080);
        assert!(!c.has_env && !c.tls && c.app_key.is_none());
    }
}
