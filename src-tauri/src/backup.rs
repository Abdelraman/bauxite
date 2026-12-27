//! Settings' full backup: everything worth taking to another Mac, in one file encrypted
//! with a password (the envelope is `remote::transfer`'s).
//!
//! It's made of groups, each chosen on its own when exporting and importing. Per-project
//! choices are keyed by the project's folder name, and the projects folder is kept as
//! `~/…`, since paths differ between Macs. Importing merges: nothing here is deleted.
//!
//! Left out: certificates and `.test` domains (each Mac makes and trusts its own; the file
//! only remembers they were on), and histories.

use crate::autostart::Kind;
use crate::remote::config::{self, key_account, Auth};
use crate::remote::store::Store;
use crate::remote::transfer::{self, Bundle};
use crate::settings::{self, Settings};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;

pub const FORMAT: &str = "bauxite-backup";

/// The groups to export or import.
#[derive(Deserialize, Default, Clone, Copy)]
#[serde(rename_all = "camelCase", default)]
pub struct Groups {
    pub appearance: bool,
    pub behavior: bool,
    pub favorites: bool,
    pub services: bool,
    pub servers: bool,
    pub workspace: bool,
}

/// What's inside, once decrypted. A group that wasn't exported is `None`.
#[derive(Serialize, Deserialize, Default, Clone, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct Backup {
    pub appearance: Option<Appearance>,
    pub behavior: Option<Behavior>,
    /// Pinned commands by project kind.
    pub favorites: Option<BTreeMap<String, Vec<String>>>,
    /// Project folder name → its auto-start choices.
    pub services: Option<BTreeMap<String, Services>>,
    pub servers: Option<Bundle>,
    pub workspace: Option<Workspace>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Appearance {
    pub theme: String,
    pub ui_font_size: Option<u8>,
    pub terminal_font_size: Option<u8>,
    pub terminal_line_height: Option<f32>,
    pub remote_colors: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Behavior {
    pub auto_services: bool,
    pub auto_config_cache: bool,
    pub auto_update: bool,
}

#[derive(Serialize, Deserialize, Default, Clone, Debug, PartialEq)]
#[serde(default)]
pub struct Services {
    pub on: Vec<String>,
    pub off: Vec<String>,
}

#[derive(Serialize, Deserialize, Default, Clone, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct Workspace {
    /// `~/…` when it's in the home folder.
    pub projects_dir: Option<String>,
    pub machine: Option<String>,
    /// `.test` domains were set up.
    pub sites: bool,
}

pub fn folder_name_ok(name: &str) -> bool {
    !name.is_empty() && !name.contains('/') && !name.starts_with('.')
}

/// Opens a full backup, or a servers-only export (Bauxite's or Termy's).
pub fn open(text: &str, password: &str) -> Result<Backup, String> {
    if transfer::format_of(text).as_deref() == Some(FORMAT) {
        return transfer::unseal(FORMAT, text, password);
    }
    Ok(Backup { servers: Some(transfer::decrypt(text, password)?), ..Default::default() })
}

// ---- Export ----

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    pub favorites: usize,
    /// Projects with auto-start choices of their own.
    pub services: usize,
    pub servers: usize,
    /// Key files servers point to.
    pub key_files: Vec<String>,
    /// Servers that sign in with the SSH agent or the default keys, which aren't exported.
    pub agent_servers: usize,
    pub projects_dir: Option<String>,
    pub machine: Option<String>,
}

pub fn info(s: &Settings, store: &Store) -> Info {
    let mut key_files: Vec<String> =
        store.servers.iter().filter(|x| x.auth == Auth::Key && !x.key_saved).filter_map(|x| x.key_path.clone()).collect();
    key_files.sort();
    key_files.dedup();
    Info {
        favorites: s.favorites.values().map(Vec::len).sum(),
        services: services(s).len(),
        servers: store.servers.len(),
        key_files,
        agent_servers: store.servers.iter().filter(|x| x.auth == Auth::Agent).count(),
        projects_dir: s.projects_dir.as_deref().map(to_tilde),
        machine: s.machine.clone(),
    }
}

#[derive(Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Exported {
    pub servers: usize,
    pub keys: usize,
    /// Key files that couldn't be read, so they aren't in the backup.
    pub unread_keys: Vec<String>,
}

/// The Keychain accounts that hold something for these servers.
pub fn saved_accounts(store: &Store) -> Vec<String> {
    let mut out = vec![];
    for s in &store.servers {
        out.extend([s.id.clone(), key_account(&s.id)].into_iter().filter(|a| config::has_secret(a)));
        out.extend(config::accounts(&format!("{}|", s.id)));
    }
    out
}

