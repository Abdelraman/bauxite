//! Moving servers to another Mac: one file, encrypted with a password.
//!
//! The file holds every server, its password, passphrase or pasted key from the
//! Keychain, and each project's folder, deploy steps and log file, keyed by the
//! project's folder name (paths differ between Macs). Argon2id turns the password
//! into the key; AES-256-GCM encrypts and authenticates the contents.
//!
//! Termy's host exports (`termy-hosts`, scrypt + AES-256-GCM) open here too: its
//! hosts and keys become servers, with no projects.
//!
//! Settings' full backup (`crate::backup`) uses the same envelope (`seal`, `unseal`)
//! and holds a `Bundle` too; its servers open here as well.
//!
//! Importing matches servers by address and user. A project is found by folder
//! name in the projects folder (or picked by hand); links for projects that
//! aren't there yet wait until a project with that name is opened.

use super::config::{self, key_account};
use super::store::{Link, Server, Store};
use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::Aes256Gcm;
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;

const FORMAT: &str = "bauxite-servers";

/// What's on disk.
#[derive(Serialize, Deserialize)]
struct Envelope {
    format: String,
    version: u32,
    salt: String,
    nonce: String,
    data: String,
}

/// What's inside, once decrypted.
#[derive(Serialize, Deserialize, Default, Clone, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct Bundle {
    pub servers: Vec<Server>,
    /// Project folder name → its links (server ids as in this file).
    pub projects: BTreeMap<String, Vec<Link>>,
    pub secrets: BTreeMap<String, Secrets>,
}

#[derive(Serialize, Deserialize, Default, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct Secrets {
    /// The password, or the key's passphrase.
    pub secret: Option<String>,
    /// A pasted private key.
    pub key: Option<String>,
    /// Others kept for the server (sudo password, recipe answers), by the Keychain
    /// account's part after `<id>|`. Only in full backups.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub extra: BTreeMap<String, String>,
}

fn folder_name(path: &str) -> String {
    Path::new(path).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| path.to_string())
}

/// Everything in the store (waiting links included), with secrets read by `secret_of`.
pub fn bundle(store: &Store, secret_of: impl Fn(&str) -> Option<String>) -> Bundle {
    let mut projects: BTreeMap<String, Vec<Link>> = BTreeMap::new();
    let all = store.projects.iter().map(|(p, ls)| (folder_name(p), ls)).chain(store.waiting.iter().map(|(n, ls)| (n.clone(), ls)));
    for (name, links) in all {
        let mine = projects.entry(name).or_default();
        for l in links {
            if !mine.iter().any(|m| m.server_id == l.server_id) {
                mine.push(l.clone());
            }
        }
    }
    let secrets = store
        .servers
        .iter()
        .map(|s| {
            let key = if s.key_saved { secret_of(&key_account(&s.id)) } else { None };
            (s.id.clone(), Secrets { secret: secret_of(&s.id), key, ..Default::default() })
        })
        .filter(|(_, x)| x.secret.is_some() || x.key.is_some())
        .collect();
    Bundle { servers: store.servers.clone(), projects, secrets }
}

fn derive_key(password: &str, salt: &[u8]) -> Result<[u8; 32], String> {
    let mut key = [0u8; 32];
    argon2::Argon2::default()
        .hash_password_into(password.as_bytes(), salt, &mut key)
        .map_err(|e| format!("Couldn't derive the key: {e}"))?;
    Ok(key)
}

fn random<const N: usize>() -> Result<[u8; N], String> {
    let mut b = [0u8; N];
    getrandom::fill(&mut b).map_err(|e| e.to_string())?;
    Ok(b)
}

pub fn encrypt(bundle: &Bundle, password: &str) -> Result<String, String> {
    seal(FORMAT, bundle, password)
}

/// Encrypts any value with a password, marked with its `format`.
pub fn seal<T: Serialize>(format: &str, value: &T, password: &str) -> Result<String, String> {
    if password.chars().count() < 8 {
        return Err("Use a password of at least 8 characters".into());
    }
    let salt = random::<16>()?;
    let nonce = random::<12>()?;
    let cipher = Aes256Gcm::new_from_slice(&derive_key(password, &salt)?).map_err(|e| e.to_string())?;
    let plain = serde_json::to_vec(value).map_err(|e| e.to_string())?;
    let data = cipher
        .encrypt(&nonce.into(), plain.as_slice())
        .map_err(|_| "Couldn't encrypt the file".to_string())?;
    let env = Envelope { format: format.into(), version: 1, salt: B64.encode(salt), nonce: B64.encode(nonce), data: B64.encode(data) };
    serde_json::to_string_pretty(&env).map_err(|e| e.to_string())
}

