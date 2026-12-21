//! Servers, and which projects use them, in `servers.json`.
//!
//! A server (address and login) is saved once and shown on the Servers page. A
//! project links to servers, each with its own folder, deploy steps and log file.
//! Links for a project that isn't on this Mac (from an import) wait under the
//! project's folder name, and move into the project the first time it's opened.
//!
//! The old `remotes.json` (servers saved inside each project) is read once, when
//! there's no `servers.json` yet: copies of one server (same address, user and
//! login) become one. It's left in place, so an older Bauxite still finds it.

use super::config::{self, Auth, RemoteServer, ServerOs};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

/// Where a server is and how to log in.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Server {
    pub id: String,
    pub label: String,
    pub color: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    pub auth: Auth,
    pub key_path: Option<String>,
    pub key_saved: bool,
    pub os: Option<ServerOs>,
}

impl Default for Server {
    fn default() -> Self {
        Server::from(&RemoteServer::default())
    }
}

/// What one project does on one server.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Link {
    pub server_id: String,
    pub remote_path: String,
    pub deploy_steps: Vec<String>,
    pub log_file: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Store {
    pub servers: Vec<Server>,
    /// Project path → its links.
    pub projects: BTreeMap<String, Vec<Link>>,
    /// Project folder name → links waiting for a project of that name.
    pub waiting: BTreeMap<String, Vec<Link>>,
}

/// A server on the Servers page, with the projects that use it.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ServerUse {
    #[serde(flatten)]
    pub server: RemoteServer,
    /// Paths of the projects linked to it.
    pub projects: Vec<String>,
    /// Folder names of projects not on this Mac that will use it.
    pub waiting: Vec<String>,
}

impl From<&RemoteServer> for Server {
    fn from(r: &RemoteServer) -> Self {
        Server {
            id: r.id.clone(),
            label: r.label.clone(),
            color: r.color.clone(),
            host: r.host.clone(),
            port: r.port,
            user: r.user.clone(),
            auth: r.auth,
            key_path: r.key_path.clone(),
            key_saved: r.key_saved,
            os: r.os.clone(),
        }
    }
}

impl From<&RemoteServer> for Link {
    fn from(r: &RemoteServer) -> Self {
        Link {
            server_id: r.id.clone(),
            remote_path: r.remote_path.clone(),
            deploy_steps: r.deploy_steps.clone(),
            log_file: r.log_file.clone(),
        }
    }
}

/// The server as one project sees it; with no link (the Servers page) it works in `~`.
pub fn view(s: &Server, link: Option<&Link>, project: &str) -> RemoteServer {
    RemoteServer {
        id: s.id.clone(),
        label: s.label.clone(),
        color: s.color.clone(),
        host: s.host.clone(),
        port: s.port,
        user: s.user.clone(),
        auth: s.auth,
        key_path: s.key_path.clone(),
        key_saved: s.key_saved,
        os: s.os.clone(),
        remote_path: link.map(|l| l.remote_path.clone()).unwrap_or_else(|| "~".into()),
        // A link with no folder is a whole-server login: nothing to deploy or tail (older saves may still list steps).
        deploy_steps: link.filter(|l| l.remote_path != "~").map(|l| l.deploy_steps.clone()).unwrap_or_default(),
        log_file: link.filter(|l| l.remote_path != "~").map(|l| l.log_file.clone()).unwrap_or_default(),
        project: project.to_string(),
    }
}

impl Store {
    fn server(&self, id: &str) -> Option<&Server> {
        self.servers.iter().find(|s| s.id == id)
    }

    /// The project's servers, in the order they were linked.
    pub fn list(&self, project: &str) -> Vec<RemoteServer> {
        self.projects
            .get(project)
            .into_iter()
            .flatten()
            .filter_map(|l| self.server(&l.server_id).map(|s| view(s, Some(l), project)))
            .collect()
    }

