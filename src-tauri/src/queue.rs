//! Laravel queues per project: `php artisan queue:work` workers that Bauxite
//! starts and stops inside the machine, and the failed jobs table.
//!
//! `Queues` runs any long-lived artisan command per project, so the Reverb
//! server (`reverb:start`) uses its own instance of it too.

use crate::orb;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

const LOG_LINES: usize = 1000;

/// One worker, kept after it stops so its log stays readable.
struct Worker {
    machine: String,
    queue: Option<String>,
    started_at: u64,
    child: Option<Child>,
    running: bool,
    stopping: bool,
    exit: Option<String>,
    log: VecDeque<String>,
    /// Started by auto-start (a site visit), so the idle reaper may stop it.
    auto: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerInfo {
    pub path: String,
    pub machine: String,
    pub queue: Option<String>,
    pub started_at: u64,
    pub running: bool,
    pub stopping: bool,
    /// Why it stopped, when it has.
    pub exit: Option<String>,
    /// Started by auto-start on a site visit, not by hand.
    pub auto: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct LogLine {
    pub path: String,
    pub line: String,
}

#[derive(Default)]
pub struct Queues {
    workers: Mutex<HashMap<String, Worker>>,
    /// Appended to a worker's key for its tag in the machine, so two pools
    /// keyed by the same project path (Reverb and Horizon) never share a tag:
    /// starting or stopping one would kill the other.
    tag: &'static str,
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// Queue names: letters, digits and `-_.:,` (a comma list like `high,default`).
pub fn valid_queue(q: &str) -> bool {
    !q.is_empty()
        && q.len() <= 200
        && q.chars().all(|c| c.is_ascii_alphanumeric() || "-_.:,".contains(c))
}

fn info(path: &str, w: &Worker) -> WorkerInfo {
    WorkerInfo {
        path: path.to_string(),
        machine: w.machine.clone(),
        queue: w.queue.clone(),
        started_at: w.started_at,
        running: w.running,
        stopping: w.stopping,
        exit: w.exit.clone(),
        auto: w.auto,
    }
}

/// This run of Bauxite. Every process it starts in a machine carries it (with
/// its key) in the environment, so the processes can be found again even after
/// they outlive their parent: npm → sh → node trees, or Bauxite quitting
/// without a clean exit (an update, a crash, a dev rebuild).
pub fn session() -> &'static str {
    static S: OnceLock<String> = OnceLock::new();
    S.get_or_init(|| {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
        format!("{}-{nanos}", std::process::id())
    })
}

/// Pids in the machine whose environment holds the line `$1` exactly.
const FIND_TAGGED: &str = r#"tagged() { grep -lzxF -- "$1" /proc/[0-9]*/environ 2>/dev/null | cut -d/ -f3; }"#;

/// Runs a command tagged with its key and session. Whatever still runs under
/// the same key (left by an earlier Bauxite) is stopped first, so a service
/// never runs twice. Args: dir, key, session, command…
fn worker_script() -> String {
    format!(
        r#"{FIND_TAGGED}
cd "$1" || exit 1
key="$2"; session="$3"; shift 3
old="$(tagged "BAUXITE_KEY=$key")"
if [ -n "$old" ]; then kill -TERM $old 2>/dev/null; sleep 1; fi
export BAUXITE_KEY="$key" BAUXITE_SESSION="$session"
exec "$@" 2>&1"#
    )
}

/// SIGTERM to every process tagged with key `$1` (the whole tree, orphans
/// included), then SIGKILL to the ones still there after 15 seconds.
fn stop_script() -> String {
    format!(
        r#"{FIND_TAGGED}
pids="$(tagged "BAUXITE_KEY=$1")"
[ -n "$pids" ] || exit 0
kill -TERM $pids 2>/dev/null
setsid -f sh -c 'sleep 15; for p in $2; do grep -qzxF -- "BAUXITE_KEY=$1" /proc/$p/environ 2>/dev/null && kill -KILL $p; done' sh "$1" "$pids" >/dev/null 2>&1 </dev/null"#
    )
}

/// Stops what earlier runs of Bauxite started in the machine and left behind
/// (they're tagged with another session). Prints how many it stopped.
fn sweep_script() -> String {
    format!(
        r#"{FIND_TAGGED}
n=0
for p in $(grep -lzx -- 'BAUXITE_SESSION=.*' /proc/[0-9]*/environ 2>/dev/null | cut -d/ -f3); do
    grep -qzxF -- "BAUXITE_SESSION=$1" /proc/$p/environ 2>/dev/null && continue
    kill -TERM $p 2>/dev/null && n=$((n+1))
done
echo $n"#
    )
}

/// Stops processes earlier Bauxite runs left in `machine`; returns how many.
pub fn sweep_orphans(machine: &str) -> Result<usize, String> {
    let out = orb::run_script(machine, &sweep_script(), &[session()])?;
    Ok(out.trim().lines().last().and_then(|l| l.trim().parse().ok()).unwrap_or(0))
}

/// How a long-lived command is run.
pub struct Spawn {
    /// The full command line, e.g. `php artisan horizon` or `bash -lc <script>`.
    pub argv: Vec<String>,
    /// Shown back in `WorkerInfo::queue`.
    pub label: Option<String>,
    pub auto: bool,
}

impl Spawn {
    pub fn artisan(args: Vec<String>, label: Option<String>) -> Self {
        let mut argv = vec!["php".to_string(), "artisan".to_string()];
        argv.extend(args);
        Spawn { argv, label, auto: false }
    }
}

impl Queues {
    /// A pool whose processes are tagged `<key><tag>` in the machine.
    pub fn tagged(tag: &'static str) -> Self {
        Queues { tag, ..Default::default() }
    }

    fn machine_key(&self, key: &str) -> String {
        format!("{key}{}", self.tag)
    }

    pub fn list(&self) -> Vec<WorkerInfo> {
        let map = self.workers.lock().unwrap();
        let mut v: Vec<_> = map.iter().map(|(p, w)| info(p, w)).collect();
        v.sort_by(|a, b| a.path.cmp(&b.path));
        v
    }

    pub fn log(&self, path: &str) -> Vec<String> {
        let map = self.workers.lock().unwrap();
        map.get(path).map(|w| w.log.iter().cloned().collect()).unwrap_or_default()
    }

    pub fn start(
        self: &Arc<Self>,
        machine: &str,
        path: &str,
        dir: &str,
        queue: Option<String>,
        tries: Option<u32>,
        on_line: impl Fn(LogLine) + Send + Sync + 'static,
        on_change: impl Fn(WorkerInfo) + Send + 'static,
    ) -> Result<WorkerInfo, String> {
        if let Some(q) = &queue {
            if !valid_queue(q) {
                return Err("Queue names can use letters, digits and - _ . : , only".into());
            }
        }
        let mut artisan = vec!["queue:work".to_string()];
        if let Some(q) = &queue {
            artisan.push(format!("--queue={q}"));
        }
        artisan.push(format!("--tries={}", tries.unwrap_or(1).clamp(1, 25)));
        self.spawn(machine, path, dir, Spawn::artisan(artisan, queue), on_line, on_change)
    }

    /// Whether something runs under `key` right now.
    pub fn is_running(&self, key: &str) -> bool {
        self.workers.lock().unwrap().get(key).is_some_and(|w| w.running)
    }

    /// Runs `spec.argv` in `dir` inside the machine, keyed by `path`.
    pub fn spawn(
        self: &Arc<Self>,
        machine: &str,
        path: &str,
        dir: &str,
        spec: Spawn,
        on_line: impl Fn(LogLine) + Send + Sync + 'static,
        on_change: impl Fn(WorkerInfo) + Send + 'static,
    ) -> Result<WorkerInfo, String> {
        {
            let map = self.workers.lock().unwrap();
            if map.get(path).is_some_and(|w| w.running) {
                return Err("It's already running for this project".into());
            }
        }
        let mut args: Vec<String> = vec![
            "-m".into(),
            orb::checked(machine)?.into(),
            "bash".into(),
            "-c".into(),
            worker_script(),
            "bauxite".into(),
            dir.into(),
            self.machine_key(path),
            session().into(),
        ];
        args.extend(spec.argv);
        let mut child = Command::new(orb::orb()?)
            .args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("can't start it in the machine: {e}"))?;
        let stdout = child.stdout.take().unwrap();
        let stderr = child.stderr.take().unwrap();

        let worker = Worker {
            machine: machine.to_string(),
            queue: spec.label,
            started_at: now(),
            child: Some(child),
            running: true,
            stopping: false,
            exit: None,
            log: VecDeque::new(),
            auto: spec.auto,
        };
        let first = info(path, &worker);
        self.workers.lock().unwrap().insert(path.to_string(), worker);

        let on_line = Arc::new(on_line);
        // stderr (orb's own errors) goes to the same log.
        {
            let me = Arc::clone(self);
            let p = path.to_string();
            let on_line = Arc::clone(&on_line);
            std::thread::spawn(move || {
                for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                    me.push(&p, orb::clean_line(&line), &*on_line);
                }
            });
        }
        let me = Arc::clone(self);
        let p = path.to_string();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                me.push(&p, orb::clean_line(&line), &*on_line);
            }
            let child = me.workers.lock().unwrap().get_mut(&p).and_then(|w| w.child.take());
            let status = child.and_then(|mut c| c.wait().ok());
            let changed = {
                let mut map = me.workers.lock().unwrap();
                map.get_mut(&p).map(|w| {
                    w.running = false;
                    w.exit = Some(match status {
                        _ if w.stopping => "Stopped".to_string(),
                        Some(s) if s.success() => "Exited".to_string(),
                        Some(s) => match s.code() {
                            Some(c) => format!("Exited with code {c}"),
                            None => "Killed".to_string(),
                        },
                        None => "Exited".to_string(),
                    });
                    w.stopping = false;
                    info(&p, w)
                })
            };
            if let Some(i) = changed {
                on_change(i);
            }
        });
        Ok(first)
    }

    fn push(&self, path: &str, line: String, on_line: &dyn Fn(LogLine)) {
        if line.trim().is_empty() {
            return;
        }
        if let Some(w) = self.workers.lock().unwrap().get_mut(path) {
            w.log.push_back(line.clone());
            while w.log.len() > LOG_LINES {
                w.log.pop_front();
            }
        }
        on_line(LogLine { path: path.to_string(), line });
    }

    /// Asks the worker and everything it started to quit (SIGTERM in the
    /// machine, found by its key); falls back to killing the local `orb` process.
    pub fn stop(&self, path: &str) -> Result<WorkerInfo, String> {
        let machine = {
            let mut map = self.workers.lock().unwrap();
            let w = map.get_mut(path).ok_or("No worker for this project")?;
            if !w.running {
                return Ok(info(path, w));
            }
            w.stopping = true;
            w.machine.clone()
        };
        if orb::run_script(&machine, &stop_script(), &[&self.machine_key(path)]).is_err() {
            self.kill(path);
        }
        let map = self.workers.lock().unwrap();
        Ok(info(path, map.get(path).unwrap()))
    }

    fn kill(&self, path: &str) {
        if let Some(c) = self.workers.lock().unwrap().get_mut(path).and_then(|w| w.child.as_mut()) {
            let _ = c.kill();
        }
    }

    /// Removes a stopped worker and its log.
    pub fn forget(&self, path: &str) {
        let mut map = self.workers.lock().unwrap();
        if map.get(path).is_some_and(|w| !w.running) {
            map.remove(path);
        }
    }

    /// Keys of the running workers that auto-start started.
    pub fn auto_running(&self) -> Vec<String> {
        self.workers.lock().unwrap().iter().filter(|(_, w)| w.running && w.auto).map(|(k, _)| k.clone()).collect()
    }

    /// On quit: stop every worker inside its machine so none is left behind.
    pub fn stop_all(&self) {
        let paths: Vec<String> = self.workers.lock().unwrap().iter().filter(|(_, w)| w.running).map(|(p, _)| p.clone()).collect();
        for p in paths {
            let _ = self.stop(&p);
            self.kill(&p);
        }
    }
}

