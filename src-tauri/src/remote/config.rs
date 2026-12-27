//! Remote servers: where they are, how to log in, and what to run.
//!
//! They're stored by `store` (`servers.json`). Passwords, key passphrases and pasted
//! keys never go there: they're kept in the macOS Keychain, all in one item (service
//! `Bauxite SSH`, account `vault`), keyed by server id, or `<id>.key` for a pasted key.

use serde::{Deserialize, Serialize};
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
    /// The private key file for `Auth::Key` (`~` allowed). `None` when the key was pasted.
    pub key_path: Option<String>,
    /// A pasted private key is in the Keychain (account `<id>.key`) instead of a file.
    pub key_saved: bool,
    /// The project's folder on the server: where terminals open and deploys run.
    pub remote_path: String,
    /// Shell commands run one after another by Deploy, in `remote_path`.
    pub deploy_steps: Vec<String>,
    /// Tailed by Logs, relative to `remote_path` unless absolute.
    pub log_file: String,
    /// What the server runs, read from `/etc/os-release` on connect. Never set by the form.
    pub os: Option<ServerOs>,
    /// The project this view is for (`""` on the Servers page): keeps two projects'
    /// deploys and log tails on one server apart. Sent to the UI, never read from it.
    #[serde(skip_deserializing)]
    pub project: String,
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
            key_saved: false,
            remote_path: String::new(),
            deploy_steps: vec![],
            log_file: String::new(),
            os: None,
            project: String::new(),
        }
    }
}

impl RemoteServer {
    /// What a connection depends on: a change means reconnecting.
    pub fn signature(&self) -> String {
        format!("{}|{}|{}|{:?}|{:?}|{}", self.host, self.port, self.user, self.auth, self.key_path, self.key_saved)
    }