/// What kind of export a file says it is.
pub fn format_of(text: &str) -> Option<String> {
    serde_json::from_str::<serde_json::Value>(text)
        .ok()
        .and_then(|v| v.get("format").and_then(|f| f.as_str()).map(String::from))
}

/// Opens a Bauxite servers export, the servers of a full backup, or a Termy hosts export.
pub fn decrypt(text: &str, password: &str) -> Result<Bundle, String> {
    match format_of(text).as_deref() {
        Some(TERMY_FORMAT) => termy::decrypt(text, password),
        Some(crate::backup::FORMAT) => crate::backup::open(text, password)?.servers.ok_or_else(|| "This backup has no servers in it".into()),
        _ => unseal(FORMAT, text, password),
    }
}

/// Opens what `seal` made.
pub fn unseal<T: serde::de::DeserializeOwned>(format: &str, text: &str, password: &str) -> Result<T, String> {
    let env: Envelope = serde_json::from_str(text).map_err(|_| "This isn't a Bauxite or Termy export".to_string())?;
    if env.format != format {
        return Err("This isn't a Bauxite or Termy export".into());
    }
    if env.version != 1 {
        return Err("This file is from a newer Bauxite. Update Bauxite and try again.".into());
    }
    let bad = || "The file is damaged".to_string();
    let salt = B64.decode(&env.salt).map_err(|_| bad())?;
    let nonce: [u8; 12] = B64.decode(&env.nonce).map_err(|_| bad())?.try_into().map_err(|_| bad())?;
    let data = B64.decode(&env.data).map_err(|_| bad())?;
    let cipher = Aes256Gcm::new_from_slice(&derive_key(password, &salt)?).map_err(|e| e.to_string())?;
    let plain = cipher
        .decrypt(&nonce.into(), data.as_slice())
        .map_err(|_| "Wrong password, or the file was changed".to_string())?;
    serde_json::from_slice(&plain).map_err(|_| bad())
}

// ---- Termy ----

const TERMY_FORMAT: &str = "termy-hosts";

mod termy {
    use super::{Bundle, Secrets};
    use crate::remote::config::{Auth, ServerOs};
    use crate::remote::store::Server;
    use aes_gcm::aead::{Aead, KeyInit};
    use aes_gcm::Aes256Gcm;
    use base64::engine::general_purpose::STANDARD as B64;
    use base64::Engine;
    use serde::Deserialize;
    use std::collections::HashMap;

    #[derive(Deserialize)]
    struct File {
        version: u32,
        kdf: Kdf,
        salt: String,
        iv: String,
        tag: String,
        ciphertext: String,
    }

    #[derive(Deserialize)]
    struct Kdf {
        name: String,
        #[serde(rename = "N")]
        n: u64,
        r: u32,
        p: u32,
    }

    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Payload {
        hosts: Vec<Host>,
        keys: Vec<Key>,
    }

    #[derive(Deserialize, Default)]
    #[serde(default, rename_all = "camelCase")]
    struct Host {
        id: String,
        label: String,
        host: String,
        port: serde_json::Value,
        username: String,
        password: Option<String>,
        key_id: Option<String>,
        os: Option<Os>,
        // Exports from before Termy's keychain carry the key inline.
        auth: Option<String>,
        private_key: Option<String>,
        passphrase: Option<String>,
    }

    #[derive(Deserialize, Default)]
    #[serde(default, rename_all = "camelCase")]
    struct Key {
        id: String,
        private_key: String,
        passphrase: Option<String>,
    }

    #[derive(Deserialize, Default)]
    #[serde(default)]
    struct Os {
        id: String,
        like: Option<String>,
        name: String,
    }

