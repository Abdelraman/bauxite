//! Deploys (steps run one after another, stopping at the first failure), log
//! tails and the connection test.

use super::config::{parse_os_release, shq, RemoteServer, ServerOs};
use super::conn::{Conn, Remotes};
use super::sftp::Entry;
use crate::term::utf8_split;
use russh::ChannelMsg;
use serde::Serialize;
use std::sync::Arc;
use tokio::sync::watch;

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum DeployEvent {
    /// A step changed state: `running`, `ok`, `failed` or `stopped`.
    Step { server_id: String, project: String, index: usize, state: &'static str, code: Option<u32> },
    Output { server_id: String, project: String, data: String },
    /// The run ended; `failed_at` is the step to retry from.
    Done { server_id: String, project: String, ok: bool, stopped: bool, failed_at: Option<usize> },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TailOutput {
    pub server_id: String,
    /// The project whose log this is (one server can hold several).
    pub project: String,
    pub data: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestResult {
    /// `Linux 6.8.0-45-generic`…
    pub system: String,
    /// The project folder exists on the server.
    pub folder_ok: bool,
    /// The folder's full path, `~` expanded.
    pub folder: String,
}

/// How a command ended.
#[derive(Debug, PartialEq)]
pub enum Ended {
    Exit(u32),
    /// The channel closed without an exit code (signal, lost connection).
    NoCode,
    Stopped,
}

/// Runs `cmd` (on a PTY when `pty`, so stopping hangs it up), streaming output until it ends or `stop` fires.
pub(super) async fn exec_stream(
    conn: &Conn,
    cmd: &str,
    pty: bool,
    stop: &mut watch::Receiver<bool>,
    mut on_data: impl FnMut(String),
) -> Result<Ended, String> {
    let mut ch = conn.handle.channel_open_session().await.map_err(|e| e.to_string())?;
    if pty {
        ch.request_pty(false, "xterm-256color", 120, 40, 0, 0, &[]).await.map_err(|e| e.to_string())?;
    }
    ch.exec(true, cmd).await.map_err(|e| e.to_string())?;
    let mut pending: Vec<u8> = vec![];
    let mut code = None;
    loop {
        tokio::select! {
            msg = ch.wait() => match msg {
                Some(ChannelMsg::Data { data }) | Some(ChannelMsg::ExtendedData { data, .. }) => {
                    pending.extend_from_slice(&data);
                    let cut = utf8_split(&pending);
                    if cut > 0 {
                        on_data(String::from_utf8_lossy(&pending[..cut]).into_owned());
                        pending.drain(..cut);
                    }
                }
                Some(ChannelMsg::ExitStatus { exit_status }) => code = Some(exit_status),
                Some(ChannelMsg::Close) | None => break,
                _ => {}
            },
            _ = stop.changed() => {
                if *stop.borrow() {
                    let _ = ch.close().await;
                    return Ok(Ended::Stopped);
                }
            }
        }
    }
    Ok(code.map(Ended::Exit).unwrap_or(Ended::NoCode))
}

/// Wraps a command so it runs in the project folder under the user's login shell (PATH from their profile).
/// Steps run on a PTY with nobody to type into it, so git is told never to ask for a username
/// or password: an HTTPS remote without a token fails at once instead of waiting forever.
fn in_folder(s: &RemoteServer, cmd: &str) -> String {
    let inner = format!("cd {} && {}", shq(&s.remote_path), cmd);
    format!("exec env GIT_TERMINAL_PROMPT=0 \"${{SHELL:-/bin/sh}}\" -lc {}", shq(&inner))
}

/// git failed because the remote wants a login (HTTPS without a token).
fn needs_git_login(out: &str) -> bool {
    let o = out.to_lowercase();
    o.contains("terminal prompts disabled") || o.contains("could not read username") || o.contains("could not read password")
}

/// `job`: [`RemoteServer::job`], the server in one project.
pub fn deploy_key(job: &str) -> String {
    format!("deploy:{job}")
}

pub fn tail_key(job: &str) -> String {
    format!("tail:{job}")
}

/// Colours for the step headers in the deploy log.
const DIM: &str = "\x1b[2m";
const BOLD: &str = "\x1b[1m";
const GREEN: &str = "\x1b[32m";
const RED: &str = "\x1b[31m";
const RESET: &str = "\x1b[0m";

/// Most results a search returns; the UI says when there were more.
pub const SEARCH_LIMIT: usize = 500;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub entries: Vec<Entry>,
    /// More matched than `SEARCH_LIMIT`.
    pub truncated: bool,
}

/// `find` for names containing `query` (any case), skipping dependency and VCS folders.
fn search_command(dir: &str, query: &str) -> String {
    let pattern = format!("*{query}*");
    format!(
        "find {} \\( -name node_modules -o -name vendor -o -name .git \\) -prune -o -iname {} -printf '%y\\t%s\\t%T@\\t%m\\t%p\\n' 2>/dev/null | head -n {}",
        shq(dir),
        shq(&pattern),
        SEARCH_LIMIT + 1
    )
}

/// Parses `find -printf '%y\t%s\t%T@\t%m\t%p\n'` lines.
fn parse_search(out: &str, dir: &str) -> SearchResult {
    let mut entries: Vec<Entry> = out
        .lines()
        .filter_map(|line| {
            let mut f = line.splitn(5, '\t');
            let (kind, size, mtime, mode, path) = (f.next()?, f.next()?, f.next()?, f.next()?, f.next()?);
            if path == dir.trim_end_matches('/') {
                return None;
            }
            Some(Entry {
                name: path.rsplit('/').next().unwrap_or(path).to_string(),
                path: path.to_string(),
                is_dir: kind == "d",
                is_link: kind == "l",
                size: size.parse().unwrap_or(0),
                mtime: mtime.split('.').next().and_then(|t| t.parse().ok()).unwrap_or(0),
                mode: u32::from_str_radix(mode, 8).unwrap_or(0),
            })
        })
        .collect();
    let truncated = entries.len() > SEARCH_LIMIT;
    entries.truncate(SEARCH_LIMIT);
    // Folders first, then shallower paths, then by name.
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then(a.path.matches('/').count().cmp(&b.path.matches('/').count()))
            .then_with(|| a.path.to_lowercase().cmp(&b.path.to_lowercase()))
    });
    SearchResult { entries, truncated }
}

