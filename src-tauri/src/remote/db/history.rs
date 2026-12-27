//! SQL run in the Database tab, per server and project, oldest first, in
//! `db-history.json` in the app's config folder.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Mutex;

const MAX: usize = 200;
const MAX_LEN: usize = 20_000;

type Store = BTreeMap<String, Vec<String>>;

static LOCK: Mutex<()> = Mutex::new(());

fn load(dir: &Path) -> Store {
    std::fs::read_to_string(dir.join("db-history.json")).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

fn edit(dir: &Path, f: impl FnOnce(&mut Store)) {
    let _one = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut all = load(dir);
    f(&mut all);
    let (file, tmp) = (dir.join("db-history.json"), dir.join("db-history.json.tmp"));
    let _ = std::fs::create_dir_all(dir);
    if serde_json::to_string(&all).is_ok_and(|json| std::fs::write(&tmp, json).is_ok()) {
        let _ = std::fs::rename(&tmp, file);
    }
}

pub fn list(dir: &Path, job: &str) -> Vec<String> {
    load(dir).remove(job).unwrap_or_default()
}

/// Keeps `sql` as the latest, once; nothing with a password in it is kept.
pub fn add(dir: &Path, job: &str, sql: &str) {
    let sql = sql.trim();
    if sql.len() > MAX_LEN || !super::query::keepable(sql) {
        return;
    }
    edit(dir, |all| {
        let l = all.entry(job.to_string()).or_default();
        l.retain(|x| x != sql);
        l.push(sql.to_string());
        let extra = l.len().saturating_sub(MAX);
        l.drain(..extra);
    });
}

/// Forgets a deleted server's.
pub fn clear(dir: &Path, server_id: &str) {
    if dir.join("db-history.json").exists() {
        edit(dir, |all| all.retain(|k, _| !k.starts_with(&format!("{server_id}|"))));
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn keeps_the_latest_once() {
        let dir = std::env::temp_dir().join(format!("bx-dbh-{}", std::process::id()));
        for q in ["SELECT 1", "SELECT 2", "SELECT 1", "SET PASSWORD = 'x'"] {
            super::add(&dir, "a|/p", q);
        }
        super::add(&dir, "ab|", "SELECT 3");
        assert_eq!(super::list(&dir, "a|/p"), ["SELECT 2", "SELECT 1"]);
        super::clear(&dir, "a");
        assert!(super::list(&dir, "a|/p").is_empty() && super::list(&dir, "ab|").len() == 1);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
