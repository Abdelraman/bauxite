//! The long-running services in a machine (databases, Redis, nginx, PHP-FPM,
//! Mailpit…): their state from systemd, and start / stop / restart / logs.

use crate::orb;
use serde::Serialize;

pub const SCRIPT: &str = include_str!("../scripts/services.sh");
pub const UNINSTALL_SCRIPT: &str = include_str!("../scripts/uninstall.sh");

#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Group {
    Database,
    Cache,
    Mail,
    Web,
    App,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Port {
    pub port: u16,
    pub label: &'static str,
    /// Something is listening on it in the machine right now.
    pub listening: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Service {
    /// Stable id: `nginx`, `php-8.3`, `mariadb`, `postgres`, `redis`, `mailpit`…
    pub id: String,
    /// The systemd unit, without `.service`.
    pub unit: String,
    pub name: String,
    pub group: Group,
    /// The catalog item that installs it, when there is one.
    pub catalog: Option<&'static str>,
    pub version: Option<String>,
    /// systemd's ActiveState: active, inactive, failed, activating, deactivating.
    pub active: String,
    pub sub: String,
    /// Starts with the machine.
    pub enabled: bool,
    /// Unix seconds when it last became active.
    pub since: Option<u64>,
    pub pid: Option<u32>,
    pub memory: Option<u64>,
    pub ports: Vec<Port>,
    /// Bauxite can uninstall it (not orb-dev's own units).
    pub removable: bool,
    /// PHP-FPM only: the version the `php` command and the `.test` sites run.
    pub is_default: bool,
}

/// Name, group, catalog item and well-known ports of a service id.
fn describe(id: &str) -> (String, Group, Option<&'static str>, &'static [(u16, &'static str)]) {
    match id {
        "nginx" => ("nginx".into(), Group::Web, Some("nginx"), &[(80, "HTTP"), (443, "HTTPS")]),
        "mariadb" => ("MariaDB".into(), Group::Database, Some("mysql"), &[(3306, "MySQL")]),
        "postgres" => ("PostgreSQL".into(), Group::Database, Some("postgres"), &[(5432, "PostgreSQL")]),
        "redis" => ("Redis".into(), Group::Cache, Some("redis"), &[(6379, "Redis")]),
        "memcached" => ("Memcached".into(), Group::Cache, None, &[(11211, "Memcached")]),
        "mailpit" => ("Mailpit".into(), Group::Mail, Some("mailpit"), &[(1025, "SMTP"), (8025, "Inbox")]),
        "orb-rust" => ("Rust apps".into(), Group::App, None, &[]),
        _ => match id.strip_prefix("php-") {
            Some(v) => (format!("PHP-FPM {v}"), Group::Web, Some("php"), &[]),
            None => (id.into(), Group::App, None, &[]),
        },
    }
}

pub fn parse(out: &str) -> Vec<Service> {
    let listening: Vec<u16> = out
        .lines()
        .find_map(|l| l.strip_prefix("ports|"))
        .map(|p| p.split_whitespace().filter_map(|n| n.parse().ok()).collect())
        .unwrap_or_default();
    let mut list: Vec<Service> = vec![];
    for line in out.lines() {
        if let Some(head) = line.strip_prefix('@') {
            let mut parts = head.splitn(3, '|');
            let (Some(id), Some(unit)) = (parts.next(), parts.next()) else { continue };
            let version = parts.next().map(str::trim).filter(|v| !v.is_empty()).map(str::to_string);
            let (name, group, catalog, ports) = describe(id);
            list.push(Service {
                id: id.into(),
                unit: unit.into(),
                name,
                group,
                catalog,
                version,
                active: "unknown".into(),
                sub: String::new(),
                enabled: false,
                since: None,
                pid: None,
                memory: None,
                ports: ports
                    .iter()
                    .map(|&(port, label)| Port { port, label, listening: listening.contains(&port) })
                    .collect(),
                removable: removable(id),
                is_default: false,
            });
        } else if let (Some(s), Some((k, v))) = (list.last_mut(), line.split_once('=')) {
            match k {
                "ActiveState" => s.active = v.into(),
                "SubState" => s.sub = v.into(),
                "UnitFileState" => s.enabled = v == "enabled",
                "ActiveEnterTimestamp" => s.since = v.trim_start_matches('@').parse().ok().filter(|&t| t > 0),
                "MainPID" => s.pid = v.parse().ok().filter(|&p| p > 0),
                // "[not set]" or a huge number when accounting is off.
                "MemoryCurrent" => s.memory = v.parse().ok().filter(|&m: &u64| m < u64::MAX / 2),
                _ => {}
            }
        }
    }
    if let Some(v) = out.lines().find_map(|l| l.strip_prefix("php_default|")).map(str::trim).filter(|v| !v.is_empty()) {
        let id = format!("php-{v}");
        list.iter_mut().filter(|s| s.id == id).for_each(|s| s.is_default = true);
    }
    list
}

pub fn list(machine: &str) -> Result<Vec<Service>, String> {
    Ok(parse(&orb::run_script(machine, SCRIPT, &[])?))
}

/// Only units Bauxite lists can be controlled, so the UI can't touch anything else.
pub fn allowed_unit(unit: &str) -> bool {
    let digits_dots = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_digit() || c == '.');
    matches!(unit, "nginx" | "mariadb" | "mysql" | "redis-server" | "mailpit" | "memcached" | "orb-rust")
        || unit.strip_prefix("php").and_then(|r| r.strip_suffix("-fpm")).is_some_and(digits_dots)
        || unit
            .strip_prefix("postgresql@")
            .and_then(|r| r.strip_suffix("-main"))
            .is_some_and(digits_dots)
}

/// Service ids `uninstall.sh` knows how to remove.
pub fn removable(id: &str) -> bool {
    let php = |v: &str| {
        let mut parts = v.split('.');
        let num = |p: Option<&str>| p.is_some_and(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()));
        num(parts.next()) && num(parts.next()) && parts.next().is_none()
    };
    matches!(id, "nginx" | "mariadb" | "postgres" | "redis" | "memcached" | "mailpit") || id.strip_prefix("php-").is_some_and(php)
}

/// Makes an installed PHP version the default: the `php`, `phar`, `phpize` and
/// `php-config` commands point at it and its FPM runs and starts with the machine.
/// The `.test` sites follow once nginx is applied again (`Sites::invalidate`).
const PHP_USE_SCRIPT: &str = r#"set -e
V="$1"
[ -x "/usr/sbin/php-fpm$V" ] || { echo "PHP $V isn't installed" >&2; exit 2; }
for alt in php phar phar.phar phpize php-config; do
    [ -e "/usr/bin/$alt$V" ] && sudo update-alternatives --set "$alt" "/usr/bin/$alt$V" >/dev/null
done
sudo systemctl enable --now "php$V-fpm.service" 2>&1
php -v | head -1"#;

pub fn use_php(machine: &str, version: &str) -> Result<(), String> {
    if !removable(&format!("php-{version}")) {
        return Err(format!("not a PHP version: {version}"));
    }
    orb::run_script(machine, PHP_USE_SCRIPT, &[version]).map(|_| ())
}

/// Uninstalls a service; with `delete_data` its data and config go too.
pub fn remove(machine: &str, id: &str, delete_data: bool, on_line: impl FnMut(String)) -> Result<(), String> {
    if !removable(id) {
        return Err(format!("Bauxite can't remove {id}"));
    }
    orb::stream_script(machine, UNINSTALL_SCRIPT, &[id, if delete_data { "delete" } else { "keep" }], on_line)
}

pub fn action(machine: &str, unit: &str, action: &str) -> Result<(), String> {
    if !matches!(action, "start" | "stop" | "restart") {
        return Err(format!("unknown action: {action}"));
    }
    if !allowed_unit(unit) {
        return Err(format!("Bauxite doesn't manage {unit}"));
    }
    orb::run_script(
        machine,
        r#"sudo systemctl "$1" "$2.service" 2>&1 || { sudo journalctl -u "$2" -n 5 --no-pager -o cat >&2; exit 1; }"#,
        &[action, unit],
    )
    .map(|_| ())
}

/// The last lines of the unit's journal.
pub fn logs(machine: &str, unit: &str) -> Result<Vec<String>, String> {
    if !allowed_unit(unit) {
        return Err(format!("Bauxite doesn't manage {unit}"));
    }
    let out = orb::run_script(
        machine,
        r#"sudo journalctl -u "$1.service" -n 200 --no-pager -o short-iso 2>&1"#,
        &[unit],
    )?;
    Ok(out.lines().map(orb::clean_line).filter(|l| !l.is_empty()).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    const OUT: &str = "@nginx|nginx|1.24.0 (Ubuntu)\nMainPID=6198\nMemoryCurrent=46972928\nActiveState=active\nSubState=running\n\
UnitFileState=enabled\nActiveEnterTimestamp=@1797467966\n@php-8.3|php8.3-fpm|8.3.37\nMainPID=0\nMemoryCurrent=[not set]\n\
ActiveState=inactive\nSubState=dead\nUnitFileState=disabled\nActiveEnterTimestamp=\n@postgres|postgresql@16-main|16\n\
ActiveState=failed\nphp_default|8.3\nports|80 443 3306 6379\n";

    #[test]
    fn parses() {
        let s = parse(OUT);
        assert_eq!(s.len(), 3);
        assert_eq!(s[0].name, "nginx");
        assert_eq!(s[0].since, Some(1797467966));
        assert_eq!(s[0].memory, Some(46972928));
        assert!(s[0].enabled);
        assert_eq!(s[0].ports, [Port { port: 80, label: "HTTP", listening: true }, Port { port: 443, label: "HTTPS", listening: true }]);
        assert_eq!(s[1].name, "PHP-FPM 8.3");
        assert!(s[1].is_default && !s[0].is_default);
        assert_eq!((s[1].active.as_str(), s[1].pid, s[1].memory, s[1].since), ("inactive", None, None, None));
        assert_eq!(s[2].group, Group::Database);
        assert_eq!(s[2].catalog, Some("postgres"));
        assert!(!s[2].ports[0].listening);
        assert!(s.iter().all(|x| x.removable));
    }

    #[test]
    fn removable_ids() {
        for id in ["nginx", "php-8.3", "php-10.12", "mariadb", "postgres", "mailpit"] {
            assert!(removable(id), "{id}");
        }
        for id in ["orb-rust", "php-8", "php-8.3.1", "php-8.x", "php-", "ssh"] {
            assert!(!removable(id), "{id}");
        }
    }

    #[test]
    fn units() {
        for u in ["nginx", "php8.3-fpm", "postgresql@16-main", "mailpit", "mariadb"] {
            assert!(allowed_unit(u), "{u}");
        }
        for u in ["ssh", "php-fpm", "phpx-fpm", "postgresql@16-main; reboot", "systemd-journald", ""] {
            assert!(!allowed_unit(u), "{u}");
        }
    }
}
