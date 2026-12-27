//! Exporting a database to a `.sql.gz` on this Mac, and importing a dump into one. Both run
//! the server's own `mysqldump` and `mysql`; nothing is installed there.

use super::super::config::RemoteServer;
use super::super::conn::{Conn as Ssh, Remotes};
use super::super::recipes::root::{exec, exec_root};
use super::super::sftp::{free_local, Throttle};
use super::session::Session;
use super::tunnel::Target;
use russh::ChannelMsg;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::watch;

const IMPORT_LIB: &str = include_str!("../../../recipes/lib/db-import.sh");

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub server_id: String,
    pub project: String,
    /// `export` or `import`.
    pub kind: &'static str,
    /// `exporting`, `backup`, `uploading`, `importing`.
    pub phase: &'static str,
    pub transferred: u64,
    /// 0 when it isn't known.
    pub total: u64,
    /// The file written on this Mac: the export, or the backup made before an import.
    pub file: Option<String>,
    pub done: bool,
    pub stopped: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Import {
    pub database: String,
    pub file: PathBuf,
    /// Drop what's in the database first.
    pub replace: bool,
    /// Where to save a copy of the database before replacing it.
    pub backup_dir: Option<PathBuf>,
}

enum Fail {
    Stopped,
    Error(String),
}

impl From<String> for Fail {
    fn from(e: String) -> Self {
        Fail::Error(e)
    }
}

type Done<T> = Result<T, Fail>;

fn job_key(s: &RemoteServer) -> String {
    format!("db:{}", s.job())
}

/// Always in quotes (`shq` leaves `~/` out of them).
fn q(v: &str) -> String {
    format!("'{}'", v.replace('\'', r"'\''"))
}

/// Bash read on stdin, whole before any of it runs. The password is in it, never on a command line.
fn script(session: &Session, body: &str) -> String {
    let c = &session.creds;
    let at = match &session.target {
        Target::Socket(p) => format!("--socket={}", q(p)),
        Target::Tcp(h, p) => format!("--protocol=TCP -h {} -P {p}", q(h)),
    };
    let pass = if c.pass.is_empty() { String::new() } else { format!("export MYSQL_PWD={}\n", q(&c.pass)) };
    format!(
        "{{\nset -eo pipefail\n{pass}CONN=({at} -u {})\nfail() {{ echo \"$*\" >&2; exit 1; }}\n\
         pick() {{ for c in \"$@\"; do command -v \"$c\" >/dev/null && {{ echo \"$c\"; return; }}; done; fail \"The server has no $1\"; }}\n{body}\nexit\n}}\n",
        q(&c.user)
    )
}

fn export_script(session: &Session, database: &str, tables: &[String]) -> String {
    let names: Vec<_> = std::iter::once(database).chain(tables.iter().map(String::as_str)).map(q).collect();
    let (first, second) = if session.maria { ("mariadb-dump", "mysqldump") } else { ("mysqldump", "mariadb-dump") };
    script(
        session,
        &format!(
            "D=$(pick {first} {second})\nMORE=()\n\
             if \"$D\" --help 2>/dev/null | grep -q set-gtid-purged; then MORE+=(--set-gtid-purged=OFF); fi\n\
             \"$D\" \"${{CONN[@]}}\" --single-transaction --quick --routines --triggers --hex-blob --no-tablespaces \
             --default-character-set=utf8mb4 \"${{MORE[@]}}\" -- {} </dev/null | gzip -c",
            names.join(" ")
        ),
    )
}