impl Remotes {
    /// Finds files and folders under `dir` whose names contain `query`.
    pub async fn search(&self, s: &RemoteServer, dir: &str, query: &str) -> Result<SearchResult, String> {
        let query = query.trim();
        if query.is_empty() || query.len() > 100 || query.contains(['\n', '\r', '\0']) {
            return Err("Type up to 100 characters to search for".into());
        }
        if !dir.starts_with('/') {
            return Err("Search needs a full folder path".into());
        }
        let conn = self.get(s).await?;
        let (_tx, mut stop) = watch::channel(false);
        let mut out = String::new();
        let cmd = search_command(dir, query);
        let run = exec_stream(&conn, &cmd, false, &mut stop, |d| out.push_str(&d));
        tokio::time::timeout(std::time::Duration::from_secs(30), run)
            .await
            .map_err(|_| "The search took too long. Search in a smaller folder.".to_string())??;
        Ok(parse_search(&out, dir))
    }

    /// Connects, prints the system and checks the project folder.
    pub async fn test(&self, s: &RemoteServer) -> Result<TestResult, String> {
        let conn = self.get(s).await?;
        let (_tx, mut stop) = watch::channel(false);
        let mut out = String::new();
        let cmd = format!(
            "uname -sr; if cd {} 2>/dev/null; then echo \"OK $(pwd)\"; else echo MISSING; fi",
            shq(&s.remote_path)
        );
        exec_stream(&conn, &cmd, true, &mut stop, |d| out.push_str(&d)).await?;
        let lines: Vec<&str> = out.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
        let folder = lines.iter().find_map(|l| l.strip_prefix("OK ")).map(str::to_string);
        Ok(TestResult {
            system: lines.first().copied().unwrap_or_default().to_string(),
            folder_ok: folder.is_some(),
            folder: folder.unwrap_or_else(|| s.remote_path.clone()),
        })
    }

    /// Reads the server's `/etc/os-release` (or `uname -s` without one).
    pub async fn detect_os(&self, s: &RemoteServer) -> Result<Option<ServerOs>, String> {
        let conn = self.get(s).await?;
        let (_tx, mut stop) = watch::channel(false);
        let mut out = String::new();
        let cmd = "cat /etc/os-release 2>/dev/null || cat /usr/lib/os-release 2>/dev/null || uname -s";
        let run = exec_stream(&conn, cmd, false, &mut stop, |d| out.push_str(&d));
        tokio::time::timeout(std::time::Duration::from_secs(10), run)
            .await
            .map_err(|_| "The server took too long to answer".to_string())??;
        Ok(parse_os_release(&out))
    }