    pub fn decrypt(text: &str, password: &str) -> Result<Bundle, String> {
        let bad = || "The Termy export is damaged".to_string();
        let f: File = serde_json::from_str(text).map_err(|_| bad())?;
        if f.version != 1 {
            return Err("This Termy export is from a newer Termy than Bauxite knows".into());
        }
        // N is a power of two; anything past 2^20 (1 GB of memory) isn't from Termy.
        if f.kdf.name != "scrypt" || !f.kdf.n.is_power_of_two() || f.kdf.n > 1 << 20 {
            return Err(bad());
        }
        let params = scrypt::Params::new(f.kdf.n.trailing_zeros() as u8, f.kdf.r, f.kdf.p).map_err(|_| bad())?;
        let salt = B64.decode(&f.salt).map_err(|_| bad())?;
        let mut key = [0u8; 32];
        scrypt::scrypt(password.as_bytes(), &salt, &params, &mut key).map_err(|_| bad())?;
        let iv: [u8; 12] = B64.decode(&f.iv).map_err(|_| bad())?.try_into().map_err(|_| bad())?;
        // AES-GCM here wants the tag after the ciphertext; Termy stores it apart.
        let mut data = B64.decode(&f.ciphertext).map_err(|_| bad())?;
        data.extend(B64.decode(&f.tag).map_err(|_| bad())?);
        let cipher = Aes256Gcm::new_from_slice(&key).map_err(|e| e.to_string())?;
        let plain = cipher
            .decrypt(&iv.into(), data.as_slice())
            .map_err(|_| "Wrong password, or the file was changed".to_string())?;
        let payload: Payload = serde_json::from_slice(&plain).map_err(|_| bad())?;
        Ok(bundle(payload))
    }

    /// Termy hosts as servers: a key wins over a password (Bauxite uses one per server).
    fn bundle(p: Payload) -> Bundle {
        let keys: HashMap<&str, &Key> = p.keys.iter().map(|k| (k.id.as_str(), k)).collect();
        let mut out = Bundle::default();
        for (i, h) in p.hosts.iter().enumerate() {
            if h.host.trim().is_empty() || h.username.trim().is_empty() {
                continue;
            }
            let id = if h.id.is_empty() || h.id.contains(['/', '\\']) { format!("termy-{i}") } else { h.id.clone() };
            let port = h.port.as_u64().or_else(|| h.port.as_str().and_then(|s| s.parse().ok())).filter(|p| (1..=65535).contains(p)).unwrap_or(22) as u16;
            let key = h
                .key_id
                .as_deref()
                .and_then(|k| keys.get(k))
                .map(|k| (k.private_key.clone(), k.passphrase.clone()))
                .or_else(|| (h.auth.as_deref() == Some("key")).then(|| h.private_key.clone().map(|k| (k, h.passphrase.clone()))).flatten())
                .filter(|(k, _)| !k.trim().is_empty());
            let password = h.password.clone().filter(|p| !p.is_empty());
            let (auth, secrets) = match (key, password) {
                (Some((k, pass)), _) => (
                    Auth::Key,
                    Secrets { secret: pass.filter(|p| !p.is_empty()), key: Some(format!("{}\n", k.trim().replace("\r\n", "\n"))), ..Default::default() },
                ),
                (None, Some(pw)) => (Auth::Password, Secrets { secret: Some(pw), ..Default::default() }),
                (None, None) => (Auth::Agent, Secrets::default()),
            };
            let label: String = if h.label.trim().is_empty() { h.host.trim().to_string() } else { h.label.trim().to_string() };
            out.servers.push(Server {
                id: id.clone(),
                label: label.chars().take(40).collect(),
                color: "blue".into(),
                host: h.host.trim().to_string(),
                port,
                user: h.username.trim().to_string(),
                auth,
                key_path: None,
                key_saved: secrets.key.is_some(),
                os: h.os.as_ref().map(|o| ServerOs {
                    id: o.id.to_lowercase(),
                    id_like: o.like.clone().unwrap_or_default().to_lowercase(),
                    name: o.name.clone(),
                    version: String::new(),
                    pretty: o.name.clone(),
                }),
            });
            if secrets.secret.is_some() || secrets.key.is_some() {
                out.secrets.insert(id, secrets);
            }
        }
        out
    }
}

// ---- Import ----