/// `saved`: the Keychain accounts to read with `secret_of`. One that can't be read fails
/// the export, rather than leaving a backup that quietly lacks passwords.
pub fn build(
    s: &Settings,
    store: &Store,
    g: Groups,
    keys: bool,
    saved: &[String],
    secret_of: impl Fn(&str) -> Option<String>,
) -> Result<(Backup, Exported), String> {
    let mut out = Exported::default();
    let mut servers = None;
    if g.servers {
        let secrets: BTreeMap<&str, String> = saved.iter().filter_map(|a| Some((a.as_str(), secret_of(a)?))).collect();
        if secrets.len() < saved.len() {
            return Err("Couldn't read the saved passwords and keys from the Keychain. Restart Bauxite and allow it when macOS asks, or export without servers.".into());
        }
        let mut b = transfer::bundle(store, |a| secrets.get(a).cloned());
        for srv in &mut b.servers {
            let prefix = format!("{}|", srv.id);
            let extra: BTreeMap<String, String> =
                secrets.iter().filter_map(|(a, v)| Some((a.strip_prefix(&prefix)?.to_string(), v.clone()))).collect();
            if !extra.is_empty() {
                b.secrets.entry(srv.id.clone()).or_default().extra = extra;
            }
            let Some(path) = srv.key_path.clone().filter(|_| keys && srv.auth == Auth::Key && !srv.key_saved) else { continue };
            // In the file it's a saved key, so the other Mac keeps it in its Keychain.
            match std::fs::read_to_string(config::expand_home(&path)) {
                Ok(text) if text.contains("-----BEGIN") => {
                    b.secrets.entry(srv.id.clone()).or_default().key = Some(text);
                    srv.key_path = None;
                    srv.key_saved = true;
                    out.keys += 1;
                }
                _ => {
                    if !out.unread_keys.contains(&path) {
                        out.unread_keys.push(path);
                    }
                }
            }
        }
        out.servers = b.servers.len();
        servers = Some(b);
    }
    let backup = Backup {
        appearance: g.appearance.then(|| Appearance {
            theme: s.theme.clone(),
            ui_font_size: s.ui_font_size,
            terminal_font_size: s.terminal_font_size,
            terminal_line_height: s.terminal_line_height,
            remote_colors: s.remote_colors,
        }),
        behavior: g.behavior.then(|| Behavior {
            auto_services: s.auto_services,
            auto_config_cache: s.auto_config_cache,
            auto_update: s.auto_update,
        }),
        favorites: g.favorites.then(|| s.favorites.clone()),
        services: g.services.then(|| services(s)),
        servers,
        workspace: g.workspace.then(|| Workspace {
            projects_dir: s.projects_dir.as_deref().map(to_tilde),
            machine: s.machine.clone(),
            sites: s.sites_enabled,
        }),
    };
    Ok((backup, out))
}

fn to_tilde(path: &str) -> String {
    let home = std::env::var("HOME").unwrap_or_default();
    match path.strip_prefix(&home) {
        Some(rest) if !home.is_empty() && rest.starts_with('/') => format!("~{rest}"),
        _ => path.to_string(),
    }
}

/// Auto-start choices by folder name. Where two folders share a name, the one in the
/// projects folder wins.
fn services(s: &Settings) -> BTreeMap<String, Services> {
    let mut paths: Vec<&String> = s.enabled_services.keys().chain(s.disabled_services.keys()).collect();
    paths.sort();
    paths.dedup();
    let root = s.projects_dir.as_deref().map(Path::new);
    paths.sort_by_key(|p| Path::new(p).parent() != root);
    let mut out = BTreeMap::new();
    for p in paths {
        let Some(name) = Path::new(p).file_name().map(|n| n.to_string_lossy().into_owned()) else { continue };
        out.entry(name).or_insert_with(|| services_at(s, p));
    }
    out
}

fn services_at(s: &Settings, path: &str) -> Services {
    let get = |m: &BTreeMap<String, Vec<String>>| m.get(path).cloned().unwrap_or_default();
    Services { on: get(&s.enabled_services), off: get(&s.disabled_services) }
}

// ---- Import ----

/// The projects folder once the import is done: the file's when it's wanted and here.
pub fn root(s: &Settings, b: &Backup, workspace: bool) -> Option<String> {
    let theirs = b.workspace.as_ref().filter(|_| workspace).and_then(|w| w.projects_dir.as_deref());
    theirs
        .map(config::expand_home)
        .filter(|p| p.is_dir())
        .map(|p| p.display().to_string())
        .or_else(|| s.projects_dir.clone())
}

