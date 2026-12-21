//! Auto-start: when a Laravel site gets its first request (read from the nginx
//! visit log in the machine), start what the app uses — Reverb, Horizon or a
//! queue worker, the scheduler, Pulse's worker, Vite and Octane — and stop what was
//! started that way after the site has been idle for a while.
//!
//! Processes run through the existing `queue::Queues` instances: Horizon and
//! queue workers in the queues one and Reverb in the Reverb one (so their own
//! tabs show them), the rest in `extras`, keyed `<path>#<kind>`.

use crate::nginx;
use crate::octane;
use crate::orb;
use crate::php;
use crate::projects::{self, Kind as ProjectKind};
use crate::queue::{self, LogLine, Queues, Spawn, WorkerInfo};
use crate::reverb;
use crate::settings;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};

/// Auto-started services stop after this long with no requests to the site.
pub const IDLE_SECS: f64 = 15.0 * 60.0;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Reverb,
    Horizon,
    Queue,
    Scheduler,
    Pulse,
    Vite,
    Octane,
}

impl Kind {
    pub const ALL: [Kind; 7] = [Kind::Reverb, Kind::Horizon, Kind::Queue, Kind::Scheduler, Kind::Pulse, Kind::Vite, Kind::Octane];

    pub fn id(self) -> &'static str {
        match self {
            Kind::Reverb => "reverb",
            Kind::Horizon => "horizon",
            Kind::Queue => "queue",
            Kind::Scheduler => "scheduler",
            Kind::Pulse => "pulse",
            Kind::Vite => "vite",
            Kind::Octane => "octane",
        }
    }

    pub fn parse(s: &str) -> Result<Kind, String> {
        Kind::ALL.into_iter().find(|k| k.id() == s).ok_or_else(|| format!("unknown service: {s}"))
    }

    /// Off unless turned on per project. Only Horizon starts with a site by
    /// default: every other service costs memory in the machine (a PHP process
    /// each, or Vite's file watching over the Mac share) for something most
    /// visits don't need.
    pub fn opt_in(self) -> bool {
        self != Kind::Horizon
    }

    /// The command as shown in the UI.
    pub fn command(self) -> &'static str {
        match self {
            Kind::Reverb => "php artisan reverb:start --debug",
            Kind::Horizon => "php artisan horizon",
            Kind::Queue => "php artisan queue:work --tries=1",
            Kind::Scheduler => "php artisan schedule:work",
            Kind::Pulse => "php artisan pulse:work",
            Kind::Vite => "npm run dev",
            Kind::Octane => "php artisan octane:start",
        }
    }
}

/// A service the project uses, and the evidence for it.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Detected {
    pub kind: Kind,
    pub command: &'static str,
    pub reason: String,
}

fn file_has(dir: &Path, file: &str, needle: &str) -> bool {
    fs::read_to_string(dir.join(file)).is_ok_and(|t| t.contains(needle))
}

/// Whether the project runs its queues with Horizon: `laravel/horizon` is
/// required and `QUEUE_CONNECTION=redis`, the same rule auto-start uses.
pub fn uses_horizon(dir: &Path) -> bool {
    if !projects::composer_packages(dir).iter().any(|p| p == "laravel/horizon") {
        return false;
    }
    let env = fs::read_to_string(dir.join(".env")).map(|t| reverb::parse_env(&t)).unwrap_or_default();
    let queue = env.get("QUEUE_CONNECTION").or_else(|| env.get("QUEUE_DRIVER")).map(|v| v.trim());
    queue == Some("redis")
}