/// Reads the dump (instead of the shared script's `read_raw`) while telling, on the script's
/// own stdout, how far into the file it is. A zip comes in through a pipe and tells nothing.
const READ_RAW: &str = r#"
read_raw() {
  [ $# -gt 0 ] || { cat; return; }
  local tell r=0
  exec 8<"$1"
  ( while sleep 0.5; do
      while read -r k v; do if [ "$k" = pos: ]; then echo "$v"; fi; done < /proc/self/fdinfo/8 || exit 0
    done ) >&3 2>/dev/null &
  tell=$!
  cat <&8 3>&- || r=$?
  kill $tell 2>/dev/null || true
  [ $r != 0 ] || stat -Lc %s "$1" >&3
  return $r
}"#;

fn import_script(session: &Session, dir: &str, i: &Import) -> String {
    let name = i.file.file_name().unwrap_or_default().to_string_lossy();
    script(
        session,
        &format!(
            "exec </dev/null\ncut -d' ' -f5 /proc/$$/stat > {dir}/pgid\nDUMP={dir}/dump\nDUMP_NAME={}\nDB={}\nM=$(pick mysql mariadb)\n\
             root_mysql() {{ \"$M\" \"${{CONN[@]}}\" \"$@\"; }}\n\
             db_client() {{ root_mysql --binary-mode --default-character-set=utf8mb4 --max-allowed-packet=1G \"$DB\"; }}\n\
             apt-get() {{ return 1; }}\n{IMPORT_LIB}\n\
             need_tool() {{ command -v \"$1\" >/dev/null || fail \"The server needs $2 to read this file. Install it, or use a .sql or .sql.gz dump.\"; }}\n\
             {READ_RAW}\nexec 3>&1 1>&2\nprepare_dump\nprepare_db_for_import {}\nrun_import",
            q(&name),
            q(&i.database),
            if i.replace { "replace" } else { "''" },
        ),
    )
}

/// Who takes a script's stdout.
enum Sink<'a> {
    /// A file, and who hears how much there was so far.
    File(&'a mut tokio::fs::File, &'a mut (dyn FnMut(u64) + Send)),
    /// Numbers, one per line.
    Numbers(&'a mut (dyn FnMut(u64) + Send)),
}

/// Runs a script, as root when that's how the database is reached.
async fn run(ssh: &Ssh, session: &Session, script: &str, stop: &mut watch::Receiver<bool>, mut sink: Sink<'_>) -> Done<()> {
    let mut n = 0u64;
    let mut line = String::new();
    let e = |e: russh::Error| Fail::Error(e.to_string());
    let ch = ssh.handle.channel_open_session().await.map_err(e)?;
    let (cmd, before) = match session.root() {
        Some(r) => (r.wrap("bash -s"), r.stdin()),
        None => ("bash -s".into(), String::new()),
    };
    ch.exec(true, cmd).await.map_err(e)?;
    let (mut read, write) = ch.split();
    write.data_bytes(format!("{before}{script}").into_bytes()).await.map_err(e)?;
    let _ = write.eof().await;
    let (mut err, mut code) = (vec![], None);
    loop {
        let msg = tokio::select! {
            m = read.wait() => m,
            _ = stopped(stop) => {
                let _ = write.close().await;
                return Err(Fail::Stopped);
            }
        };
        match msg {
            Some(ChannelMsg::Data { data }) => {
                match &mut sink {
                    Sink::File(file, on_bytes) => {
                        file.write_all(&data).await.map_err(|e| format!("Can't write the file: {e}"))?;
                        n += data.len() as u64;
                        on_bytes(n);
                    }
                    Sink::Numbers(on_number) => {
                        line.push_str(&String::from_utf8_lossy(&data));
                        while let Some(end) = line.find('\n') {
                            if let Ok(v) = line[..end].trim().parse() {
                                on_number(v);
                            }
                            line.drain(..=end);
                        }
                    }
                }
            }
            Some(ChannelMsg::ExtendedData { data, .. }) => {
                err.extend_from_slice(&data);
                // only the end says what went wrong
                let extra = err.len().saturating_sub(16 * 1024);
                err.drain(..extra);
            }
            Some(ChannelMsg::ExitStatus { exit_status }) => code = Some(exit_status),
            Some(ChannelMsg::Close) | None => break,
            _ => {}
        }
    }
    let err = String::from_utf8_lossy(&err).trim().to_string();
    match code {
        Some(0) => Ok(()),
        Some(_) => Err(Fail::Error(last_lines(&err))),
        None => Err(Fail::Error("The connection to the server was lost".into())),
    }
}

/// Waits until the job is asked to stop.
async fn stopped(stop: &mut watch::Receiver<bool>) {
    if stop.wait_for(|s| *s).await.is_err() {
        // nobody can ask anymore
        std::future::pending::<()>().await;
    }
}

/// The error, without the progress before it.
fn last_lines(err: &str) -> String {
    let lines: Vec<&str> = err.lines().map(|l| l.rsplit('\r').next().unwrap_or(l).trim()).filter(|l| !l.is_empty() && !l.contains("Using a password")).collect();
    let from = lines.iter().position(|l| l.starts_with("ERROR ") || l.contains("Got error") || l.contains("Error:")).unwrap_or(lines.len().saturating_sub(3));
    let text = lines[from..].join("\n");
    if text.is_empty() { "It failed on the server without saying why".into() } else { text }
}

/// Dumps into `to`, by way of a `.part` file beside it.
async fn export_to(
    ssh: &Ssh,
    session: &Session,
    database: &str,
    tables: &[String],
    to: &Path,
    stop: &mut watch::Receiver<bool>,
    on_bytes: &mut (dyn FnMut(u64) + Send),
) -> Done<()> {
    let mut part = to.as_os_str().to_owned();
    part.push(".part");
    let part = PathBuf::from(part);
    let bad = |e: std::io::Error| format!("Can't write {}: {e}", to.display());
    // customers' data: only for this user
    let mut file = tokio::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&part).await.map_err(bad)?;
    let r = async {
        run(ssh, session, &export_script(session, database, tables), stop, Sink::File(&mut file, on_bytes)).await?;
        file.flush().await.map_err(bad)?;
        file.sync_all().await.map_err(bad)?;
        tokio::fs::rename(&part, to).await.map_err(bad)?;
        Ok(())
    }
    .await;
    if r.is_err() {
        let _ = tokio::fs::remove_file(&part).await;
    }
    r
}