    /// Runs the deploy steps from `from` in the background; progress comes through `emit`.
    pub async fn deploy(
        self: &Arc<Self>,
        s: RemoteServer,
        from: usize,
        emit: impl Fn(DeployEvent) + Send + Sync + 'static,
    ) -> Result<(), String> {
        if s.deploy_steps.is_empty() {
            return Err("This server has no deploy steps. Edit it to add some.".into());
        }
        if from >= s.deploy_steps.len() {
            return Err("No such step".into());
        }
        let key = deploy_key(&s.job());
        let mut stop = self.start_job(&key)?;
        let conn = match self.get(&s).await {
            Ok(c) => c,
            Err(e) => {
                self.end_job(&key);
                return Err(e);
            }
        };
        let me = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let (id, project) = (s.id.clone(), s.project.clone());
            let out = |data: String| DeployEvent::Output { server_id: id.clone(), project: project.clone(), data };
            let mut result = (true, false, None);
            for (index, step) in s.deploy_steps.iter().enumerate().skip(from) {
                emit(DeployEvent::Step { server_id: id.clone(), project: project.clone(), index, state: "running", code: None });
                emit(out(format!("\r\n{BOLD}▸ {step}{RESET}\r\n")));
                let mut seen = String::new();
                let ended = exec_stream(&conn, &in_folder(&s, step), true, &mut stop, |d| {
                    if seen.len() < 64 * 1024 {
                        seen.push_str(&d);
                    }
                    emit(out(d))
                })
                .await;
                let (state, code) = match ended {
                    Ok(Ended::Exit(0)) => ("ok", Some(0)),
                    Ok(Ended::Exit(c)) => ("failed", Some(c)),
                    Ok(Ended::NoCode) => ("failed", None),
                    Ok(Ended::Stopped) => ("stopped", None),
                    Err(e) => {
                        emit(out(format!("{RED}{e}{RESET}\r\n")));
                        ("failed", None)
                    }
                };
                emit(DeployEvent::Step { server_id: id.clone(), project: project.clone(), index, state, code });
                match state {
                    "ok" => emit(out(format!("{DIM}{GREEN}✓ done{RESET}\r\n"))),
                    "stopped" => {
                        emit(out(format!("{DIM}■ stopped{RESET}\r\n")));
                        result = (false, true, Some(index));
                        break;
                    }
                    _ => {
                        let why = code.map(|c| format!("exit code {c}")).unwrap_or_else(|| "no exit code".into());
                        emit(out(format!("{RED}✗ failed ({why}){RESET}\r\n")));
                        if needs_git_login(&seen) {
                            emit(out(format!(
                                "{DIM}git needs a login to pull from origin. Set up Git access (below the steps), then deploy again.{RESET}\r\n"
                            )));
                        }
                        result = (false, false, Some(index));
                        break;
                    }
                }
            }
            me.end_job(&deploy_key(&s.job()));
            let (ok, stopped, failed_at) = result;
            emit(DeployEvent::Done { server_id: id, project, ok, stopped, failed_at });
        });
        Ok(())
    }

    /// Follows the server's log file until stopped; `on_end` runs once when it ends.
    pub async fn tail(
        self: &Arc<Self>,
        s: RemoteServer,
        on_data: impl Fn(TailOutput) + Send + Sync + 'static,
        on_end: impl FnOnce(Option<String>) + Send + Sync + 'static,
    ) -> Result<(), String> {
        if s.log_file.is_empty() {
            return Err("No log file set for this server".into());
        }
        let key = tail_key(&s.job());
        let mut stop = self.start_job(&key)?;
        let conn = match self.get(&s).await {
            Ok(c) => c,
            Err(e) => {
                self.end_job(&key);
                return Err(e);
            }
        };
        let me = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let cmd = format!("tail -n 300 -F {}", shq(&s.log_path()));
            let (id, project) = (s.id.clone(), s.project.clone());
            let ended = exec_stream(&conn, &in_folder(&s, &cmd), true, &mut stop, |data| {
                on_data(TailOutput { server_id: id.clone(), project: project.clone(), data })
            })
            .await;
            me.end_job(&tail_key(&s.job()));
            on_end(match ended {
                Ok(Ended::Stopped) => None,
                Ok(_) => Some("The log stream ended".into()),
                Err(e) => Some(e),
            });
        });
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wraps_in_folder() {
        let s = RemoteServer { remote_path: "/var/www/app".into(), ..Default::default() };
        assert_eq!(
            in_folder(&s, "php artisan migrate --force"),
            r#"exec env GIT_TERMINAL_PROMPT=0 "${SHELL:-/bin/sh}" -lc 'cd '\''/var/www/app'\'' && php artisan migrate --force'"#
        );
    }

    #[test]
    fn searches() {
        assert_eq!(
            search_command("/var/www/app", "user's"),
            r"find '/var/www/app' \( -name node_modules -o -name vendor -o -name .git \) -prune -o -iname '*user'\''s*' -printf '%y\t%s\t%T@\t%m\t%p\n' 2>/dev/null | head -n 501"
        );
        let r = parse_search(
            "f\t120\t1734520000.5\t644\t/var/www/app/app/Models/User.php\nd\t4096\t1734520000.0\t755\t/var/www/app/app\nbad line\n",
            "/var/www/app",
        );
        assert!(!r.truncated);
        assert_eq!(r.entries.len(), 2);
        assert!(r.entries[0].is_dir && r.entries[0].name == "app");
        assert_eq!(r.entries[1].name, "User.php");
        assert_eq!((r.entries[1].size, r.entries[1].mtime, r.entries[1].mode), (120, 1734520000, 0o644));
    }

    #[test]
    fn events_serialize() {
        let e = DeployEvent::Done { server_id: "s".into(), project: "/p".into(), ok: false, stopped: false, failed_at: Some(2) };
        assert_eq!(
            serde_json::to_string(&e).unwrap(),
            r#"{"kind":"done","serverId":"s","project":"/p","ok":false,"stopped":false,"failedAt":2}"#
        );
    }
}