#[cfg(test)]
mod tag_live {
    use super::*;

    /// `cargo test tag_live -- --ignored --nocapture` against the ubuntu machine.
    #[test]
    #[ignore]
    fn stop_by_key_and_sweep() {
        let count = |key: &str| -> usize {
            let out = orb::run_script("ubuntu", &format!("{FIND_TAGGED}\ntagged \"BAUXITE_KEY=$1\" | wc -l"), &[key]).unwrap();
            out.trim().parse().unwrap()
        };
        let q = Arc::new(Queues::default());
        // npm-like tree: sh → sh → sleep, with a grandchild that would orphan.
        let tree = Spawn { argv: vec!["sh".into(), "-c".into(), "sh -c 'sleep 300 & sleep 300' & sleep 300".into()], label: None, auto: true };
        q.spawn("ubuntu", "/tmp/bx test#vite", "/tmp", tree, |_| {}, |_| {}).unwrap();
        std::thread::sleep(std::time::Duration::from_secs(3));
        let n = count("/tmp/bx test#vite");
        println!("running tagged: {n}");
        assert!(n >= 4);
        q.stop("/tmp/bx test#vite").unwrap();
        std::thread::sleep(std::time::Duration::from_secs(2));
        assert_eq!(count("/tmp/bx test#vite"), 0, "stop leaves nothing behind");

        // A process from another session is swept; ours is not.
        orb::run_script("ubuntu", "BAUXITE_KEY=/tmp/old BAUXITE_SESSION=old-run setsid -f sleep 300 >/dev/null 2>&1 </dev/null", &[]).unwrap();
        let mine = Spawn { argv: vec!["sleep".into(), "300".into()], label: None, auto: false };
        q.spawn("ubuntu", "/tmp/mine", "/tmp", mine, |_| {}, |_| {}).unwrap();
        std::thread::sleep(std::time::Duration::from_secs(3));
        assert_eq!(count("/tmp/old"), 1);
        assert_eq!(sweep_orphans("ubuntu").unwrap(), 1);
        std::thread::sleep(std::time::Duration::from_secs(1));
        assert_eq!(count("/tmp/old"), 0);
        assert_eq!(count("/tmp/mine"), 1, "this session's processes stay");

        // Starting the same key again replaces a leftover instead of doubling it.
        orb::run_script("ubuntu", "BAUXITE_KEY=/tmp/dup BAUXITE_SESSION=old-run setsid -f sleep 300 >/dev/null 2>&1 </dev/null", &[]).unwrap();
        let dup = Spawn { argv: vec!["sleep".into(), "300".into()], label: None, auto: false };
        q.spawn("ubuntu", "/tmp/dup", "/tmp", dup, |_| {}, |_| {}).unwrap();
        std::thread::sleep(std::time::Duration::from_secs(4));
        assert_eq!(count("/tmp/dup"), 1, "one copy per key");
        q.stop_all();
        std::thread::sleep(std::time::Duration::from_secs(2));
        assert_eq!(count("/tmp/mine") + count("/tmp/dup"), 0);
    }