    /// Names this server's deploy or log tail in this project.
    pub fn job(&self) -> String {
        format!("{}|{}", self.id, self.project)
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

/// Deploy steps for a Laravel app. Horizon is terminated instead of
/// `queue:restart` so its master process (and `config/horizon.php`) is reloaded
/// too; Supervisor starts it again. With Octane the workers keep the old code
/// in memory, so they're reloaded last.
pub fn laravel_steps(octane: bool, horizon: bool) -> Vec<String> {
    let mut steps: Vec<String> = [
        "git pull --ff-only",
        "composer install --no-dev --optimize-autoloader --no-interaction",
        "php artisan migrate --force",
        "php artisan optimize",
        if horizon { "php artisan horizon:terminate" } else { "php artisan queue:restart" },
    ]
    .map(String::from)
    .to_vec();
    if octane {
        steps.push("php artisan octane:reload".into());
    }
    steps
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
    if s.auth != Auth::Key {
        s.key_path = None;
        s.key_saved = false;
    }
    if s.key_path.is_some() {
        s.key_saved = false;
    }
    if s.auth == Auth::Key && s.key_path.is_none() && !s.key_saved {
        return Err("Paste the private key, or choose its file".into());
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
    // No folder: a whole-server login, with nothing to deploy or tail.
    if s.remote_path == "~" {
        s.deploy_steps.clear();
        s.log_file.clear();
    }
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

// ---- Keychain ----
//
// macOS asks for the login password per Keychain item (and, for an ad-hoc signed
// build, again after every update). So every secret lives in one item, the vault
// (account `vault`): its data is a JSON map of account → secret, read at most once per
// launch and kept in memory. Its comment lists the accounts it holds, so checking
// whether a secret exists reads attributes only, which never asks.
//
// Older builds kept one item per account; those are moved into the vault the first
// time they're read.

const VAULT_ACCOUNT: &str = "vault";

type Secrets = std::collections::BTreeMap<String, String>;

/// The vault as read this launch (`None` until the first read).
fn vault() -> &'static std::sync::Mutex<Option<Secrets>> {
    static VAULT: std::sync::OnceLock<std::sync::Mutex<Option<Secrets>>> = std::sync::OnceLock::new();
    VAULT.get_or_init(Default::default)
}

/// Attributes of an item under our service, read without its data (never asks).
fn item_attrs(account: &str) -> Option<std::collections::HashMap<String, String>> {
    use security_framework::item::{ItemClass, ItemSearchOptions};
    ItemSearchOptions::new()
        .class(ItemClass::generic_password())
        .service(KEYCHAIN_SERVICE)
        .account(account)
        .load_attributes(true)
        .search()
        .ok()?
        .first()?
        .simplify_dict()
}

/// The accounts the vault holds, from its comment (never asks).
fn vault_index() -> Option<Vec<String>> {
    let attrs = item_attrs(VAULT_ACCOUNT)?;
    Some(attrs.get("icmt").map(|c| c.split_whitespace().map(String::from).collect()).unwrap_or_default())
}

/// The vault's contents, reading the Keychain the first time (the one password ask).
fn load_vault(slot: &mut Option<Secrets>) -> &mut Secrets {
    slot.get_or_insert_with(|| {
        security_framework::passwords::get_generic_password(KEYCHAIN_SERVICE, VAULT_ACCOUNT)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    })
}

fn save_vault(secrets: &Secrets) -> Result<(), String> {
    use security_framework::item::{ItemAddOptions, ItemAddValue, ItemClass, ItemSearchOptions, ItemUpdateOptions, ItemUpdateValue};
    use core_foundation::data::CFData;
    let json = serde_json::to_vec(secrets).map_err(|e| e.to_string())?;
    let index = secrets.keys().cloned().collect::<Vec<_>>().join(" ");
    let err = |e: security_framework::base::Error| format!("Couldn't save to the Keychain: {e}");
    if item_attrs(VAULT_ACCOUNT).is_some() {
        let mut search = ItemSearchOptions::new();
        search.class(ItemClass::generic_password()).service(KEYCHAIN_SERVICE).account(VAULT_ACCOUNT);
        let mut update = ItemUpdateOptions::new();
        update.set_value(ItemUpdateValue::Data(CFData::from_buffer(&json))).set_comment(&index);
        security_framework::item::update_item(&search, &update).map_err(err)
    } else {
        ItemAddOptions::new(ItemAddValue::Data { class: ItemClass::generic_password(), data: CFData::from_buffer(&json) })
            .set_service(KEYCHAIN_SERVICE)
            .set_account_name(VAULT_ACCOUNT)
            .set_label("Bauxite SSH")
            .set_comment(&index)
            .add()
            .map_err(err)
    }
}

/// Moves an older per-account item into the vault. Gives its secret, if there was one.
fn migrate_legacy(account: &str, secrets: &mut Secrets) -> Option<String> {
    item_attrs(account)?;
    let secret = security_framework::passwords::get_generic_password(KEYCHAIN_SERVICE, account)
        .ok()
        .and_then(|b| String::from_utf8(b).ok())
        .filter(|s| !s.is_empty());
    if let Some(s) = &secret {
        secrets.insert(account.to_string(), s.clone());
        if save_vault(secrets).is_err() {
            return secret;
        }
    }
    let _ = security_framework::passwords::delete_generic_password(KEYCHAIN_SERVICE, account);
    secret
}

/// The Keychain account holding a server's pasted private key.
pub fn key_account(id: &str) -> String {
    format!("{id}.key")
}

/// Checks pasted private key text; gives it back tidied (one trailing newline).
pub fn check_key_text(text: &str, passphrase: Option<&str>) -> Result<String, String> {
    let text = text.trim().replace("\r\n", "\n");
    if text.starts_with("ssh-") || text.starts_with("ecdsa-") || text.contains("PUBLIC KEY") {
        return Err("That's the public key (the .pub file). Paste the private key: it starts with -----BEGIN OPENSSH PRIVATE KEY-----".into());
    }
    if !text.contains("-----BEGIN") {
        return Err("That doesn't look like a private key. It should start with -----BEGIN … PRIVATE KEY-----".into());
    }
    match russh::keys::decode_secret_key(&text, passphrase.filter(|p| !p.is_empty())) {
        Ok(_) => Ok(format!("{text}\n")),
        Err(russh::keys::Error::KeyIsEncrypted) => Err("This key has a passphrase. Enter it under Key passphrase.".into()),
        Err(e) if passphrase.is_some_and(|p| !p.is_empty()) => Err(format!("Couldn't open the key. Check the passphrase. ({e})")),
        Err(e) => Err(format!("Couldn't read the pasted key: {e}")),
    }
}

pub fn set_secret(account: &str, secret: &str) -> Result<(), String> {
    let mut slot = vault().lock().unwrap();
    let secrets = load_vault(&mut slot);
    let old = secrets.insert(account.to_string(), secret.to_string());
    if let Err(e) = save_vault(secrets) {
        match old {
            Some(v) => secrets.insert(account.to_string(), v),
            None => secrets.remove(account),
        };
        return Err(e);
    }
    if item_attrs(account).is_some() {
        let _ = security_framework::passwords::delete_generic_password(KEYCHAIN_SERVICE, account);
    }
    Ok(())
}

pub fn get_secret(account: &str) -> Option<String> {
    let mut slot = vault().lock().unwrap();
    // Only read the vault when it might hold this account, so a server without a
    // saved secret doesn't cost a password ask.
    let in_vault = slot.as_ref().map(|v| v.contains_key(account))
        .unwrap_or_else(|| vault_index().is_some_and(|i| i.iter().any(|a| a == account)));
    if in_vault {
        return load_vault(&mut slot).get(account).filter(|s| !s.is_empty()).cloned();
    }
    if item_attrs(account).is_none() {
        return None;
    }
    let secrets = load_vault(&mut slot);
    migrate_legacy(account, secrets)
}

/// Whether a secret is saved, without reading it (so macOS doesn't ask).
pub fn has_secret(account: &str) -> bool {
    if let Some(v) = vault().lock().unwrap().as_ref() {
        if v.contains_key(account) {
            return true;
        }
    } else if vault_index().is_some_and(|i| i.iter().any(|a| a == account)) {
        return true;
    }
    item_attrs(account).is_some()
}

pub fn delete_secret(account: &str) -> Result<(), String> {
    let mut slot = vault().lock().unwrap();
    let in_vault = slot.as_ref().map(|v| v.contains_key(account))
        .unwrap_or_else(|| vault_index().is_some_and(|i| i.iter().any(|a| a == account)));
    if in_vault {
        let secrets = load_vault(&mut slot);
        secrets.remove(account);
        save_vault(secrets)?;
    }
    if item_attrs(account).is_some() {
        security_framework::passwords::delete_generic_password(KEYCHAIN_SERVICE, account).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Deletes a secret only when there is one, so macOS isn't asked for nothing.
pub fn delete_secret_if_saved(account: &str) -> Result<(), String> {
    if has_secret(account) { delete_secret(account) } else { Ok(()) }
}

/// Accounts with a saved secret that start with `prefix`, without reading any (so macOS doesn't ask).
pub fn accounts(prefix: &str) -> Vec<String> {
    let slot = vault().lock().unwrap();
    let all: Vec<String> = match slot.as_ref() {
        Some(v) => v.keys().cloned().collect(),
        None => vault_index().unwrap_or_default(),
    };
    all.into_iter().filter(|a| a.starts_with(prefix)).collect()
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
    fn horizon_is_terminated_instead_of_queue_restart() {
        let plain = laravel_steps(false, false);
        assert_eq!(plain.last().unwrap(), "php artisan queue:restart");
        let horizon = laravel_steps(true, true);
        assert!(horizon.contains(&"php artisan horizon:terminate".to_string()));
        assert!(!horizon.contains(&"php artisan queue:restart".to_string()));
        assert_eq!(horizon.last().unwrap(), "php artisan octane:reload");
    }

    #[test]
    fn checks_pasted_keys() {
        let dir = std::env::temp_dir().join(format!("bauxite-key-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let keygen = |name: &str, pass: &str| {
            let path = dir.join(name);
            let ok = std::process::Command::new("ssh-keygen")
                .args(["-q", "-t", "ed25519", "-N", pass, "-C", "t", "-f"])
                .arg(&path)
                .status()
                .unwrap()
                .success();
            assert!(ok);
            (fs::read_to_string(&path).unwrap(), fs::read_to_string(path.with_extension("pub")).unwrap())
        };
        let (private, public) = keygen("plain", "");
        let tidy = check_key_text(&format!("\n  {}  \n", private.replace('\n', "\r\n")), None).unwrap();
        assert!(tidy.starts_with("-----BEGIN") && tidy.ends_with("-----\n"));
        assert!(check_key_text(&public, None).unwrap_err().contains("public key"));
        assert!(check_key_text("hello", None).unwrap_err().contains("doesn't look like"));
        let (locked, _) = keygen("locked", "s3cret");
        assert!(check_key_text(&locked, None).unwrap_err().contains("passphrase"));
        assert!(check_key_text(&locked, Some("nope")).is_err());
        assert!(check_key_text(&locked, Some("s3cret")).is_ok());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pasted_key_counts_as_a_key() {
        let base = RemoteServer { label: "P".into(), host: "h".into(), user: "u".into(), auth: Auth::Key, ..Default::default() };
        assert!(clean(base.clone()).is_err());
        assert!(clean(RemoteServer { key_saved: true, ..base.clone() }).unwrap().key_saved);
        let file = clean(RemoteServer { key_saved: true, key_path: Some("~/.ssh/id".into()), ..base.clone() }).unwrap();
        assert!(!file.key_saved);
        let pw = clean(RemoteServer { key_saved: true, auth: Auth::Password, ..base }).unwrap();
        assert!(!pw.key_saved && pw.key_path.is_none());
    }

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
        let whole = clean(RemoteServer { remote_path: " ".into(), ..server() }).unwrap();
        assert_eq!((whole.remote_path.as_str(), whole.deploy_steps.len(), whole.log_file.as_str()), ("~", 0, ""));
        assert!(clean(RemoteServer { auth: Auth::Key, ..server() }).is_err());
        assert!(clean(RemoteServer { deploy_steps: vec!["a\nb".into()], ..server() }).is_err());
        assert_eq!(clean(RemoteServer { remote_path: "".into(), ..server() }).unwrap().remote_path, "~");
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
