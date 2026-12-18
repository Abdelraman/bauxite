//! Remote servers per project: where they are, how to log in, and what to run.
//!
//! The list lives in `remotes.json` in the app's config folder, keyed by project
//! path. Passwords and key passphrases never go there: they're kept in the macOS
//! Keychain (service `Bauxite SSH`, account = server id).

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

const KEYCHAIN_SERVICE: &str = "Bauxite SSH";

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "kebab-case")]
pub enum Auth {
    /// ssh-agent, then the default keys in `~/.ssh` (`id_ed25519`, `id_rsa`…).
    #[default]
    Agent,
    /// One private key file; its passphrase (if any) is in the Keychain.
    Key,
    /// A password from the Keychain.
    Password,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct RemoteServer {
    pub id: String,
    /// "Production", "Staging"…
    pub label: String,
    /// A tag colour name the UI knows (`red`, `amber`, `green`, `blue`, `violet`, `gray`).
    pub color: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    pub auth: Auth,
    /// The private key for `Auth::Key` (`~` allowed).
    pub key_path: Option<String>,
    /// The project's folder on the server: where terminals open and deploys run.
    pub remote_path: String,
    /// Shell commands run one after another by Deploy, in `remote_path`.
    pub deploy_steps: Vec<String>,
    /// Tailed by Logs, relative to `remote_path` unless absolute.
    pub log_file: String,
    /// What the server runs, read from `/etc/os-release` on connect. Never set by the form.
    pub os: Option<ServerOs>,
}

/// A server's operating system, from `/etc/os-release` (or `uname` where there's none).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ServerOs {
    /// `ID`: `ubuntu`, `rhel`, `almalinux`, `rocky`, `debian`…
    pub id: String,
    /// `ID_LIKE`, space-separated: `rhel centos fedora`…
    pub id_like: String,
    /// `NAME`: `Ubuntu`, `Red Hat Enterprise Linux`…
    pub name: String,
    /// `VERSION_ID`: `24.04`, `9.4`…
    pub version: String,
    /// `PRETTY_NAME`: `Ubuntu 24.04.1 LTS`…
    pub pretty: String,
}

/// Reads `os-release` text; with none, falls back to `uname -s` (the last line).
pub fn parse_os_release(text: &str) -> Option<ServerOs> {
    let mut os = ServerOs::default();
    let mut uname = None;
    for line in text.lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with('#')) {
        let Some((k, v)) = line.split_once('=') else {
            uname = Some(line);
            continue;
        };
        let v = v.trim().trim_matches(|c| c == '"' || c == '\'').to_string();
        match k.trim() {
            "ID" => os.id = v.to_lowercase(),
            "ID_LIKE" => os.id_like = v.to_lowercase(),
            "NAME" => os.name = v,
            "VERSION_ID" => os.version = v,
            "PRETTY_NAME" => os.pretty = v,
            _ => {}
        }
    }
    if os.id.is_empty() && os.name.is_empty() {
        let u = uname?;
        os.id = u.to_lowercase();
        os.name = u.to_string();
    }
    if os.pretty.is_empty() {
        os.pretty = format!("{} {}", os.name, os.version).trim().to_string();
    }
    Some(os)
}

/// Saves the detected system for a server; gives the project's list back.
pub fn set_os(config_dir: &Path, project: &str, id: &str, os: Option<ServerOs>) -> Result<Vec<RemoteServer>, String> {
    let mut all = load_all(config_dir);
    let list = all.entry(project.to_string()).or_default();
    let slot = list.iter_mut().find(|s| s.id == id).ok_or("That server was removed")?;
    if slot.os != os {
        slot.os = os;
        let out = list.clone();
        save_all(config_dir, &all)?;
        return Ok(out);
    }
    Ok(list.clone())
}