struct Job<E: Fn(Progress) + Send + Sync> {
    ssh: Arc<Ssh>,
    session: Arc<Session>,
    stop: watch::Receiver<bool>,
    p: Progress,
    emit: E,
    tick: Throttle,
}

impl<E: Fn(Progress) + Send + Sync> Job<E> {
    fn phase(&mut self, phase: &'static str, total: u64) {
        (self.p.phase, self.p.transferred, self.p.total) = (phase, 0, total);
        (self.emit)(self.p.clone());
    }

    async fn export(&mut self, database: &str, tables: &[String], to: &Path) -> Done<()> {
        let (p, emit, tick) = (&mut self.p, &self.emit, &mut self.tick);
        export_to(&self.ssh, &self.session, database, tables, to, &mut self.stop, &mut |n| {
            p.transferred = n;
            if tick.due() {
                emit(p.clone());
            }
        })
        .await?;
        self.p.file = Some(to.to_string_lossy().into_owned());
        Ok(())
    }

    async fn import(&mut self, i: &Import) -> Done<()> {
        if let Some(dir) = i.backup_dir.as_ref().filter(|_| i.replace) {
            self.phase("backup", 0);
            let to = free_local(dir, &format!("{}-before-import.sql.gz", file_name(&i.database)));
            self.export(&i.database, &[], &to).await.map_err(|e| match e {
                Fail::Error(e) => Fail::Error(format!("The backup failed, so nothing was imported.\n{e}")),
                e => e,
            })?;
        }
        let made = exec(&self.ssh, "umask 077; mktemp -d /tmp/bauxite-import.XXXXXXXXXX", "").await?;
        let dir = made.out;
        if made.code != Some(0) || !dir.starts_with("/tmp/bauxite-import.") || dir.contains(char::is_whitespace) {
            return Err(Fail::Error(format!("Can't make a temporary folder on the server: {}", made.err)));
        }
        let r = self.import_in(&dir, i).await;
        if r.is_err() {
            // closing the channel doesn't end the client, which has the rest of the dump to go
            let kill = format!("[ -s {dir}/pgid ] && kill -TERM -- -$(cat {dir}/pgid)");
            let _ = match self.session.root() {
                Some(root) => exec_root(&self.ssh, root, &kill).await,
                None => exec(&self.ssh, &kill, "").await,
            };
        }
        let rm = format!("rm -rf {dir}");
        let _ = match self.session.root() {
            Some(root) => exec_root(&self.ssh, root, &rm).await,
            None => exec(&self.ssh, &rm, "").await,
        };
        r
    }

