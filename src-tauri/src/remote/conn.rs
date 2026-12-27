//! SSH connections to remote servers (russh), one per server, shared by its
//! terminals, file browser, deploys and log tails as separate channels.

use super::config::{self, Auth, RemoteServer};
use russh::client::{self, Handle};
use russh::keys::agent::client::AgentClient;
use russh::keys::agent::AgentIdentity;
use russh::keys::known_hosts::{check_known_hosts, check_known_hosts_path, learn_known_hosts, learn_known_hosts_path};
use russh::keys::{Algorithm, HashAlg, PrivateKeyWithHashAlg, PublicKey, PublicKeyOrCertificate};
use russh_sftp::client::SftpSession;
use std::collections::HashMap;
use std::sync::atomic::AtomicU32;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::watch;

/// The UI looks for this prefix to ask whether to trust a new host key:
/// `HOSTKEY_UNKNOWN|<SHA256 fingerprint>|<algorithm>`.
pub const UNKNOWN_HOST: &str = "HOSTKEY_UNKNOWN";

#[derive(Default)]
enum KeyCheck {
    #[default]
    Unchecked,
    Known,
    Unknown(PublicKey),
    Changed(usize),
    Failed(String),
}

pub struct Client {
    host: String,
    port: u16,
    known_hosts: Option<std::path::PathBuf>,
    check: Arc<Mutex<KeyCheck>>,
}

impl client::Handler for Client {
    type Error = russh::Error;

    async fn check_server_key(&mut self, key: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        let key = match key {
            PublicKeyOrCertificate::PublicKey { key, .. } => key.clone(),
            PublicKeyOrCertificate::Certificate(c) => PublicKey::new(c.public_key().clone(), ""),
        };
        let checked = match &self.known_hosts {
            Some(path) => check_known_hosts_path(&self.host, self.port, &key, path),
            None => check_known_hosts(&self.host, self.port, &key),
        };
        let result = match checked {
            Ok(true) => KeyCheck::Known,
            Ok(false) => KeyCheck::Unknown(key),
            Err(russh::keys::Error::KeyChanged { line }) => KeyCheck::Changed(line),
            Err(e) => KeyCheck::Failed(e.to_string()),
        };
        let ok = matches!(result, KeyCheck::Known);
        *self.check.lock().unwrap() = result;
        Ok(ok)
    }
}

pub struct Conn {
    pub handle: Handle<Client>,
    sig: String,
    sftp: tokio::sync::Mutex<Option<Arc<SftpSession>>>,
}

impl Conn {
    /// The connection's SFTP session, opened on first use.
    pub async fn sftp(&self) -> Result<Arc<SftpSession>, String> {
        let mut slot = self.sftp.lock().await;
        if let Some(s) = slot.as_ref() {
            return Ok(Arc::clone(s));
        }
        let ch = self.handle.channel_open_session().await.map_err(|e| format!("Can't open SFTP: {e}"))?;
        ch.request_subsystem(true, "sftp")
            .await
            .map_err(|e| format!("The server doesn't offer SFTP: {e}"))?;
        let s = Arc::new(SftpSession::new(ch.into_stream()).await.map_err(|e| format!("Can't start SFTP: {e}"))?);
        s.set_timeout(30);
        *slot = Some(Arc::clone(&s));
        Ok(s)
    }

    /// Forgets a broken SFTP session so the next call opens a fresh one.
    pub async fn drop_sftp(&self) {
        *self.sftp.lock().await = None;
    }
}

/// Every remote connection, terminal and running job.
#[derive(Default)]
pub struct Remotes {
    pub(super) conns: tokio::sync::Mutex<HashMap<String, Arc<Conn>>>,
    /// Host keys seen but not yet trusted, by `host:port`.
    pub(super) pending_keys: Mutex<HashMap<String, PublicKey>>,
    pub(super) next: AtomicU32,
    pub(super) shells: Mutex<HashMap<u32, super::shell::ShellHandle>>,
    /// Deploys, log tails and transfers that can be stopped, by job key.
    pub(super) jobs: Mutex<HashMap<String, watch::Sender<bool>>>,
    /// Databases open in the Database tab.
    pub(super) db: super::db::session::Databases,
    /// Another known_hosts file than `~/.ssh/known_hosts` (tests).
    pub known_hosts: Option<std::path::PathBuf>,
}

fn host_key(s: &RemoteServer) -> String {
    format!("{}:{}", s.host, s.port)
}

impl Remotes {
    /// The server's connection, opening (or reopening) it as needed.
    pub async fn get(&self, s: &RemoteServer) -> Result<Arc<Conn>, String> {
        let mut map = self.conns.lock().await;
        if let Some(c) = map.get(&s.id) {
            if !c.handle.is_closed() && c.sig == s.signature() {
                return Ok(Arc::clone(c));
            }
        }
        map.remove(&s.id);
        let c = Arc::new(self.connect(s).await?);
        map.insert(s.id.clone(), Arc::clone(&c));
        Ok(c)
    }