impl Default for RemoteServer {
    fn default() -> Self {
        RemoteServer {
            id: String::new(),
            label: String::new(),
            color: "blue".into(),
            host: String::new(),
            port: 22,
            user: String::new(),
            auth: Auth::Agent,
            key_path: None,
            remote_path: String::new(),
            deploy_steps: vec![],
            log_file: String::new(),
            os: None,
        }
    }
}

impl RemoteServer {
    /// What a connection depends on: a change means reconnecting.
    pub fn signature(&self) -> String {
        format!("{}|{}|{}|{:?}|{:?}", self.host, self.port, self.user, self.auth, self.key_path)
    }

    /// `user@host` (with `:port` when it isn't 22).
    pub fn address(&self) -> String {
        if self.port == 22 {
            format!("{}@{}", self.user, self.host)
        } else {
            format!("{}@{}:{}", self.user, self.host, self.port)
        }
    }

    /// The log file as a full path on the server.
    pub fn log_path(&self) -> String {
        if self.log_file.starts_with('/') || self.log_file.starts_with('~') {
            self.log_file.clone()
        } else {
            format!("{}/{}", self.remote_path.trim_end_matches('/'), self.log_file)
        }
    }
}

/// Deploy steps for a Laravel app.
pub fn laravel_steps() -> Vec<String> {
    [
        "git pull --ff-only",
        "composer install --no-dev --optimize-autoloader --no-interaction",
        "php artisan migrate --force",
        "php artisan optimize",
        "php artisan queue:restart",
    ]
    .map(String::from)
    .to_vec()
}

pub const COLORS: [&str; 6] = ["red", "amber", "green", "blue", "violet", "gray"];

/// Trims the fields and checks them; gives the server back ready to save.
pub fn clean(mut s: RemoteServer) -> Result<RemoteServer, String> {
    s.label = s.label.trim().to_string();
    s.host = s.host.trim().to_string();
    s.user = s.user.trim().to_string();
    s.remote_path = s.remote_path.trim().trim_end_matches('/').to_string();
    s.log_file = s.log_file.trim().to_string();
    s.key_path = s.key_path.map(|k| k.trim().to_string()).filter(|k| !k.is_empty());
    if s.label.is_empty() || s.label.chars().count() > 40 {
        return Err("Give the server a name of up to 40 characters".into());
    }
    if s.host.is_empty() || s.host.contains(char::is_whitespace) || s.host.starts_with('-') {
        return Err("Enter the server's host name or IP address".into());
    }
    if s.user.is_empty() || s.user.contains(char::is_whitespace) || s.user.starts_with('-') {
        return Err("Enter the user to log in as".into());
    }
    if s.port == 0 {
        return Err("The port must be between 1 and 65535".into());
    }
    if s.auth == Auth::Key && s.key_path.is_none() {
        return Err("Choose the private key file".into());
    }
    if s.remote_path.is_empty() {
        s.remote_path = "~".into();
    }
    if !(s.remote_path.starts_with('/') || s.remote_path.starts_with('~')) {
        return Err("The project folder on the server must be a full path, like /var/www/app".into());
    }
    if s.remote_path.contains(['\n', '\r', '\0']) || s.log_file.contains(['\n', '\r', '\0']) {
        return Err("Paths must be on one line".into());
    }
    if !COLORS.contains(&s.color.as_str()) {
        s.color = "blue".into();
    }
    let mut steps = vec![];
    for c in s.deploy_steps {
        let c = c.trim().to_string();
        if c.is_empty() {
            continue;
        }
        if c.len() > 500 || c.contains(['\n', '\r']) {
            return Err(format!("A deploy step must be one line: {c:?}"));
        }
        steps.push(c);
    }
    if steps.len() > 30 {
        return Err("Keep up to 30 deploy steps".into());
    }
    s.deploy_steps = steps;
    Ok(s)
}

/// A new server id: time plus a counter, so two saves in a row never clash.
pub fn new_id() -> String {
    use std::sync::atomic::{AtomicU32, Ordering};
    static N: AtomicU32 = AtomicU32::new(0);
    let t = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("srv-{:x}{:04x}", t, N.fetch_add(1, Ordering::Relaxed) & 0xffff)
}