/// Brings the groups (all but servers) into `s`. `map`: folder name → project path picked
/// by hand. Choices for a project that isn't here yet are kept for when it is.
pub fn apply(s: &mut Settings, b: &Backup, g: Groups, root: Option<&str>, map: &BTreeMap<String, String>, machines: &[String]) {
    if let Some(a) = b.appearance.as_ref().filter(|_| g.appearance) {
        // A value this version doesn't take leaves what's here.
        if let Ok(v) = settings::check_theme(&a.theme) {
            s.theme = v;
        }
        if let Ok(v) = settings::check_size(a.ui_font_size, settings::UI_FONT_RANGE, "") {
            s.ui_font_size = v;
        }
        if let Ok(v) = settings::check_size(a.terminal_font_size, settings::TERMINAL_FONT_RANGE, "") {
            s.terminal_font_size = v;
        }
        if let Ok(v) = settings::check_line_height(a.terminal_line_height) {
            s.terminal_line_height = v;
        }
        s.remote_colors = a.remote_colors;
    }
    if let Some(x) = b.behavior.as_ref().filter(|_| g.behavior) {
        s.auto_services = x.auto_services;
        s.auto_config_cache = x.auto_config_cache;
        s.auto_update = x.auto_update;
    }
    if let Some(f) = b.favorites.as_ref().filter(|_| g.favorites) {
        for (kind, new) in new_favorites(s, f) {
            s.favorites.entry(kind).or_default().extend(new);
        }
    }
    if let (Some(all), Some(root)) = (b.services.as_ref().filter(|_| g.services), root) {
        for (name, x) in all.iter().filter(|(n, _)| folder_name_ok(n)) {
            let path = map.get(name).cloned().unwrap_or_else(|| Path::new(root).join(name).display().to_string());
            let x = known(x);
            for (m, list) in [(&mut s.enabled_services, x.on), (&mut s.disabled_services, x.off)] {
                if list.is_empty() {
                    m.remove(&path);
                } else {
                    m.insert(path.clone(), list);
                }
            }
        }
    }
    if let Some(w) = b.workspace.as_ref().filter(|_| g.workspace) {
        s.projects_dir = root.map(String::from);
        if let Some(m) = w.machine.as_ref().filter(|m| machines.contains(m)) {
            s.machine = Some(m.clone());
        }
    }
}

/// Only services this version knows.
fn known(x: &Services) -> Services {
    let keep = |l: &[String]| l.iter().filter(|k| Kind::parse(k).is_ok()).cloned().collect();
    Services { on: keep(&x.on), off: keep(&x.off) }
}

/// The file's favorites that aren't here yet, up to the 40 a kind can have.
fn new_favorites(s: &Settings, theirs: &BTreeMap<String, Vec<String>>) -> BTreeMap<String, Vec<String>> {
    let mut out = BTreeMap::new();
    for (kind, list) in theirs {
        if settings::check_kind(kind).is_err() {
            continue;
        }
        let mine = s.favorites.get(kind).cloned().unwrap_or_default();
        let mut new: Vec<String> = vec![];
        for c in list {
            let Ok(c) = settings::clean_favorites(vec![c.clone()]) else { continue };
            if !mine.contains(&c[0]) && !new.contains(&c[0]) && mine.len() + new.len() < 40 {
                new.extend(c);
            }
        }
        if !new.is_empty() {
            out.insert(kind.clone(), new);
        }
    }
    out
}

/// One setting that would change.
#[derive(Serialize, Debug, PartialEq)]
pub struct Change {
    pub name: &'static str,
    pub from: String,
    pub to: String,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePlan {
    pub projects_dir: Option<String>,
    pub folder_found: bool,
    pub machine: Option<String>,
    pub machine_found: bool,
    /// `.test` domains were on there and aren't here.
    pub sites: bool,
}

#[derive(Serialize, Debug)]
pub struct Folder {
    pub name: String,
    pub path: String,
}

/// What importing each group would do. `None`: it isn't in the file.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    pub appearance: Option<Vec<Change>>,
    pub behavior: Option<Vec<Change>>,
    /// The commands that would be added.
    pub favorites: Option<Vec<String>>,
    /// The projects whose choices would change.
    pub services: Option<Vec<String>>,
    pub servers: Option<transfer::Plan>,
    pub workspace: Option<WorkspacePlan>,
    /// The projects here, to pick from for one that wasn't found.
    pub projects: Vec<Folder>,
}

