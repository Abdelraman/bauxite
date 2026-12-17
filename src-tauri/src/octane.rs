//! Laravel Octane per project: `php artisan octane:start` in the machine (run
//! through auto-start's extras pool, keyed `<path>#octane`), and what the
//! Octane tab shows about it, read from `composer.json`, `.env` and
//! `config/octane.php`.
//!
//! Auto-start runs it on site visits like the other services. Every Octane
//! app needs its own port: `OCTANE_PORT` when `.env` sets it, otherwise the
//! first one from 8000 that no other Octane started by Bauxite holds.

use crate::projects;
use crate::reverb;
use serde::Serialize;
use std::fs;
use std::io::Read;
use std::path::Path;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OctaneInfo {
    /// `frankenphp`, `swoole`, `roadrunner` or `openswoole`.
    pub server: String,
    /// Where `server` came from: `.env` or `config/octane.php`.
    pub server_from: &'static str,
    /// `OCTANE_PORT`, or 8000. A running server may hold another one (see `pick_port`).
    pub port: u16,
    /// `.env` sets `OCTANE_PORT`.
    pub fixed_port: bool,
    /// laravel/octane from `composer.lock`.
    pub version: Option<String>,
    /// The server binary in the project (`frankenphp`, `rr`), when the server needs one.
    pub binary: Option<String>,
    /// The binary is there.
    pub has_binary: bool,
    /// The binary is a Linux build, so it runs in the machine (Mac builds don't).
    pub linux_binary: bool,
    /// chokidar is in node_modules, so `--watch` reloads workers on code changes.
    pub can_watch: bool,
}

/// Whether `composer.json` lists `laravel/octane`.
pub fn has_octane(dir: &Path) -> bool {
    projects::composer_packages(dir).iter().any(|p| p == "laravel/octane")
}

/// The default in `'server' => env('OCTANE_SERVER', 'roadrunner')`.
fn config_default(dir: &Path) -> Option<String> {
    let text = fs::read_to_string(dir.join("config/octane.php")).ok()?;
    let at = text.find("env('OCTANE_SERVER'").or_else(|| text.find("env(\"OCTANE_SERVER\""))?;
    let rest = &text[at + "env('OCTANE_SERVER'".len()..];
    let rest = rest.trim_start().strip_prefix(',')?.trim_start();
    let q = rest.chars().next().filter(|c| *c == '\'' || *c == '"')?;
    let end = rest[1..].find(q)?;
    Some(rest[1..1 + end].to_string())
}

fn locked_version(dir: &Path, package: &str) -> Option<String> {
    let text = fs::read_to_string(dir.join("composer.lock")).ok()?;
    let json: serde_json::Value = serde_json::from_str(&text).ok()?;
    ["packages", "packages-dev"]
        .iter()
        .filter_map(|k| json.get(k)?.as_array())
        .flatten()
        .find(|p| p.get("name").and_then(|n| n.as_str()) == Some(package))?
        .get("version")?
        .as_str()
        .map(|v| v.trim_start_matches('v').to_string())
}

fn is_elf(path: &Path) -> bool {
    let mut head = [0u8; 4];
    fs::File::open(path).and_then(|mut f| f.read_exact(&mut head)).is_ok() && head == *b"\x7fELF"
}

fn valid_server(s: &str) -> bool {
    matches!(s, "frankenphp" | "swoole" | "openswoole" | "roadrunner")
}

pub fn info(dir: &Path) -> OctaneInfo {
    let env = fs::read_to_string(dir.join(".env")).map(|t| reverb::parse_env(&t)).unwrap_or_default();
    let get = |k: &str| env.get(k).map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
    let (server, server_from) = match get("OCTANE_SERVER") {
        Some(s) => (s, ".env"),
        None => (config_default(dir).unwrap_or_else(|| "roadrunner".into()), "config/octane.php"),
    };
    let binary = match server.as_str() {
        "frankenphp" => Some("frankenphp"),
        "roadrunner" => Some("rr"),
        _ => None,
    };
    let bin_path = binary.map(|b| dir.join(b));
    let env_port = get("OCTANE_PORT").and_then(|p| p.parse::<u16>().ok()).filter(|p| *p >= 1024);
    OctaneInfo {
        port: env_port.unwrap_or(FIRST_PORT),
        fixed_port: env_port.is_some(),
        version: locked_version(dir, "laravel/octane"),
        has_binary: bin_path.as_deref().is_some_and(Path::is_file),
        linux_binary: bin_path.as_deref().is_some_and(is_elf),
        binary: binary.map(str::to_string),
        can_watch: dir.join("node_modules/chokidar").is_dir(),
        server,
        server_from,
    }
}