    /// Every server, with who uses it.
    pub fn all(&self) -> Vec<ServerUse> {
        self.servers
            .iter()
            .map(|s| {
                let users = |m: &BTreeMap<String, Vec<Link>>| {
                    m.iter().filter(|(_, ls)| ls.iter().any(|l| l.server_id == s.id)).map(|(k, _)| k.clone()).collect()
                };
                ServerUse { server: view(s, None, ""), projects: users(&self.projects), waiting: users(&self.waiting) }
            })
            .collect()
    }

    /// One server as `project` sees it (`""`: the Servers page).
    pub fn find(&self, project: &str, id: &str) -> Result<RemoteServer, String> {
        let s = self.server(id).ok_or("That server was removed")?;
        if project.is_empty() {
            return Ok(view(s, None, ""));
        }
        let link = self
            .projects
            .get(project)
            .and_then(|ls| ls.iter().find(|l| l.server_id == id))
            .ok_or("That server isn't linked to this project anymore")?;
        Ok(view(s, Some(link), project))
    }

    /// Moves links waiting for a project with this folder's name into it. True if any moved.
    pub fn adopt(&mut self, project: &str) -> bool {
        let Some(name) = Path::new(project).file_name().map(|n| n.to_string_lossy().to_string()) else { return false };
        let Some(links) = self.waiting.remove(&name) else { return false };
        let mine = self.projects.entry(project.to_string()).or_default();
        for l in links {
            if !mine.iter().any(|m| m.server_id == l.server_id) {
                mine.push(l);
            }
        }
        true
    }

    /// Adds or updates a server (no id: a new one) and, for a project, its link.
    pub fn save(&mut self, project: &str, r: RemoteServer) -> Result<RemoteServer, String> {
        let mut r = config::clean(r)?;
        if r.id.is_empty() {
            r.id = config::new_id();
            r.os = None;
            self.servers.push(Server::from(&r));
        } else {
            let slot = self.servers.iter_mut().find(|s| s.id == r.id).ok_or("That server was removed")?;
            // The system is only ever detected; it stays unless the server now points somewhere else.
            r.os = if slot.host == r.host && slot.port == r.port { slot.os.take() } else { None };
            *slot = Server::from(&r);
        }
        if !project.is_empty() {
            let links = self.projects.entry(project.to_string()).or_default();
            let link = Link::from(&r);
            match links.iter_mut().find(|l| l.server_id == r.id) {
                Some(l) => *l = link,
                None => links.push(link),
            }
        }
        r.project = project.to_string();
        if project.is_empty() {
            r.remote_path = "~".into();
            r.deploy_steps.clear();
            r.log_file.clear();
        }
        Ok(r)
    }

    /// Puts the project's servers in this order (ids it doesn't name keep their place at the end).
    pub fn reorder(&mut self, project: &str, ids: &[String]) {
        if let Some(ls) = self.projects.get_mut(project) {
            ls.sort_by_key(|l| ids.iter().position(|i| *i == l.server_id).unwrap_or(usize::MAX));
        }
    }

    /// Takes the server off the project; it stays on the Servers page.
    pub fn unlink(&mut self, project: &str, id: &str) {
        if let Some(ls) = self.projects.get_mut(project) {
            ls.retain(|l| l.server_id != id);
            if ls.is_empty() {
                self.projects.remove(project);
            }
        }
    }

    /// Deletes the server and every link to it.
    pub fn remove(&mut self, id: &str) {
        self.servers.retain(|s| s.id != id);
        for m in [&mut self.projects, &mut self.waiting] {
            for ls in m.values_mut() {
                ls.retain(|l| l.server_id != id);
            }
            m.retain(|_, ls| !ls.is_empty());
        }
    }

    /// Recolours a server everywhere it's used (no reconnect, no test).
    pub fn set_color(&mut self, id: &str, color: &str) -> Result<(), String> {
        if !super::config::COLORS.contains(&color) {
            return Err(format!("Unknown colour: {color}"));
        }
        let s = self.servers.iter_mut().find(|s| s.id == id).ok_or("That server was removed")?;
        s.color = color.to_string();
        Ok(())
    }

    pub fn set_os(&mut self, id: &str, os: Option<ServerOs>) -> Result<bool, String> {
        let s = self.servers.iter_mut().find(|s| s.id == id).ok_or("That server was removed")?;
        if s.os == os {
            return Ok(false);
        }
        s.os = os;
        Ok(true)
    }
}