/// What a Laravel project runs besides the web server, from `composer.json`,
/// `.env`, its schedule and `package.json`.
pub fn detect(dir: &Path) -> Vec<Detected> {
    if projects::detect(dir) != ProjectKind::Laravel {
        return vec![];
    }
    let pkgs = projects::composer_packages(dir);
    let has = |p: &str| pkgs.iter().any(|x| x == p);
    let env = fs::read_to_string(dir.join(".env")).map(|t| reverb::parse_env(&t)).unwrap_or_default();
    let get = |k: &str| env.get(k).map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
    let mut out = vec![];
    let mut add = |kind: Kind, reason: String| out.push(Detected { kind, command: kind.command(), reason });

    let broadcast = get("BROADCAST_CONNECTION").or_else(|| get("BROADCAST_DRIVER"));
    if has("laravel/reverb") && broadcast.as_deref() == Some("reverb") {
        add(Kind::Reverb, "BROADCAST_CONNECTION=reverb".into());
    }
    let queue = get("QUEUE_CONNECTION").or_else(|| get("QUEUE_DRIVER"));
    match queue.as_deref() {
        Some("redis") if has("laravel/horizon") => add(Kind::Horizon, "laravel/horizon with QUEUE_CONNECTION=redis".into()),
        Some("sync") | None => {}
        Some(q) => add(Kind::Queue, format!("QUEUE_CONNECTION={q}")),
    }
    if file_has(dir, "bootstrap/app.php", "withSchedule(") {
        add(Kind::Scheduler, "withSchedule() in bootstrap/app.php".into());
    } else if file_has(dir, "routes/console.php", "Schedule::") {
        add(Kind::Scheduler, "Schedule:: in routes/console.php".into());
    } else if file_has(dir, "app/Console/Kernel.php", "$schedule->") {
        add(Kind::Scheduler, "a schedule in app/Console/Kernel.php".into());
    }
    if has("laravel/pulse") && get("PULSE_INGEST_DRIVER").as_deref() == Some("redis") {
        add(Kind::Pulse, "laravel/pulse with PULSE_INGEST_DRIVER=redis".into());
    }
    if projects::dev_script(dir).is_some() {
        add(Kind::Vite, "a dev script in package.json".into());
    }
    if has("laravel/octane") {
        add(Kind::Octane, octane::reason(dir));
    }
    out
}

/// What the Vite tab shows about a project's dev server.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ViteInfo {
    pub dev_script: Option<String>,
    /// From `node_modules/vite/package.json`.
    pub vite_version: Option<String>,
    pub has_node_modules: bool,
    /// `vite.config.js`, `.ts`, `.mjs`…
    pub config_file: Option<String>,
    /// `public/hot`: where Laravel loads assets from while the dev server runs.
    pub hot_url: Option<String>,
}