const FIRST_PORT: u16 = 8000;
/// Reverb's default port, left alone.
const REVERB_PORT: u16 = 8080;

/// The port to start on: `OCTANE_PORT`, or the first free one from 8000
/// that isn't in `taken` (ports of the other running Octane servers).
pub fn pick_port(dir: &Path, taken: &[u16]) -> u16 {
    let i = info(dir);
    if i.fixed_port {
        return i.port;
    }
    (FIRST_PORT..FIRST_PORT + 200)
        .find(|p| *p != REVERB_PORT && !taken.contains(p))
        .unwrap_or(FIRST_PORT)
}

/// What auto-start lists for the project.
pub fn reason(dir: &Path) -> String {
    let i = info(dir);
    match i.server_from {
        ".env" => format!("laravel/octane with OCTANE_SERVER={}", i.server),
        _ => "laravel/octane in composer.json".into(),
    }
}

/// The `octane:start` arguments: listen on every interface so the Mac can
/// reach it at `<machine>.orb.local`, and reload on code changes when it can.
/// FrankenPHP's admin port follows `port` (2019 + port − 8000).
pub fn start_args(dir: &Path, port: u16) -> Vec<String> {
    let i = info(dir);
    let mut args = vec!["octane:start".to_string()];
    if valid_server(&i.server) {
        args.push(format!("--server={}", i.server));
    }
    args.push("--host=0.0.0.0".into());
    args.push(format!("--port={port}"));
    if i.can_watch {
        args.push("--watch".into());
    }
    // Never wait on a prompt (stdin is closed): download a missing binary instead.
    args.push("--no-interaction".into());
    args
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn project(name: &str, files: &[(&str, &[u8])]) -> PathBuf {
        let d = std::env::temp_dir().join(format!("bauxite-octane-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        for (f, body) in files {
            let p = d.join(f);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, body).unwrap();
        }
        d
    }

    #[test]
    fn frankenphp_from_env() {
        let d = project(
            "dine",
            &[
                ("composer.json", br#"{"require":{"laravel/octane":"^2.22"}}"#),
                ("composer.lock", br#"{"packages":[{"name":"laravel/octane","version":"v2.13.1"}]}"#),
                (".env", b"OCTANE_SERVER=frankenphp\nOCTANE_PORT=8010\n"),
                ("frankenphp", b"\x7fELF\x02\x01"),
                ("node_modules/chokidar/package.json", b"{}"),
            ],
        );
        assert!(has_octane(&d));
        let i = info(&d);
        assert_eq!(i.server, "frankenphp");
        assert_eq!(i.server_from, ".env");
        assert_eq!(i.port, 8010);
        assert_eq!(i.version.as_deref(), Some("2.13.1"));
        assert!(i.has_binary && i.linux_binary && i.can_watch);
        assert!(i.fixed_port);
        assert_eq!(pick_port(&d, &[8010]), 8010, "OCTANE_PORT always wins");
        assert_eq!(reason(&d), "laravel/octane with OCTANE_SERVER=frankenphp");
        assert_eq!(
            start_args(&d, 8010),
            ["octane:start", "--server=frankenphp", "--host=0.0.0.0", "--port=8010", "--watch", "--no-interaction"]
        );
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn default_from_config() {
        let d = project(
            "cfg",
            &[
                ("composer.json", br#"{"require":{"laravel/framework":"^12"}}"#),
                ("config/octane.php", b"<?php return [\n    'server' => env('OCTANE_SERVER', 'swoole'),\n];"),
                ("frankenphp", b"MZ"),
            ],
        );
        assert!(!has_octane(&d));
        let i = info(&d);
        assert_eq!((i.server.as_str(), i.server_from, i.port), ("swoole", "config/octane.php", 8000));
        assert_eq!(i.binary, None);
        assert!(!i.can_watch);
        assert_eq!(start_args(&d, 8001), ["octane:start", "--server=swoole", "--host=0.0.0.0", "--port=8001", "--no-interaction"]);
        assert_eq!(pick_port(&d, &[]), 8000);
        assert_eq!(pick_port(&d, &[8000, 8001]), 8002);
        assert_eq!(reason(&d), "laravel/octane in composer.json");
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn mac_binary_is_not_linux() {
        let d = project("mac", &[(".env", b"OCTANE_SERVER=frankenphp\n"), ("frankenphp", b"\xcf\xfa\xed\xfe")]);
        let i = info(&d);
        assert!(i.has_binary && !i.linux_binary);
        fs::remove_dir_all(&d).unwrap();
    }
}