// ---- Storage ----

type Store = BTreeMap<String, Vec<RemoteServer>>;

fn file(config_dir: &Path) -> PathBuf {
    config_dir.join("remotes.json")
}

fn load_all(config_dir: &Path) -> Store {
    fs::read_to_string(file(config_dir))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

fn save_all(config_dir: &Path, all: &Store) -> Result<(), String> {
    fs::create_dir_all(config_dir).map_err(|e| e.to_string())?;
    let json = serde_json::to_string_pretty(all).map_err(|e| e.to_string())?;
    fs::write(file(config_dir), json).map_err(|e| e.to_string())
}

pub fn list(config_dir: &Path, project: &str) -> Vec<RemoteServer> {
    load_all(config_dir).remove(project).unwrap_or_default()
}

pub fn find(config_dir: &Path, project: &str, id: &str) -> Result<RemoteServer, String> {
    list(config_dir, project)
        .into_iter()
        .find(|s| s.id == id)
        .ok_or_else(|| "That server was removed".to_string())
}

/// Adds the server (no id yet) or replaces the one with its id; returns the project's list.
pub fn upsert(config_dir: &Path, project: &str, server: RemoteServer) -> Result<(RemoteServer, Vec<RemoteServer>), String> {
    let mut all = load_all(config_dir);
    let list = all.entry(project.to_string()).or_default();
    let mut server = clean(server)?;
    if server.id.is_empty() {
        server.id = new_id();
        server.os = None;
        list.push(server.clone());
    } else if let Some(slot) = list.iter_mut().find(|s| s.id == server.id) {
        // The system is only ever detected; it stays unless the server now points somewhere else.
        server.os = if slot.host == server.host && slot.port == server.port { slot.os.take() } else { None };
        *slot = server.clone();
    } else {
        return Err("That server was removed".into());
    }
    let out = list.clone();
    save_all(config_dir, &all)?;
    Ok((server, out))
}

pub fn remove(config_dir: &Path, project: &str, id: &str) -> Result<Vec<RemoteServer>, String> {
    let mut all = load_all(config_dir);
    let list = all.entry(project.to_string()).or_default();
    list.retain(|s| s.id != id);
    let out = list.clone();
    if out.is_empty() {
        all.remove(project);
    }
    save_all(config_dir, &all)?;
    let _ = delete_secret(id);
    Ok(out)
}

// ---- Keychain ----
//
// Every Keychain read can make macOS ask for the login password (always, for an
// ad-hoc signed build after an update), so each secret is read at most once per
// launch and kept in memory. Checking whether one exists reads attributes only,
// which never asks.

fn cache() -> &'static std::sync::Mutex<std::collections::HashMap<String, String>> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, String>>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(Default::default)
}

pub fn set_secret(id: &str, secret: &str) -> Result<(), String> {
    security_framework::passwords::set_generic_password(KEYCHAIN_SERVICE, id, secret.as_bytes())
        .map_err(|e| format!("Couldn't save to the Keychain: {e}"))?;
    cache().lock().unwrap().insert(id.to_string(), secret.to_string());
    Ok(())
}

pub fn get_secret(id: &str) -> Option<String> {
    if let Some(s) = cache().lock().unwrap().get(id) {
        return Some(s.clone());
    }
    let secret = security_framework::passwords::get_generic_password(KEYCHAIN_SERVICE, id)
        .ok()
        .and_then(|b| String::from_utf8(b).ok())
        .filter(|s| !s.is_empty())?;
    cache().lock().unwrap().insert(id.to_string(), secret.clone());
    Some(secret)
}