pub fn vite_info(dir: &Path) -> ViteInfo {
    let version = fs::read_to_string(dir.join("node_modules/vite/package.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .and_then(|j| j.get("version")?.as_str().map(str::to_string));
    let config_file = ["vite.config.js", "vite.config.ts", "vite.config.mjs", "vite.config.mts", "vite.config.cjs"]
        .into_iter()
        .find(|f| dir.join(f).is_file())
        .map(str::to_string);
    let hot_url = fs::read_to_string(dir.join("public/hot"))
        .ok()
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty() && t.len() < 300);
    ViteInfo {
        dev_script: projects::dev_script(dir),
        vite_version: version,
        has_node_modules: dir.join("node_modules").is_dir(),
        config_file,
        hot_url,
    }
}

/// Runs `npm run dev` in the machine. node_modules came from the Mac, so it
/// first adds the Linux builds of native modules (rollup, esbuild…) without
/// touching package.json, and points Vite at the `.test` certificate.
const VITE_SCRIPT: &str = r#"command -v npm >/dev/null || { echo "Node isn't installed in this machine"; exit 1; }
[ -d node_modules ] || { echo "node_modules is missing: run npm install first"; exit 1; }
missing="$(node -e '
const fs = require("fs"), p = require("path");
const nm = "node_modules", dirs = [];
for (const e of fs.readdirSync(nm)) {
  if (e.startsWith(".")) continue;
  if (e.startsWith("@")) { try { for (const x of fs.readdirSync(p.join(nm, e))) dirs.push(p.join(nm, e, x)); } catch {} }
  else dirs.push(p.join(nm, e));
}
const re = new RegExp("(^|[/-])linux-" + process.arch + "(-gnu|-glibc)?$"), want = {};
for (const d of dirs) {
  let o; try { o = JSON.parse(fs.readFileSync(p.join(d, "package.json"))).optionalDependencies || {}; } catch { continue; }
  if (!Object.keys(o).some((k) => k.includes("darwin"))) continue;
  for (const [n, v] of Object.entries(o)) if (re.test(n) && !fs.existsSync(p.join(nm, n))) want[n] = v;
}
console.log(Object.keys(want).sort().map((n) => n + "@" + want[n]).join(" "));
' 2>/dev/null)"
if [ -n "$missing" ]; then
    echo "Adding Linux builds of native modules (node_modules came from the Mac): $missing"
    npm i --no-save --no-audit --no-fund $missing || exit 1
fi
site=/etc/nginx/sites-available/bauxite
crt="$(sed -n 's/^[[:space:]]*ssl_certificate[[:space:]]\{1,\}\([^;]*\);.*/\1/p' "$site" 2>/dev/null | head -n1)"
key="$(sed -n 's/^[[:space:]]*ssl_certificate_key[[:space:]]\{1,\}\([^;]*\);.*/\1/p' "$site" 2>/dev/null | head -n1)"
if [ -r "$crt" ] && [ -r "$key" ]; then export VITE_DEV_SERVER_CERT="$crt" VITE_DEV_SERVER_KEY="$key"; fi
export FORCE_COLOR=0 NO_COLOR=1
exec npm run dev"#;

fn spawn_spec(kind: Kind, auto: bool, port: u16, dir: &Path) -> Spawn {
    let artisan = |args: &[&str], label: Option<&str>| {
        let mut s = Spawn::artisan(args.iter().map(|a| a.to_string()).collect(), label.map(str::to_string));
        s.auto = auto;
        s
    };
    match kind {
        // The label carries the port, so a Reverb on the same port can name this project.
        Kind::Reverb => {
            let mut s = Spawn::artisan(reverb::start_args(), Some(port.to_string()));
            s.auto = auto;
            s
        }
        Kind::Horizon => artisan(&["horizon"], Some("horizon")),
        Kind::Queue => artisan(&["queue:work", "--tries=1"], None),
        Kind::Scheduler => artisan(&["schedule:work"], None),
        Kind::Pulse => artisan(&["pulse:work"], None),
        Kind::Vite => Spawn {
            argv: vec!["bash".into(), "-lc".into(), VITE_SCRIPT.into(), "bauxite-vite".into()],
            label: None,
            auto,
        },
        // The label carries the port, so the next Octane picks another one.
        Kind::Octane => {
            let mut s = Spawn::artisan(octane::start_args(dir, port), Some(port.to_string()));
            s.auto = auto;
            s
        }
    }
}

/// Which `Queues` a service runs in, and its key there.
enum Pool {
    Queues,
    Reverb,
    Extras,
}

fn pool(kind: Kind) -> Pool {
    match kind {
        Kind::Reverb => Pool::Reverb,
        Kind::Horizon | Kind::Queue => Pool::Queues,
        _ => Pool::Extras,
    }
}

pub fn extra_key(path: &str, kind: Kind) -> String {
    format!("{path}#{}", kind.id())
}

/// One detected service with its process, for the project's Auto-start tab.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceState {
    pub kind: Kind,
    pub command: &'static str,
    pub reason: String,
    /// Auto-start leaves it alone in this project.
    pub disabled: bool,
    /// The key its log lines and updates carry.
    pub key: String,
    pub worker: Option<WorkerInfo>,
}