    /// Reverb and Horizon are both keyed by the project path, in two pools:
    /// starting one must not kill the other.
    #[test]
    #[ignore]
    fn pools_with_same_key_coexist() {
        let alive = |key: &str| -> usize {
            let out = orb::run_script("ubuntu", &format!("{FIND_TAGGED}\ntagged \"BAUXITE_KEY=$1\" | wc -l"), &[key]).unwrap();
            out.trim().parse().unwrap()
        };
        let horizon = Arc::new(Queues::default());
        let reverb = Arc::new(Queues::tagged("#reverb"));
        let sleep = || Spawn { argv: vec!["sleep".into(), "300".into()], label: None, auto: false };
        horizon.spawn("ubuntu", "/tmp/both", "/tmp", sleep(), |_| {}, |_| {}).unwrap();
        std::thread::sleep(std::time::Duration::from_secs(2));
        reverb.spawn("ubuntu", "/tmp/both", "/tmp", sleep(), |_| {}, |_| {}).unwrap();
        std::thread::sleep(std::time::Duration::from_secs(3));
        assert!(horizon.is_running("/tmp/both"), "starting Reverb left Horizon running");
        assert_eq!(alive("/tmp/both") + alive("/tmp/both#reverb"), 2);
        reverb.stop("/tmp/both").unwrap();
        std::thread::sleep(std::time::Duration::from_secs(2));
        assert!(horizon.is_running("/tmp/both"), "stopping Reverb left Horizon running");
        horizon.stop_all();
    }
}

