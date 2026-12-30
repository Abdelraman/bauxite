//! Running a recipe: checks, uploads, then each step's script fed to `bash -s` as root.

use super::super::config::{self, shq, Auth, RemoteServer};
use super::super::conn::{Conn, Remotes};
use super::super::store;
use super::history::{self, AppLink, Run, State, StepRun, Upload};
use super::model::{env_name, fill, text, when_met, FileRow, Kind, Recipe, Value, Values};
use super::root::{self, exec_root, Root};
use super::trace::{Mask, Trace, MARK};
use super::{catalog, delete, secret_account};
use crate::term::utf8_split;
use russh::ChannelMsg;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;
use tokio::sync::watch;

/// Output kept per run; the start is dropped past it.
const MAX_LOG: usize = 2 * 1024 * 1024;
const MAX_FILE_MB: u64 = 20;
/// Where running steps leave their pid: root-only, and emptied by a reboot.
const PIDS: &str = "/run/bauxite-recipes";

const DIM: &str = "\x1b[2m";
const BOLD: &str = "\x1b[1m";
const GREEN: &str = "\x1b[32m";
const RED: &str = "\x1b[31m";
const RESET: &str = "\x1b[0m";

/// `seq` counts a run's events, so a page that reads a snapshot knows which it has already.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Event {
    Output { run_id: String, seq: u64, data: String },
    Run { run_id: String, seq: u64, run: Box<Run> },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub run: Run,
    pub log: String,
    pub seq: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Start {
    pub server_id: String,
    pub recipe_id: String,
    /// Every setting. A secret that isn't there is taken from the Keychain.
    pub values: Values,
    /// Computed settings that were typed over.
    pub edited: Vec<String>,
    /// Retrying: the failed run, and the step to start from.
    pub previous: Option<String>,
    pub from: usize,
    /// The server's name, typed to allow settings that destroy data.
    pub confirm: Option<String>,
}

type Emit = Arc<dyn Fn(Event) + Send + Sync>;

struct Inner {
    run: Run,
    log: String,
    seq: u64,
}

struct Live {
    inner: Mutex<Inner>,
    emit: Emit,
    config_dir: PathBuf,
}

impl Live {
    fn write(&self, data: String) {
        if data.is_empty() {
            return;
        }
        // emitted under the lock, so events leave in order
        let mut i = self.inner.lock().unwrap();
        i.log.push_str(&data);
        if i.log.len() > MAX_LOG {
            let cut = i.log.len() - MAX_LOG * 3 / 4;
            let cut = (cut..i.log.len()).find(|c| i.log.as_bytes()[*c] == b'\n').map(|c| c + 1).unwrap_or(0);
            i.log.drain(..cut);
        }
        i.seq += 1;
        (self.emit)(Event::Output { run_id: i.run.id.clone(), seq: i.seq, data });
    }

    fn update(&self, f: impl FnOnce(&mut Run)) {
        let mut i = self.inner.lock().unwrap();
        f(&mut i.run);
        i.seq += 1;
        (self.emit)(Event::Run { run_id: i.run.id.clone(), seq: i.seq, run: Box::new(i.run.clone()) });
    }

    fn snapshot(&self) -> Snapshot {
        let i = self.inner.lock().unwrap();
        Snapshot { run: i.run.clone(), log: i.log.clone(), seq: i.seq }
    }

    fn save(&self) {
        let s = self.snapshot();
        let _ = history::save(&self.config_dir, &s.run, Some(&s.log));
    }
}

/// The runs going on now.
#[derive(Default)]
pub struct Recipes {
    live: Mutex<HashMap<String, Arc<Live>>>,
}

fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn job(s: &RemoteServer) -> String {
    format!("recipe:{}:{}", s.host.to_lowercase(), s.port)
}

/// What a check of the server found, before anything runs.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preflight {
    pub os: Option<config::ServerOs>,
    /// `root`, `sudo` or `sudo-password`.
    pub root: &'static str,
}

