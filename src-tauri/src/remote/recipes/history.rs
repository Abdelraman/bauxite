//! Past runs, in `recipe-runs/` in the app's config folder: `<id>.json` (what ran and how
//! each step ended) and `<id>.log` (its output, secrets already hidden).

use super::model::Values;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

/// Runs kept per server.
const KEEP: usize = 20;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum State {
    #[default]
    Pending,
    Running,
    Ok,
    Failed,
    Stopped,
    Skipped,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct StepRun {
    pub title: String,
    pub state: State,
    pub code: Option<u32>,
    /// Milliseconds.
    pub duration: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Upload {
    pub name: String,
    pub sent: u64,
    pub total: u64,
}

/// The app a run put on the server, ready to link to a project.
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct AppLink {
    pub repo: String,
    pub remote_path: String,
    pub log_file: String,
    pub deploy_steps: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Run {
    pub id: String,
    pub recipe_id: String,
    pub recipe_name: String,
    pub server_id: String,
    pub server_label: String,
    /// Milliseconds since 1970.
    pub started_at: u64,
    pub ended_at: Option<u64>,
    pub state: State,
    /// Why it failed.
    pub message: Option<String>,
    /// The step it started from (a retry skips the ones already done).
    pub from: usize,
    pub steps: Vec<StepRun>,
    pub upload: Option<Upload>,
    /// The form's values, for next time. Never a secret.
    pub values: Values,
    /// The server it added (or updated): the app's own login.
    pub saved_server: Option<String>,
    pub link: Option<AppLink>,
    /// Things worth knowing after it worked.
    pub notes: Vec<String>,
}

fn folder(config_dir: &Path) -> PathBuf {
    config_dir.join("recipe-runs")
}

/// Ids name files, so only ids Bauxite makes are taken.
fn safe(id: &str) -> bool {
    !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

fn private(path: &Path, text: &str) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, text).map_err(|e| e.to_string())?;
    let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    fs::rename(&tmp, path).map_err(|e| e.to_string())
}

pub fn save(config_dir: &Path, run: &Run, log: Option<&str>) -> Result<(), String> {
    let dir = folder(config_dir);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    if let Some(log) = log {
        private(&dir.join(format!("{}.log", run.id)), log)?;
    }
    private(&dir.join(format!("{}.json", run.id)), &serde_json::to_string(run).map_err(|e| e.to_string())?)?;
    let mine: Vec<Run> = list(config_dir).into_iter().filter(|r| r.server_id == run.server_id).collect();
    for old in mine.iter().skip(KEEP) {
        remove(config_dir, &old.id);
    }
    Ok(())
}

fn remove(config_dir: &Path, id: &str) {
    for ext in ["json", "log"] {
        let _ = fs::remove_file(folder(config_dir).join(format!("{id}.{ext}")));
    }
}

/// Every kept run, newest first.
pub fn list(config_dir: &Path) -> Vec<Run> {
    let mut all: Vec<Run> = fs::read_dir(folder(config_dir))
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
        .filter_map(|e| serde_json::from_str(&fs::read_to_string(e.path()).ok()?).ok())
        .filter(|r: &Run| safe(&r.id))
        .collect();
    all.sort_by_key(|r| std::cmp::Reverse(r.started_at));
    all
}

pub fn log(config_dir: &Path, id: &str) -> String {
    if !safe(id) {
        return String::new();
    }
    fs::read_to_string(folder(config_dir).join(format!("{id}.log"))).unwrap_or_default()
}

/// Forgets a deleted server's runs.
pub fn clear(config_dir: &Path, server_id: &str) {
    for r in list(config_dir).iter().filter(|r| r.server_id == server_id) {
        remove(config_dir, &r.id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_the_newest_runs_of_each_server() {
        let dir = std::env::temp_dir().join(format!("bauxite-runs-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let run = |id: String, server: &str, at| Run { id, server_id: server.into(), started_at: at, ..Default::default() };
        save(&dir, &run("other".into(), "b", 0), None).unwrap();
        for i in 0..KEEP + 3 {
            save(&dir, &run(format!("r{i}"), "a", i as u64), Some("hi")).unwrap();
        }
        let all = list(&dir);
        assert_eq!(all.len(), KEEP + 1);
        assert_eq!(all[0].id, format!("r{}", KEEP + 2));
        assert_eq!(log(&dir, "r0"), "");
        assert_eq!(log(&dir, "r5"), "hi");
        assert_eq!(log(&dir, "../recipe-runs/r5"), "");
        clear(&dir, "a");
        assert_eq!(list(&dir).len(), 1);
        let _ = fs::remove_dir_all(&dir);
    }
}