/// Whether auto-start can see site visits in the chosen machine.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub machine: Option<String>,
    /// The visit log is in place and being read.
    pub watching: bool,
    pub error: Option<String>,
}

pub struct Autostart {
    pub queues: Arc<Queues>,
    pub reverbs: Arc<Queues>,
    pub extras: Arc<Queues>,
    /// Last request per project path (Unix seconds).
    last_seen: Mutex<HashMap<String, f64>>,
    /// The project last told to the UI as visited, and when.
    last_announced: Mutex<Option<(String, f64)>>,
    machine: Mutex<Option<String>>,
    tailer: Mutex<Option<Child>>,
    status: Mutex<Status>,
}

fn now() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0)
}

/// A site root in the machine (`/mnt/mac/Users/me/www/dine/public`) → the
/// project path the UI knows it by: the projects-folder child that holds it.
pub fn project_for(root: &Path, machine_dir: &str) -> Option<String> {
    let mac = Path::new(nginx::mac_path(machine_dir));
    let canon = root.canonicalize().ok();
    let rest = mac
        .strip_prefix(root)
        .ok()
        .or_else(|| canon.as_deref().and_then(|c| mac.strip_prefix(c).ok()))?;
    let name = rest.components().next()?.as_os_str();
    let dir = root.join(name);
    (dir.is_dir() && !name.to_string_lossy().starts_with('.')).then(|| dir.display().to_string())
}

impl Autostart {
    pub fn new(queues: Arc<Queues>, reverbs: Arc<Queues>) -> Self {
        Autostart {
            queues,
            reverbs,
            extras: Arc::new(Queues::default()),
            last_seen: Mutex::new(HashMap::new()),
            machine: Mutex::new(None),
            tailer: Mutex::new(None),
            last_announced: Mutex::new(None),
            status: Mutex::new(Status::default()),
        }
    }

    fn pool_of(&self, kind: Kind) -> (&Arc<Queues>, fn(&str, Kind) -> String) {
        match pool(kind) {
            Pool::Queues => (&self.queues, |p, _| p.to_string()),
            Pool::Reverb => (&self.reverbs, |p, _| p.to_string()),
            Pool::Extras => (&self.extras, extra_key),
        }
    }

    pub fn key(&self, path: &str, kind: Kind) -> String {
        (self.pool_of(kind).1)(path, kind)
    }

    pub fn worker(&self, path: &str, kind: Kind) -> Option<WorkerInfo> {
        let (q, key) = self.pool_of(kind);
        let k = key(path, kind);
        let w = q.list().into_iter().find(|w| w.path == k)?;
        // The queues pool holds either Horizon (labelled) or a plain worker.
        match kind {
            Kind::Horizon if w.queue.as_deref() != Some("horizon") => None,
            Kind::Queue if w.queue.as_deref() == Some("horizon") => None,
            _ => Some(w),
        }
    }

    pub fn log(&self, path: &str, kind: Kind) -> Vec<String> {
        let (q, key) = self.pool_of(kind);
        q.log(&key(path, kind))
    }

    pub fn states(&self, app: &AppHandle, path: &str) -> Vec<ServiceState> {
        let disabled = disabled_for(app, path);
        detect(Path::new(path))
            .into_iter()
            .map(|d| ServiceState {
                disabled: disabled.contains(&d.kind),
                key: self.key(path, d.kind),
                worker: self.worker(path, d.kind),
                kind: d.kind,
                command: d.command,
                reason: d.reason,
            })
            .collect()
    }