/// The system fits, root works and nothing from an earlier run is still going.
async fn checks(
    remotes: &Remotes,
    conn: &Conn,
    s: &RemoteServer,
    recipe: &Recipe,
    sudo: Option<String>,
) -> Result<(Preflight, Root), String> {
    let os = remotes.detect_os(s).await?;
    match &os {
        Some(os) if !recipe.supports(os) => {
            return Err(format!("{} runs {}. This recipe needs Ubuntu or Debian.", s.label, os.pretty));
        }
        None => return Err(format!("Couldn't tell what system {} runs. This recipe needs Ubuntu or Debian.", s.label)),
        _ => {}
    }
    let root = root::find(conn, s, sudo).await?;
    // a step outlives a lost connection: running it again on top would break both
    let look = format!(
        "for f in {PIDS}/*.pid; do [ -e \"$f\" ] || continue; p=$(cat \"$f\"); \
         if [ \"$(cat /proc/$p/comm 2>/dev/null)\" = bash ]; then echo busy; else rm -f \"$f\"; fi; done"
    );
    if exec_root(conn, &root, &look).await?.out.contains("busy") {
        return Err(format!("A step from an earlier run is still going on {}. Wait for it to finish, then try again.", s.label));
    }
    Ok((Preflight { os, root: root.label() }, root))
}

impl Recipes {
    pub fn running(&self) -> usize {
        self.live.lock().unwrap().len()
    }

    /// Past and current runs, newest first.
    pub fn list(&self, config_dir: &std::path::Path) -> Vec<Run> {
        let live = self.live.lock().unwrap();
        history::list(config_dir)
            .into_iter()
            .map(|mut r| {
                if let Some(l) = live.get(&r.id) {
                    return l.snapshot().run;
                }
                if r.state == State::Running {
                    interrupted(&mut r);
                }
                r
            })
            .collect()
    }

    pub fn snapshot(&self, config_dir: &std::path::Path, id: &str) -> Result<Snapshot, String> {
        if let Some(l) = self.live.lock().unwrap().get(id) {
            return Ok(l.snapshot());
        }
        let run = self.list(config_dir).into_iter().find(|r| r.id == id).ok_or("That run is no longer kept")?;
        Ok(Snapshot { log: history::log(config_dir, id), run, seq: 0 })
    }

    pub async fn preflight(&self, remotes: &Remotes, s: &RemoteServer, recipe_id: &str, sudo: Option<String>) -> Result<Preflight, String> {
        let recipe = catalog::find(recipe_id)?;
        let conn = remotes.get(s).await?;
        let typed = sudo.clone();
        let (found, root) = checks(remotes, &conn, s, recipe, sudo).await?;
        // it worked, so the run (and the next one) can use it
        if let (Some(p), Root::SudoPassword(_)) = (typed, root) {
            config::set_secret(&root::sudo_account(&s.id), &p)?;
        }
        Ok(found)
    }

    /// The apps on a server that a recipe can delete.
    pub async fn apps(&self, remotes: &Remotes, s: &RemoteServer, recipe_id: &str, sudo: Option<String>) -> Result<Vec<delete::App>, String> {
        let recipe = catalog::find(recipe_id)?;
        let script = catalog::apps_script(recipe_id)?;
        let conn = remotes.get(s).await?;
        let typed = sudo.clone();
        let (_, root) = checks(remotes, &conn, s, recipe, sudo).await?;
        if let (Some(p), Root::SudoPassword(_)) = (typed, &root) {
            config::set_secret(&root::sudo_account(&s.id), &p)?;
        }
        let got = tokio::time::timeout(Duration::from_secs(90), exec_root(&conn, &root, &script))
            .await
            .map_err(|_| format!("{} took too long to list its projects", s.label))??;
        delete::parse(&got.out).ok_or_else(|| format!("Couldn't list the projects on {}: {}", s.label, got.err))
    }

    pub fn stop(&self, remotes: &Remotes, s: &RemoteServer) {
        remotes.stop_job(&job(s));
    }

