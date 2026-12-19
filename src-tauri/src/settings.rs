//! App settings, saved as JSON in the app's config folder.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// The folder whose subfolders are projects.
    pub projects_dir: Option<String>,
    /// The OrbStack machine Bauxite manages.
    pub machine: Option<String>,
    /// Terminal commands pinned above the terminal, by project kind (`laravel`, `laravel-rust`…):
    /// every project of a kind shares one list.
    #[serde(deserialize_with = "favorites_by_kind")]
    pub favorites: BTreeMap<String, Vec<String>>,
    /// Interface text size in px; `None` is the default (14).
    pub ui_font_size: Option<u8>,
    /// Terminal text size in px; `None` is the default (13).
    pub terminal_font_size: Option<u8>,
    /// Terminal line height as a multiple of the text size; `None` is the default (1.25).
    pub terminal_line_height: Option<f32>,
    /// Start a project's services (Reverb, Horizon…) on its first site visit.
    #[serde(default = "yes")]
    pub auto_services: bool,
    /// Services auto-start leaves alone, by project path (`reverb`, `horizon`, `vite`…).
    pub disabled_services: BTreeMap<String, Vec<String>>,
    /// Opt-in services (Vite, Octane) turned on for auto-start, by project path.
    pub enabled_services: BTreeMap<String, Vec<String>>,
    /// Laravel projects: run `php artisan config:cache` when `.env` changes.
    #[serde(default = "yes")]
    pub auto_config_cache: bool,
    /// `https://<folder>.test` is set up (DNS, certificate, nginx); the watcher keeps it current.
    pub sites_enabled: bool,
    /// Download new Bauxite versions in the background, ready to install on restart.
    #[serde(default = "yes")]
    pub auto_update: bool,
    /// Where the app's menu sits: `side` (a sidebar on the left) or `top` (a bar across the window).
    #[serde(default = "side")]
    pub nav_layout: String,
    /// Colours: `system` (follow macOS), `light` or `dark`.
    #[serde(default = "system")]
    pub theme: String,
}

fn system() -> String {
    "system".into()
}

/// The themes the UI knows.
pub fn check_theme(v: &str) -> Result<String, String> {
    match v {
        "system" | "light" | "dark" => Ok(v.to_string()),
        _ => Err(format!("Unknown theme: {v}")),
    }
}

fn side() -> String {
    "side".into()
}

/// The menu layouts the UI knows.
pub fn check_nav_layout(v: &str) -> Result<String, String> {
    match v {
        "side" | "top" => Ok(v.to_string()),
        _ => Err(format!("Unknown menu layout: {v}")),
    }
}

fn yes() -> bool {
    true
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            projects_dir: None,
            machine: None,
            favorites: BTreeMap::new(),
            ui_font_size: None,
            terminal_font_size: None,
            terminal_line_height: None,
            auto_services: true,
            disabled_services: BTreeMap::new(),
            enabled_services: BTreeMap::new(),
            auto_config_cache: true,
            sites_enabled: false,
            auto_update: true,
            nav_layout: side(),
            theme: system(),
        }
    }
}

/// A line height from 1.0 to 2.0, kept to two decimals.
pub fn check_line_height(v: Option<f32>) -> Result<Option<f32>, String> {
    match v {
        Some(n) if !(1.0..=2.0).contains(&n) || !n.is_finite() => {
            Err("Terminal line height must be between 1.0 and 2.0".into())
        }
        Some(n) => Ok(Some((n * 100.0).round() / 100.0)),
        None => Ok(None),
    }
}

pub const UI_FONT_RANGE: std::ops::RangeInclusive<u8> = 11..=20;
pub const TERMINAL_FONT_RANGE: std::ops::RangeInclusive<u8> = 9..=28;

/// Checks a font size against its allowed range.
pub fn check_size(v: Option<u8>, range: std::ops::RangeInclusive<u8>, what: &str) -> Result<Option<u8>, String> {
    match v {
        Some(n) if !range.contains(&n) => Err(format!(
            "{what} must be between {} and {} px",
            range.start(),
            range.end()
        )),
        _ => Ok(v),
    }
}

/// The project kinds favorites are kept for, as `projects::Kind` serializes them.
pub const KINDS: [&str; 7] = ["laravel-rust", "rust", "laravel", "php", "node", "static", "unknown"];

pub fn check_kind(kind: &str) -> Result<(), String> {
    if KINDS.contains(&kind) {
        Ok(())
    } else {
        Err(format!("Unknown project kind: {kind}"))
    }
}

/// Reads favorites by kind. Older settings kept one list for every project, made of
/// Laravel commands (`php artisan …`); that list becomes the Laravel list only.
fn favorites_by_kind<'de, D: serde::Deserializer<'de>>(d: D) -> Result<BTreeMap<String, Vec<String>>, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Stored {
        ByKind(BTreeMap<String, Vec<String>>),
        Shared(Vec<String>),
    }
    Ok(match Stored::deserialize(d)? {
        Stored::ByKind(m) => m,
        Stored::Shared(list) if list.is_empty() => BTreeMap::new(),
        Stored::Shared(list) => BTreeMap::from([("laravel".to_string(), list)]),
    })
}