/// Whether a secret is saved, without reading it (so macOS doesn't ask).
pub fn has_secret(id: &str) -> bool {
    use security_framework::item::{ItemClass, ItemSearchOptions};
    if cache().lock().unwrap().contains_key(id) {
        return true;
    }
    ItemSearchOptions::new()
        .class(ItemClass::generic_password())
        .service(KEYCHAIN_SERVICE)
        .account(id)
        .load_attributes(true)
        .search()
        .map(|r| !r.is_empty())
        .unwrap_or(false)
}

pub fn delete_secret(id: &str) -> Result<(), String> {
    cache().lock().unwrap().remove(id);
    security_framework::passwords::delete_generic_password(KEYCHAIN_SERVICE, id).map_err(|e| e.to_string())
}

// ---- ~/.ssh/config ----

/// A `Host` entry from `~/.ssh/config`, offered when adding a server.
#[derive(Debug, Clone, Serialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct SshHost {
    pub alias: String,
    pub host: String,
    pub user: Option<String>,
    pub port: Option<u16>,
    pub identity_file: Option<String>,
}

/// Reads `Host` blocks with plain names (no `*` or `?` patterns).
pub fn parse_ssh_config(text: &str) -> Vec<SshHost> {
    let mut out: Vec<SshHost> = vec![];
    let mut current: Vec<usize> = vec![];
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let (key, value) = match line.split_once(|c: char| c.is_whitespace() || c == '=') {
            Some((k, v)) => (k.to_ascii_lowercase(), v.trim().trim_start_matches('=').trim().trim_matches('"')),
            None => continue,
        };
        match key.as_str() {
            "host" => {
                current.clear();
                for alias in value.split_whitespace() {
                    if alias.contains(['*', '?', '!']) {
                        continue;
                    }
                    out.push(SshHost { alias: alias.into(), host: alias.into(), ..Default::default() });
                    current.push(out.len() - 1);
                }
            }
            "match" => current.clear(),
            "hostname" => current.iter().for_each(|&i| out[i].host = value.into()),
            "user" => current.iter().for_each(|&i| out[i].user = Some(value.into())),
            "port" => current.iter().for_each(|&i| out[i].port = value.parse().ok()),
            "identityfile" => current.iter().for_each(|&i| {
                out[i].identity_file.get_or_insert_with(|| value.into());
            }),
            _ => {}
        }
    }
    out
}

pub fn ssh_config_hosts() -> Vec<SshHost> {
    let Some(home) = std::env::var_os("HOME") else { return vec![] };
    fs::read_to_string(Path::new(&home).join(".ssh/config"))
        .map(|t| parse_ssh_config(&t))
        .unwrap_or_default()
}

/// `~/x` → `$HOME/x`.
pub fn expand_home(p: &str) -> PathBuf {
    match (p.strip_prefix("~/"), std::env::var_os("HOME")) {
        (Some(rest), Some(home)) => Path::new(&home).join(rest),
        _ => PathBuf::from(p),
    }
}

