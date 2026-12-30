mod autostart;
mod backup;
pub mod dns;
mod catalog;
mod envwatch;
mod mail;
mod nginx;
mod octane;
mod orb;
mod php;
mod projects;
mod queue;
mod remote;
mod reverb;
mod rustapps;
mod services;
mod settings;
mod sites;
mod stats;
mod term;
mod updater;
mod tls;

use catalog::{Entry, Probe};
use orb::{Machine, OrbStatus};
use projects::Project;
use serde::Serialize;
use settings::Settings;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager};

/// Runs a blocking CLI call off the main thread.
async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

pub(crate) fn config_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_config_dir().map_err(|e| e.to_string())
}

// ---- OrbStack ----

#[tauri::command]
async fn orb_status() -> Result<OrbStatus, String> {
    blocking(|| Ok(orb::detect())).await
}

#[tauri::command]
async fn orb_start() -> Result<(), String> {
    blocking(orb::start_engine).await
}

#[tauri::command]
async fn orb_install_brew() -> Result<String, String> {
    blocking(orb::install_with_brew).await
}

#[tauri::command]
fn orb_download_url() -> &'static str {
    orb::DOWNLOAD_URL
}

// ---- Machines ----

#[tauri::command]
async fn machines_list() -> Result<Vec<Machine>, String> {
    blocking(orb::list_machines).await
}

#[tauri::command]
async fn machine_start(name: String) -> Result<(), String> {
    blocking(move || orb::start_machine(&name)).await
}

#[tauri::command]
async fn machine_stop(name: String) -> Result<(), String> {
    blocking(move || orb::stop_machine(&name)).await
}

#[tauri::command]
async fn machine_distros() -> Result<Vec<orb::Distro>, String> {
    blocking(orb::distros).await
}

#[tauri::command]
async fn machine_create(
    app: AppHandle,
    distro: String,
    version: Option<String>,
    name: String,
) -> Result<(), String> {
    blocking(move || {
        orb::create_machine(&distro, version.as_deref(), &name, |line| {
            let _ = app.emit("machine-log", MachineLine { machine: name.clone(), line });
        })
    })
    .await
}