fn changes(a: &Settings, b: &Settings) -> (Vec<Change>, Vec<Change>) {
    let px = |v: Option<u8>, d: u8| format!("{} px", v.unwrap_or(d));
    let on = |v: bool| if v { "On" } else { "Off" }.to_string();
    let lh = |v: Option<f32>| format!("{:.2}", v.unwrap_or(1.25));
    let theme = |s: &Settings| match s.theme.as_str() {
        "light" => "Light",
        "dark" => "Dark",
        _ => "System",
    }
    .to_string();
    let differ = |list: Vec<(&'static str, String, String)>| {
        list.into_iter().filter(|(_, x, y)| x != y).map(|(name, from, to)| Change { name, from, to }).collect()
    };
    (
        differ(vec![
            ("Theme", theme(a), theme(b)),
            ("Interface text", px(a.ui_font_size, 14), px(b.ui_font_size, 14)),
            ("Terminal text", px(a.terminal_font_size, 13), px(b.terminal_font_size, 13)),
            ("Line height", lh(a.terminal_line_height), lh(b.terminal_line_height)),
            ("Color remote terminals", on(a.remote_colors), on(b.remote_colors)),
        ]),
        differ(vec![
            ("Start services on visit", on(a.auto_services), on(b.auto_services)),
            ("Cache config", on(a.auto_config_cache), on(b.auto_config_cache)),
            ("Automatic updates", on(a.auto_update), on(b.auto_update)),
        ]),
    )
}

pub fn preview(
    s: &Settings,
    store: &Store,
    b: &Backup,
    root: Option<&str>,
    machines: &[String],
    find_project: impl Fn(&str) -> Option<String>,
) -> Preview {
    // What applying would give, so the preview can't disagree with it.
    let mut after = s.clone();
    let settings_only = Groups { appearance: true, behavior: true, ..Default::default() };
    apply(&mut after, b, settings_only, root, &BTreeMap::new(), machines);
    let (appearance, behavior) = changes(s, &after);
    Preview {
        appearance: b.appearance.as_ref().map(|_| appearance),
        behavior: b.behavior.as_ref().map(|_| behavior),
        favorites: b.favorites.as_ref().map(|f| new_favorites(s, f).into_values().flatten().collect()),
        services: b.services.as_ref().map(|all| {
            all.iter()
                .filter(|(n, x)| {
                    let here = root.map(|r| services_at(s, &Path::new(r).join(n).display().to_string()));
                    folder_name_ok(n) && here != Some(known(x))
                })
                .map(|(n, _)| n.clone())
                .collect()
        }),
        servers: b.servers.as_ref().map(|x| transfer::plan(store, x, find_project)),
        workspace: b.workspace.as_ref().map(|w| WorkspacePlan {
            projects_dir: w.projects_dir.clone(),
            folder_found: w.projects_dir.as_deref().is_some_and(|p| config::expand_home(p).is_dir()),
            machine: w.machine.clone(),
            machine_found: w.machine.as_ref().is_some_and(|m| machines.contains(m)),
            sites: w.sites && !s.sites_enabled,
        }),
        projects: root
            .and_then(|r| crate::projects::scan(Path::new(r)).ok())
            .unwrap_or_default()
            .into_iter()
            .map(|p| Folder { name: p.name, path: p.path })
            .collect(),
    }
}

#[derive(Serialize)]
pub struct Imported {
    pub settings: Settings,
    pub servers: Option<transfer::Imported>,
    /// `.test` domains were on in the file and still need setting up here.
    pub sites: bool,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remote::config::RemoteServer;

    const ALL: Groups = Groups { appearance: true, behavior: true, favorites: true, services: true, servers: true, workspace: true };

    fn there() -> Settings {
        Settings {
            projects_dir: Some("/old/www".into()),
            machine: Some("ubuntu".into()),
            favorites: BTreeMap::from([("laravel".into(), vec!["php artisan test".into(), "ls".into()])]),
            ui_font_size: Some(16),
            theme: "dark".into(),
            auto_update: false,
            sites_enabled: true,
            enabled_services: BTreeMap::from([("/old/www/shop".into(), vec!["vite".into()]), ("/older/shop".into(), vec!["pulse".into()])]),
            disabled_services: BTreeMap::from([("/old/www/blog".into(), vec!["horizon".into()])]),
            ..Default::default()
        }
    }