    /// Drops the connection, e.g. after the server's settings changed.
    pub async fn forget(&self, id: &str) {
        self.db_close(id);
        if let Some(c) = self.conns.lock().await.remove(id) {
            let _ = c.handle.disconnect(russh::Disconnect::ByApplication, "", "en").await;
        }
    }

    /// A connection of its own, not shared (or closed) with the server's terminals.
    pub(super) async fn connect(&self, s: &RemoteServer) -> Result<Conn, String> {
        let config = Arc::new(client::Config {
            keepalive_interval: Some(Duration::from_secs(20)),
            keepalive_max: 3,
            inactivity_timeout: None,
            nodelay: true,
            ..Default::default()
        });
        let check = Arc::new(Mutex::new(KeyCheck::Unchecked));
        let handler = Client { host: s.host.clone(), port: s.port, known_hosts: self.known_hosts.clone(), check: Arc::clone(&check) };
        let addr = (s.host.clone(), s.port);
        let connected = tokio::time::timeout(Duration::from_secs(15), client::connect(config, addr, handler)).await;
        let mut handle = match connected {
            Err(_) => return Err(format!("Timed out connecting to {}", s.address())),
            Ok(Ok(h)) => h,
            Ok(Err(e)) => {
                return Err(match std::mem::take(&mut *check.lock().unwrap()) {
                    KeyCheck::Unknown(key) => {
                        let fp = key.fingerprint(HashAlg::Sha256).to_string();
                        let alg = key.algorithm().to_string();
                        self.pending_keys.lock().unwrap().insert(host_key(s), key);
                        format!("{UNKNOWN_HOST}|{fp}|{alg}")
                    }
                    KeyCheck::Changed(line) => format!(
                        "WARNING: the host key of {} has changed since you last connected (~/.ssh/known_hosts line {line}). \
                         Someone could be intercepting the connection, or the server was reinstalled. \
                         If you trust the change, remove that line and connect again.",
                        s.host
                    ),
                    KeyCheck::Failed(why) => format!("Couldn't check the host key: {why}"),
                    _ => format!("Can't connect to {}: {e}", s.address()),
                });
            }
        };
        let secret = config::get_secret(&s.id);
        tokio::time::timeout(Duration::from_secs(30), authenticate(&mut handle, s, secret))
            .await
            .map_err(|_| "Timed out logging in".to_string())??;
        Ok(Conn { handle, sig: s.signature(), sftp: Default::default() })
    }

    /// Saves the server's host key to `~/.ssh/known_hosts` once the user confirmed its fingerprint.
    pub fn trust(&self, s: &RemoteServer, fingerprint: &str) -> Result<(), String> {
        let key = self
            .pending_keys
            .lock()
            .unwrap()
            .remove(&host_key(s))
            .ok_or("Connect again to see the server's key")?;
        if key.fingerprint(HashAlg::Sha256).to_string() != fingerprint {
            return Err("The server's key changed while you were looking at it. Connect again.".into());
        }
        match &self.known_hosts {
            Some(path) => learn_known_hosts_path(&s.host, s.port, &key, path),
            None => learn_known_hosts(&s.host, s.port, &key),
        }
        .map_err(|e| format!("Couldn't save to ~/.ssh/known_hosts: {e}"))
    }

    /// Registers a stoppable job; fails if one with that key is already running.
    pub(super) fn start_job(&self, key: &str) -> Result<watch::Receiver<bool>, String> {
        let mut jobs = self.jobs.lock().unwrap();
        if jobs.get(key).is_some_and(|tx| !tx.is_closed() && !*tx.borrow()) {
            return Err("Already running".into());
        }
        let (tx, rx) = watch::channel(false);
        jobs.insert(key.to_string(), tx);
        Ok(rx)
    }

    pub(super) fn end_job(&self, key: &str) {
        self.jobs.lock().unwrap().remove(key);
    }

    /// How many running jobs have a key that starts with `prefix`.
    pub fn count_jobs(&self, prefix: &str) -> usize {
        self.jobs.lock().unwrap().iter().filter(|(k, tx)| k.starts_with(prefix) && !tx.is_closed()).count()
    }

    /// Stops every job whose key starts with `prefix`.
    pub fn stop_jobs(&self, prefix: &str) {
        for (k, tx) in self.jobs.lock().unwrap().iter() {
            if k.starts_with(prefix) {
                let _ = tx.send(true);
            }
        }
    }

    pub fn stop_job(&self, key: &str) {
        if let Some(tx) = self.jobs.lock().unwrap().get(key) {
            let _ = tx.send(true);
        }
    }
}

fn is_rsa(key: &PublicKey) -> bool {
    matches!(key.algorithm(), Algorithm::Rsa { .. })
}