    /// Checks everything, then runs the steps in the background. Gives the run's id.
    pub async fn start(
        self: &Arc<Self>,
        remotes: &Arc<Remotes>,
        s: RemoteServer,
        mut start: Start,
        config_dir: PathBuf,
        emit: Emit,
    ) -> Result<String, String> {
        let recipe = catalog::find(&start.recipe_id)?;
        for o in &recipe.options {
            if start.values.contains_key(&o.key) {
                continue;
            }
            if let Some(saved) = o.slot(&start.values).and_then(|slot| config::get_secret(&secret_account(&s.id, &slot))) {
                start.values.insert(o.key.clone(), Value::Text(saved));
            }
        }
        recipe.check(&start.values)?;
        let dangers = recipe.dangers(&start.values);
        if !dangers.is_empty() && start.confirm.as_deref().map(str::trim) != Some(s.label.trim()) {
            return Err(format!("{} will delete data. Type the server's name to go ahead.", dangers.join(" and ")));
        }

        if let Some(name) = recipe.removes_name(&start.values) {
            if start.confirm.as_deref().map(str::trim) != Some(name.as_str()) {
                return Err(format!("This deletes {name}. Type its name to go ahead."));
            }
        }

        let mut steps: Vec<StepRun> = recipe.steps.iter().map(|x| StepRun { title: x.title.clone(), ..Default::default() }).collect();
        if start.from > 0 {
            let id = start.previous.as_deref().ok_or("Nothing to retry")?;
            let old = self.snapshot(&config_dir, id)?.run;
            let done = |x: &StepRun| matches!(x.state, State::Ok | State::Skipped);
            if old.recipe_id != recipe.id || old.server_id != s.id || old.steps.len() != steps.len() || start.from >= steps.len() || !old.steps[..start.from].iter().all(done) {
                return Err("Those steps haven't all finished. Run the recipe from the start.".into());
            }
            steps[..start.from].clone_from_slice(&old.steps[..start.from]);
        }
        // known from the start, so the timeline shows only what will really run
        for (x, step) in steps.iter_mut().zip(&recipe.steps).skip(start.from) {
            if !when_met(step.when.as_deref(), &start.values) {
                x.state = State::Skipped;
            }
        }

        let key = job(&s);
        let stop = remotes.start_job(&key).map_err(|_| format!("A recipe is already running on {}", s.label))?;
        let ready = async {
            let conn = remotes.connect(&s).await?;
            let (_, root) = checks(remotes, &conn, &s, recipe, None).await?;
            // kept before running: a step may already apply them
            for o in &recipe.options {
                let v = text(start.values.get(&o.key));
                if let Some(slot) = o.slot(&start.values).filter(|_| !v.is_empty() && when_met(o.when.as_deref(), &start.values)) {
                    let account = secret_account(&s.id, &slot);
                    if config::get_secret(&account).as_deref() != Some(v.as_str()) {
                        config::set_secret(&account, &v)?;
                    }
                }
            }
            Ok::<_, String>((conn, root))
        };
        let (conn, root) = match ready.await {
            Ok(x) => x,
            Err(e) => {
                remotes.end_job(&key);
                return Err(e);
            }
        };

        let run = Run {
            id: config::new_id().replacen("srv-", "run-", 1),
            recipe_id: recipe.id.clone(),
            recipe_name: recipe.name.clone(),
            server_id: s.id.clone(),
            server_label: s.label.clone(),
            started_at: now(),
            state: State::Running,
            from: start.from,
            steps,
            values: remembered(recipe, &start.values, &start.edited),
            ..Default::default()
        };
        let id = run.id.clone();
        let live = Arc::new(Live { inner: Mutex::new(Inner { run, log: String::new(), seq: 0 }), emit, config_dir });
        self.live.lock().unwrap().insert(id.clone(), Arc::clone(&live));
        live.save();
        live.update(|_| {});

        let (me, remotes, run_id) = (Arc::clone(self), Arc::clone(remotes), id.clone());
        tauri::async_runtime::spawn(async move {
            let gone = recipe.removes.as_ref().map(|r| delete::Gone::new(r, &start.values));
            let from_server = s.clone();
            let job = Job { conn, root, s, recipe, values: start.values, from: start.from, live: Arc::clone(&live), stop, files: None };
            let (state, message) = job.run().await;
            if let Some(gone) = gone.filter(|_| state == State::Ok) {
                let notes = gone.tidy(&remotes, &live.config_dir, &from_server, |line| live.log_has(line)).await;
                live.update(|r| r.notes.extend(notes));
            }
            live.update(|r| {
                r.state = state;
                r.message = message;
                r.upload = None;
                r.ended_at = Some(now());
            });
            live.save();
            remotes.end_job(&key);
            me.live.lock().unwrap().remove(&run_id);
        });
        Ok(id)
    }
}

/// A run that was going when the app closed.
fn interrupted(r: &mut Run) {
    r.state = State::Failed;
    r.message = Some("Bauxite closed while this was running. The step it was on may have carried on by itself.".into());
    r.upload = None;
    for x in &mut r.steps {
        if x.state == State::Running {
            x.state = State::Failed;
        }
    }
}

/// The values to fill the form with next time: no secrets, and no computed ones left to compute.
fn remembered(recipe: &Recipe, values: &Values, edited: &[String]) -> Values {
    recipe
        .options
        .iter()
        .filter(|o| !matches!(o.kind, Kind::Secret { .. }))
        .filter(|o| !o.computed() || edited.contains(&o.key))
        .filter_map(|o| Some((o.key.clone(), values.get(&o.key)?.clone())))
        .collect()
}