/// Quotes a value for a POSIX shell, leaving a leading `~/` outside the quotes so it still expands.
pub fn shq(s: &str) -> String {
    if s == "~" {
        return "~".into();
    }
    if let Some(rest) = s.strip_prefix("~/") {
        return format!("~/{}", shq(rest));
    }
    format!("'{}'", s.replace('\'', r"'\''"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_os_release() {
        let os = parse_os_release("PRETTY_NAME=\"Ubuntu 24.04.1 LTS\"\nNAME=\"Ubuntu\"\nVERSION_ID=\"24.04\"\nID=ubuntu\nID_LIKE=debian\n").unwrap();
        assert_eq!((os.id.as_str(), os.id_like.as_str(), os.version.as_str(), os.pretty.as_str()), ("ubuntu", "debian", "24.04", "Ubuntu 24.04.1 LTS"));
        let os = parse_os_release("NAME='AlmaLinux'\nID='almalinux'\nVERSION_ID='9.4'\n").unwrap();
        assert_eq!((os.id.as_str(), os.pretty.as_str()), ("almalinux", "AlmaLinux 9.4"));
        let os = parse_os_release("FreeBSD\n").unwrap();
        assert_eq!((os.id.as_str(), os.name.as_str()), ("freebsd", "FreeBSD"));
        assert_eq!(parse_os_release(""), None);
    }

    fn server() -> RemoteServer {
        RemoteServer {
            label: " Production ".into(),
            host: "example.com".into(),
            user: "forge".into(),
            remote_path: "/home/forge/app/".into(),
            deploy_steps: vec!["git pull".into(), "  ".into()],
            log_file: "storage/logs/laravel.log".into(),
            ..Default::default()
        }
    }

    #[test]
    fn cleans() {
        let s = clean(server()).unwrap();
        assert_eq!(s.label, "Production");
        assert_eq!(s.remote_path, "/home/forge/app");
        assert_eq!(s.deploy_steps, ["git pull"]);
        assert_eq!(s.log_path(), "/home/forge/app/storage/logs/laravel.log");
        assert_eq!(s.address(), "forge@example.com");
        assert!(clean(RemoteServer { host: "a b".into(), ..server() }).is_err());
        assert!(clean(RemoteServer { remote_path: "www".into(), ..server() }).is_err());
        assert!(clean(RemoteServer { auth: Auth::Key, ..server() }).is_err());
        assert!(clean(RemoteServer { deploy_steps: vec!["a\nb".into()], ..server() }).is_err());
        assert_eq!(clean(RemoteServer { remote_path: "".into(), ..server() }).unwrap().remote_path, "~");
    }

    #[test]
    fn stores() {
        let dir = std::env::temp_dir().join(format!("bauxite-remotes-{}", std::process::id()));
        let (a, list) = upsert(&dir, "/p/shop", server()).unwrap();
        assert!(a.id.starts_with("srv-") && list.len() == 1);
        let (b, list) = upsert(&dir, "/p/shop", RemoteServer { label: "Staging".into(), ..server() }).unwrap();
        assert_ne!(a.id, b.id);
        assert_eq!(list.len(), 2);
        upsert(&dir, "/p/shop", RemoteServer { port: 2222, ..a.clone() }).unwrap();
        assert_eq!(find(&dir, "/p/shop", &a.id).unwrap().port, 2222);
        assert!(list_is_empty(&dir, "/p/other"));
        assert_eq!(remove(&dir, "/p/shop", &a.id).unwrap().len(), 1);
        assert!(find(&dir, "/p/shop", &a.id).is_err());
        fs::remove_dir_all(&dir).unwrap();
    }

    fn list_is_empty(dir: &Path, p: &str) -> bool {
        list(dir, p).is_empty()
    }

    #[test]
    fn ssh_config() {
        let hosts = parse_ssh_config(
            "# mine\nHost prod web\n  HostName 1.2.3.4\n  User deploy\n  Port 2222\n  IdentityFile ~/.ssh/prod\n  IdentityFile ~/.ssh/other\n\nHost *\n  ServerAliveInterval 30\nHost=staging\n  hostname=staging.example.com\n",
        );
        assert_eq!(hosts.len(), 3);
        assert_eq!(hosts[0].alias, "prod");
        assert_eq!(hosts[1].alias, "web");
        assert_eq!(hosts[1].host, "1.2.3.4");
        assert_eq!(hosts[0].user.as_deref(), Some("deploy"));
        assert_eq!(hosts[0].port, Some(2222));
        assert_eq!(hosts[0].identity_file.as_deref(), Some("~/.ssh/prod"));
        assert_eq!(hosts[2].host, "staging.example.com");
        assert_eq!(hosts[2].user, None);
    }

    #[test]
    fn quotes() {
        assert_eq!(shq("/var/www/it's"), r"'/var/www/it'\''s'");
        assert_eq!(shq("~/app"), "~/'app'");
        assert_eq!(shq("~"), "~");
    }
}