/// A favorite is one line of shell, 1–300 characters.
pub fn clean_favorites(list: Vec<String>) -> Result<Vec<String>, String> {
    if list.len() > 40 {
        return Err("Keep up to 40 favorite commands".into());
    }
    let mut out: Vec<String> = vec![];
    for c in list {
        let c = c.trim().to_string();
        if c.is_empty() || c.len() > 300 || c.contains(['\n', '\r']) {
            return Err(format!("Not a single-line command: {c:?}"));
        }
        if !out.contains(&c) {
            out.push(c);
        }
    }
    Ok(out)
}

pub fn file(config_dir: &Path) -> PathBuf {
    config_dir.join("settings.json")
}

/// Missing or unreadable settings give the defaults, with `~/www` as the
/// projects folder when it exists.
pub fn load(config_dir: &Path) -> Settings {
    let mut s: Settings = fs::read_to_string(file(config_dir))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default();
    if s.projects_dir.is_none() {
        s.projects_dir = std::env::var("HOME")
            .ok()
            .map(|h| format!("{h}/www"))
            .filter(|p| Path::new(p).is_dir());
    }
    s
}

pub fn save(config_dir: &Path, s: &Settings) -> Result<(), String> {
    fs::create_dir_all(config_dir).map_err(|e| e.to_string())?;
    let json = serde_json::to_string_pretty(s).map_err(|e| e.to_string())?;
    fs::write(file(config_dir), json).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip() {
        let dir = std::env::temp_dir().join(format!("bauxite-settings-{}", std::process::id()));
        let s = Settings {
            projects_dir: Some("/tmp/x".into()),
            machine: Some("ubuntu".into()),
            favorites: BTreeMap::from([("laravel".into(), vec!["php artisan migrate:fresh --seed".into()])]),
            ui_font_size: Some(15),
            terminal_font_size: Some(14),
            terminal_line_height: Some(1.4),
            auto_services: false,
            disabled_services: BTreeMap::from([("/tmp/x/shop".into(), vec!["horizon".into()])]),
            enabled_services: BTreeMap::from([("/tmp/x/shop".into(), vec!["vite".into()])]),
            auto_config_cache: false,
            sites_enabled: true,
            auto_update: false,
            nav_layout: "top".into(),
            theme: "dark".into(),
        };
        save(&dir, &s).unwrap();
        assert_eq!(load(&dir), s);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn auto_services_on_by_default() {
        let s: Settings = serde_json::from_str(r#"{"machine":"ubuntu"}"#).unwrap();
        assert!(s.auto_services);
        assert!(Settings::default().auto_services);
        assert!(s.auto_config_cache && Settings::default().auto_config_cache);
        assert!(s.auto_update && Settings::default().auto_update);
    }

    #[test]
    fn sizes() {
        assert_eq!(check_size(Some(14), UI_FONT_RANGE, "x"), Ok(Some(14)));
        assert_eq!(check_size(None, UI_FONT_RANGE, "x"), Ok(None));
        assert!(check_size(Some(40), TERMINAL_FONT_RANGE, "x").is_err());
        assert_eq!(check_line_height(Some(1.333)), Ok(Some(1.33)));
        assert!(check_line_height(Some(0.5)).is_err());
        assert!(check_line_height(Some(f32::NAN)).is_err());
    }

    #[test]
    fn favorites() {
        let f = clean_favorites(vec![" npm run dev ".into(), "npm run dev".into(), "ls".into()]).unwrap();
        assert_eq!(f, ["npm run dev", "ls"]);
        assert!(clean_favorites(vec!["a\nb".into()]).is_err());
        assert!(clean_favorites(vec!["  ".into()]).is_err());
    }

    #[test]
    fn favorites_by_kind() {
        let s: Settings = serde_json::from_str(r#"{"favorites":{"laravel":["php artisan test"],"rust":["cargo run"]}}"#).unwrap();
        assert_eq!(s.favorites["laravel"], ["php artisan test"]);
        assert_eq!(s.favorites["rust"], ["cargo run"]);
        assert!(check_kind("laravel-rust").is_ok() && check_kind("nope").is_err());
    }

    #[test]
    fn shared_favorites_become_laravel_only() {
        let s: Settings = serde_json::from_str(r#"{"machine":"ubuntu","favorites":["php artisan config:cache"]}"#).unwrap();
        assert_eq!(s.machine.as_deref(), Some("ubuntu"));
        assert_eq!(s.favorites.len(), 1);
        assert_eq!(s.favorites["laravel"], ["php artisan config:cache"]);
        assert!(!s.favorites.contains_key("laravel-rust"));
        let empty: Settings = serde_json::from_str(r#"{"favorites":[]}"#).unwrap();
        assert!(empty.favorites.is_empty());
    }
}