/// The script of one step as bash reads it on stdin: wrapped in braces so all of it is parsed
/// before any runs, with stdin then closed so no command can swallow the rest.
fn wrap_script(run_id: &str, exports: &str, script: &str) -> String {
    let pid = format!("{PIDS}/{run_id}.pid");
    format!(
        r#"{{
(umask 077 && mkdir -p {PIDS})
echo $$ > {pid}
trap '{{ set +x; }} 2>/dev/null; rm -f {pid}' EXIT
exec </dev/null
set -eo pipefail
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a
# escape a value for a single-quoted SQL string
sql_quote() {{ printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e "s/'/''/g"; }}
{exports}
exec 1>&2
PS4='{MARK}${{FUNCNAME[0]:+f}}+ '
set -x
{script}
}}
"#
    )
}

fn exports(recipe: &Recipe, values: &Values) -> String {
    // always quoted: `shq` leaves plain words bare, and a value is never a word of the script
    let quote = |v: &str| format!("'{}'", v.replace('\'', r"'\''"));
    recipe
        .options
        .iter()
        .map(|o| format!("export {}={}", env_name(&o.key), quote(&text(values.get(&o.key)))))
        .collect::<Vec<_>>()
        .join("\n")
}

enum Ended {
    Exit(u32),
    /// The connection went away, or the command died without a code.
    Lost,
    Stopped,
}

/// Waits until the run is asked to stop.
async fn stopped(stop: &mut watch::Receiver<bool>) {
    if stop.wait_for(|s| *s).await.is_err() {
        // nobody can ask anymore
        std::future::pending::<()>().await;
    }
}

struct Job {
    conn: Conn,
    root: Root,
    s: RemoteServer,
    recipe: &'static Recipe,
    values: Values,
    from: usize,
    live: Arc<Live>,
    stop: watch::Receiver<bool>,
    /// The folder on the server holding the uploaded files.
    files: Option<String>,
}

impl Job {
    async fn run(mut self) -> (State, Option<String>) {
        let how = match self.root {
            Root::Login => "",
            _ => " with sudo",
        };
        self.live.write(format!("{DIM}{} on {} ({}){how}{RESET}\r\n", self.recipe.name, self.s.label, self.s.address()));
        let ended = self.work().await;
        self.clean_up().await;
        let _ = self.conn.handle.disconnect(russh::Disconnect::ByApplication, "", "en").await;
        ended
    }

    async fn work(&mut self) -> (State, Option<String>) {
        match self.upload().await {
            Ok(true) => {}
            Ok(false) => return (State::Stopped, None),
            Err(e) => {
                self.live.write(format!("{RED}{e}{RESET}\r\n"));
                return (State::Failed, Some(e));
            }
        }
        let secrets = self
            .recipe
            .options
            .iter()
            .filter(|o| matches!(o.kind, Kind::Secret { .. }))
            .map(|o| text(self.values.get(&o.key)))
            .chain(match &self.root {
                Root::SudoPassword(p) => Some(p.clone()),
                _ => None,
            })
            .collect::<Vec<_>>();
        let exports = exports(self.recipe, &self.values);
        let recipe = self.recipe;
        for (i, step) in recipe.steps.iter().enumerate().skip(self.from) {
            if *self.stop.borrow() {
                return (State::Stopped, None);
            }
            if !when_met(step.when.as_deref(), &self.values) {
                self.live.update(|r| r.steps[i].state = State::Skipped);
                continue;
            }
            self.live.update(|r| r.steps[i].state = State::Running);
            self.live.write(format!("\r\n{BOLD}▸ {}{RESET}\r\n", step.title));
            let began = Instant::now();
            let script = match catalog::script(&recipe.id, &step.id) {
                Ok(s) => s,
                Err(e) => return (State::Failed, Some(e)),
            };
            let run_id = self.live.snapshot_id();
            let ended = self.step(&wrap_script(&run_id, &exports, &script), Mask::new(secrets.clone())).await;
            let duration = Some(began.elapsed().as_millis() as u64);
            let (state, code, message) = match ended {
                Ok(Ended::Exit(0)) => (State::Ok, Some(0), None),
                Ok(Ended::Exit(c)) => (State::Failed, Some(c), Some(format!("“{}” failed (exit code {c})", step.title))),
                Ok(Ended::Stopped) => (State::Stopped, None, None),
                Ok(Ended::Lost) => (
                    State::Failed,
                    None,
                    Some(format!("Lost the connection during “{}”. The step may still be running on the server.", step.title)),
                ),
                Err(e) => (State::Failed, None, Some(format!("“{}” couldn't start: {e}", step.title))),
            };
            self.live.update(|r| {
                r.steps[i] = StepRun { title: step.title.clone(), state, code, duration };
            });
            match state {
                State::Ok => self.live.write(format!("{DIM}{GREEN}✓ done{RESET}\r\n")),
                State::Stopped => {
                    self.live.write(format!("{DIM}■ stopped{RESET}\r\n"));
                    return (state, None);
                }
                _ => {
                    self.live.write(format!("{RED}✗ {}{RESET}\r\n", message.clone().unwrap_or_default()));
                    return (state, message);
                }
            }
            // progress survives a crash of the app
            self.live.save();
        }
        match self.finish() {
            Ok(()) => (State::Ok, None),
            Err(e) => (State::Failed, Some(format!("Everything ran, but the new server couldn't be saved here: {e}"))),
        }
    }