/// Deletes a machine; forgets it in the settings when Bauxite was managing it.
#[tauri::command]
async fn machine_delete(app: AppHandle, name: String) -> Result<Settings, String> {
    let n = name.clone();
    blocking(move || orb::delete_machine(&n)).await?;
    let dir = config_dir(&app)?;
    let mut s = settings::load(&dir);
    if s.machine.as_deref() == Some(name.as_str()) {
        s.machine = None;
        settings::save(&dir, &s)?;
    }
    Ok(s)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MachineReport {
    probe: Probe,
    entries: Vec<Entry>,
    /// The projects folder was read for the suggestions.
    used_projects: bool,
}

/// What's installed in a machine and what to install, using the projects folder too.
#[tauri::command]
async fn machine_probe(app: AppHandle, name: String) -> Result<MachineReport, String> {
    let dir = settings::load(&config_dir(&app)?).projects_dir;
    blocking(move || {
        let probe = catalog::parse_probe(&orb::run_script(&name, catalog::PROBE_SCRIPT, &[])?);
        let found = dir.as_deref().and_then(|d| projects::scan(Path::new(d)).ok());
        let needs = found.as_deref().map(projects::needs).unwrap_or_default();
        Ok(MachineReport {
            entries: catalog::suggestions(&probe, needs),
            probe,
            used_projects: found.is_some(),
        })
    })
    .await
}

/// Live CPU, memory, disk and network use of a running machine.
#[tauri::command]
async fn machine_stats(name: String) -> Result<stats::Stats, String> {
    blocking(move || stats::read(&name)).await
}

/// A line of progress from a machine action (create).
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct MachineLine {
    machine: String,
    line: String,
}

/// The catalog for a machine that doesn't exist yet: nothing installed, with
/// suggestions from the projects folder. Used by the New machine checklist.
#[tauri::command]
async fn catalog_preview(app: AppHandle) -> Result<Vec<Entry>, String> {
    let dir = settings::load(&config_dir(&app)?).projects_dir;
    blocking(move || {
        let found = dir.as_deref().and_then(|d| projects::scan(Path::new(d)).ok());
        let needs = found.as_deref().map(projects::needs).unwrap_or_default();
        Ok(catalog::suggestions(&Probe::default(), needs))
    })
    .await
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct InstallLine {
    machine: String,
    item: String,
    line: String,
}

/// Installs one catalog item; output arrives as `install-log` events.
#[tauri::command]
async fn machine_install(
    app: AppHandle,
    sites: tauri::State<'_, Arc<sites::Sites>>,
    name: String,
    item: String,
    version: Option<String>,
    password: Option<String>,
) -> Result<(), String> {
    let entry = catalog::item(&item).ok_or_else(|| format!("unknown item: {item}"))?;
    let password = match (entry.asks_password, password) {
        (true, Some(p)) if catalog::valid_password(&p) => Some(p),
        (true, _) => return Err("Use a password of 1–64 characters without spaces".into()),
        (false, _) => None,
    };
    let version = match (entry.versioned, version) {
        (true, Some(v)) if catalog::valid_version(&v) => Some(v),
        (true, _) => return Err(format!("{} needs a valid version", entry.name)),
        (false, _) => None,
    };
    let sites = Arc::clone(&sites);
    blocking(move || {
        let mut args = vec![item.as_str(), version.as_deref().unwrap_or("")];
        if let Some(p) = &password {
            args.push(p);
        }
        let result = orb::stream_script(&name, catalog::INSTALL_SCRIPT, &args, |line| {
            let _ = app.emit(
                "install-log",
                InstallLine { machine: name.clone(), item: item.clone(), line },
            );
        });
        // The first PHP becomes the default, and the sites' FPM socket follows it.
        if item == "php" {
            sites.invalidate();
        }
        result
    })
    .await
}

// ---- .test sites ----

#[tauri::command]
async fn sites_status(app: AppHandle, sites: tauri::State<'_, Arc<sites::Sites>>) -> Result<sites::Status, String> {
    let dir = config_dir(&app)?;
    let sites = Arc::clone(&sites);
    blocking(move || Ok(sites::status(&sites, &dir))).await
}

/// Runs the whole setup, sending each step as a `sites-progress` event.
#[tauri::command]
async fn sites_setup(app: AppHandle, sites: tauri::State<'_, Arc<sites::Sites>>) -> Result<sites::Status, String> {
    let dir = config_dir(&app)?;
    let sites = Arc::clone(&sites);
    blocking(move || {
        sites.setup(&dir, |p| {
            let _ = app.emit("sites-progress", p);
        })?;
        Ok(sites::status(&sites, &dir))
    })
    .await
}

/// Shows the CA certificate in Finder (to trust it in Firefox or on a phone).
#[tauri::command]
fn sites_ca_path(app: AppHandle) -> Result<String, String> {
    let p = tls::Paths::new(&config_dir(&app)?).ca_crt();
    if !p.exists() {
        return Err("The Bauxite CA isn't created yet".into());
    }
    Ok(p.display().to_string())
}

// ---- Settings & projects ----

#[tauri::command]
fn settings_get(app: AppHandle) -> Result<Settings, String> {
    Ok(settings::load(&config_dir(&app)?))
}

#[tauri::command]
fn settings_set_projects_dir(app: AppHandle, path: String) -> Result<Settings, String> {
    if !Path::new(&path).is_dir() {
        return Err(format!("not a folder: {path}"));
    }
    let dir = config_dir(&app)?;
    let mut s = settings::load(&dir);
    s.projects_dir = Some(path);
    settings::save(&dir, &s)?;
    Ok(s)
}

#[tauri::command]
fn settings_set_machine(app: AppHandle, name: String) -> Result<Settings, String> {
    let dir = config_dir(&app)?;
    let mut s = settings::load(&dir);
    s.machine = Some(name);
    settings::save(&dir, &s)?;
    Ok(s)
}

/// Saves the pinned commands shared by every project of one kind.
#[tauri::command]
fn settings_set_favorites(app: AppHandle, kind: String, favorites: Vec<String>) -> Result<Settings, String> {
    settings::check_kind(&kind)?;
    let dir = config_dir(&app)?;
    let mut s = settings::load(&dir);
    let list = settings::clean_favorites(favorites)?;
    if list.is_empty() {
        s.favorites.remove(&kind);
    } else {
        s.favorites.insert(kind, list);
    }
    settings::save(&dir, &s)?;
    Ok(s)
}

/// Saves the interface and terminal text sizes and the terminal line height; `None` means the default.
#[tauri::command]
fn settings_set_fonts(
    app: AppHandle,
    ui: Option<u8>,
    terminal: Option<u8>,
    line_height: Option<f32>,
) -> Result<Settings, String> {
    let dir = config_dir(&app)?;
    let mut s = settings::load(&dir);
    s.ui_font_size = settings::check_size(ui, settings::UI_FONT_RANGE, "Interface text size")?;
    s.terminal_font_size = settings::check_size(terminal, settings::TERMINAL_FONT_RANGE, "Terminal text size")?;
    s.terminal_line_height = settings::check_line_height(line_height)?;
    settings::save(&dir, &s)?;
    Ok(s)
}

#[tauri::command]
async fn projects_scan(app: AppHandle) -> Result<Vec<Project>, String> {
    let dir = settings::load(&config_dir(&app)?)
        .projects_dir
        .ok_or("No projects folder chosen yet")?;
    blocking(move || projects::scan(Path::new(&dir))).await
}

// ---- Menu ----

const CLOSE_TAB: &str = "close-tab";
const OPEN_SETTINGS: &str = "open-settings";
const QUIT: &str = "quit-app";

/// Tauri's default macOS menu, except ⌘W is "Close Tab" (the page closes its
/// current terminal tab) instead of "Close Window", which would quit the app,
/// and the app menu has "Settings…" on ⌘, like every Mac app.
fn app_menu(app: &AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{AboutMetadata, Menu, MenuItem, PredefinedMenuItem as P, Submenu, HELP_SUBMENU_ID, WINDOW_SUBMENU_ID};
    let name = app.package_info().name.clone();
    let about = AboutMetadata {
        name: Some(name.clone()),
        version: Some(app.package_info().version.to_string()),
        ..Default::default()
    };
    Menu::with_items(
        app,
        &[
            &Submenu::with_items(
                app,
                name,
                true,
                &[
                    &P::about(app, None, Some(about))?,
                    &P::separator(app)?,
                    &MenuItem::with_id(app, OPEN_SETTINGS, "Settings…", true, Some("CmdOrCtrl+,"))?,
                    &P::separator(app)?,
                    &P::services(app, None)?,
                    &P::separator(app)?,
                    &P::hide(app, None)?,
                    &P::hide_others(app, None)?,
                    &P::separator(app)?,
                    &MenuItem::with_id(app, QUIT, "Quit Bauxite", true, Some("CmdOrCtrl+Q"))?,
                ],
            )?,
            &Submenu::with_items(
                app,
                "File",
                true,
                &[&MenuItem::with_id(app, CLOSE_TAB, "Close Tab", true, Some("CmdOrCtrl+W"))?],
            )?,
            &Submenu::with_items(
                app,
                "Edit",
                true,
                &[
                    &P::undo(app, None)?,
                    &P::redo(app, None)?,
                    &P::separator(app)?,
                    &P::cut(app, None)?,
                    &P::copy(app, None)?,
                    &P::paste(app, None)?,
                    &P::select_all(app, None)?,
                ],
            )?,
            &Submenu::with_items(app, "View", true, &[&P::fullscreen(app, None)?])?,
            &Submenu::with_id_and_items(
                app,
                WINDOW_SUBMENU_ID,
                "Window",
                true,
                &[&P::minimize(app, None)?, &P::maximize(app, None)?],
            )?,
            &Submenu::with_id_and_items(app, HELP_SUBMENU_ID, "Help", true, &[])?,
        ],
    )
}

// ---- Project terminal ----

/// A project folder inside the projects folder (so the UI can't open a shell anywhere).
fn project_path(app: &AppHandle, path: &str) -> Result<String, String> {
    let root = settings::load(&config_dir(app)?).projects_dir.ok_or("No projects folder chosen yet")?;
    project_path_in(&root, path)
}

fn project_path_in(root: &str, path: &str) -> Result<String, String> {
    let root = Path::new(root).canonicalize().map_err(|e| e.to_string())?;
    let p = Path::new(path).canonicalize().map_err(|e| format!("{path}: {e}"))?;
    if p.parent() != Some(root.as_path()) || !p.is_dir() {
        return Err(format!("{path} isn't a project in {}", root.display()));
    }
    Ok(p.display().to_string())
}

#[tauri::command]
fn term_open(
    app: AppHandle,
    terms: tauri::State<Arc<term::Terms>>,
    machine: String,
    path: String,
    cols: u16,
    rows: u16,
) -> Result<u32, String> {
    let dir = project_path(&app, &path)?;
    let (a, b) = (app.clone(), app.clone());
    terms.open(
        &machine,
        &dir,
        cols,
        rows,
        move |out| {
            let _ = a.emit("term-output", out);
        },
        move |id| {
            let _ = b.emit("term-exit", id);
        },
    )
}

/// A shell on the Mac itself (the user's zsh in their home folder), not in a machine.
#[tauri::command]
fn term_open_mac(app: AppHandle, terms: tauri::State<Arc<term::Terms>>, cols: u16, rows: u16) -> Result<u32, String> {
    let (a, b) = (app.clone(), app.clone());
    terms.open_mac(
        cols,
        rows,
        move |out| {
            let _ = a.emit("term-output", out);
        },
        move |id| {
            let _ = b.emit("term-exit", id);
        },
    )
}

#[tauri::command]
fn term_write(terms: tauri::State<Arc<term::Terms>>, id: u32, data: String) -> Result<(), String> {
    terms.write(id, &data)
}

#[tauri::command]
fn term_resize(terms: tauri::State<Arc<term::Terms>>, id: u32, cols: u16, rows: u16) -> Result<(), String> {
    terms.resize(id, cols, rows)
}

#[tauri::command]
fn term_close(terms: tauri::State<Arc<term::Terms>>, id: u32) {
    terms.close(id);
}

// ---- Remote servers ----

type RemotesState<'a> = tauri::State<'a, Arc<remote::Remotes>>;

/// `""` is the Servers page (no project); anything else must be a project.
fn remote_scope(app: &AppHandle, path: &str) -> Result<String, String> {
    if path.is_empty() {
        Ok(String::new())
    } else {
        project_path(app, path)
    }
}

/// The server as `path`'s project sees it (`""`: the Servers page, working in `~`).
fn remote_server(app: &AppHandle, path: &str, id: &str) -> Result<(String, remote::config::RemoteServer), String> {
    let scope = remote_scope(app, path)?;
    let s = remote::store::load(&config_dir(app)?).find(&scope, id)?;
    Ok((scope, s))
}

/// The project's servers, or every server (as the Servers page sees them) for `""`.
fn remote_list(store: &remote::store::Store, scope: &str) -> Vec<remote::config::RemoteServer> {
    if scope.is_empty() {
        store.all().into_iter().map(|u| u.server).collect()
    } else {
        store.list(scope)
    }
}

/// The project's servers. Servers imported for a project of this folder name join it now.
#[tauri::command]
fn remote_servers(app: AppHandle, path: String) -> Result<Vec<remote::config::RemoteServer>, String> {
    let project = project_path(&app, &path)?;
    let dir = config_dir(&app)?;
    let mut store = remote::store::load(&dir);
    if store.adopt(&project) {
        remote::store::edit(&dir, |st| {
            st.adopt(&project);
            Ok(())
        })?;
        store = remote::store::load(&dir);
    }
    Ok(store.list(&project))
}

/// Puts the project's servers in the order given (the order of its server list).
#[tauri::command]
fn remote_reorder(app: AppHandle, path: String, ids: Vec<String>) -> Result<Vec<remote::config::RemoteServer>, String> {
    let project = project_path(&app, &path)?;
    let dir = config_dir(&app)?;
    remote::store::edit(&dir, |st| {
        st.reorder(&project, &ids);
        Ok(st.list(&project))
    })
}

/// Changes a server's colour; an open session stays open. Gives the list back.
#[tauri::command]
fn remote_set_color(app: AppHandle, path: String, id: String, color: String) -> Result<Vec<remote::config::RemoteServer>, String> {
    let scope = remote_scope(&app, &path)?;
    let dir = config_dir(&app)?;
    remote::store::edit(&dir, |st| st.set_color(&id, &color))?;
    Ok(remote_list(&remote::store::load(&dir), &scope))
}

/// Every server, with the projects that use it (the Servers page).
#[tauri::command]
fn remote_all_servers(app: AppHandle) -> Result<Vec<remote::store::ServerUse>, String> {
    Ok(remote::store::load(&config_dir(&app)?).all())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RemoteSaved {
    server: remote::config::RemoteServer,
    servers: Vec<remote::config::RemoteServer>,
}

/// Adds or updates a server, and for a project (`path` not `""`) links it with its folder,
/// deploy steps and log file. `secret` (password or key passphrase) goes to the Keychain:
/// `None` keeps the saved one, `Some("")` deletes it. `key_text` is a pasted private key,
/// checked and kept in the Keychain too (never in `servers.json`).
#[tauri::command]
async fn remote_save(
    app: AppHandle,
    remotes: RemotesState<'_>,
    path: String,
    mut server: remote::config::RemoteServer,
    secret: Option<String>,
    key_text: Option<String>,
) -> Result<RemoteSaved, String> {
    use remote::config::{key_account, Auth};
    let scope = remote_scope(&app, &path)?;
    let dir = config_dir(&app)?;
    let key_text = match key_text.filter(|k| !k.trim().is_empty()) {
        Some(text) if server.auth == Auth::Key => {
            let pass = match secret.as_deref() {
                Some(p) => Some(p.to_string()),
                None if !server.id.is_empty() => remote::config::get_secret(&server.id),
                None => None,
            };
            let text = remote::config::check_key_text(&text, pass.as_deref())?;
            server.key_path = None;
            server.key_saved = true;
            Some(text)
        }
        _ => None,
    };
    let server = remote::store::edit(&dir, |st| st.save(&scope, server))?;
    if let Some(text) = &key_text {
        remote::config::set_secret(&key_account(&server.id), text)?;
    } else if !server.key_saved {
        let _ = remote::config::delete_secret(&key_account(&server.id));
    }
    match secret.as_deref() {
        Some("") => {
            let _ = remote::config::delete_secret(&server.id);
        }
        Some(v) => remote::config::set_secret(&server.id, v)?,
        None => {}
    }
    remotes.forget(&server.id).await;
    let servers = remote_list(&remote::store::load(&dir), &scope);
    Ok(RemoteSaved { server, servers })
}

/// In a project: takes the server off it (it stays on the Servers page).
/// With `path` `""`: deletes the server everywhere, with its secrets and history.
#[tauri::command]
async fn remote_delete(app: AppHandle, remotes: RemotesState<'_>, recipes: RecipesState<'_>, path: String, id: String) -> Result<Vec<remote::config::RemoteServer>, String> {
    let scope = remote_scope(&app, &path)?;
    let dir = config_dir(&app)?;
    if scope.is_empty() {
        if recipes.list(&dir).iter().any(|r| r.server_id == id && r.state == remote::recipes::history::State::Running) {
            return Err("A recipe is running on this server. Stop it first.".into());
        }
        remotes.stop_jobs(&format!("tail:{id}|"));
        remotes.forget(&id).await;
        remote::history::clear(&dir, Some(&id));
        remote::db::history::clear(&dir, &id);
        remote::recipes::forget_server(&dir, &id);
        let _ = remote::config::delete_secret(&id);
        let _ = remote::config::delete_secret(&remote::config::key_account(&id));
        remote::store::edit(&dir, |st| {
            st.remove(&id);
            Ok(())
        })?;
    } else {
        remotes.stop_job(&remote::actions::tail_key(&format!("{id}|{scope}")));
        remote::store::edit(&dir, |st| {
            st.unlink(&scope, &id);
            Ok(())
        })?;
    }
    Ok(remote_list(&remote::store::load(&dir), &scope))
}

/// Whether a password or passphrase is saved for the server (without reading it out).
#[tauri::command]
async fn remote_has_secret(id: String) -> Result<bool, String> {
    blocking(move || Ok(remote::config::has_secret(&id))).await
}

#[tauri::command]
fn remote_ssh_config_hosts() -> Vec<remote::config::SshHost> {
    remote::config::ssh_config_hosts()
}

#[tauri::command]
fn remote_default_steps(octane: bool, horizon: bool) -> Vec<String> {
    remote::config::laravel_steps(octane, horizon)
}

#[tauri::command]
async fn remote_test(app: AppHandle, remotes: RemotesState<'_>, path: String, id: String) -> Result<remote::actions::TestResult, String> {
    let (_, s) = remote_server(&app, &path, &id)?;
    remotes.test(&s).await
}

/// Reads what system the (connected) server runs and saves it; gives the list back.
#[tauri::command]
async fn remote_detect_os(app: AppHandle, remotes: RemotesState<'_>, path: String, id: String) -> Result<Vec<remote::config::RemoteServer>, String> {
    let (scope, s) = remote_server(&app, &path, &id)?;
    let os = remotes.detect_os(&s).await?;
    let dir = config_dir(&app)?;
    remote::store::edit(&dir, |st| st.set_os(&id, os))?;
    Ok(remote_list(&remote::store::load(&dir), &scope))
}

/// Whether `git` in the server's project folder reaches `origin` without a token.
#[tauri::command]
async fn remote_git_access(app: AppHandle, remotes: RemotesState<'_>, path: String, id: String) -> Result<remote::git::GitAccess, String> {
    let (_, s) = remote_server(&app, &path, &id)?;
    remotes.git_access(&s).await
}

/// Makes a deploy key on the server (the private key stays there).
#[tauri::command]
async fn remote_git_create_key(app: AppHandle, remotes: RemotesState<'_>, path: String, id: String) -> Result<remote::git::GitAccess, String> {
    let (_, s) = remote_server(&app, &path, &id)?;
    remotes.git_create_key(&s).await
}

/// Checks the deploy key against the repository, then switches `origin` to SSH.
#[tauri::command]
async fn remote_git_connect(app: AppHandle, remotes: RemotesState<'_>, path: String, id: String) -> Result<remote::git::GitAccess, String> {
    let (_, s) = remote_server(&app, &path, &id)?;
    remotes.git_connect(&s).await
}

#[tauri::command]
fn remote_trust_host(app: AppHandle, remotes: RemotesState<'_>, path: String, id: String, fingerprint: String) -> Result<(), String> {
    let (_, s) = remote_server(&app, &path, &id)?;
    remotes.trust(&s, &fingerprint)
}

/// Ends the server's SSH connection (its terminals are closed by the UI first).
#[tauri::command]
async fn remote_disconnect(remotes: RemotesState<'_>, id: String) -> Result<(), String> {
    remotes.stop_jobs(&remote::actions::tail_key(&format!("{id}|")));
    remotes.forget(&id).await;
    Ok(())
}

#[tauri::command]
async fn remote_shell_open(
    app: AppHandle,
    remotes: RemotesState<'_>,
    path: String,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<u32, String> {
    let (_, s) = remote_server(&app, &path, &id)?;
    let (a, b) = (app.clone(), app.clone());
    remotes
        .open_shell(
            &s,
            cols,
            rows,
            move |out| {
                let _ = a.emit("remote-output", out);
            },
            move |id| {
                let _ = b.emit("remote-exit", id);
            },
        )
        .await
}

/// Commands typed in a server's terminal, oldest first (for its suggestions).
#[tauri::command]
fn remote_history(app: AppHandle, id: String) -> Result<Vec<String>, String> {
    Ok(remote::history::list(&config_dir(&app)?, &id))
}

#[tauri::command]
fn remote_history_add(app: AppHandle, id: String, command: String) -> Result<(), String> {
    remote::history::add(&config_dir(&app)?, &id, &command);
    Ok(())
}

/// Forgets one server's typed commands, or every server's when `id` is null.
#[tauri::command]
fn remote_history_clear(app: AppHandle, id: Option<String>) -> Result<(), String> {
    remote::history::clear(&config_dir(&app)?, id.as_deref());
    Ok(())
}

#[tauri::command]
fn remote_shell_write(remotes: RemotesState<'_>, id: u32, data: String) -> Result<(), String> {
    remotes.shell_write(id, &data)
}

#[tauri::command]
fn remote_shell_resize(remotes: RemotesState<'_>, id: u32, cols: u16, rows: u16) -> Result<(), String> {
    remotes.shell_resize(id, cols, rows)
}

#[tauri::command]
fn remote_shell_close(remotes: RemotesState<'_>, id: u32) {
    remotes.shell_close(id);
}

#[tauri::command]
async fn sftp_list(app: AppHandle, remotes: RemotesState<'_>, path: String, id: String, dir: String) -> Result<remote::sftp::Listing, String> {
    let (_, s) = remote_server(&app, &path, &id)?;
    remotes.sftp_list(&s, &dir).await
}

#[tauri::command]
async fn sftp_search(
    app: AppHandle,
    remotes: RemotesState<'_>,
    path: String,
    id: String,
    dir: String,
    query: String,
) -> Result<remote::actions::SearchResult, String> {
    let (_, s) = remote_server(&app, &path, &id)?;
    remotes.search(&s, &dir, &query).await
}

#[tauri::command]
async fn sftp_mkdir(app: AppHandle, remotes: RemotesState<'_>, path: String, id: String, dir: String) -> Result<(), String> {
    let (_, s) = remote_server(&app, &path, &id)?;
    remotes.sftp_mkdir(&s, &dir).await
}

#[tauri::command]
async fn sftp_rename(app: AppHandle, remotes: RemotesState<'_>, path: String, id: String, from: String, to: String) -> Result<(), String> {
    let (_, s) = remote_server(&app, &path, &id)?;
    remotes.sftp_rename(&s, &from, &to).await
}

#[tauri::command]
async fn sftp_read_text(app: AppHandle, remotes: RemotesState<'_>, path: String, id: String, file: String) -> Result<remote::sftp::TextFile, String> {
    let (_, s) = remote_server(&app, &path, &id)?;
    remotes.sftp_read_text(&s, &file).await
}

#[tauri::command]
async fn sftp_write_text(
    app: AppHandle,
    remotes: RemotesState<'_>,
    path: String,
    id: String,
    file: String,
    text: String,
    expected_mtime: Option<u64>,
) -> Result<remote::sftp::TextFile, String> {
    let (_, s) = remote_server(&app, &path, &id)?;
    remotes.sftp_write_text(&s, &file, &text, expected_mtime).await
}

#[tauri::command]
async fn sftp_delete(app: AppHandle, remotes: RemotesState<'_>, path: String, id: String, paths: Vec<String>) -> Result<(), String> {
    let (_, s) = remote_server(&app, &path, &id)?;
    remotes.sftp_delete(&s, &paths).await
}

#[tauri::command]
async fn sftp_download(
    app: AppHandle,
    remotes: RemotesState<'_>,
    path: String,
    id: String,
    paths: Vec<String>,
    local_dir: String,
    transfer_id: String,
) -> Result<(), String> {
    let (_, s) = remote_server(&app, &path, &id)?;
    let local = PathBuf::from(&local_dir);
    if !local.is_dir() {
        return Err(format!("Not a folder: {local_dir}"));
    }
    let a = app.clone();
    remotes
        .sftp_download(s, paths, local, transfer_id, move |p| {
            let _ = a.emit("remote-transfer", p);
        })
        .await
}

#[tauri::command]
async fn sftp_upload(
    app: AppHandle,
    remotes: RemotesState<'_>,
    path: String,
    id: String,
    paths: Vec<String>,
    dir: String,
    transfer_id: String,
) -> Result<(), String> {
    let (_, s) = remote_server(&app, &path, &id)?;
    let a = app.clone();
    remotes
        .sftp_upload(s, paths.into_iter().map(PathBuf::from).collect(), dir, transfer_id, move |p| {
            let _ = a.emit("remote-transfer", p);
        })
        .await
}

#[tauri::command]
fn sftp_cancel(remotes: RemotesState<'_>, transfer_id: String) {
    remotes.stop_job(&format!("transfer:{transfer_id}"));
}

#[tauri::command]
async fn remote_deploy(app: AppHandle, remotes: RemotesState<'_>, path: String, id: String, from: usize) -> Result<(), String> {
    let (_, s) = remote_server(&app, &path, &id)?;
    let a = app.clone();
    remotes
        .deploy(s, from, move |e| {
            let _ = a.emit("remote-deploy", e);
        })
        .await
}

#[tauri::command]
fn remote_deploy_stop(app: AppHandle, remotes: RemotesState<'_>, path: String, id: String) -> Result<(), String> {
    let scope = remote_scope(&app, &path)?;
    remotes.stop_job(&remote::actions::deploy_key(&format!("{id}|{scope}")));
    Ok(())
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TailEnd {
    server_id: String,
    project: String,
    error: Option<String>,
}

#[tauri::command]
async fn remote_tail_start(app: AppHandle, remotes: RemotesState<'_>, path: String, id: String) -> Result<(), String> {
    let (_, s) = remote_server(&app, &path, &id)?;
    let (a, b) = (app.clone(), app.clone());
    let (sid, project) = (s.id.clone(), s.project.clone());
    remotes
        .tail(
            s,
            move |out| {
                let _ = a.emit("remote-tail", out);
            },
            move |error| {
                let _ = b.emit("remote-tail-end", TailEnd { server_id: sid, project, error });
            },
        )
        .await
}

#[tauri::command]
fn remote_tail_stop(app: AppHandle, remotes: RemotesState<'_>, path: String, id: String) -> Result<(), String> {
    let scope = remote_scope(&app, &path)?;
    remotes.stop_job(&remote::actions::tail_key(&format!("{id}|{scope}")));
    Ok(())
}

// ---- Remote databases ----

/// Opens the project's database on the server; `DB_LOGIN|<why>` asks for a login.
#[tauri::command]
async fn db_open(app: AppHandle, remotes: RemotesState<'_>, path: String, id: String, login: remote::db::session::Login) -> Result<remote::db::session::Info, String> {
    let (_, s) = remote_server(&app, &path, &id)?;
    remotes.db_open(&s, login).await
}

#[tauri::command]
async fn db_set_writes(app: AppHandle, remotes: RemotesState<'_>, path: String, id: String, on: bool) -> Result<(), String> {
    let (_, s) = remote_server(&app, &path, &id)?;
    remotes.db_set_writes(&s, on).await
}

#[tauri::command]
async fn db_tables(app: AppHandle, remotes: RemotesState<'_>, path: String, id: String, database: String) -> Result<Vec<remote::db::query::Table>, String> {
    let (_, s) = remote_server(&app, &path, &id)?;
    remotes.db_tables(&s, &database).await
}

#[tauri::command]
async fn db_structure(app: AppHandle, remotes: RemotesState<'_>, path: String, id: String, database: String, table: String) -> Result<remote::db::query::Structure, String> {
    let (_, s) = remote_server(&app, &path, &id)?;
    remotes.db_structure(&s, &database, &table).await
}

#[tauri::command]
async fn db_browse(app: AppHandle, remotes: RemotesState<'_>, path: String, id: String, browse: remote::db::query::Browse) -> Result<remote::db::query::Page, String> {
    let (_, s) = remote_server(&app, &path, &id)?;
    remotes.db_browse(&s, browse).await
}

/// A value in full, to edit it.
#[tauri::command]
async fn db_value(app: AppHandle, remotes: RemotesState<'_>, path: String, id: String, spot: remote::db::edit::Spot) -> Result<Option<String>, String> {
    let (_, s) = remote_server(&app, &path, &id)?;
    remotes.db_value(&s, spot).await
}

/// Changes one value, if it's still `old`; gives back its row.
#[tauri::command]
async fn db_edit(
    app: AppHandle,
    remotes: RemotesState<'_>,
    path: String,
    id: String,
    spot: remote::db::edit::Spot,
    value: Option<String>,
    old: Option<String>,
) -> Result<Vec<remote::db::query::Cell>, String> {
    let (_, s) = remote_server(&app, &path, &id)?;
    remotes.db_edit(&s, spot, value, old).await
}

/// Runs SQL, unless something in it needs confirming first (then only says what).
#[tauri::command]
async fn db_run(app: AppHandle, remotes: RemotesState<'_>, path: String, id: String, database: String, sql: String, confirmed: bool) -> Result<remote::db::query::RunResult, String> {
    let (_, s) = remote_server(&app, &path, &id)?;
    let r = remotes.db_run(&s, &database, &sql, confirmed).await?;
    if r.ran() {
        remote::db::history::add(&config_dir(&app)?, &s.job(), &sql);
    }
    Ok(r)
}

#[tauri::command]
async fn db_stop(app: AppHandle, remotes: RemotesState<'_>, path: String, id: String) -> Result<(), String> {
    let (_, s) = remote_server(&app, &path, &id)?;
    remotes.db_stop(&s).await
}

/// SQL run in this project's Database tab, oldest first.
#[tauri::command]
fn db_history(app: AppHandle, path: String, id: String) -> Result<Vec<String>, String> {
    let (_, s) = remote_server(&app, &path, &id)?;
    Ok(remote::db::history::list(&config_dir(&app)?, &s.job()))
}

/// Saves the database (or only `tables`) to `file`; progress comes as `db-transfer`.
#[tauri::command]
async fn db_export(app: AppHandle, remotes: RemotesState<'_>, path: String, id: String, database: String, tables: Vec<String>, file: PathBuf) -> Result<(), String> {
    let (_, s) = remote_server(&app, &path, &id)?;
    let a = app.clone();
    remotes
        .db_export(s, database, tables, file, move |p| {
            let _ = a.emit("db-transfer", p);
        })
        .await
}

#[tauri::command]
async fn db_import(app: AppHandle, remotes: RemotesState<'_>, path: String, id: String, import: remote::db::dump::Import) -> Result<(), String> {
    let (_, s) = remote_server(&app, &path, &id)?;
    let a = app.clone();
    remotes
        .db_import(s, import, move |p| {
            let _ = a.emit("db-transfer", p);
        })
        .await
}

#[tauri::command]
fn db_transfer_stop(app: AppHandle, remotes: RemotesState<'_>, path: String, id: String) -> Result<(), String> {
    let (_, s) = remote_server(&app, &path, &id)?;
    remotes.db_transfer_stop(&s);
    Ok(())
}

// ---- Recipes ----

type RecipesState<'a> = tauri::State<'a, Arc<remote::recipes::Recipes>>;

#[tauri::command]
fn recipes_list() -> &'static [remote::recipes::model::Recipe] {
    remote::recipes::catalog::all()
}

/// A step's script, to read before running it.
#[tauri::command]
fn recipe_script(recipe: String, step: String) -> Result<String, String> {
    remote::recipes::catalog::own_script(&recipe, &step)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RecipeForm {
    /// What the last run on this server used. Never a secret.
    values: Option<remote::recipes::model::Values>,
    /// Names of the secrets remembered for this server.
    saved: Vec<String>,
}

#[tauri::command]
fn recipe_form(app: AppHandle, server_id: String, recipe: String) -> Result<RecipeForm, String> {
    let last = remote::recipes::history::list(&config_dir(&app)?).into_iter().find(|r| r.server_id == server_id && r.recipe_id == recipe);
    Ok(RecipeForm { values: last.map(|r| r.values), saved: remote::recipes::saved_slots(&server_id) })
}

/// Connects and checks the system and root access. `sudo`: a password just typed, kept if it works.
#[tauri::command]
async fn recipe_preflight(
    app: AppHandle,
    remotes: RemotesState<'_>,
    recipes: RecipesState<'_>,
    server_id: String,
    recipe: String,
    sudo: Option<String>,
) -> Result<remote::recipes::Preflight, String> {
    let (_, s) = remote_server(&app, "", &server_id)?;
    let found = recipes.preflight(&remotes, &s, &recipe, sudo).await?;
    let os = found.os.clone();
    let _ = remote::store::edit(&config_dir(&app)?, |st| st.set_os(&server_id, os));
    Ok(found)
}

/// The apps on a server a recipe can delete, with what belongs to each.
#[tauri::command]
async fn recipe_apps(
    app: AppHandle,
    remotes: RemotesState<'_>,
    recipes: RecipesState<'_>,
    server_id: String,
    recipe: String,
    sudo: Option<String>,
) -> Result<Vec<remote::recipes::delete::App>, String> {
    let (_, s) = remote_server(&app, "", &server_id)?;
    recipes.apps(&remotes, &s, &recipe, sudo).await
}

#[tauri::command]
async fn recipe_start(app: AppHandle, remotes: RemotesState<'_>, recipes: RecipesState<'_>, start: remote::recipes::Start) -> Result<String, String> {
    let (_, s) = remote_server(&app, "", &start.server_id)?;
    let a = app.clone();
    let emit = Arc::new(move |e: remote::recipes::Event| {
        let _ = a.emit("recipe-run", e);
    });
    recipes.start(&remotes, s, start, config_dir(&app)?, emit).await
}

#[tauri::command]
fn recipe_stop(app: AppHandle, remotes: RemotesState<'_>, recipes: RecipesState<'_>, server_id: String) -> Result<(), String> {
    let (_, s) = remote_server(&app, "", &server_id)?;
    recipes.stop(&remotes, &s);
    Ok(())
}

#[tauri::command]
fn recipe_runs(app: AppHandle, recipes: RecipesState<'_>) -> Result<Vec<remote::recipes::history::Run>, String> {
    Ok(recipes.list(&config_dir(&app)?))
}

/// A run as it stands, with its output so far; events with a higher `seq` follow on from it.
#[tauri::command]
fn recipe_run(app: AppHandle, recipes: RecipesState<'_>, id: String) -> Result<remote::recipes::Snapshot, String> {
    recipes.snapshot(&config_dir(&app)?, &id)
}

/// The project here whose `origin` is the repository a run deployed.
#[tauri::command]
fn recipe_suggest_project(app: AppHandle, recipes: RecipesState<'_>, id: String) -> Result<Option<String>, String> {
    let dir = config_dir(&app)?;
    let Some(want) = recipes.snapshot(&dir, &id)?.run.link.and_then(|l| remote::recipes::repo_slug(&l.repo)) else { return Ok(None) };
    let Some(root) = settings::load(&dir).projects_dir else { return Ok(None) };
    Ok(projects::scan(Path::new(&root))?.into_iter().map(|p| p.path).find(|p| {
        projects::origin(Path::new(p)).and_then(|u| remote::recipes::repo_slug(&u)).as_deref() == Some(want.as_str())
    }))
}

/// Links the app a run deployed to a project: its server, folder, log and deploy steps.
#[tauri::command]
fn recipe_link_project(app: AppHandle, recipes: RecipesState<'_>, id: String, path: String) -> Result<(), String> {
    let dir = config_dir(&app)?;
    let scope = project_path(&app, &path)?;
    let run = recipes.snapshot(&dir, &id)?.run;
    let (Some(link), Some(server)) = (run.link, run.saved_server) else { return Err("This run has no app to link".into()) };
    remote::store::edit(&dir, |st| {
        let mut s = st.find("", &server)?;
        let os = s.os.clone();
        s.remote_path = link.remote_path;
        s.log_file = link.log_file;
        s.deploy_steps = link.deploy_steps;
        st.save(&scope, s)?;
        st.set_os(&server, os).map(|_| ())
    })
}

/// Quits (or closes the window), asking first while a recipe or a database transfer runs: it would be cut off.
fn quit(app: &AppHandle) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    let running = app.state::<Arc<remote::recipes::Recipes>>().running();
    let transfers = app.state::<Arc<remote::Remotes>>().db_transfers();
    if running + transfers == 0 {
        return app.exit(0);
    }
    let (title, message) = match running {
        0 => ("A database export or import is still running", "Quitting now cuts it off partway, which can leave the database half imported."),
        1 => ("A recipe is still running", "Quitting now cuts it off partway, which can leave the server half set up. You can also stop it from the Recipes page first."),
        _ => ("Recipes are still running", "Quitting now cuts them off partway, which can leave the servers half set up. You can also stop them from the Recipes page first."),
    };
    let a = app.clone();
    app.dialog()
        .message(message)
        .title(title)
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom("Quit anyway".into(), "Keep running".into()))
        .show(move |yes| {
            if yes {
                a.exit(0);
            }
        });
}

/// The project in the projects folder with this folder name, as stored (canonical path).
fn project_named(app: &AppHandle, name: &str) -> Option<String> {
    project_named_in(&settings::load(&config_dir(app).ok()?).projects_dir?, name)
}

fn project_named_in(root: &str, name: &str) -> Option<String> {
    if !backup::folder_name_ok(name) {
        return None;
    }
    let p = Path::new(root).join(name).canonicalize().ok()?;
    p.is_dir().then(|| p.display().to_string())
}

/// Saves every server (with its secrets from the Keychain) to `file`, encrypted with `password`.
#[tauri::command]
async fn remote_export(app: AppHandle, file: String, password: String) -> Result<usize, String> {
    let dir = config_dir(&app)?;
    blocking(move || {
        let store = remote::store::load(&dir);
        if store.servers.is_empty() {
            return Err("There are no servers to export".into());
        }
        let bundle = remote::transfer::bundle(&store, remote::config::get_secret);
        let text = remote::transfer::encrypt(&bundle, &password)?;
        std::fs::write(&file, text).map_err(|e| format!("Couldn't write {file}: {e}"))?;
        Ok(bundle.servers.len())
    })
    .await
}

/// Opens an export and says what importing it would do.
#[tauri::command]
async fn remote_import_preview(app: AppHandle, file: String, password: String) -> Result<remote::transfer::Plan, String> {
    let dir = config_dir(&app)?;
    blocking(move || {
        let text = std::fs::read_to_string(&file).map_err(|e| format!("Couldn't read {file}: {e}"))?;
        let bundle = remote::transfer::decrypt(&text, &password)?;
        Ok(remote::transfer::plan(&remote::store::load(&dir), &bundle, |n| project_named(&app, n)))
    })
    .await
}

/// Imports an export. `replace`: file server ids that replace the server here with the same
/// address. `map`: project folder name → project path chosen by hand.
#[tauri::command]
async fn remote_import(
    app: AppHandle,
    remotes: RemotesState<'_>,
    file: String,
    password: String,
    replace: Vec<String>,
    map: std::collections::BTreeMap<String, String>,
) -> Result<remote::transfer::Imported, String> {
    let mut checked = std::collections::BTreeMap::new();
    for (name, path) in map {
        checked.insert(name, project_path(&app, &path)?);
    }
    let dir = config_dir(&app)?;
    let a = app.clone();
    let (got, touched) = blocking(move || {
        let text = std::fs::read_to_string(&file).map_err(|e| format!("Couldn't read {file}: {e}"))?;
        let bundle = remote::transfer::decrypt(&text, &password)?;
        let (got, secrets) = remote::store::edit(&dir, |st| Ok(remote::transfer::apply(st, bundle, &replace, &checked, |n| project_named(&a, n))))?;
        let mut touched = vec![];
        for (account, value) in secrets {
            remote::config::set_secret(&account, &value)?;
            touched.push(account.trim_end_matches(".key").to_string());
        }
        Ok((got, touched))
    })
    .await?;
    for id in touched {
        remotes.forget(&id).await;
    }
    Ok(got)
}

// ---- Full backup (Settings) ----

/// What a backup of this Mac would hold.
#[tauri::command]
async fn backup_info(app: AppHandle) -> Result<backup::Info, String> {
    let dir = config_dir(&app)?;
    blocking(move || Ok(backup::info(&settings::load(&dir), &remote::store::load(&dir)))).await
}

/// Saves the chosen groups to `file`, encrypted with `password`. `keys`: put the SSH key
/// files that servers point to in it too.
#[tauri::command]
async fn backup_export(app: AppHandle, file: String, password: String, include: backup::Groups, keys: bool) -> Result<backup::Exported, String> {
    let dir = config_dir(&app)?;
    blocking(move || {
        let store = remote::store::load(&dir);
        // Read before the secrets: knowing they exist never asks, reading them may be refused.
        let saved = if include.servers { backup::saved_accounts(&store) } else { vec![] };
        let (b, out) = backup::build(&settings::load(&dir), &store, include, keys, &saved, remote::config::get_secret)?;
        let text = remote::transfer::seal(backup::FORMAT, &b, &password)?;
        std::fs::write(&file, text).map_err(|e| format!("Couldn't write {file}: {e}"))?;
        Ok(out)
    })
    .await
}

fn open_backup(file: &str, password: &str) -> Result<backup::Backup, String> {
    let text = std::fs::read_to_string(file).map_err(|e| format!("Couldn't read {file}: {e}"))?;
    backup::open(&text, password)
}

/// The machines here, or none while OrbStack isn't running (listing them would start it).
fn machine_names() -> Vec<String> {
    if !orb::detect().running {
        return vec![];
    }
    orb::list_machines().unwrap_or_default().into_iter().map(|m| m.name).collect()
}

/// Opens a backup and says what importing it would change. `workspace`: the projects
/// folder in the file will be used, so projects are looked for there.
#[tauri::command]
async fn backup_preview(app: AppHandle, file: String, password: String, workspace: bool) -> Result<backup::Preview, String> {
    let dir = config_dir(&app)?;
    blocking(move || {
        let b = open_backup(&file, &password)?;
        let s = settings::load(&dir);
        let root = backup::root(&s, &b, workspace);
        let find = |n: &str| root.as_deref().and_then(|r| project_named_in(r, n));
        Ok(backup::preview(&s, &remote::store::load(&dir), &b, root.as_deref(), &machine_names(), find))
    })
    .await
}

/// Brings in the chosen groups. `replace` and `map` are as in `remote_import`.
#[tauri::command]
async fn backup_import(
    app: AppHandle,
    remotes: RemotesState<'_>,
    file: String,
    password: String,
    include: backup::Groups,
    replace: Vec<String>,
    map: std::collections::BTreeMap<String, String>,
) -> Result<backup::Imported, String> {
    let dir = config_dir(&app)?;
    let (got, touched) = blocking(move || {
        let mut b = open_backup(&file, &password)?;
        let machines = if include.workspace { machine_names() } else { vec![] };
        let root = backup::root(&settings::load(&dir), &b, include.workspace);
        let mut checked = std::collections::BTreeMap::new();
        for (name, path) in map {
            checked.insert(name, project_path_in(root.as_deref().ok_or("No projects folder chosen yet")?, &path)?);
        }
        let mut touched = vec![];
        let servers = match b.servers.take().filter(|_| include.servers) {
            Some(bundle) => Some(remote::store::edit(&dir, |st| {
                let find = |n: &str| root.as_deref().and_then(|r| project_named_in(r, n));
                let (got, secrets) = remote::transfer::apply(st, bundle, &replace, &checked, find);
                // Before the servers are saved: if the Keychain refuses, nothing changed and it can be tried again.
                for (account, value) in secrets {
                    remote::config::set_secret(&account, &value)?;
                    touched.push(account.split('|').next().unwrap_or_default().trim_end_matches(".key").to_string());
                }
                Ok(got)
            })?),
            None => None,
        };
        let mut s = settings::load(&dir);
        backup::apply(&mut s, &b, include, root.as_deref(), &checked, &machines);
        settings::save(&dir, &s)?;
        let sites = include.workspace && b.workspace.is_some_and(|w| w.sites) && !s.sites_enabled;
        Ok((backup::Imported { settings: s, servers, sites }, touched))
    })
    .await?;
    for id in touched {
        remotes.forget(&id).await;
    }
    Ok(got)
}

// ---- Project queues ----

#[tauri::command]
fn queue_workers(queues: tauri::State<Arc<queue::Queues>>) -> Vec<queue::WorkerInfo> {
    queues.list()
}

#[tauri::command]
fn queue_log(queues: tauri::State<Arc<queue::Queues>>, path: String) -> Vec<String> {
    queues.log(&path)
}

#[tauri::command]
fn queue_start(
    app: AppHandle,
    queues: tauri::State<Arc<queue::Queues>>,
    machine: String,
    path: String,
    queue: Option<String>,
    tries: Option<u32>,
) -> Result<queue::WorkerInfo, String> {
    let dir = project_path(&app, &path)?;
    let (a, b) = (app.clone(), app.clone());
    // Keyed by the path the UI knows the project by.
    queues.start(
        &machine,
        &path,
        &orb::machine_path(&dir),
        queue.filter(|q| !q.trim().is_empty()),
        tries,
        move |l| {
            let _ = a.emit("queue-log", l);
        },
        move |w| {
            let _ = b.emit("queue-worker", w);
        },
    )
}

#[tauri::command]
async fn queue_stop(
    queues: tauri::State<'_, Arc<queue::Queues>>,
    auto: tauri::State<'_, Arc<autostart::Autostart>>,
    path: String,
) -> Result<queue::WorkerInfo, String> {
    auto.new_visit_next(&path);
    let q = Arc::clone(&queues);
    blocking(move || q.stop(&path)).await
}

#[tauri::command]
fn queue_forget(queues: tauri::State<Arc<queue::Queues>>, path: String) {
    queues.forget(&path);
}

#[tauri::command]
async fn queue_state(app: AppHandle, machine: String, path: String) -> Result<queue::QueueState, String> {
    let dir = project_path(&app, &path)?;
    blocking(move || queue::state(&machine, &orb::machine_path(&dir))).await
}

#[tauri::command]
async fn queue_action(
    app: AppHandle,
    machine: String,
    path: String,
    action: String,
    id: Option<String>,
) -> Result<String, String> {
    let dir = project_path(&app, &path)?;
    blocking(move || queue::action(&machine, &orb::machine_path(&dir), &action, id.as_deref())).await
}

// ---- Project Reverb ----

/// The Reverb servers Bauxite runs, one per project (a second `Queues` runner).
struct ReverbServers(Arc<queue::Queues>);

/// Laravel-for-Rust apps the on-demand daemon in `machine` knows, with their state.
#[tauri::command]
async fn rust_apps(machine: String) -> Result<Vec<rustapps::RustApp>, String> {
    blocking(move || rustapps::status(&machine)).await
}

#[tauri::command]
fn reverb_servers(servers: tauri::State<ReverbServers>) -> Vec<queue::WorkerInfo> {
    servers.0.list()
}

#[tauri::command]
fn reverb_log(servers: tauri::State<ReverbServers>, path: String) -> Vec<String> {
    servers.0.log(&path)
}

#[tauri::command]
async fn reverb_start(
    app: AppHandle,
    servers: tauri::State<'_, ReverbServers>,
    auto: tauri::State<'_, Arc<autostart::Autostart>>,
    machine: String,
    path: String,
) -> Result<queue::WorkerInfo, String> {
    let dir = project_path(&app, &path)?;
    if !projects::has_reverb(Path::new(&dir)) {
        return Err("This project doesn't require laravel/reverb".into());
    }
    let (q, auto) = (Arc::clone(&servers.0), Arc::clone(&auto));
    // Off the main thread: picking the port asks the machine.
    blocking(move || {
        let port = auto.reverb_port(&machine, &path)?;
        let (a, b) = (app.clone(), app.clone());
        q.spawn(
            &machine,
            &path,
            &orb::machine_path(&dir),
            queue::Spawn::artisan(reverb::start_args(), Some(port.to_string())),
            move |l| {
                let _ = a.emit("reverb-log", l);
            },
            move |w| {
                let _ = b.emit("reverb-server", w);
            },
        )
    })
    .await
}

#[tauri::command]
async fn reverb_stop(
    servers: tauri::State<'_, ReverbServers>,
    auto: tauri::State<'_, Arc<autostart::Autostart>>,
    path: String,
) -> Result<queue::WorkerInfo, String> {
    auto.new_visit_next(&path);
    let r = Arc::clone(&servers.0);
    blocking(move || r.stop(&path)).await
}

#[tauri::command]
fn reverb_forget(servers: tauri::State<ReverbServers>, path: String) {
    servers.0.forget(&path);
}

#[tauri::command]
fn reverb_config(app: AppHandle, path: String) -> Result<reverb::ReverbConfig, String> {
    Ok(reverb::config(Path::new(&project_path(&app, &path)?)))
}

// ---- Services ----

#[tauri::command]
async fn services_list(machine: String) -> Result<Vec<services::Service>, String> {
    blocking(move || services::list(&machine)).await
}

#[tauri::command]
async fn service_action(machine: String, unit: String, action: String) -> Result<(), String> {
    blocking(move || services::action(&machine, &unit, &action)).await
}

#[tauri::command]
async fn service_logs(machine: String, unit: String) -> Result<Vec<String>, String> {
    blocking(move || services::logs(&machine, &unit)).await
}

/// Uninstalls a service; progress arrives as `install-log` events with the service id as item.
#[tauri::command]
async fn service_remove(
    app: AppHandle,
    sites: tauri::State<'_, Arc<sites::Sites>>,
    machine: String,
    id: String,
    delete_data: bool,
) -> Result<(), String> {
    let sites = Arc::clone(&sites);
    blocking(move || {
        let result = services::remove(&machine, &id, delete_data, |line| {
            let _ = app.emit("install-log", InstallLine { machine: machine.clone(), item: id.clone(), line });
        });
        // Removing the default PHP moves php to another version; the sites follow it.
        if id.starts_with("php-") {
            sites.invalidate();
        }
        result
    })
    .await
}

/// Makes a PHP version the machine's default, for the CLI and the `.test` sites.
#[tauri::command]
async fn php_use(sites: tauri::State<'_, Arc<sites::Sites>>, machine: String, version: String) -> Result<(), String> {
    let sites = Arc::clone(&sites);
    blocking(move || {
        services::use_php(&machine, &version)?;
        sites.invalidate();
        Ok(())
    })
    .await
}

// ---- Mail (Mailpit) ----

#[tauri::command]
async fn mail_list(machine: String, tag: Option<String>) -> Result<serde_json::Value, String> {
    blocking(move || mail::list(&machine, tag.as_deref())).await
}

#[tauri::command]
async fn mail_message(machine: String, id: String) -> Result<serde_json::Value, String> {
    blocking(move || mail::message(&machine, &id)).await
}

#[tauri::command]
async fn mail_headers(machine: String, id: String) -> Result<serde_json::Value, String> {
    blocking(move || mail::headers(&machine, &id)).await
}

#[tauri::command]
async fn mail_delete(machine: String, ids: Vec<String>, tag: Option<String>) -> Result<(), String> {
    blocking(move || mail::delete(&machine, &ids, tag.as_deref())).await
}

#[tauri::command]
fn mail_env(app: AppHandle, path: String) -> Result<mail::MailEnv, String> {
    Ok(mail::env(Path::new(&project_path(&app, &path)?)))
}

#[tauri::command]
fn mail_use_mailpit(app: AppHandle, path: String) -> Result<mail::MailEnv, String> {
    mail::use_mailpit(Path::new(&project_path(&app, &path)?))
}

// ---- Auto-start (services started on a site's first visit) ----

#[tauri::command]
fn autostart_set_machine(app: AppHandle, auto: tauri::State<Arc<autostart::Autostart>>, machine: Option<String>) -> Result<(), String> {
    if let Some(m) = &machine {
        orb::checked(m)?;
    }
    auto.set_machine(&app, machine);
    Ok(())
}

/// Scheduler, Pulse and Vite processes (keyed `<path>#<kind>`); Horizon and
/// queue workers are in `queue_workers`, Reverb in `reverb_servers`.
#[tauri::command]
fn autostart_workers(auto: tauri::State<Arc<autostart::Autostart>>) -> Vec<queue::WorkerInfo> {
    auto.extras.list()
}

#[tauri::command]
fn vite_info(app: AppHandle, path: String) -> Result<autostart::ViteInfo, String> {
    Ok(autostart::vite_info(Path::new(&project_path(&app, &path)?)))
}

#[tauri::command]
fn octane_info(app: AppHandle, path: String) -> Result<octane::OctaneInfo, String> {
    Ok(octane::info(Path::new(&project_path(&app, &path)?)))
}

#[tauri::command]
fn autostart_status(auto: tauri::State<Arc<autostart::Autostart>>) -> autostart::Status {
    auto.status()
}

#[tauri::command]
async fn autostart_services(
    app: AppHandle,
    auto: tauri::State<'_, Arc<autostart::Autostart>>,
    path: String,
) -> Result<Vec<autostart::ServiceState>, String> {
    let dir = project_path(&app, &path)?;
    let a = Arc::clone(&auto);
    // Keyed by the path the UI knows the project by.
    blocking(move || {
        let mut v = a.states(&app, &dir);
        if dir != path {
            for s in &mut v {
                s.key = a.key(&path, s.kind);
                s.worker = a.worker(&path, s.kind);
            }
        }
        Ok(v)
    })
    .await
}

#[tauri::command]
fn autostart_log(auto: tauri::State<Arc<autostart::Autostart>>, path: String, kind: String) -> Result<Vec<String>, String> {
    Ok(auto.log(&path, autostart::Kind::parse(&kind)?))
}

#[tauri::command]
async fn autostart_start(
    app: AppHandle,
    auto: tauri::State<'_, Arc<autostart::Autostart>>,
    machine: String,
    path: String,
    kind: String,
) -> Result<queue::WorkerInfo, String> {
    let kind = autostart::Kind::parse(&kind)?;
    project_path(&app, &path)?;
    // Off the main thread: picking an Octane or Reverb port asks the machine.
    let a = Arc::clone(&auto);
    blocking(move || a.start(&app, &machine, &path, kind, false)).await
}

#[tauri::command]
async fn autostart_stop(
    auto: tauri::State<'_, Arc<autostart::Autostart>>,
    path: String,
    kind: String,
) -> Result<queue::WorkerInfo, String> {
    let kind = autostart::Kind::parse(&kind)?;
    let a = Arc::clone(&auto);
    blocking(move || a.stop(&path, kind)).await
}

#[tauri::command]
fn autostart_forget(auto: tauri::State<Arc<autostart::Autostart>>, path: String, kind: String) -> Result<(), String> {
    auto.forget(&path, autostart::Kind::parse(&kind)?);
    Ok(())
}

#[tauri::command]
fn settings_set_auto_services(app: AppHandle, on: bool) -> Result<Settings, String> {
    let dir = config_dir(&app)?;
    let mut s = settings::load(&dir);
    s.auto_services = on;
    settings::save(&dir, &s)?;
    Ok(s)
}

#[tauri::command]
fn settings_set_auto_config_cache(app: AppHandle, on: bool) -> Result<Settings, String> {
    let dir = config_dir(&app)?;
    let mut s = settings::load(&dir);
    s.auto_config_cache = on;
    settings::save(&dir, &s)?;
    Ok(s)
}

/// Turns auto-start off (`off`) or back on for one service of one project.
/// Opt-in services (all but Horizon) are kept in `enabled_services`, Horizon in `disabled_services`.
#[tauri::command]
fn settings_set_service_disabled(app: AppHandle, path: String, kind: String, off: bool) -> Result<Settings, String> {
    let kind = autostart::Kind::parse(&kind)?;
    project_path(&app, &path)?;
    let dir = config_dir(&app)?;
    let mut s = settings::load(&dir);
    let (map, add) = if kind.opt_in() { (&mut s.enabled_services, !off) } else { (&mut s.disabled_services, off) };
    let list = map.entry(path.clone()).or_default();
    list.retain(|k| k != kind.id());
    if add {
        list.push(kind.id().to_string());
        list.sort();
    }
    if list.is_empty() {
        map.remove(&path);
    }
    settings::save(&dir, &s)?;
    Ok(s)
}

#[tauri::command]
fn settings_set_auto_update(app: AppHandle, on: bool) -> Result<Settings, String> {
    let dir = config_dir(&app)?;
    let mut s = settings::load(&dir);
    s.auto_update = on;
    settings::save(&dir, &s)?;
    Ok(s)
}

#[tauri::command]
fn settings_set_remote_colors(app: AppHandle, on: bool) -> Result<Settings, String> {
    let dir = config_dir(&app)?;
    let mut s = settings::load(&dir);
    s.remote_colors = on;
    settings::save(&dir, &s)?;
    Ok(s)
}

#[tauri::command]
fn settings_set_theme(app: AppHandle, theme: String) -> Result<Settings, String> {
    let dir = config_dir(&app)?;
    let mut s = settings::load(&dir);
    s.theme = settings::check_theme(&theme)?;
    settings::save(&dir, &s)?;
    Ok(s)
}

// ---- Bauxite updates ----

#[tauri::command]
fn update_status(up: tauri::State<Arc<updater::AppUpdater>>) -> updater::Status {
    up.status()
}

#[tauri::command]
async fn update_check(app: AppHandle, up: tauri::State<'_, Arc<updater::AppUpdater>>) -> Result<updater::Status, String> {
    Ok(up.check(&app, true).await)
}

#[tauri::command]
async fn update_install(app: AppHandle, up: tauri::State<'_, Arc<updater::AppUpdater>>) -> Result<(), String> {
    up.install(&app).await
}

#[tauri::command]
fn update_releases_url() -> &'static str {
    updater::RELEASES_URL
}

/// Open terminals and running background services, which a restart would stop.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RestartImpact {
    terminals: usize,
    services: usize,
    recipes: usize,
    /// Database exports and imports.
    transfers: usize,
}

#[tauri::command]
fn update_restart_impact(
    terms: tauri::State<Arc<term::Terms>>,
    remotes: tauri::State<Arc<remote::Remotes>>,
    queues: tauri::State<Arc<queue::Queues>>,
    reverbs: tauri::State<ReverbServers>,
    auto: tauri::State<Arc<autostart::Autostart>>,
    recipes: tauri::State<Arc<remote::recipes::Recipes>>,
) -> RestartImpact {
    let running = |ws: Vec<queue::WorkerInfo>| ws.into_iter().filter(|w| w.running).count();
    RestartImpact {
        terminals: terms.count() + remotes.shell_count(),
        services: running(queues.list()) + running(reverbs.0.list()) + running(auto.extras.list()),
        recipes: recipes.running(),
        transfers: remotes.db_transfers(),
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let terms = Arc::new(term::Terms::default());
    let queues = Arc::new(queue::Queues::default());
    let reverbs = Arc::new(queue::Queues::tagged("#reverb"));
    let auto = Arc::new(autostart::Autostart::new(Arc::clone(&queues), Arc::clone(&reverbs)));
    let (t, q, r, x) = (Arc::clone(&terms), Arc::clone(&queues), Arc::clone(&reverbs), Arc::clone(&auto));
    let runner = Arc::clone(&auto);
    let env_watch = Arc::new(envwatch::EnvWatch::default());
    let sites = Arc::new(sites::Sites::default());
    let sites_runner = Arc::clone(&sites);
    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(move |app| {
            runner.run(app.handle().clone());
            env_watch.run(app.handle().clone());
            if let Ok(dir) = config_dir(app.handle()) {
                sites_runner.run(app.handle().clone(), dir);
            }
            let up = Arc::new(updater::AppUpdater::new(app.package_info().version.to_string()));
            app.manage(Arc::clone(&up));
            up.run(app.handle().clone());
            app.set_menu(app_menu(app.handle())?)?;
            Ok(())
        })
        .on_menu_event(|app, event| {
            if event.id() == CLOSE_TAB {
                let _ = app.emit("close-tab", ());
            } else if event.id() == OPEN_SETTINGS {
                let _ = app.emit("open-settings", ());
            } else if event.id() == QUIT {
                quit(app);
            }
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.state::<Arc<remote::recipes::Recipes>>().running() + window.state::<Arc<remote::Remotes>>().db_transfers() > 0 {
                    api.prevent_close();
                    quit(window.app_handle());
                }
            }
        })
        .manage(auto)
        .manage(sites)
        .manage(terms)
        .manage(Arc::new(remote::Remotes::default()))
        .manage(Arc::new(remote::recipes::Recipes::default()))
        .manage(queues)
        .manage(ReverbServers(reverbs))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .invoke_handler(tauri::generate_handler![
            orb_status,
            orb_start,
            orb_install_brew,
            orb_download_url,
            machines_list,
            machine_start,
            machine_stop,
            machine_distros,
            machine_create,
            machine_delete,
            machine_probe,
            machine_stats,
            catalog_preview,
            machine_install,
            settings_get,
            settings_set_projects_dir,
            settings_set_machine,
            settings_set_favorites,
            settings_set_fonts,
            projects_scan,
            term_open,
            term_open_mac,
            term_write,
            term_resize,
            term_close,
            remote_servers,
            remote_all_servers,
            remote_reorder,
            remote_set_color,
            remote_export,
            remote_import_preview,
            remote_import,
            backup_info,
            backup_export,
            backup_preview,
            backup_import,
            remote_save,
            remote_delete,
            remote_has_secret,
            remote_ssh_config_hosts,
            remote_default_steps,
            remote_test,
            remote_detect_os,
            remote_trust_host,
            remote_git_access,
            remote_git_create_key,
            remote_git_connect,
            remote_disconnect,
            remote_shell_open,
            remote_history,
            remote_history_add,
            remote_history_clear,
            remote_shell_write,
            remote_shell_resize,
            remote_shell_close,
            sftp_list,
            sftp_search,
            sftp_mkdir,
            sftp_rename,
            sftp_read_text,
            sftp_write_text,
            sftp_delete,
            sftp_download,
            sftp_upload,
            sftp_cancel,
            remote_deploy,
            remote_deploy_stop,
            remote_tail_start,
            remote_tail_stop,
            db_open,
            db_set_writes,
            db_tables,
            db_structure,
            db_browse,
            db_value,
            db_edit,
            db_run,
            db_stop,
            db_history,
            db_export,
            db_import,
            db_transfer_stop,
            recipes_list,
            recipe_script,
            recipe_form,
            recipe_preflight,
            recipe_apps,
            recipe_start,
            recipe_stop,
            recipe_runs,
            recipe_run,
            recipe_suggest_project,
            recipe_link_project,
            queue_workers,
            queue_log,
            queue_start,
            queue_stop,
            queue_forget,
            queue_state,
            queue_action,
            reverb_servers,
            rust_apps,
            reverb_log,
            reverb_start,
            reverb_stop,
            reverb_forget,
            reverb_config,
            autostart_set_machine,
            autostart_status,
            autostart_workers,
            vite_info,
            octane_info,
            autostart_services,
            autostart_log,
            autostart_start,
            autostart_stop,
            autostart_forget,
            settings_set_auto_services,
            settings_set_service_disabled,
            settings_set_auto_config_cache,
            settings_set_auto_update,
            settings_set_remote_colors,
            settings_set_theme,
            update_status,
            update_check,
            update_install,
            update_releases_url,
            update_restart_impact,
            services_list,
            service_action,
            service_logs,
            service_remove,
            php_use,
            mail_list,
            mail_message,
            mail_headers,
            mail_delete,
            mail_env,
            mail_use_mailpit,
            sites_status,
            sites_setup,
            sites_ca_path,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(move |_, event| {
            // Don't leave shells, queue workers, Reverb servers or auto-started services running in the machine after quitting.
            if let tauri::RunEvent::Exit = event {
                t.close_all();
                q.stop_all();
                r.stop_all();
                x.stop_all();
            }
        });
}

/// Against the real machine and ~/www: `cargo test -- --ignored --nocapture`.
#[cfg(test)]
mod live {
    use super::*;

    #[test]
    #[ignore]
    fn probe_suggest_and_stream() {
        let probe = catalog::parse_probe(&orb::run_script("ubuntu", catalog::PROBE_SCRIPT, &[]).unwrap());
        let www = format!("{}/www", std::env::var("HOME").unwrap());
        let found = projects::scan(Path::new(&www)).unwrap();
        let needs = projects::needs(&found);
        println!("{} projects, needs {needs:?}", found.len());
        for p in found.iter().filter(|p| p.kind != projects::Kind::Unknown).take(8) {
            println!("  {:<20} {:?} {:?}", p.name, p.kind, p.host);
        }
        for e in catalog::suggestions(&probe, needs) {
            println!("  {:<10} {:?} {:?} {:?} {:?}", e.item.id, e.status, e.version, e.reason, e.versions);
        }
        let mut lines = vec![];
        orb::stream_script("ubuntu", "echo out; echo err >&2; echo \"arg=$1\"", &["x"], |l| lines.push(l)).unwrap();
        assert_eq!(lines, ["out", "err", "arg=x"]);
        assert!(orb::stream_script("ubuntu", "exit 3", &[], |_| {}).is_err());
    }
}

#[cfg(test)]
mod live_project {
    use super::*;
    use std::time::Duration;

    /// `cargo test live_project -- --ignored --nocapture`, on ubuntu + ~/www/dine.
    #[test]
    #[ignore]
    fn terminal_and_queue() {
        let dir = format!("{}/www/dine", std::env::var("HOME").unwrap());
        // terminal
        let terms = Arc::new(term::Terms::default());
        let out = Arc::new(Mutex::new(String::new()));
        let o = Arc::clone(&out);
        let id = terms.open("ubuntu", &dir, 100, 30, move |d| o.lock().unwrap().push_str(&d.data), |_| {}).unwrap();
        std::thread::sleep(Duration::from_secs(2));
        // Answer the shell's terminal queries the way xterm.js does.
        terms.write(id, "\x1b]11;rgb:1b1b/1b1b/1818\x1b\\\x1b[1;1R").unwrap();
        std::thread::sleep(Duration::from_secs(2));
        terms.write(id, "echo HELLO-$((40+2)); pwd; echo HOST=$(hostname) OS=$(uname -s)\r").unwrap();
        std::thread::sleep(Duration::from_secs(2));
        let got = out.lock().unwrap().clone();
        println!("--- terminal ---\n{got}");
        assert!(got.contains("HELLO-42"));
        assert!(got.contains("/mnt/mac/Users/"));
        assert!(got.contains("HOST=ubuntu OS=Linux"));
        terms.close(id);

        // queue state
        let s = queue::state("ubuntu", &orb::machine_path(&dir));
        println!("--- state --- {s:?}");

        // worker
        let qs = Arc::new(queue::Queues::default());
        qs.start("ubuntu", &dir, &orb::machine_path(&dir), Some("bauxite-live-test".into()), None, |l| println!("log: {}", l.line), |w| println!("change: {:?} {:?}", w.running, w.exit)).unwrap();
        std::thread::sleep(Duration::from_secs(5));
        let w = qs.stop(&dir).unwrap();
        println!("stop -> running={} stopping={}", w.running, w.stopping);
        std::thread::sleep(Duration::from_secs(4));
        let l = qs.list();
        println!("after: running={} exit={:?}", l[0].running, l[0].exit);
        assert!(!l[0].running);
        let left = orb::run_script("ubuntu", "pgrep -af 'queue:work' || true", &[]).unwrap();
        println!("left in machine: {left:?}");
        assert!(!left.contains("artisan queue:work"));
    }
    use std::sync::Mutex;
}