/// How one server in the file would land here.
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PlanServer {
    /// Its id in the file.
    pub id: String,
    pub label: String,
    pub color: String,
    pub address: String,
    /// The server here with the same address and user, if any.
    pub existing: Option<String>,
    pub existing_label: Option<String>,
    pub has_secret: bool,
    /// Its key file, when it isn't on this Mac.
    pub missing_key: Option<String>,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PlanProject {
    pub name: String,
    /// The project here with that folder name, if any.
    pub path: Option<String>,
    /// File ids of the servers it uses.
    pub servers: Vec<String>,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub servers: Vec<PlanServer>,
    pub projects: Vec<PlanProject>,
}

fn same_address(a: &Server, b: &Server) -> bool {
    a.host.eq_ignore_ascii_case(&b.host) && a.port == b.port && a.user == b.user
}

/// `find_project` gives the local project path for a folder name.
pub fn plan(store: &Store, b: &Bundle, find_project: impl Fn(&str) -> Option<String>) -> Plan {
    let servers = b
        .servers
        .iter()
        .map(|s| {
            let existing = store.servers.iter().find(|x| same_address(x, s));
            PlanServer {
                id: s.id.clone(),
                label: s.label.clone(),
                color: s.color.clone(),
                address: view_address(s),
                existing: existing.map(|x| x.id.clone()),
                existing_label: existing.map(|x| x.label.clone()),
                has_secret: b.secrets.contains_key(&s.id),
                missing_key: s.key_path.clone().filter(|k| s.auth == config::Auth::Key && !s.key_saved && !config::expand_home(k).is_file()),
            }
        })
        .collect();
    let projects = b
        .projects
        .iter()
        .map(|(name, links)| PlanProject {
            name: name.clone(),
            path: find_project(name),
            servers: links.iter().map(|l| l.server_id.clone()).collect(),
        })
        .collect();
    Plan { servers, projects }
}

fn view_address(s: &Server) -> String {
    if s.port == 22 {
        format!("{}@{}", s.user, s.host)
    } else {
        format!("{}@{}:{}", s.user, s.host, s.port)
    }
}

#[derive(Serialize, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Imported {
    pub added: usize,
    pub replaced: usize,
    pub kept: usize,
    pub linked: usize,
    pub waiting: usize,
}