    /// One script to its end, or until the run is stopped.
    async fn step(&self, script: &str, mut mask: Mask) -> Result<Ended, String> {
        let ch = self.conn.handle.channel_open_session().await.map_err(|e| e.to_string())?;
        ch.exec(true, self.root.wrap("exec bash -s")).await.map_err(|e| e.to_string())?;
        let (mut read, write) = ch.split();
        write.data_bytes(format!("{}{script}", self.root.stdin()).into_bytes()).await.map_err(|e| e.to_string())?;
        write.eof().await.map_err(|e| e.to_string())?;
        let mut trace = Trace::default();
        let mut pending: Vec<u8> = vec![];
        let mut code = None;
        // runs beside the reading below: an unread channel would hold up the kill's own
        let mut stop = self.stop.clone();
        let kill = async {
            stopped(&mut stop).await;
            self.kill().await;
        };
        tokio::pin!(kill);
        let mut killed = false;
        // how long a stopped step gets to end by itself
        let patience = tokio::time::sleep(Duration::from_secs(3600 * 24 * 365));
        tokio::pin!(patience);
        loop {
            tokio::select! {
                msg = read.wait() => match msg {
                    Some(ChannelMsg::Data { data }) | Some(ChannelMsg::ExtendedData { data, .. }) => {
                        pending.extend_from_slice(&data);
                        let cut = utf8_split(&pending);
                        let text = String::from_utf8_lossy(&pending[..cut]).into_owned();
                        pending.drain(..cut);
                        self.live.write(mask.push(&trace.push(&text)));
                    }
                    Some(ChannelMsg::ExitStatus { exit_status }) => code = Some(exit_status),
                    Some(ChannelMsg::Close) | None => break,
                    _ => {}
                },
                _ = &mut kill, if !killed => {
                    killed = true;
                    patience.as_mut().reset(tokio::time::Instant::now() + Duration::from_secs(5));
                }
                _ = &mut patience => break,
            }
        }
        self.live.write(mask.flush());
        Ok(match code {
            _ if *self.stop.borrow() => Ended::Stopped,
            Some(c) => Ended::Exit(c),
            None => Ended::Lost,
        })
    }

    /// Ends the running step and everything it started. sshd gives each command a process group
    /// of its own; closing the channel alone would leave it running.
    async fn kill(&self) {
        let pid = format!("{PIDS}/{}.pid", self.live.snapshot_id());
        let cmd = format!("pid=$(cat {pid} 2>/dev/null) && pg=$(ps -o pgid= -p \"$pid\" | tr -d ' ') && [ -n \"$pg\" ] && kill -TERM -- \"-$pg\"");
        let _ = tokio::time::timeout(Duration::from_secs(5), exec_root(&self.conn, &self.root, &cmd)).await;
    }