// ---- failed jobs & queue state, read by booting the app in the machine ----

/// Boots the Laravel app and prints the queue state as JSON.
const STATE_SCRIPT: &str = r#"cd "$1" || exit 1
command -v php >/dev/null || { echo '{"error":"PHP is not installed in this machine"}'; exit 0; }
[ -f vendor/autoload.php ] || { echo '{"error":"vendor/ is missing: run composer install"}'; exit 0; }
php <<'PHP'
<?php
$out = ['connection' => null, 'pending' => null, 'failed' => [], 'error' => null, 'failedError' => null];
try {
    require 'vendor/autoload.php';
    $app = require 'bootstrap/app.php';
    $app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();
    $out['connection'] = config('queue.default');
    try {
        $out['pending'] = app('queue')->connection()->size();
    } catch (Throwable $e) {}
    try {
        foreach (array_slice(app('queue.failer')->all(), 0, 200) as $j) {
            $j = (array) $j;
            $payload = json_decode($j['payload'] ?? '{}', true) ?: [];
            $out['failed'][] = [
                'id' => (string) ($j['uuid'] ?? $j['id'] ?? ''),
                'connection' => $j['connection'] ?? null,
                'queue' => $j['queue'] ?? null,
                'job' => $payload['displayName'] ?? null,
                'failedAt' => isset($j['failed_at']) ? (string) $j['failed_at'] : null,
                'error' => strtok((string) ($j['exception'] ?? ''), "\n") ?: null,
            ];
        }
    } catch (Throwable $e) {
        $out['failedError'] = $e->getMessage();
    }
} catch (Throwable $e) {
    $out['error'] = $e->getMessage();
}
echo json_encode($out);
PHP
"#;

