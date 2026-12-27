//! An open database: who is logged in, and its two connections (browsing, and SQL the user
//! typed), opened as they're needed.

use super::super::config::{self, RemoteServer};
use super::super::conn::{Conn as Ssh, Remotes};
use super::super::recipes::root::{self, Root};
use super::login::{self, Creds, Custom};
use super::query::{self, strings};
use super::tunnel::{connect, Fail, Target, Via};
use mysql_async::prelude::*;
use mysql_async::{Conn, OptsBuilder};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// The UI shows the login form for errors that start with this: `DB_LOGIN|<why>`.
pub const LOGIN: &str = "DB_LOGIN";

/// Open databases, by [`RemoteServer::job`].
#[derive(Default)]
pub struct Databases(Mutex<HashMap<String, Arc<Session>>>);

pub struct Session {
    pub creds: Creds,
    pub via: Via,
    pub target: Target,
    kind: &'static str,
    version: String,
    pub maria: bool,
    /// Changes are allowed.
    writes: AtomicBool,
    browse: tokio::sync::Mutex<Option<Conn>>,
    pub(super) sql: tokio::sync::Mutex<Option<Conn>>,
    /// Changes made in the cells.
    pub(super) edit: tokio::sync::Mutex<Option<Conn>>,
    /// The database's id for the connection running the user's SQL (0: nothing runs).
    pub(super) running: AtomicU32,
    pub(super) stopped: AtomicBool,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Login {
    /// Details typed earlier for this project, or else its `.env`.
    Auto,
    Env,
    Root { password: Option<String> },
    Custom(Custom),
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    pub user: String,
    /// `env`, `root` or `custom`.
    pub kind: &'static str,
    /// The project's own database, when the login names one.
    pub database: Option<String>,
    pub databases: Vec<String>,
    pub version: String,
    pub writes: bool,
}

/// Production-looking servers start read-only (as `risky` in the UI).
fn risky(s: &RemoteServer) -> bool {
    let l = s.label.to_lowercase();
    s.color == "red" || l.contains("prod") || l.contains("live")
}

fn opts(c: &Creds) -> OptsBuilder {
    OptsBuilder::default().user(Some(&c.user)).pass(Some(&c.pass).filter(|p| !p.is_empty())).db_name(c.db.as_ref()).max_allowed_packet(Some(64 << 20))
}

/// Tries each place, through SSH forwarding and then through a pipe on the server.
async fn first(ssh: &Arc<Ssh>, c: &Creds) -> Result<(Conn, Via, Target), Fail> {
    let mut last = Fail::Reach("Nothing to connect to".into());
    for t in &c.targets {
        for via in [Via::Forward, Via::Pipe(None)] {
            match connect(ssh, &via, t, opts(c)).await {
                Ok(conn) => return Ok((conn, via, t.clone())),
                Err(e @ Fail::Refused(_)) => return Err(e),
                Err(e) => last = e,
            }
        }
    }
    Err(last)
}

impl Session {
    pub fn writes(&self) -> bool {
        self.writes.load(Ordering::SeqCst)
    }

    /// Commands about this database run as root on the server, when that's how it's reached.
    pub fn root(&self) -> Option<&Root> {
        match &self.via {
            Via::Pipe(r) => r.as_ref(),
            Via::Forward => None,
        }
    }

    pub async fn dial(&self, ssh: &Arc<Ssh>) -> Result<Conn, String> {
        connect(ssh, &self.via, &self.target, opts(&self.creds)).await.map_err(Fail::text)
    }

    /// Runs `f` on the browsing connection: always read-only, with a time limit.
    pub async fn read<T>(&self, ssh: &Arc<Ssh>, f: impl AsyncFnOnce(&mut Conn) -> Result<T, mysql_async::Error>) -> Result<T, String> {
        let mut slot = self.browse.lock().await;
        let mut c = match slot.take().filter(|c| !c.is_disconnected()) {
            Some(mut c) => match tokio::time::timeout(Duration::from_secs(5), c.ping()).await {
                Ok(Ok(())) => c,
                _ => self.reader(ssh).await?,
            },
            None => self.reader(ssh).await?,
        };
        // a connection that failed or ran out of time isn't put back
        match tokio::time::timeout(Duration::from_secs(35), f(&mut c)).await {
            Err(_) => Err("That took longer than 30 seconds, so it was stopped".into()),
            Ok(Ok(v)) => {
                *slot = Some(c);
                Ok(v)
            }
            Ok(Err(e)) => {
                if let mysql_async::Error::Server(s) = &e {
                    *slot = Some(c);
                    if matches!(s.code, 1969 | 3024) {
                        return Err("That took longer than 30 seconds, so it was stopped".into());
                    }
                }
                Err(super::text(&e))
            }
        }
    }

    async fn reader(&self, ssh: &Arc<Ssh>) -> Result<Conn, String> {
        let mut c = self.dial(ssh).await?;
        let limit = if self.maria { "SET SESSION max_statement_time = 30" } else { "SET SESSION max_execution_time = 30000" };
        c.query_drop("SET SESSION TRANSACTION READ ONLY").await.map_err(|e| super::text(&e))?;
        // older servers don't have it; the client's own limit still holds
        let _ = c.query_drop(limit).await;
        Ok(c)
    }

    async fn info(&self, ssh: &Arc<Ssh>) -> Result<Info, String> {
        let rows = self.read(ssh, async |c| strings(c, "SHOW DATABASES", ()).await).await?;
        let own = self.creds.db.clone();
        Ok(Info {
            user: self.creds.user.clone(),
            kind: self.kind,
            databases: rows.into_iter().filter_map(|mut r| r.pop()?).filter(|d| !matches!(d.as_str(), "information_schema" | "performance_schema")).collect(),
            database: own,
            version: self.version.clone(),
            writes: self.writes(),
        })
    }
}

impl Remotes {
    fn db_get(&self, s: &RemoteServer) -> Option<Arc<Session>> {
        self.db.0.lock().unwrap().get(&s.job()).cloned()
    }