    /// Copies the picked files to a root-only folder on the server and points each option at
    /// its list there. `false`: stopped on the way.
    async fn upload(&mut self) -> Result<bool, String> {
        let mut picked = vec![];
        for o in &self.recipe.options {
            let Kind::Files { single, max_mb, .. } = &o.kind else { continue };
            let rows = match self.values.insert(o.key.clone(), Value::Text(String::new())) {
                Some(Value::Files(rows)) => rows,
                _ => continue,
            };
            let mut rows: Vec<FileRow> = rows.into_iter().filter(|r| !r.file.is_empty()).collect();
            if *single {
                rows.truncate(1);
            }
            if !rows.is_empty() && when_met(o.when.as_deref(), &self.values) {
                picked.push((o, *single, max_mb.unwrap_or(MAX_FILE_MB), rows));
            }
        }
        if picked.is_empty() {
            return Ok(true);
        }
        // /var/tmp: /tmp can be a small RAM disk, and a dump can be gigabytes
        let dir = exec_root(&self.conn, &self.root, "umask 077 && mktemp -d /var/tmp/bauxite-files.XXXXXXXX").await?.out;
        if !dir.starts_with("/var/tmp/bauxite-files.") || dir.contains(char::is_whitespace) {
            return Err("Couldn't make a temporary folder on the server for the files".into());
        }
        self.files = Some(dir.clone());
        for (o, single, max_mb, rows) in picked {
            let mut list = String::new();
            for (n, row) in rows.iter().enumerate() {
                let name = std::path::Path::new(&row.file).file_name().map(|f| f.to_string_lossy().to_string()).unwrap_or_default();
                let (path, env) = if single { (name.clone(), "") } else { (row.path.trim().to_string(), row.env.as_deref().unwrap_or_default().trim()) };
                if path.contains(['\t', '\n', '\r']) || env.contains(['\t', '\n', '\r']) {
                    return Err(format!("{name}: names and paths can't contain tabs or line breaks"));
                }
                let remote = format!("{dir}/{}-{}", o.key, n + 1);
                if !self.send_file(&row.file, &name, &remote, max_mb).await? {
                    return Ok(false);
                }
                list += &format!("{remote}\t{path}\t{env}\n");
            }
            let remote = format!("{dir}/{}.list", o.key);
            let cmd = self.root.wrap(&format!("umask 077 && cat > {}", shq(&remote)));
            let sent = root::exec(&self.conn, &cmd, &(self.root.stdin() + &list)).await?;
            if sent.code != Some(0) {
                return Err(format!("Couldn't write to {dir} on the server: {}", sent.err));
            }
            self.values.insert(o.key.clone(), Value::Text(remote));
        }
        self.live.update(|r| r.upload = None);
        Ok(true)
    }

    async fn send_file(&mut self, local: &str, name: &str, remote: &str, max_mb: u64) -> Result<bool, String> {
        let mut file = tokio::fs::File::open(local).await.map_err(|e| format!("Can't read {name}: {e}"))?;
        let meta = file.metadata().await.map_err(|e| format!("Can't read {name}: {e}"))?;
        if !meta.is_file() {
            return Err(format!("{name} isn't a file"));
        }
        let total = meta.len();
        if total > max_mb * 1024 * 1024 {
            return Err(format!("{name} is over {max_mb} MB"));
        }
        self.live.write(format!("{DIM}Uploading {name}{RESET}\r\n"));
        let progress = |sent| Some(Upload { name: name.to_string(), sent, total });
        self.live.update(|r| r.upload = progress(0));

        let ch = self.conn.handle.channel_open_session().await.map_err(|e| e.to_string())?;
        ch.exec(true, self.root.wrap(&format!("umask 077 && cat > {}", shq(remote)))).await.map_err(|e| e.to_string())?;
        let (mut read, write) = ch.split();
        // read while sending: an unread channel would hold up the whole connection
        let reply = tauri::async_runtime::spawn(async move {
            let (mut code, mut err) = (None, vec![]);
            while let Some(msg) = read.wait().await {
                match msg {
                    ChannelMsg::ExtendedData { data, .. } => err.extend_from_slice(&data),
                    ChannelMsg::ExitStatus { exit_status } => code = Some(exit_status),
                    ChannelMsg::Close => break,
                    _ => {}
                }
            }
            (code, String::from_utf8_lossy(&err).trim().to_string())
        });
        let sending = async {
            write.data_bytes(self.root.stdin().into_bytes()).await?;
            let mut buf = vec![0u8; 64 * 1024];
            let (mut sent, mut told) = (0u64, Instant::now());
            loop {
                let n = file.read(&mut buf).await?;
                if n == 0 {
                    break;
                }
                write.data_bytes(buf[..n].to_vec()).await?;
                sent += n as u64;
                if told.elapsed() > Duration::from_millis(250) {
                    told = Instant::now();
                    self.live.update(|r| r.upload = progress(sent));
                }
            }
            write.eof().await?;
            Ok::<_, russh::Error>(sent)
        };
        let mut stop = self.stop.clone();
        let sent = tokio::select! {
            r = sending => Some(r),
            _ = stopped(&mut stop) => None,
        };
        let Some(sent) = sent else {
            let _ = write.close().await;
            return Ok(false);
        };
        let (code, err) = reply.await.map_err(|e| e.to_string())?;
        match (sent, code) {
            (Ok(sent), Some(0)) if sent == total => {
                self.live.update(|r| r.upload = progress(total));
                Ok(true)
            }
            (Ok(_), Some(0)) => Err(format!("{name} changed while it was being uploaded")),
            (Err(e), _) if err.is_empty() => Err(format!("Couldn't upload {name}: {e}")),
            _ => Err(format!("Couldn't upload {name}: {err}")),
        }
    }