    /// Starts one service; `path` is the checked project folder on the Mac.
    pub fn start(&self, app: &AppHandle, machine: &str, path: &str, kind: Kind, auto: bool) -> Result<WorkerInfo, String> {
        let (q, key) = self.pool_of(kind);
        let key = key(path, kind);
        let (log_event, change_event) = match pool(kind) {
            Pool::Queues => ("queue-log", "queue-worker"),
            Pool::Reverb => ("reverb-log", "reverb-server"),
            Pool::Extras => ("autostart-log", "autostart-worker"),
        };
        let port = match kind {
            Kind::Reverb => self.reverb_port(machine, path)?,
            Kind::Octane => {
                let taken: Vec<u16> = self
                    .extras
                    .list()
                    .into_iter()
                    .filter(|w| w.running && w.path.ends_with("#octane") && w.path != key)
                    .filter_map(|w| w.queue?.parse().ok())
                    .collect();
                // A restart frees its own port first, so only look when it isn't running.
                let restart = self.worker(path, kind).is_some_and(|w| w.running);
                let bound = if restart { Vec::new() } else { octane::bound_ports(machine) };
                let port = octane::pick_port(Path::new(path), &taken, &bound)?;
                if !restart {
                    octane::clear_stale_state(machine, Path::new(path));
                }
                port
            }
            _ => 0,
        };
        let (a, b) = (app.clone(), app.clone());
        q.spawn(
            machine,
            &key,
            &orb::machine_path(path),
            spawn_spec(kind, auto, port, Path::new(path)),
            move |l: LogLine| {
                let _ = a.emit(log_event, l);
            },
            move |w: WorkerInfo| {
                let _ = b.emit(change_event, w);
            },
        )
        .inspect(|w| {
            let _ = app.emit(change_event, w.clone());
        })
    }

    /// The port Reverb starts on in `path`, or an error when it's taken.
    pub fn reverb_port(&self, machine: &str, path: &str) -> Result<u16, String> {
        let name = |p: &str| Path::new(p).file_name().map_or_else(|| p.to_string(), |n| n.to_string_lossy().into_owned());
        let taken: Vec<(u16, String)> = self
            .reverbs
            .list()
            .into_iter()
            .filter(|w| w.running && w.path != path)
            .filter_map(|w| Some((w.queue?.parse().ok()?, name(&w.path))))
            .collect();
        // A restart frees its own port first, so only look when it isn't running.
        let restart = self.worker(path, Kind::Reverb).is_some_and(|w| w.running);
        let bound = if restart { Vec::new() } else { octane::bound_ports(machine) };
        reverb::check_port(Path::new(path), &taken, &bound)
    }

    pub fn stop(&self, path: &str, kind: Kind) -> Result<WorkerInfo, String> {
        self.new_visit_next(path);
        let (q, key) = self.pool_of(kind);
        q.stop(&key(path, kind))
    }

    /// Makes the next request to `path` count as a new visit, so refreshing
    /// the site after a stop starts its services again instead of waiting
    /// out the idle time.
    pub fn new_visit_next(&self, path: &str) {
        self.last_seen.lock().unwrap().remove(path);
    }

    pub fn forget(&self, path: &str, kind: Kind) {
        let (q, key) = self.pool_of(kind);
        q.forget(&key(path, kind));
    }

    /// A request reached `path`. When it starts a new visit (first one, or
    /// the first after the idle time), start what the project uses.
    fn on_visit(&self, app: &AppHandle, machine: &str, path: &str, at: f64) {
        self.announce_visit(app, path, at);
        let prev = self.last_seen.lock().unwrap().insert(path.to_string(), at);
        if prev.is_some_and(|p| at - p < IDLE_SECS) {
            return;
        }
        let s = settings::load(&match crate::config_dir(app) {
            Ok(d) => d,
            Err(_) => return,
        });
        if !s.auto_services {
            return;
        }
        let disabled = disabled_for(app, path);
        for d in detect(Path::new(path)) {
            if disabled.contains(&d.kind) {
                continue;
            }
            let (q, key) = self.pool_of(d.kind);
            if q.is_running(&key(path, d.kind)) {
                continue;
            }
            if let Err(e) = self.start(app, machine, path, d.kind, true) {
                eprintln!("auto-start {} in {path}: {e}", d.kind.id());
            }
        }
    }