// ---- The file ----

fn file(dir: &Path) -> PathBuf {
    dir.join("servers.json")
}

fn old_file(dir: &Path) -> PathBuf {
    dir.join("remotes.json")
}

/// Reads the store, starting from `remotes.json` the first time.
pub fn load(dir: &Path) -> Store {
    if let Ok(text) = fs::read_to_string(file(dir)) {
        return serde_json::from_str(&text).unwrap_or_default();
    }
    let Ok(text) = fs::read_to_string(old_file(dir)) else { return Store::default() };
    let old: BTreeMap<String, Vec<RemoteServer>> = serde_json::from_str(&text).unwrap_or_default();
    let store = migrate(old, config::has_secret);
    let _ = save(dir, &store);
    store
}

pub fn save(dir: &Path, store: &Store) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let json = serde_json::to_string_pretty(store).map_err(|e| e.to_string())?;
    let tmp = dir.join("servers.json.tmp");
    fs::write(&tmp, json).map_err(|e| e.to_string())?;
    fs::rename(&tmp, file(dir)).map_err(|e| e.to_string())
}

/// Loads, changes and saves the store in one go.
pub fn edit<T>(dir: &Path, f: impl FnOnce(&mut Store) -> Result<T, String>) -> Result<T, String> {
    use std::sync::Mutex;
    static LOCK: Mutex<()> = Mutex::new(());
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut store = load(dir);
    let out = f(&mut store)?;
    save(dir, &store)?;
    Ok(out)
}

/// The same server saved in two projects: same address, user and login, and no
/// secret that only the copy has (secrets stay with their server id).
fn same_login(a: &Server, b: &RemoteServer, has_secret: &impl Fn(&str) -> bool) -> bool {
    a.host == b.host
        && a.port == b.port
        && a.user == b.user
        && a.auth == b.auth
        && a.key_path == b.key_path
        && !a.key_saved
        && !b.key_saved
        && (!has_secret(&b.id) || has_secret(&a.id))
}

/// Turns per-project servers into shared servers plus links.
pub fn migrate(old: BTreeMap<String, Vec<RemoteServer>>, has_secret: impl Fn(&str) -> bool) -> Store {
    let mut store = Store::default();
    for (project, list) in old {
        let mut links: Vec<Link> = vec![];
        for r in list {
            let taken = |id: &str| links.iter().any(|l| l.server_id == id);
            let id = match store.servers.iter_mut().find(|s| !taken(&s.id) && same_login(s, &r, &has_secret)) {
                Some(s) => {
                    if s.os.is_none() {
                        s.os = r.os.clone();
                    }
                    s.id.clone()
                }
                None => {
                    store.servers.push(Server::from(&r));
                    r.id.clone()
                }
            };
            links.push(Link { server_id: id, ..Link::from(&r) });
        }
        if !links.is_empty() {
            store.projects.insert(project, links);
        }
    }
    store
}

#[cfg(test)]
mod tests {
    use super::*;

    fn srv(id: &str, host: &str) -> RemoteServer {
        RemoteServer {
            id: id.into(),
            label: "Production".into(),
            host: host.into(),
            user: "forge".into(),
            remote_path: "/var/www/app".into(),
            ..Default::default()
        }
    }