async fn authenticate(h: &mut Handle<Client>, s: &RemoteServer, secret: Option<String>) -> Result<(), String> {
    let rsa_hash = h.best_supported_rsa_hash().await.ok().flatten().flatten();
    match s.auth {
        Auth::Password => {
            let pw = secret.ok_or("No password saved for this server. Edit it and enter the password.")?;
            if h.authenticate_password(&s.user, &pw).await.map_err(|e| e.to_string())?.success() {
                return Ok(());
            }
            if keyboard_interactive(h, &s.user, &pw).await {
                return Ok(());
            }
            Err(format!("{} rejected the password", s.address()))
        }
        Auth::Key if s.key_saved => {
            let text = config::get_secret(&config::key_account(&s.id))
                .ok_or("The pasted key isn't in the Keychain anymore. Edit the server and paste it again.")?;
            let key = match russh::keys::decode_secret_key(&text, secret.as_deref()) {
                Ok(k) => k,
                Err(russh::keys::Error::KeyIsEncrypted) => {
                    return Err("The pasted key needs its passphrase. Edit the server and enter it.".into());
                }
                Err(e) => return Err(format!("Can't read the pasted key: {e}")),
            };
            if try_key(h, &s.user, key, rsa_hash).await? {
                return Ok(());
            }
            Err(format!("{} didn't accept the pasted key. Check that its public key is in ~/.ssh/authorized_keys on the server.", s.address()))
        }
        Auth::Key => {
            let path = config::expand_home(s.key_path.as_deref().unwrap_or_default());
            if try_key_file(h, &s.user, &path, secret.as_deref(), rsa_hash).await? {
                return Ok(());
            }
            Err(format!("{} didn't accept the key {}", s.address(), path.display()))
        }
        Auth::Agent => {
            if let Ok(mut agent) = AgentClient::connect_env().await {
                for id in agent.request_identities().await.unwrap_or_default() {
                    let AgentIdentity::PublicKey { key, .. } = id else { continue };
                    let hash = if is_rsa(&key) { rsa_hash } else { None };
                    if let Ok(r) = h.authenticate_publickey_with(&s.user, key, hash, &mut agent).await {
                        if r.success() {
                            return Ok(());
                        }
                    }
                }
            }
            let home = std::env::var("HOME").unwrap_or_default();
            for name in ["id_ed25519", "id_ecdsa", "id_rsa"] {
                let path = std::path::Path::new(&home).join(".ssh").join(name);
                if path.is_file() && try_key_file(h, &s.user, &path, secret.as_deref(), rsa_hash).await.unwrap_or(false) {
                    return Ok(());
                }
            }
            Err(format!(
                "{} didn't accept any of your SSH keys (ssh-agent or ~/.ssh). Add your key with ssh-add, or choose a key file or password.",
                s.address()
            ))
        }
    }
}

async fn try_key_file(
    h: &mut Handle<Client>,
    user: &str,
    path: &std::path::Path,
    passphrase: Option<&str>,
    rsa_hash: Option<HashAlg>,
) -> Result<bool, String> {
    let raw = path.to_string_lossy();
    if raw.starts_with("ssh-") || raw.starts_with("ecdsa-") || raw.contains("-----BEGIN") {
        return Err("The Private key field has a key's text saved as a path. Edit the server and paste the private key again.".into());
    }
    let key = match russh::keys::load_secret_key(path, passphrase) {
        Ok(k) => k,
        Err(russh::keys::Error::KeyIsEncrypted) => {
            return Err(format!("{} needs its passphrase. Edit the server and enter it.", path.display()));
        }
        Err(e) => return Err(format!("Can't read {}: {e}", path.display())),
    };
    try_key(h, user, key, rsa_hash).await
}

async fn try_key(
    h: &mut Handle<Client>,
    user: &str,
    key: russh::keys::PrivateKey,
    rsa_hash: Option<HashAlg>,
) -> Result<bool, String> {
    let hash = if is_rsa(key.public_key()) { rsa_hash } else { None };
    let r = h
        .authenticate_publickey(user, PrivateKeyWithHashAlg::new(Arc::new(key), hash))
        .await
        .map_err(|e| e.to_string())?;
    Ok(r.success())
}

/// Servers that only allow `keyboard-interactive`: answer every prompt with the password.
async fn keyboard_interactive(h: &mut Handle<Client>, user: &str, pw: &str) -> bool {
    use russh::client::KeyboardInteractiveAuthResponse as R;
    let Ok(mut r) = h.authenticate_keyboard_interactive_start(user, None::<String>).await else { return false };
    for _ in 0..3 {
        match r {
            R::Success => return true,
            R::Failure { .. } => return false,
            R::InfoRequest { ref prompts, .. } => {
                let answers = prompts.iter().map(|_| pw.to_string()).collect();
                match h.authenticate_keyboard_interactive_respond(answers).await {
                    Ok(next) => r = next,
                    Err(_) => return false,
                }
            }
        }
    }
    false
}