    /// The uploaded files can hold credentials: they never stay behind quietly.
    async fn clean_up(&self) {
        let Some(dir) = &self.files else { return };
        let rm = format!("rm -rf {}", shq(dir));
        let gone = tokio::time::timeout(Duration::from_secs(10), exec_root(&self.conn, &self.root, &rm)).await;
        if !matches!(gone, Ok(Ok(root::Out { code: Some(0), .. }))) {
            let note = format!("The uploaded files couldn't be removed from the server. Delete {dir} there.");
            self.live.write(format!("{RED}{note}{RESET}\r\n"));
            self.live.update(|r| r.notes.push(note));
        }
    }

    /// Saves the login the recipe made, and what a project needs to link to the app.
    fn finish(&self) -> Result<(), String> {
        let mut saved = None;
        let mut notes = vec![];
        if let Some(h) = &self.recipe.host {
            let (label, user, password) = (fill(&h.label, &self.values), fill(&h.username, &self.values), text(self.values.get("app_user_password")));
            debug_assert_eq!(h.password, "{{app_user_password}}");
            let server = store::edit(&self.live.config_dir, |st| {
                let old = st.servers.iter().find(|x| x.host == self.s.host && x.port == self.s.port && x.user == user);
                match old.map(|x| (x.id.clone(), x.auth)) {
                    Some((id, _)) => st.find("", &id),
                    None => {
                        let production = text(self.values.get("environment")) == "production";
                        let r = RemoteServer {
                            label: label.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(40).collect(),
                            color: if production { "red".into() } else { "amber".into() },
                            host: self.s.host.clone(),
                            port: self.s.port,
                            user: user.clone(),
                            auth: Auth::Password,
                            ..Default::default()
                        };
                        let mut r = st.save("", r)?;
                        // the same machine
                        let _ = st.set_os(&r.id, self.s.os.clone());
                        r.os = self.s.os.clone();
                        Ok(r)
                    }
                }
            })?;
            // one that logs in with a key keeps doing so; its secret is the key's passphrase
            if server.auth == Auth::Password {
                config::set_secret(&server.id, &password)?;
                if self.live.log_has("SSH doesn't accept passwords") {
                    notes.push(format!("This server's SSH doesn't accept passwords, so {} can't connect yet. Add a key for {user}, then choose it in the server's settings.", server.label));
                }
            }
            saved = Some(server.id);
        }
        let link = self.recipe.link.as_ref().map(|l| AppLink {
            repo: fill(&l.repo, &self.values),
            remote_path: fill(&l.path, &self.values).replace("//", "/"),
            log_file: l.log_file.clone(),
            deploy_steps: config::laravel_steps(when_met(Some(&l.octane), &self.values), when_met(Some(&l.horizon), &self.values)),
        });
        self.live.update(|r| {
            r.saved_server = saved;
            r.link = link;
            r.notes.extend(notes);
        });
        Ok(())
    }
}

impl Live {
    fn snapshot_id(&self) -> String {
        self.inner.lock().unwrap().run.id.clone()
    }

    fn log_has(&self, what: &str) -> bool {
        self.inner.lock().unwrap().log.contains(what)
    }
}

