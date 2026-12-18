//! Commands typed in a server's SSH terminal, for the terminal's suggestions.
//!
//! Kept per server id in `remote-history.json` in the app's config folder, newest
//! last. Loaded once and kept in memory; writes are batched so every Enter doesn't
//! rewrite the file.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

const MAX: usize = 5000;
const MAX_LEN: usize = 1000;
const SAVE_DELAY: Duration = Duration::from_secs(2);

type Store = BTreeMap<String, Vec<String>>;

struct State {
    file: Option<PathBuf>,
    all: Store,
    /// A save is scheduled.
    pending: bool,
}

fn state() -> &'static Mutex<State> {
    static S: OnceLock<Mutex<State>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(State { file: None, all: Store::new(), pending: false }))
}

fn loaded(config_dir: &Path) -> std::sync::MutexGuard<'static, State> {
    let mut s = state().lock().unwrap_or_else(|e| e.into_inner());
    if s.file.is_none() {
        let file = config_dir.join("remote-history.json");
        s.all = fs::read_to_string(&file).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
        s.file = Some(file);
    }
    s
}

fn write(s: &State) {
    let Some(file) = &s.file else { return };
    if let Some(dir) = file.parent() {
        let _ = fs::create_dir_all(dir);
    }
    if let Ok(json) = serde_json::to_string(&s.all) {
        // Write beside it and rename, so a crash mid-write never leaves half a file.
        let tmp = file.with_extension("json.tmp");
        if fs::write(&tmp, json).is_ok() {
            let _ = fs::rename(&tmp, file);
        }
    }
}

fn schedule(s: &mut State) {
    if s.pending {
        return;
    }
    s.pending = true;
    std::thread::spawn(|| {
        std::thread::sleep(SAVE_DELAY);
        let mut s = state().lock().unwrap_or_else(|e| e.into_inner());
        s.pending = false;
        write(&s);
    });
}

pub fn list(config_dir: &Path, id: &str) -> Vec<String> {
    loaded(config_dir).all.get(id).cloned().unwrap_or_default()
}

/// Remembers a command; a leading space keeps it out (like bash's `HISTCONTROL=ignorespace`).
pub fn add(config_dir: &Path, id: &str, command: &str) {
    if command.starts_with(' ') {
        return;
    }
    let cmd = command.trim();
    if cmd.is_empty() || cmd.len() > MAX_LEN || id.is_empty() {
        return;
    }
    let mut s = loaded(config_dir);
    let list = s.all.entry(id.to_string()).or_default();
    list.retain(|c| c != cmd);
    list.push(cmd.to_string());
    if list.len() > MAX {
        let extra = list.len() - MAX;
        list.drain(..extra);
    }
    schedule(&mut s);
}

/// Forgets one server's commands, or every server's with `None`.
pub fn clear(config_dir: &Path, id: Option<&str>) {
    let mut s = loaded(config_dir);
    match id {
        Some(id) => {
            s.all.remove(id);
        }
        None => s.all.clear(),
    }
    write(&s);
}