    /// Tells the UI a project's site was visited, so it lists it with the
    /// recently opened ones. A page load is many requests: send one event per
    /// switch to another project, or per `ANNOUNCE_SECS` on the same one.
    fn announce_visit(&self, app: &AppHandle, path: &str, at: f64) {
        const ANNOUNCE_SECS: f64 = 10.0;
        let mut last = self.last_announced.lock().unwrap();
        if last.as_ref().is_some_and(|(p, t)| p == path && at - t < ANNOUNCE_SECS) {
            return;
        }
        *last = Some((path.to_string(), at));
        drop(last);
        let _ = app.emit("site-visit", path);
    }

    /// Stops auto-started services of sites idle for `IDLE_SECS`.
    fn reap(&self) {
        let t = now();
        let seen = self.last_seen.lock().unwrap().clone();
        let idle = |path: &str| seen.get(path).is_none_or(|&s| t - s >= IDLE_SECS);
        for (q, of_key) in [
            (&self.queues, None),
            (&self.reverbs, None),
            (&self.extras, Some('#')),
        ] {
            for key in q.auto_running() {
                let path = match of_key {
                    Some(c) => key.rsplit_once(c).map(|(p, _)| p).unwrap_or(&key),
                    None => &key,
                };
                if idle(path) {
                    let _ = q.stop(&key);
                }
            }
        }
    }

    fn set_status(&self, app: &AppHandle, f: impl FnOnce(&mut Status)) {
        let s = {
            let mut st = self.status.lock().unwrap();
            f(&mut st);
            st.clone()
        };
        let _ = app.emit("autostart-status", s);
    }

    pub fn status(&self) -> Status {
        self.status.lock().unwrap().clone()
    }

    /// The machine whose visits to watch (None: stop watching).
    pub fn set_machine(&self, app: &AppHandle, machine: Option<String>) {
        {
            let mut m = self.machine.lock().unwrap();
            if *m == machine {
                return;
            }
            *m = machine.clone();
        }
        if let Some(mut c) = self.tailer.lock().unwrap().take() {
            let _ = c.kill();
        }
        self.set_status(app, |s| *s = Status { machine, watching: false, error: None });
    }