/// `owner/name` of a repository, however it's written, to match a project's `origin`.
pub fn repo_slug(url: &str) -> Option<String> {
    let u = url.trim().trim_end_matches('/');
    let u = u.strip_suffix(".git").unwrap_or(u).to_lowercase();
    let mut parts = u.rsplit(['/', ':']);
    let (name, owner) = (parts.next()?, parts.next()?);
    (!name.is_empty() && !owner.is_empty()).then(|| format!("{owner}/{name}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn values(json: &str) -> Values {
        serde_json::from_str(json).unwrap()
    }

    fn laravel() -> Values {
        values(
            r#"{"repo":"https://github.com/acme/My-Shop.git","branch":"main","github_token":"tok_123","app_name":"my_shop",
            "environment":"production","base_dir":"/var/www/","app_user":"my_shop_production_user","app_user_password":"it's",
            "db_name":"d","db_user":"u","db_password":"p w","db_root_password":"r","octane":false,"queue":"horizon","migrate":"off","nginx":false}"#,
        )
    }

    #[test]
    fn form_values_are_checked() {
        let r = catalog::find("laravel").unwrap();
        r.check(&laravel()).unwrap();
        let mut v = laravel();
        v.insert("nginx".into(), Value::Bool(true));
        assert_eq!(r.check(&v).unwrap_err(), "Fill in: Domain");
        v = laravel();
        v.remove("db_password");
        assert_eq!(r.check(&v).unwrap_err(), "Fill in: Database password");
        v = laravel();
        v.insert("migrate".into(), Value::Text("rm -rf /".into()));
        assert!(r.check(&v).is_err());
        v = laravel();
        v.insert("nope".into(), Value::Bool(true));
        assert!(r.check(&v).is_err());
        assert!(r.dangers(&laravel()).is_empty());
        v = laravel();
        v.insert("migrate".into(), Value::Text("migrate:fresh --seed".into()));
        assert_eq!(r.dangers(&v), ["Migrations"]);
    }

    #[test]
    fn deleting_an_app_is_checked() {
        let r = catalog::find("laravel-delete").unwrap();
        let mut v = values(r#"{"app_dir":"/var/www/dine_test","delete_db":true,"db_name":"","backup":true}"#);
        r.check(&v).unwrap();
        assert_eq!(r.removes_name(&v).unwrap(), "dine_test");
        v.insert("app_dir".into(), Value::Text(String::new()));
        assert_eq!(r.check(&v).unwrap_err(), "Fill in: Project");
        assert_eq!(catalog::find("laravel").unwrap().removes_name(&laravel()), None);
    }

    #[test]
    fn templates_and_conditions() {
        let v = laravel();
        assert_eq!(fill("{{repo|basename|slug}} {{repo|basename|title}}!", &v), "my_shop My Shop!");
        assert_eq!(fill("{{app_name}}{{app_name}}", &v), "my_shopmy_shop");
        assert!(when_met(Some("queue=horizon"), &v) && !when_met(Some("octane"), &v) && when_met(None, &v));
    }

    #[test]
    fn secrets_stay_out_of_what_is_kept() {
        let r = catalog::find("laravel").unwrap();
        let kept = remembered(r, &laravel(), &["app_name".into()]);
        for o in r.options.iter().filter(|o| matches!(o.kind, Kind::Secret { .. })) {
            assert!(!kept.contains_key(&o.key), "{}", o.key);
        }
        assert!(kept.contains_key("app_name") && !kept.contains_key("app_user"));
        let slot = |k: &str| r.options.iter().find(|o| o.key == k).unwrap().slot(&laravel());
        assert_eq!(slot("github_token"), None);
        assert_eq!(slot("db_password").unwrap(), "db_password@u");
        assert_eq!(slot("db_root_password").unwrap(), "db_root_password");
    }

    #[test]
    fn values_reach_bash_whole() {
        let r = catalog::find("laravel").unwrap();
        let mut v = laravel();
        let odd = "a'b\"c$(touch x)`y`\n\\ d";
        v.insert("app_title".into(), Value::Text(odd.into()));
        let script = format!("{}\nprintf '%s' \"$APP_TITLE|$APP_USER_PASSWORD|$OCTANE|$NGINX\"", exports(r, &v));
        let out = std::process::Command::new("bash").arg("-c").arg(script).output().unwrap();
        assert_eq!(String::from_utf8(out.stdout).unwrap(), format!("{odd}|it's||"));
    }

    #[test]
    fn root_commands_are_quoted_once() {
        let cmd = "echo 'a b' \"$HOME\"";
        assert_eq!(Root::Sudo.wrap(cmd), "sudo -n -- bash -c 'echo '\\''a b'\\'' \"$HOME\"'");
        assert_eq!(Root::SudoPassword("p".into()).stdin(), "p\n");
    }

    #[test]
    fn repositories_match_however_written() {
        for u in ["acme/shop", "https://github.com/Acme/shop.git", "git@github.com:acme/shop.git", "ssh://git@github.com/acme/shop/"] {
            assert_eq!(repo_slug(u).as_deref(), Some("acme/shop"), "{u}");
        }
        assert_eq!(repo_slug("shop"), None);
    }
}