/// Brings the file in. `replace`: file ids whose server replaces the one here with the
/// same address (others keep what's here). `map`: folder name → project path, for
/// projects picked by hand; `find_project` finds the rest by name. Secrets to save
/// come back as (Keychain account, value).
pub fn apply(
    store: &mut Store,
    b: Bundle,
    replace: &[String],
    map: &BTreeMap<String, String>,
    find_project: impl Fn(&str) -> Option<String>,
) -> (Imported, Vec<(String, String)>) {
    let mut out = Imported::default();
    let mut secrets = vec![];
    // File id → id here.
    let mut ids: BTreeMap<String, String> = BTreeMap::new();
    let mut replaced_ids = vec![];
    for s in &b.servers {
        let existing = store.servers.iter().position(|x| same_address(x, s));
        let id = match existing {
            Some(i) if !replace.contains(&s.id) => {
                out.kept += 1;
                store.servers[i].id.clone()
            }
            Some(i) => {
                out.replaced += 1;
                let id = store.servers[i].id.clone();
                let os = store.servers[i].os.take().or_else(|| s.os.clone());
                store.servers[i] = Server { id: id.clone(), os, ..s.clone() };
                replaced_ids.push(id.clone());
                id
            }
            None => {
                out.added += 1;
                let id = if store.servers.iter().any(|x| x.id == s.id) || s.id.is_empty() { config::new_id() } else { s.id.clone() };
                store.servers.push(Server { id: id.clone(), ..s.clone() });
                replaced_ids.push(id.clone());
                id
            }
        };
        if replaced_ids.contains(&id) {
            if let Some(x) = b.secrets.get(&s.id) {
                if let Some(v) = &x.secret {
                    secrets.push((id.clone(), v.clone()));
                }
                if let Some(v) = &x.key {
                    secrets.push((key_account(&id), v.clone()));
                }
                secrets.extend(x.extra.iter().map(|(k, v)| (format!("{id}|{k}"), v.clone())));
            }
        }
        ids.insert(s.id.clone(), id);
    }
    for (name, links) in b.projects {
        let path = map.get(&name).cloned().or_else(|| find_project(&name));
        for l in links {
            let Some(id) = ids.get(&l.server_id).cloned() else { continue };
            let link = Link { server_id: id.clone(), ..l };
            let (target, count) = match &path {
                Some(p) => (store.projects.entry(p.clone()).or_default(), &mut out.linked),
                None => (store.waiting.entry(name.clone()).or_default(), &mut out.waiting),
            };
            match target.iter_mut().find(|x| x.server_id == id) {
                // A link that's already here stays, unless its server was replaced.
                Some(x) if replaced_ids.contains(&id) => *x = link,
                Some(_) => continue,
                None => target.push(link),
            }
            *count += 1;
        }
    }
    (out, secrets)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remote::config::{Auth, RemoteServer};

    fn store() -> Store {
        let mut st = Store::default();
        let a = st
            .save("/Users/me/www/shop", RemoteServer { label: "Prod".into(), host: "1.1.1.1".into(), user: "forge".into(), remote_path: "/var/www/shop".into(), ..Default::default() })
            .unwrap();
        st.save("/Users/me/www/blog", RemoteServer { remote_path: "/var/www/blog".into(), ..a.clone() }).unwrap();
        st.save(
            "",
            RemoteServer { label: "DB".into(), host: "2.2.2.2".into(), user: "root".into(), auth: Auth::Key, key_saved: true, ..Default::default() },
        )
        .unwrap();
        st
    }

    #[test]
    fn round_trips_with_a_password() {
        let st = store();
        let db = st.servers[1].id.clone();
        let b = bundle(&st, |acct| (acct == key_account(&db)).then(|| "-----BEGIN KEY-----".to_string()));
        assert_eq!(b.projects.keys().collect::<Vec<_>>(), ["blog", "shop"]);
        assert_eq!(b.secrets[&db].key.as_deref(), Some("-----BEGIN KEY-----"));
        assert!(encrypt(&b, "short").is_err());
        let text = encrypt(&b, "correct horse").unwrap();
        assert!(!text.contains("BEGIN KEY") && !text.contains("1.1.1.1"));
        assert!(decrypt(&text, "wrong horse").unwrap_err().contains("Wrong password"));
        let back = decrypt(&text, "correct horse").unwrap();
        assert_eq!(back.servers, b.servers);
        assert!(decrypt("{}", "x").is_err());
    }

    /// A real Termy export, made by Node's crypto the way Termy makes it.
    #[test]
    fn opens_termy_exports() {
        let node = r#"
const c = require('crypto');
const payload = { hosts: [
  { id: 'h1', label: 'Web', group: 'prod', host: '10.0.0.5', port: 2222, username: 'deploy', keyId: 'k1', os: { id: 'ubuntu', like: 'debian', name: 'Ubuntu 24.04' } },
  { id: 'h2', label: '', host: 'db.example.com', port: '22', username: 'root', password: 'pw!' },
  { id: 'h3', label: 'Old', host: '10.0.0.9', port: 22, username: 'u', auth: 'key', privateKey: 'KEY-INLINE', passphrase: 'pp' },
  { id: 'h4', label: 'Agent', host: '10.0.0.10', port: 22, username: 'me' },
  { id: 'bad', label: 'No host', host: '', username: 'x' }
], keys: [{ id: 'k1', label: 'mine', privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\r\nabc\r\n-----END OPENSSH PRIVATE KEY-----\r\n' }] };
const KDF = { N: 2 ** 17, r: 8, p: 1 };
const salt = c.randomBytes(16);
const key = c.scryptSync('termy-pass', salt, 32, { ...KDF, maxmem: 256 * 1024 * 1024 });
const iv = c.randomBytes(12);
const ci = c.createCipheriv('aes-256-gcm', key, iv);
const ct = Buffer.concat([ci.update(JSON.stringify(payload), 'utf8'), ci.final()]);
process.stdout.write(JSON.stringify({ format: 'termy-hosts', version: 1, kdf: { name: 'scrypt', ...KDF },
  salt: salt.toString('base64'), iv: iv.toString('base64'), tag: ci.getAuthTag().toString('base64'), ciphertext: ct.toString('base64') }));
"#;
        let Ok(out) = std::process::Command::new("node").args(["-e", node]).output() else {
            eprintln!("node isn't installed; skipping");
            return;
        };
        let text = String::from_utf8(out.stdout).unwrap();
        assert!(decrypt(&text, "nope-nope").unwrap_err().contains("Wrong password"));
        let b = decrypt(&text, "termy-pass").unwrap();
        assert_eq!(b.servers.len(), 4);
        let web = &b.servers[0];
        assert_eq!((web.label.as_str(), web.host.as_str(), web.port, web.user.as_str()), ("Web", "10.0.0.5", 2222, "deploy"));
        assert!(web.auth == Auth::Key && web.key_saved);
        assert_eq!(web.os.as_ref().unwrap().id_like, "debian");
        assert_eq!(b.secrets["h1"].key.as_deref(), Some("-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n"));
        let db = &b.servers[1];
        assert_eq!((db.label.as_str(), db.port, db.auth), ("db.example.com", 22, Auth::Password));
        assert_eq!(b.secrets["h2"].secret.as_deref(), Some("pw!"));
        assert_eq!(b.secrets["h3"], Secrets { secret: Some("pp".into()), key: Some("KEY-INLINE\n".into()), ..Default::default() });
        assert_eq!(b.servers[3].auth, Auth::Agent);
        assert!(!b.secrets.contains_key("h4") && b.projects.is_empty());
        // Into Bauxite: four new servers on the Servers page, their secrets for the Keychain.
        let mut here = Store::default();
        let (got, secrets) = apply(&mut here, b, &[], &BTreeMap::new(), |_| None);
        assert_eq!((got.added, got.linked, got.waiting), (4, 0, 0));
        assert!(secrets.contains(&("h1.key".to_string(), "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n".to_string())));
        assert!(secrets.contains(&("h2".to_string(), "pw!".to_string())));
    }

    #[test]
    fn imports_into_a_new_mac() {
        let b = bundle(&store(), |_| None);
        let mut here = Store::default();
        let find = |n: &str| (n == "shop").then(|| "/Users/new/code/shop".to_string());
        let p = plan(&here, &b, find);
        assert_eq!(p.servers.len(), 2);
        assert!(p.servers.iter().all(|s| s.existing.is_none()));
        assert_eq!(p.projects.iter().map(|x| (x.name.as_str(), x.path.is_some())).collect::<Vec<_>>(), [("blog", false), ("shop", true)]);

        let (got, _) = apply(&mut here, b.clone(), &[], &BTreeMap::new(), find);
        assert_eq!(got, Imported { added: 2, linked: 1, waiting: 1, ..Default::default() });
        assert_eq!(here.list("/Users/new/code/shop")[0].remote_path, "/var/www/shop");
        // Cloning blog later: its server shows up.
        assert!(here.adopt("/Users/new/code/blog"));
        assert_eq!(here.list("/Users/new/code/blog")[0].remote_path, "/var/www/blog");

        // Importing again changes nothing, and keeps what's here.
        let (again, secrets) = apply(&mut here, b, &[], &BTreeMap::new(), find);
        assert_eq!((again.kept, again.added, again.linked), (2, 0, 0));
        assert!(secrets.is_empty());
        assert_eq!(here.servers.len(), 2);
    }

    #[test]
    fn replaces_only_when_asked() {
        let mut b = bundle(&store(), |_| None);
        b.servers[0].label = "Production (new)".into();
        let prod = b.servers[0].id.clone();
        b.secrets.insert(prod.clone(), Secrets { secret: Some("pw".into()), ..Default::default() });
        let mut here = store();
        let mine = here.servers[0].id.clone();
        here.servers[0].id = "local-id".into();
        for ls in here.projects.values_mut() {
            ls.iter_mut().filter(|l| l.server_id == mine).for_each(|l| l.server_id = "local-id".into());
        }
        let mut map = BTreeMap::new();
        map.insert("shop".to_string(), "/Users/me/www/shop".to_string());
        let (got, secrets) = apply(&mut here.clone(), b.clone(), &[], &map, |_| None);
        assert_eq!(got.kept, 2);
        assert!(secrets.is_empty());
        let (got, secrets) = apply(&mut here, b, &[prod], &map, |_| None);
        assert_eq!((got.replaced, got.kept), (1, 1));
        assert_eq!(here.servers[0].id, "local-id");
        assert_eq!(here.servers[0].label, "Production (new)");
        assert_eq!(secrets, [("local-id".to_string(), "pw".to_string())]);
    }
}