    /// Starts the watcher and the idle reaper threads. Call once.
    pub fn run(self: &Arc<Self>, app: AppHandle) {
        let me = Arc::clone(self);
        let a = app.clone();
        std::thread::spawn(move || me.watch_loop(&a));
        let me = Arc::clone(self);
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(30));
            me.reap();
        });
    }

    fn watch_loop(&self, app: &AppHandle) {
        let mut swept: Vec<String> = vec![];
        loop {
            let Some(machine) = self.machine.lock().unwrap().clone() else {
                std::thread::sleep(Duration::from_secs(2));
                continue;
            };
            // Services an earlier Bauxite left running are unknown to this one,
            // so a visit would start them a second time: stop them first.
            if !swept.contains(&machine) {
                match queue::sweep_orphans(&machine) {
                    Ok(n) => {
                        swept.push(machine.clone());
                        if n > 0 {
                            eprintln!("auto-start: stopped {n} processes left by an earlier Bauxite in {machine}");
                        }
                    }
                    Err(e) => eprintln!("auto-start: couldn't look for leftover processes in {machine}: {e}"),
                }
                // Once per machine too: older PHP installs lack the OPcache room
                // many projects need (see php.rs). Not fatal for auto-start.
                // It also stops PHP versions no site uses.
                match php::ensure_tuning(&machine) {
                    Ok(e) => {
                        if !e.tuned.is_empty() {
                            eprintln!("php: tuned PHP {} in {machine}", e.tuned.join(", "));
                        }
                        if !e.stopped.is_empty() {
                            eprintln!("php: stopped PHP {} in {machine} (no site uses it)", e.stopped.join(", "));
                        }
                    }
                    Err(e) => eprintln!("php: couldn't tune PHP in {machine}: {e}"),
                }
            }
            if let Err(e) = nginx::ensure_visit_log(&machine) {
                self.set_status(app, |s| {
                    s.watching = false;
                    s.error = Some(e);
                });
                self.wait_or_switch(&machine, 30);
                continue;
            }
            let child = orb::orb().and_then(|orb| {
                Command::new(orb)
                    .args(["-m", &machine, "bash", "-c", r#"exec sudo -n tail -n0 -F "$1" 2>/dev/null"#, "bauxite", nginx::VISIT_LOG])
                    .stdin(Stdio::null())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::null())
                    .spawn()
                    .map_err(|e| e.to_string())
            });
            let mut child = match child {
                Ok(c) => c,
                Err(e) => {
                    self.set_status(app, |s| {
                        s.watching = false;
                        s.error = Some(format!("Couldn't read the visit log: {e}"));
                    });
                    self.wait_or_switch(&machine, 10);
                    continue;
                }
            };
            let stdout = child.stdout.take().unwrap();
            *self.tailer.lock().unwrap() = Some(child);
            self.set_status(app, |s| {
                s.watching = true;
                s.error = None;
            });
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                let Some((at, dir)) = nginx::parse_visit(&line) else { continue };
                let root = settings::load(&match crate::config_dir(app) {
                    Ok(d) => d,
                    Err(_) => continue,
                })
                .projects_dir;
                let Some(path) = root.and_then(|r| project_for(Path::new(&r), dir)) else { continue };
                self.on_visit(app, &machine, &path, at);
            }
            if let Some(mut c) = self.tailer.lock().unwrap().take() {
                let _ = c.kill();
                let _ = c.wait();
            }
            self.set_status(app, |s| s.watching = false);
            self.wait_or_switch(&machine, 3);
        }
    }

    /// Sleeps up to `secs`, returning early when the machine changes.
    fn wait_or_switch(&self, machine: &str, secs: u64) {
        for _ in 0..secs * 4 {
            if self.machine.lock().unwrap().as_deref() != Some(machine) {
                return;
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    }

    pub fn stop_all(&self) {
        if let Some(mut c) = self.tailer.lock().unwrap().take() {
            let _ = c.kill();
        }
        self.extras.stop_all();
    }
}

/// The services auto-start leaves alone in `path`: the ones turned off, and
/// the opt-in ones not turned on.
fn disabled_for(app: &AppHandle, path: &str) -> Vec<Kind> {
    let Ok(dir) = crate::config_dir(app) else { return vec![] };
    disabled_in(&settings::load(&dir), path)
}

fn disabled_in(s: &settings::Settings, path: &str) -> Vec<Kind> {
    let list = |m: &std::collections::BTreeMap<String, Vec<String>>| -> Vec<Kind> {
        m.get(path).map(|v| v.iter().filter_map(|s| Kind::parse(s).ok()).collect()).unwrap_or_default()
    };
    let (off, on) = (list(&s.disabled_services), list(&s.enabled_services));
    Kind::ALL
        .into_iter()
        .filter(|k| if k.opt_in() { !on.contains(k) } else { off.contains(k) })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn project(name: &str, files: &[(&str, &str)]) -> PathBuf {
        let d = std::env::temp_dir().join(format!("bauxite-auto-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        for (f, body) in files {
            let p = d.join(f);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, body).unwrap();
        }
        d
    }

    fn kinds(d: &Path) -> Vec<Kind> {
        detect(d).into_iter().map(|d| d.kind).collect()
    }

    #[test]
    fn detects_a_dine_like_app() {
        let d = project(
            "dine",
            &[
                ("artisan", ""),
                ("composer.json", r#"{"require":{"laravel/reverb":"^1","laravel/horizon":"^5","laravel/pulse":"^1","laravel/octane":"^2"}}"#),
                (".env", "BROADCAST_CONNECTION=reverb\nQUEUE_CONNECTION=redis\nPULSE_INGEST_DRIVER=redis\nOCTANE_SERVER=frankenphp\n"),
                ("bootstrap/app.php", "->withSchedule(function (Schedule $schedule) {})"),
                ("package.json", r#"{"scripts":{"dev":"vite","build":"vite build"}}"#),
            ],
        );
        assert_eq!(kinds(&d), [Kind::Reverb, Kind::Horizon, Kind::Scheduler, Kind::Pulse, Kind::Vite, Kind::Octane]);
        assert!(uses_horizon(&d));
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn plain_queue_and_sync() {
        let d = project(
            "plain",
            &[
                ("artisan", ""),
                ("composer.json", r#"{"require":{"laravel/reverb":"^1","laravel/horizon":"^5"}}"#),
                (".env", "BROADCAST_CONNECTION=log\nQUEUE_CONNECTION=database\n"),
                ("routes/console.php", "Schedule::command('x')->daily();"),
            ],
        );
        // Reverb installed but not the broadcaster; Horizon needs redis.
        assert_eq!(kinds(&d), [Kind::Queue, Kind::Scheduler]);
        assert!(!uses_horizon(&d), "Horizon installed but the queue isn't redis");
        fs::write(d.join(".env"), "QUEUE_CONNECTION=sync\n").unwrap();
        assert_eq!(kinds(&d), [Kind::Scheduler]);
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn reads_vite_info() {
        let d = project(
            "vite",
            &[
                ("package.json", r#"{"scripts":{"dev":"vite"}}"#),
                ("node_modules/vite/package.json", r#"{"version":"8.0.12"}"#),
                ("vite.config.js", ""),
                ("public/hot", "https://dine.test:5173\n"),
            ],
        );
        let v = vite_info(&d);
        assert_eq!(v.dev_script.as_deref(), Some("vite"));
        assert_eq!(v.vite_version.as_deref(), Some("8.0.12"));
        assert_eq!(v.config_file.as_deref(), Some("vite.config.js"));
        assert_eq!(v.hot_url.as_deref(), Some("https://dine.test:5173"));
        assert!(v.has_node_modules);
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn only_laravel() {
        let d = project("node", &[("package.json", r#"{"scripts":{"dev":"vite"}}"#)]);
        assert!(detect(&d).is_empty());
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn maps_site_dirs_to_projects() {
        let d = project("root", &[("dine/artisan", "")]);
        let dine = Some(d.join("dine").display().to_string());
        assert_eq!(project_for(&d, &format!("/mnt/mac{}/dine", d.display())), dine);
        assert_eq!(project_for(&d, &format!("/mnt/mac{}/dine/public", d.display())), dine);
        assert_eq!(project_for(&d, &format!("/mnt/mac{}/nope", d.display())), None);
        assert_eq!(project_for(&d, "/mnt/mac/elsewhere/dine"), None);
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn only_horizon_starts_by_default() {
        let mut s = settings::Settings::default();
        let rest = [Kind::Reverb, Kind::Queue, Kind::Scheduler, Kind::Pulse, Kind::Vite, Kind::Octane];
        assert_eq!(disabled_in(&s, "/p"), rest);
        s.disabled_services.insert("/p".into(), vec!["horizon".into(), "reverb".into()]);
        s.enabled_services.insert("/p".into(), vec!["vite".into(), "scheduler".into()]);
        assert_eq!(disabled_in(&s, "/p"), [Kind::Reverb, Kind::Horizon, Kind::Queue, Kind::Pulse, Kind::Octane]);
        assert_eq!(disabled_in(&s, "/other"), rest);
    }

    #[test]
    fn kinds_round_trip() {
        for k in Kind::ALL {
            assert_eq!(Kind::parse(k.id()), Ok(k));
        }
        assert!(Kind::parse("nginx").is_err());
    }
}