    async fn import_in(&mut self, dir: &str, i: &Import) -> Done<()> {
        let e = |e: std::io::Error| format!("Can't read {}: {e}", i.file.display());
        let mut src = tokio::fs::File::open(&i.file).await.map_err(e)?;
        let total = src.metadata().await.map_err(e)?.len();
        self.phase("uploading", total);
        let sftp = self.ssh.sftp().await?;
        let up = |e: &dyn std::fmt::Display| format!("The upload failed: {e}");
        let mut dst = sftp.create(format!("{dir}/dump")).await.map_err(|e| up(&e))?;
        let mut buf = vec![0u8; 128 * 1024];
        loop {
            if *self.stop.borrow() {
                return Err(Fail::Stopped);
            }
            let n = src.read(&mut buf).await.map_err(e)?;
            if n == 0 {
                break;
            }
            dst.write_all(&buf[..n]).await.map_err(|e| up(&e))?;
            self.p.transferred += n as u64;
            if self.tick.due() {
                (self.emit)(self.p.clone());
            }
        }
        dst.shutdown().await.map_err(|e| up(&e))?;
        self.phase("importing", 0);
        let script = import_script(&self.session, dir, i);
        let (p, emit) = (&mut self.p, &self.emit);
        run(&self.ssh, &self.session, &script, &mut self.stop, Sink::Numbers(&mut |at| {
            (p.transferred, p.total) = (at.min(total), total);
            emit(p.clone());
        }))
        .await?;
        Ok(())
    }

    fn finish(mut self, r: Done<()>) {
        self.p.done = true;
        match r {
            Ok(()) => {}
            Err(Fail::Stopped) => self.p.stopped = true,
            Err(Fail::Error(e)) => self.p.error = Some(e),
        }
        (self.emit)(self.p);
    }
}

/// A database's name as part of a file's.
fn file_name(database: &str) -> String {
    database.replace(['/', ':', '\0'], "-").trim_start_matches('.').to_string()
}

impl Remotes {
    async fn db_job<E: Fn(Progress) + Send + Sync>(&self, s: &RemoteServer, kind: &'static str, emit: E) -> Result<Job<E>, String> {
        let (session, ssh) = self.db(s).await?;
        let stop = self.start_job(&job_key(s))?;
        let p = Progress {
            server_id: s.id.clone(),
            project: s.project.clone(),
            kind,
            phase: "exporting",
            transferred: 0,
            total: 0,
            file: None,
            done: false,
            stopped: false,
            error: None,
        };
        Ok(Job { ssh, session, stop, p, emit, tick: Throttle(Instant::now()) })
    }

    /// Saves a database (or some of its tables) to `to`, in the background.
    pub async fn db_export(
        self: &Arc<Self>,
        s: RemoteServer,
        database: String,
        tables: Vec<String>,
        to: PathBuf,
        emit: impl Fn(Progress) + Send + Sync + 'static,
    ) -> Result<(), String> {
        let mut job = self.db_job(&s, "export", emit).await?;
        let me = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            job.phase("exporting", 0);
            let r = job.export(&database, &tables, &to).await;
            me.end_job(&job_key(&s));
            job.finish(r);
        });
        Ok(())
    }

    /// Imports a dump, in the background. Refuses a read-only session, and a database with
    /// tables unless they're to be replaced.
    pub async fn db_import(self: &Arc<Self>, s: RemoteServer, i: Import, emit: impl Fn(Progress) + Send + Sync + 'static) -> Result<(), String> {
        let (session, _) = self.db(&s).await?;
        if !session.writes() {
            return Err("This database is read-only. Allow changes first.".into());
        }
        if i.database.is_empty() || i.database.contains(['\'', '`', '\\', '"']) {
            return Err("Can't import into a database with that name".into());
        }
        if !i.file.is_file() {
            return Err(format!("Not a file: {}", i.file.display()));
        }
        if !i.replace && !self.db_tables(&s, &i.database).await?.is_empty() {
            return Err(format!("{} already has tables. Choose to replace them, or import into an empty database.", i.database));
        }
        let mut job = self.db_job(&s, "import", emit).await?;
        let me = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let r = job.import(&i).await;
            me.end_job(&job_key(&s));
            job.finish(r);
        });
        Ok(())
    }

    /// Exports and imports running now.
    pub fn db_transfers(&self) -> usize {
        self.count_jobs("db:")
    }

    pub fn db_transfer_stop(&self, s: &RemoteServer) {
        self.stop_job(&job_key(s));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_errors() {
        assert_eq!(last_lines("Dump: a\nImporting into d\n 1MB\r 2MB\nERROR 1064 (42000) at line 3: bad\n"), "ERROR 1064 (42000) at line 3: bad");
        assert_eq!(last_lines("mysql: [Warning] Using a password on the command line\nThe server has no mysqldump"), "The server has no mysqldump");
        assert!(!last_lines("").is_empty());
    }

    #[test]
    fn quotes() {
        assert_eq!(q("~/a'b"), r"'~/a'\''b'");
        assert_eq!(file_name("../a:b"), "-a-b");
    }
}
