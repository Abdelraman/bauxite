//! Laravel-for-Rust apps on demand, like orb-dev's orb-rust (which this replaces):
//! the first visit to `https://<folder>.test` of a folder whose `Cargo.toml` names
//! `laravel-rust` starts the app in the machine and shows a "Starting…" page with
//! the build log until it answers; idle apps stop after 5 minutes.
//!
//! The daemon (`scripts/rust-apps.py`) runs as the systemd unit `bauxite-rust` on
//! 127.0.0.1:2399 and writes the nginx map `$bx_rust_port` (folder → port) that
//! the catch-all site in `sites.rs` proxies with.

use crate::orb;

/// The daemon, copied into the machine at /usr/local/lib/bauxite/rust-apps.py.
pub const DAEMON: &str = include_str!("../scripts/rust-apps.py");
/// Installs the daemon and its unit, and retires orb-dev's orb-rust.
const INSTALL_SCRIPT: &str = include_str!("../scripts/rust-apps.sh");
/// The nginx map the daemon writes. Its presence turns on the Rust blocks of the site.
#[cfg(test)]
pub const MAP_CONF: &str = "/etc/nginx/conf.d/bauxite-rust.conf";

/// Makes sure the daemon is installed for `root` (the projects folder as the
/// machine sees it) and running. `Ok(true)` when anything changed.
pub fn ensure(machine: &str, root: &str) -> Result<bool, String> {
    let out = orb::run_script(machine, INSTALL_SCRIPT, &[DAEMON, root])?;
    match out.lines().map(str::trim).filter(|l| !l.is_empty()).last() {
        Some("OK") => Ok(false),
        Some("CHANGED") => Ok(true),
        Some("NO_SUDO") => Err("Bauxite needs passwordless sudo in the machine".into()),
        Some("NO_PYTHON") => Err("Laravel-for-Rust apps need python3 in the machine".into()),
        _ => Err(format!("Unexpected answer while installing the Rust apps daemon: {}", out.trim())),
    }
}

/// One app the daemon knows, as its `/status` reports it.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq)]
pub struct RustApp {
    /// The folder name.
    pub site: String,
    pub port: u16,
    /// `running`, `building` (process up, port not yet), `stopped` or `exited N`.
    pub status: String,
    /// Seconds since its last request, while running.
    pub idle: Option<u64>,
    pub url: String,
}

/// Asks the daemon in `machine` for its apps. Empty when the daemon isn't installed or down.
const STATUS_SCRIPT: &str = r#"python3 - <<'PY' 2>/dev/null || echo '[]'
import urllib.request
print(urllib.request.urlopen("http://127.0.0.1:2399/status", timeout=2).read().decode())
PY"#;

pub fn status(machine: &str) -> Result<Vec<RustApp>, String> {
    let out = orb::run_script(machine, STATUS_SCRIPT, &[])?;
    parse_status(&out)
}

fn parse_status(out: &str) -> Result<Vec<RustApp>, String> {
    let out = out.trim();
    if out.is_empty() {
        return Ok(vec![]);
    }
    serde_json::from_str(out).map_err(|e| format!("Unreadable Rust apps status: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_status() {
        let json = r#"[{"site": "vuex5-rust", "port": 8100, "status": "running", "idle": 12, "url": "https://vuex5-rust.test"},
                       {"site": "other", "port": 8101, "status": "stopped", "idle": null, "url": "https://other.test"}]"#;
        let apps = parse_status(json).unwrap();
        assert_eq!(apps.len(), 2);
        assert_eq!(apps[0].site, "vuex5-rust");
        assert_eq!(apps[0].idle, Some(12));
        assert_eq!(apps[1].idle, None);
        assert_eq!(parse_status("[]\n").unwrap(), vec![]);
        assert_eq!(parse_status("").unwrap(), vec![]);
    }

    #[test]
    fn daemon_matches_the_site() {
        // The daemon and the nginx site must agree on the map variable, files and headers.
        assert!(DAEMON.contains("$bx_rust_port"));
        assert!(DAEMON.contains(MAP_CONF));
        assert!(DAEMON.contains("/var/log/nginx/bauxite-rust.log"));
        assert!(DAEMON.contains("X-Bauxite-Site-Dir") && DAEMON.contains("X-Bauxite-Mode"));
        assert!(!DAEMON.contains("orb-dev"));
        assert!(INSTALL_SCRIPT.contains(MAP_CONF));
    }

    /// `cargo test rustapps::tests::live -- --ignored`: installs the daemon in the
    /// `ubuntu` machine for ~/www; a second run must change nothing (no restart,
    /// which would stop the running apps).
    #[test]
    #[ignore]
    fn live_install_is_idempotent() {
        let root = orb::machine_path(&format!("{}/www", std::env::var("HOME").unwrap()));
        ensure("ubuntu", &root).unwrap();
        assert_eq!(ensure("ubuntu", &root), Ok(false));
    }
}