    #[test]
    fn settings_travel_and_merge() {
        let (b, _) = build(&there(), &Store::default(), ALL, false, &[], |_| None).unwrap();
        let text = transfer::seal(FORMAT, &b, "correct horse").unwrap();
        assert!(!text.contains("artisan"));
        assert!(open(&text, "wrong horse").is_err());
        let b = open(&text, "correct horse").unwrap();

        let mut here = Settings {
            projects_dir: Some("/new/code".into()),
            machine: Some("debian".into()),
            favorites: BTreeMap::from([("laravel".into(), vec!["ls".into(), "pwd".into()])]),
            enabled_services: BTreeMap::from([("/new/code/mine".into(), vec!["vite".into()])]),
            ..Default::default()
        };
        let root = root(&here, &b, true);
        assert_eq!(root.as_deref(), Some("/new/code"), "a folder that isn't here isn't used");
        let p = preview(&here, &Store::default(), &b, root.as_deref(), &[], |_| None);
        assert_eq!(p.appearance.unwrap().iter().map(|c| c.name).collect::<Vec<_>>(), ["Theme", "Interface text"]);
        assert_eq!(p.favorites.unwrap(), ["php artisan test"]);
        assert_eq!(p.services.unwrap(), ["blog", "shop"]);

        apply(&mut here, &b, ALL, root.as_deref(), &BTreeMap::new(), &["debian".into()]);
        assert_eq!((here.theme.as_str(), here.ui_font_size, here.auto_update), ("dark", Some(16), false));
        assert_eq!(here.machine.as_deref(), Some("debian"));
        assert_eq!(here.favorites["laravel"], ["ls", "pwd", "php artisan test"]);
        assert_eq!(here.enabled_services["/new/code/shop"], ["vite"]);
        assert_eq!(here.enabled_services["/new/code/mine"], ["vite"]);
        assert_eq!(here.disabled_services["/new/code/blog"], ["horizon"]);
        assert!(!here.sites_enabled, "domains need setting up on each Mac");
        // Again: nothing left to change.
        let p = preview(&here, &Store::default(), &b, root.as_deref(), &[], |_| None);
        assert!(p.appearance.unwrap().is_empty() && p.behavior.unwrap().is_empty());
        assert!(p.favorites.unwrap().is_empty() && p.services.unwrap().is_empty());
    }

    #[test]
    fn unchosen_groups_stay_out() {
        let g = Groups { appearance: true, ..Default::default() };
        let (b, _) = build(&there(), &Store::default(), g, false, &[], |_| None).unwrap();
        assert!(b.appearance.is_some() && b.behavior.is_none() && b.servers.is_none() && b.workspace.is_none());
        let (b, _) = build(&there(), &Store::default(), ALL, false, &[], |_| None).unwrap();
        let mut here = Settings::default();
        apply(&mut here, &b, Groups::default(), Some("/x"), &BTreeMap::new(), &["ubuntu".into()]);
        assert_eq!(here, Settings::default());
    }

    #[test]
    fn servers_bring_key_files_and_extras() {
        let dir = std::env::temp_dir().join(format!("bauxite-backup-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let key = dir.join("id_test");
        std::fs::write(&key, "-----BEGIN KEY-----\n").unwrap();
        let mut st = Store::default();
        for (host, path) in [("1.1.1.1", key.display().to_string()), ("2.2.2.2", "/nope/id".to_string())] {
            st.save("", RemoteServer { label: host.into(), host: host.into(), user: "root".into(), auth: Auth::Key, key_path: Some(path), ..Default::default() })
                .unwrap();
        }
        let id = st.servers[0].id.clone();
        let saved = [format!("{id}|sudo")];
        let s = Settings::default();

        assert!(build(&s, &st, ALL, true, &saved, |_| None).is_err(), "unreadable secrets fail the export");
        let (b, _) = build(&s, &st, ALL, false, &saved, |_| Some("pw".into())).unwrap();
        assert!(b.servers.unwrap().secrets[&id].key.is_none(), "keys only when asked");
        let (b, out) = build(&s, &st, ALL, true, &saved, |_| Some("pw".into())).unwrap();
        assert_eq!((out.servers, out.keys, out.unread_keys), (2, 1, vec!["/nope/id".to_string()]));

        // The Servers page opens the backup's servers too.
        let text = transfer::seal(FORMAT, &b, "correct horse").unwrap();
        let bundle = transfer::decrypt(&text, "correct horse").unwrap();
        let plan = transfer::plan(&Store::default(), &bundle, |_| None);
        assert_eq!(plan.servers.iter().map(|x| x.missing_key.is_some()).collect::<Vec<_>>(), [false, true]);
        let mut here = Store::default();
        let (_, secrets) = transfer::apply(&mut here, bundle, &[], &BTreeMap::new(), |_| None);
        assert!(here.servers[0].key_saved && here.servers[0].key_path.is_none());
        assert!(secrets.contains(&(key_account(&id), "-----BEGIN KEY-----\n".into())));
        assert!(secrets.contains(&(format!("{id}|sudo"), "pw".into())));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
