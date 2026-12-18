//! Laravel projects: when `.env` changes, run `php artisan config:cache` in the
//! machine, so the cached config never lags behind the file.
//!
//! Polls `.env` of every Laravel project in the projects folder (a stat per
//! project, cheap) instead of using FSEvents, so it needs no extra dependency
//! and follows the projects folder and machine as they change in settings.

use crate::orb;
use crate::projects::{self, Kind};
use crate::settings;
use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};
use tauri::{AppHandle, Emitter};

const TICK: Duration = Duration::from_millis(1500);

/// What the UI shows after a run (`env-cache` event).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheEvent {
    pub path: String,
    pub name: String,
    /// `running`, `done` or `failed`.
    pub state: &'static str,
    pub message: Option<String>,
}

/// `.env` as last seen: modification time and size.
type Stamp = (SystemTime, u64);

fn stamp(dir: &Path) -> Option<Stamp> {
    let m = fs::metadata(dir.join(".env")).ok()?;
    Some((m.modified().ok()?, m.len()))
}

/// What to do with one project's `.env` on this tick.
#[derive(Debug, PartialEq)]
enum Step {
    Nothing,
    /// Changed since the last tick: wait one more so an editor's save settles.
    Wait,
    Run,
}

#[derive(Default)]
struct Track {
    /// Stamp after the last run (or when first seen).
    applied: Option<Stamp>,
    /// Stamp on the previous tick.
    last: Option<Stamp>,
}

impl Track {
    fn step(&mut self, now: Option<Stamp>, first: bool) -> Step {
        let prev = std::mem::replace(&mut self.last, now);
        if first {
            self.applied = now;
            return Step::Nothing;
        }
        if now == self.applied || now.is_none() {
            // Unchanged, or `.env` deleted (nothing to cache from).
            if now.is_none() {
                self.applied = None;
            }
            return Step::Nothing;
        }
        if prev != now {
            return Step::Wait;
        }
        self.applied = now;
        Step::Run
    }
}

#[derive(Default)]
pub struct EnvWatch {
    tracks: Mutex<HashMap<String, Track>>,
    /// Projects with a `config:cache` in flight → whether `.env` changed
    /// again meanwhile (then it runs once more).
    inflight: Mutex<HashMap<String, bool>>,
}

impl EnvWatch {
    /// Starts the polling thread. Call once.
    pub fn run(self: &Arc<Self>, app: AppHandle) {
        let me = Arc::clone(self);
        std::thread::spawn(move || loop {
            me.tick(&app);
            std::thread::sleep(TICK);
        });
    }

    fn tick(self: &Arc<Self>, app: &AppHandle) {
        let Ok(dir) = crate::config_dir(app) else { return };
        let s = settings::load(&dir);
        let (Some(root), Some(machine)) = (s.projects_dir, s.machine) else { return };
        let mut tracks = self.tracks.lock().unwrap();
        let laravel = laravel_projects(Path::new(&root));
        tracks.retain(|p, _| laravel.iter().any(|(x, _)| x == p));
        for (path, name) in laravel {
            let now = stamp(Path::new(&path));
            let first = !tracks.contains_key(&path);
            let step = tracks.entry(path.clone()).or_default().step(now, first);
            // Turned off: keep tracking, so turning it on doesn't fire for old edits.
            if step == Step::Run && s.auto_config_cache {
                self.cache(app, &machine, &path, &name);
            }
        }
    }

    fn cache(self: &Arc<Self>, app: &AppHandle, machine: &str, path: &str, name: &str) {
        {
            let mut f = self.inflight.lock().unwrap();
            if let Some(again) = f.get_mut(path) {
                *again = true;
                return;
            }
            f.insert(path.to_string(), false);
        }
        let me = Arc::clone(self);
        let (app, machine, path, name) = (app.clone(), machine.to_string(), path.to_string(), name.to_string());
        std::thread::spawn(move || loop {
            let emit = |state, message| {
                let _ = app.emit("env-cache", CacheEvent { path: path.clone(), name: name.clone(), state, message });
            };
            emit("running", None);
            match run_cache(&machine, &path) {
                Ok(()) => emit("done", None),
                Err(e) => emit("failed", Some(e)),
            }
            // Changed again mid-run: cache once more, with the latest file.
            let mut f = me.inflight.lock().unwrap();
            match f.get_mut(&path) {
                Some(again) if *again => *again = false,
                _ => {
                    f.remove(&path);
                    break;
                }
            }
        });
    }
}

/// Laravel projects in the projects folder as (path, name), like `projects::scan`
/// but only stat-ing `artisan` and `Cargo.toml`.
fn laravel_projects(root: &Path) -> Vec<(String, String)> {
    let Ok(entries) = fs::read_dir(root) else { return vec![] };
    entries
        .filter_map(Result::ok)
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            let p = e.path();
            (!name.starts_with('.') && projects::detect(&p) == Kind::Laravel).then(|| (p.display().to_string(), name))
        })
        .collect()
}

/// `php artisan config:cache` in the project, inside the machine.
pub fn run_cache(machine: &str, path: &str) -> Result<(), String> {
    let mut last = String::new();
    orb::stream_script(
        machine,
        r#"cd "$1" && exec php artisan config:cache --no-interaction"#,
        &[&orb::machine_path(path)],
        |l| last = l,
    )
    .map_err(|e| if last.is_empty() { e } else { last })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn st(secs: u64, len: u64) -> Option<Stamp> {
        Some((SystemTime::UNIX_EPOCH + Duration::from_secs(secs), len))
    }

    #[test]
    fn runs_once_after_a_change_settles() {
        let mut t = Track::default();
        assert_eq!(t.step(st(1, 10), true), Step::Nothing); // first sight: no run
        assert_eq!(t.step(st(1, 10), false), Step::Nothing);
        assert_eq!(t.step(st(2, 11), false), Step::Wait); // just saved
        assert_eq!(t.step(st(3, 12), false), Step::Wait); // still being written
        assert_eq!(t.step(st(3, 12), false), Step::Run); // settled
        assert_eq!(t.step(st(3, 12), false), Step::Nothing); // once
    }

    #[test]
    fn deleted_then_recreated() {
        let mut t = Track::default();
        t.step(st(1, 10), true);
        assert_eq!(t.step(None, false), Step::Nothing);
        assert_eq!(t.step(st(5, 10), false), Step::Wait);
        assert_eq!(t.step(st(5, 10), false), Step::Run);
    }

    #[test]
    fn env_created_later_runs() {
        let mut t = Track::default();
        assert_eq!(t.step(None, true), Step::Nothing);
        assert_eq!(t.step(st(1, 3), false), Step::Wait);
        assert_eq!(t.step(st(1, 3), false), Step::Run);
    }
}