    #[test]
    fn migrates_and_merges_copies() {
        let mut old = BTreeMap::new();
        old.insert("/p/shop".to_string(), vec![srv("a", "1.1.1.1"), RemoteServer { remote_path: "/var/www/staging".into(), ..srv("a2", "1.1.1.1") }]);
        old.insert(
            "/p/blog".to_string(),
            vec![
                RemoteServer { remote_path: "/var/www/blog".into(), ..srv("b", "1.1.1.1") },
                RemoteServer { auth: Auth::Password, ..srv("c", "2.2.2.2") },
                RemoteServer { auth: Auth::Password, ..srv("d", "2.2.2.2") },
            ],
        );
        // Only `d` has a password saved: it can't fold into `c`.
        let st = migrate(old, |id| id == "d");
        // blog is first (BTreeMap order): b, c, d. shop: a → b (same login); a2 can't share b inside shop.
        let ids: Vec<_> = st.servers.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, ["b", "c", "d", "a2"]);
        let shop = st.list("/p/shop");
        assert_eq!((shop[0].id.as_str(), shop[0].remote_path.as_str()), ("b", "/var/www/app"));
        assert_eq!((shop[1].id.as_str(), shop[1].remote_path.as_str()), ("a2", "/var/www/staging"));
        assert_eq!(st.list("/p/blog")[0].remote_path, "/var/www/blog");
        let b = st.all().into_iter().find(|u| u.server.id == "b").unwrap();
        assert_eq!(b.projects, ["/p/blog", "/p/shop"]);
    }

    #[test]
    fn saves_links_and_servers() {
        let mut st = Store::default();
        let a = st.save("/p/shop", RemoteServer { id: String::new(), ..srv("", "1.1.1.1") }).unwrap();
        assert!(a.id.starts_with("srv-") && a.project == "/p/shop");
        // Linking it to another project with its own folder.
        st.save("/p/blog", RemoteServer { remote_path: "/srv/blog".into(), ..a.clone() }).unwrap();
        assert_eq!(st.servers.len(), 1);
        assert_eq!(st.find("/p/blog", &a.id).unwrap().remote_path, "/srv/blog");
        assert_eq!(st.find("/p/shop", &a.id).unwrap().remote_path, "/var/www/app");
        assert_eq!(st.find("", &a.id).unwrap().remote_path, "~");
        // Changing the login from the Servers page reaches every project.
        st.save("", RemoteServer { port: 2222, ..st.find("", &a.id).unwrap() }).unwrap();
        assert_eq!(st.find("/p/shop", &a.id).unwrap().port, 2222);
        assert_eq!(st.find("/p/shop", &a.id).unwrap().remote_path, "/var/www/app");
        let b = st.save("/p/blog", srv("", "2.2.2.2")).unwrap();
        st.reorder("/p/blog", &[b.id.clone(), a.id.clone()]);
        assert_eq!(st.list("/p/blog").iter().map(|s| s.id.clone()).collect::<Vec<_>>(), [b.id.clone(), a.id.clone()]);
        st.reorder("/p/blog", &["nope".into()]);
        assert_eq!(st.list("/p/blog").len(), 2);
        st.remove(&b.id);
        st.unlink("/p/shop", &a.id);
        assert!(st.list("/p/shop").is_empty() && st.servers.len() == 1);
        st.remove(&a.id);
        assert!(st.servers.is_empty() && st.projects.is_empty());
    }

    #[test]
    fn waiting_links_join_their_project() {
        let mut st = Store::default();
        let a = st.save("", srv("", "1.1.1.1")).unwrap();
        st.waiting.insert("shop".into(), vec![Link { server_id: a.id.clone(), remote_path: "/var/www/shop".into(), ..Default::default() }]);
        assert!(!st.adopt("/p/blog"));
        assert!(st.adopt("/p/shop"));
        assert_eq!(st.list("/p/shop")[0].remote_path, "/var/www/shop");
        assert!(st.waiting.is_empty());
    }

    #[test]
    fn starts_from_the_old_file() {
        let dir = std::env::temp_dir().join(format!("bauxite-store-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let mut old = BTreeMap::new();
        old.insert("/p/shop".to_string(), vec![srv("a", "1.1.1.1")]);
        fs::write(old_file(&dir), serde_json::to_string(&old).unwrap()).unwrap();
        assert_eq!(load(&dir).list("/p/shop")[0].id, "a");
        assert!(file(&dir).exists() && old_file(&dir).exists());
        edit(&dir, |st| st.save("/p/shop", RemoteServer { port: 2200, ..st.find("/p/shop", "a")? })).unwrap();
        assert_eq!(load(&dir).find("/p/shop", "a").unwrap().port, 2200);
        fs::remove_dir_all(&dir).unwrap();
    }
}