    /// The open database and its server's connection.
    pub(super) async fn db(&self, s: &RemoteServer) -> Result<(Arc<Session>, Arc<Ssh>), String> {
        let session = self.db_get(s).ok_or_else(|| format!("{LOGIN}|"))?;
        Ok((session, self.get(s).await?))
    }

    /// Closes a server's databases, in every project.
    pub fn db_close(&self, server_id: &str) {
        let prefix = format!("{server_id}|");
        self.db.0.lock().unwrap().retain(|k, _| !k.starts_with(&prefix));
    }

    /// Logs in; a session that's already open is reused for `Auto`.
    pub async fn db_open(&self, s: &RemoteServer, login: Login) -> Result<Info, String> {
        let ssh = self.get(s).await?;
        if let (Login::Auto, Some(open)) = (&login, self.db_get(s)) {
            return open.info(&ssh).await;
        }
        let ask = |e: String| format!("{LOGIN}|{e}");
        let socket = login::find_socket(&ssh).await;
        let saved = if matches!(login, Login::Auto) { login::saved_custom(s) } else { None };
        let mut keep = None;
        let (kind, creds, (conn, via, target)) = match login {
            Login::Root { password } => {
                let account = login::root_account(&s.id);
                let typed = password.filter(|p| !p.is_empty());
                let pass = typed.clone().or_else(|| config::get_secret(&account)).unwrap_or_default();
                let creds = login::from_root(pass, socket);
                let found = match first(&ssh, &creds).await {
                    Ok(f) => {
                        keep = typed.map(|p| (account, p));
                        f
                    }
                    // a root that logs in by being root, not with a password
                    Err(e) => as_system_root(&ssh, s, &creds).await.ok_or_else(|| ask(e.text()))?,
                };
                ("root", creds, found)
            }
            Login::Custom(c) => {
                let creds = login::from_custom(&c, socket).map_err(ask)?;
                let found = first(&ssh, &creds).await.map_err(|e| ask(e.text()))?;
                keep = Some((login::custom_account(s), serde_json::to_string(&c).map_err(|e| e.to_string())?));
                ("custom", creds, found)
            }
            Login::Auto if saved.is_some() => {
                let creds = login::from_custom(&saved.unwrap(), socket).map_err(ask)?;
                let found = first(&ssh, &creds).await.map_err(|e| ask(e.text()))?;
                ("custom", creds, found)
            }
            Login::Auto | Login::Env => {
                if s.project.is_empty() || s.remote_path == "~" {
                    return Err(ask(String::new()));
                }
                let env = login::parse(&login::read_env(&ssh, s).await.map_err(ask)?);
                let creds = login::from_env(&env, socket).map_err(ask)?;
                let found = first(&ssh, &creds).await.map_err(|e| ask(format!("The login in .env didn't work: {}", e.text())))?;
                let _ = config::delete_secret_if_saved(&login::custom_account(s));
                ("env", creds, found)
            }
        };
        let mut conn = conn;
        let version = strings(&mut conn, "SELECT VERSION()", ()).await.map_err(|e| super::text(&e))?;
        let version = version.into_iter().flatten().flatten().next().unwrap_or_default();
        drop(conn);
        if let Some((account, secret)) = keep {
            config::set_secret(&account, &secret)?;
        }
        let session = Arc::new(Session {
            maria: version.contains("MariaDB"),
            creds,
            via,
            target,
            kind,
            version,
            writes: AtomicBool::new(!risky(s)),
            browse: Default::default(),
            sql: Default::default(),
            edit: Default::default(),
            running: Default::default(),
            stopped: Default::default(),
        });
        let info = session.info(&ssh).await?;
        self.db.0.lock().unwrap().insert(s.job(), session);
        Ok(info)
    }

    /// Turns changes on or off. The SQL connection is dropped, so nothing it left open
    /// (a transaction) carries over.
    pub async fn db_set_writes(&self, s: &RemoteServer, on: bool) -> Result<(), String> {
        let session = self.db_get(s).ok_or_else(|| format!("{LOGIN}|"))?;
        let mut sql = session.sql.try_lock().map_err(|_| "Stop the running query first")?;
        // waits for a value being saved
        let mut edit = session.edit.lock().await;
        session.writes.store(on, Ordering::SeqCst);
        edit.take();
        if let Some(c) = sql.take() {
            let _ = tokio::time::timeout(Duration::from_secs(3), c.disconnect()).await;
        }
        Ok(())
    }

    /// Stops the user's running SQL.
    pub async fn db_stop(&self, s: &RemoteServer) -> Result<(), String> {
        let (session, ssh) = self.db(s).await?;
        let id = session.running.load(Ordering::SeqCst);
        if id != 0 {
            session.stopped.store(true, Ordering::SeqCst);
            query::kill(&session, &ssh, id).await?;
        }
        Ok(())
    }
}

async fn as_system_root(ssh: &Arc<Ssh>, s: &RemoteServer, c: &Creds) -> Option<(Conn, Via, Target)> {
    let target = c.targets.iter().find(|t| matches!(t, Target::Socket(_)))?;
    let via = Via::Pipe(Some(root::find(ssh, s, None).await.ok()?));
    Some((connect(ssh, &via, target, opts(c)).await.ok()?, via, target.clone()))
}