#[derive(Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct FailedJob {
    pub id: String,
    pub connection: Option<String>,
    pub queue: Option<String>,
    pub job: Option<String>,
    pub failed_at: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct QueueState {
    pub connection: Option<String>,
    pub pending: Option<u64>,
    pub failed: Vec<FailedJob>,
    /// The app couldn't boot (no vendor/, bad .env…).
    pub error: Option<String>,
    /// The failed jobs table couldn't be read (no DB, no migration…).
    pub failed_error: Option<String>,
}

pub fn parse_state(out: &str) -> Result<QueueState, String> {
    // Packages can print warnings before the JSON: take the last line that parses.
    out.lines()
        .rev()
        .find_map(|l| serde_json::from_str(l.trim()).ok())
        .ok_or_else(|| {
            let tail: String = out.trim().chars().rev().take(300).collect::<Vec<_>>().into_iter().rev().collect();
            format!("Couldn't read the queue state: {tail}")
        })
}

pub fn state(machine: &str, path: &str) -> Result<QueueState, String> {
    parse_state(&orb::run_script(machine, STATE_SCRIPT, &[path])?)
}

/// The failed-job actions Bauxite offers, mapped to artisan commands.
pub fn action(machine: &str, path: &str, action: &str, id: Option<&str>) -> Result<String, String> {
    let ok_id = |s: &str| !s.is_empty() && s.len() <= 64 && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');
    let args: Vec<&str> = match (action, id) {
        ("retry", Some(id)) if ok_id(id) => vec!["queue:retry", id],
        ("retry-all", _) => vec!["queue:retry", "all"],
        ("forget", Some(id)) if ok_id(id) => vec!["queue:forget", id],
        ("flush", _) => vec!["queue:flush"],
        ("clear", _) => vec!["queue:clear", "--force"],
        ("restart", _) => vec!["queue:restart"],
        _ => return Err(format!("unknown queue action: {action}")),
    };
    let mut all = vec![path];
    all.extend(args);
    orb::run_script(machine, "cd \"$1\" && shift && php artisan \"$@\" 2>&1", &all)
        .map(|s| orb::clean_line(s.trim()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn queue_names() {
        assert!(valid_queue("default"));
        assert!(valid_queue("high,default"));
        assert!(!valid_queue("a b"));
        assert!(!valid_queue("x;rm"));
        assert!(!valid_queue(""));
    }

    #[test]
    fn parses_state_after_noise() {
        let out = "Deprecated: something\n{\"connection\":\"redis\",\"pending\":3,\"failed\":[{\"id\":\"ab-1\",\"connection\":\"redis\",\"queue\":\"default\",\"job\":\"App\\\\Jobs\\\\Send\",\"failedAt\":\"2026-12-17 10:00:00\",\"error\":\"Boom\"}],\"error\":null,\"failedError\":null}\n";
        let s = parse_state(out).unwrap();
        assert_eq!(s.connection.as_deref(), Some("redis"));
        assert_eq!(s.pending, Some(3));
        assert_eq!(s.failed[0].job.as_deref(), Some("App\\Jobs\\Send"));
        assert!(parse_state("Fatal error").is_err());
    }
}
