//! The projects folder: each direct subfolder is a project, served later at `<host>.test`.

use crate::catalog::ProjectNeeds;
use serde::Serialize;
use std::fs;
use std::path::Path;

#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
#[serde(rename_all = "kebab-case")]
pub enum Kind {
    /// Laravel for Rust (`Cargo.toml` names the `laravel-rust` crate).
    LaravelRust,
    Rust,
    Laravel,
    Php,
    Node,
    Static,
    Unknown,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub name: String,
    pub path: String,
    pub kind: Kind,
    pub has_package_json: bool,
    /// `composer.json` requires `laravel/reverb`.
    pub has_reverb: bool,
    /// `composer.json` requires `laravel/octane`.
    pub has_octane: bool,
    /// Queues run with Horizon (`laravel/horizon` and `QUEUE_CONNECTION=redis`).
    pub has_horizon: bool,
    /// The `dev` script in `package.json` (`vite`…), when there is one.
    pub dev_script: Option<String>,
    /// `<host>.test`, or None when the folder name can't be a hostname.
    pub host: Option<String>,
}

/// Folder name → hostname: lowercase letters, digits, hyphens and underscores
/// (underscores become hyphens). Capitals or spaces are skipped, as in orb-dev.
pub fn host_for(name: &str) -> Option<String> {
    let ok = !name.is_empty()
        && name.len() <= 63
        && name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
        && !name.starts_with(['-', '_'])
        && !name.ends_with(['-', '_']);
    ok.then(|| format!("{}.test", name.replace('_', "-")))
}

/// The `dev` script of `package.json`.
pub fn dev_script(dir: &Path) -> Option<String> {
    let text = fs::read_to_string(dir.join("package.json")).ok()?;
    let json = serde_json::from_str::<serde_json::Value>(&text).ok()?;
    json.pointer("/scripts/dev")?.as_str().map(str::to_string)
}

/// The packages `composer.json` lists in `require` and `require-dev`.
pub fn composer_packages(dir: &Path) -> Vec<String> {
    let Ok(text) = fs::read_to_string(dir.join("composer.json")) else { return vec![] };
    let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) else { return vec![] };
    ["require", "require-dev"]
        .iter()
        .filter_map(|k| json.get(k).and_then(|r| r.as_object()))
        .flat_map(|o| o.keys().cloned())
        .collect()
}

/// Whether `composer.json` lists `laravel/reverb` in `require` or `require-dev`.
pub fn has_reverb(dir: &Path) -> bool {
    composer_packages(dir).iter().any(|p| p == "laravel/reverb")
}

pub fn detect(dir: &Path) -> Kind {
    let has = |f: &str| dir.join(f).exists();
    if has("Cargo.toml") {
        let cargo = fs::read_to_string(dir.join("Cargo.toml")).unwrap_or_default();
        return if cargo.contains("laravel-rust") { Kind::LaravelRust } else { Kind::Rust };
    }
    if has("artisan") {
        return Kind::Laravel;
    }
    if has("composer.json") || has("index.php") || has("public/index.php") {
        return Kind::Php;
    }
    if has("package.json") {
        return Kind::Node;
    }
    if has("index.html") || has("public/index.html") {
        return Kind::Static;
    }
    Kind::Unknown
}

/// The URL of the project's `origin`, from `.git/config`.
pub fn origin(project: &Path) -> Option<String> {
    let text = fs::read_to_string(project.join(".git/config")).ok()?;
    let mut here = false;
    text.lines().map(str::trim).find_map(|l| {
        if l.starts_with('[') {
            here = l == "[remote \"origin\"]";
        }
        let (k, v) = l.split_once('=')?;
        (here && k.trim() == "url").then(|| v.trim().to_string())
    })
}

pub fn scan(root: &Path) -> Result<Vec<Project>, String> {
    let entries = fs::read_dir(root).map_err(|e| format!("can't read {}: {e}", root.display()))?;
    let mut projects: Vec<Project> = entries
        .filter_map(Result::ok)
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') {
                return None;
            }
            let path = e.path();
            Some(Project {
                host: host_for(&name),
                kind: detect(&path),
                has_package_json: path.join("package.json").exists(),
                has_reverb: has_reverb(&path),
                has_octane: crate::octane::has_octane(&path),
                has_horizon: crate::autostart::uses_horizon(&path),
                dev_script: dev_script(&path),
                path: path.display().to_string(),
                name,
            })
        })
        .collect();
    projects.sort_by_key(|p| p.name.to_lowercase());
    Ok(projects)
}

pub fn needs(projects: &[Project]) -> ProjectNeeds {
    let any = |f: &dyn Fn(&Project) -> bool| projects.iter().any(f);
    ProjectNeeds {
        php: any(&|p| matches!(p.kind, Kind::Laravel | Kind::Php)),
        node: any(&|p| p.has_package_json),
        rust: any(&|p| matches!(p.kind, Kind::LaravelRust | Kind::Rust)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hosts() {
        assert_eq!(host_for("event_demo").as_deref(), Some("event-demo.test"));
        assert_eq!(host_for("app2").as_deref(), Some("app2.test"));
        assert_eq!(host_for("MyApp"), None);
        assert_eq!(host_for("my app"), None);
        assert_eq!(host_for("-x"), None);
    }

    #[test]
    fn scans_and_detects() {
        let root = std::env::temp_dir().join(format!("bauxite-scan-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let mk = |name: &str, files: &[(&str, &str)]| {
            let d = root.join(name);
            fs::create_dir_all(d.join("public")).unwrap();
            for (f, body) in files {
                fs::write(d.join(f), body).unwrap();
            }
        };
        mk("shop", &[("artisan", ""), ("package.json", "{}"), ("composer.json", r#"{"require":{"laravel/reverb":"^1.0"}}"#)]);
        mk("vuex5_rust", &[("Cargo.toml", "[dependencies]\nlaravel-rust = \"1\"\n")]);
        mk("cli", &[("Cargo.toml", "[package]\nname = \"cli\"\n")]);
        mk("site", &[("index.html", "")]);
        mk(".hidden", &[]);
        fs::write(root.join("notes.txt"), "").unwrap();

        let p = scan(&root).unwrap();
        let names: Vec<_> = p.iter().map(|p| p.name.as_str()).collect();
        assert_eq!(names, ["cli", "shop", "site", "vuex5_rust"]);
        let kind = |n: &str| p.iter().find(|p| p.name == n).unwrap().kind;
        assert_eq!(kind("shop"), Kind::Laravel);
        assert_eq!(kind("vuex5_rust"), Kind::LaravelRust);
        assert_eq!(kind("cli"), Kind::Rust);
        assert_eq!(kind("site"), Kind::Static);
        let reverb = |n: &str| p.iter().find(|p| p.name == n).unwrap().has_reverb;
        assert!(reverb("shop"));
        assert!(!reverb("cli"));
        assert_eq!(needs(&p), ProjectNeeds { php: true, node: true, rust: true });
        fs::remove_dir_all(&root).unwrap();
    }
}
