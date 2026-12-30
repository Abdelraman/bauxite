//! Deleting an app from a server: listing what's there to pick from, and forgetting
//! afterwards what Bauxite kept for it.

use super::super::config::{self, RemoteServer};
use super::super::conn::Remotes;
use super::super::store::{self, Store};
use super::model::{fill, RemoveTemplate, Values};
use serde::Serialize;
use std::path::Path;

/// One app, as `apps.sh` prints it. Empty: there's none, or it isn't known.
#[derive(Debug, Clone, Serialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct App {
    pub path: String,
    pub domains: Vec<String>,
    pub certs: Vec<String>,
    /// `APP_ENV`.
    pub env: String,
    /// `php-fpm`, `octane-swoole` or `octane-frankenphp`.
    pub runtime: String,
    pub size: Option<u64>,
    pub user: String,
    /// Why the user has to stay; empty when it can go.
    pub user_stays: String,
    pub db_name: String,
    pub db_user: String,
    /// Why there's no database to delete.
    pub db_stays: String,
}

/// `None` when the script didn't get to its end.
pub fn parse(out: &str) -> Option<Vec<App>> {
    let mut apps = vec![];
    for line in out.lines() {
        if line == "end" {
            return Some(apps);
        }
        let f: Vec<&str> = line.split('\t').collect();
        let ["app", path, domains, certs, env, runtime, kb, user, user_stays, db_name, db_user, db_stays] = f[..] else { continue };
        let words = |s: &str| s.split_whitespace().map(String::from).collect();
        apps.push(App {
            path: path.into(),
            domains: words(domains),
            certs: words(certs),
            env: env.into(),
            runtime: runtime.into(),
            size: kb.parse::<u64>().ok().map(|k| k * 1024),
            user: user.into(),
            user_stays: user_stays.into(),
            db_name: db_name.into(),
            db_user: db_user.into(),
            db_stays: db_stays.into(),
        });
    }
    None
}

/// What a run deletes, by name.
pub struct Gone {
    path: String,
    user: String,
    db_user: String,
}

impl Gone {
    pub fn new(t: &RemoveTemplate, values: &Values) -> Self {
        Gone { path: fill(&t.path, values), user: fill(&t.user, values), db_user: fill(&t.db_user, values) }
    }

    /// Takes the app's login and links out of the store. Gives the servers removed, as (id, name).
    fn forget(&self, st: &mut Store, s: &RemoteServer, user_gone: bool) -> (Vec<(String, String)>, usize) {
        let here: Vec<_> = st.servers.iter().filter(|x| x.host.eq_ignore_ascii_case(&s.host) && x.port == s.port).cloned().collect();
        let mut unlinked = 0;
        for m in [&mut st.projects, &mut st.waiting] {
            for links in m.values_mut() {
                let before = links.len();
                links.retain(|l| l.remote_path.trim_end_matches('/') != self.path || !here.iter().any(|x| x.id == l.server_id));
                unlinked += before - links.len();
            }
            m.retain(|_, links| !links.is_empty());
        }
        let logins: Vec<_> = here
            .into_iter()
            .filter(|x| user_gone && !self.user.is_empty() && x.user == self.user && x.id != s.id)
            .map(|x| (x.id, x.label))
            .collect();
        for (id, _) in &logins {
            st.remove(id);
        }
        (logins, unlinked)
    }

    /// Forgets the app's login, links and passwords. `said`: the run's output has this line.
    pub async fn tidy(&self, remotes: &Remotes, config_dir: &Path, s: &RemoteServer, said: impl Fn(&str) -> bool) -> Vec<String> {
        let user_gone = !self.user.is_empty() && said(&format!("Gone: the Linux user {}", self.user));
        let db_user_gone = !self.db_user.is_empty() && said(&format!("Gone: the database user {}", self.db_user));
        let (logins, unlinked) = match store::edit(config_dir, |st| Ok(self.forget(st, s, user_gone))) {
            Ok(x) => x,
            Err(e) => return vec![format!("The project was deleted, but your saved servers couldn't be updated: {e}")],
        };
        for (id, _) in &logins {
            remotes.stop_jobs(&format!("tail:{id}|"));
            remotes.forget(id).await;
            super::super::history::clear(config_dir, Some(id));
            super::super::db::history::clear(config_dir, id);
            super::forget_server(config_dir, id);
            let _ = config::delete_secret(id);
            let _ = config::delete_secret(&config::key_account(id));
        }
        // passwords remembered for users that are gone
        for slot in super::saved_slots(&s.id) {
            let by = slot.split_once('@');
            if by.is_some_and(|(key, by)| if key == "db_password" { db_user_gone && by == self.db_user } else { user_gone && by == self.user }) {
                let _ = config::delete_secret(&super::secret_account(&s.id, &slot));
            }
        }
        let mut notes: Vec<_> = logins.iter().map(|(_, label)| format!("{label} was removed from your servers: its Linux user is gone.")).collect();
        if unlinked > 0 {
            notes.push(format!("{} was unlinked from your projects here. The files on this Mac weren't touched.", self.path));
        }
        notes
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remote::store::{Link, Server};

    #[test]
    fn reads_the_list() {
        let out = "app\t/var/www/shop\tshop.com www.shop.com\tshop.com\tproduction\toctane-swoole\t2048\tshop_user\t\tshop_db\tshop_dbu\t\napp\t/srv/blog\t\t\tlocal\t\t\tforge\tit can use sudo\t\t\tSQLite\nend";
        let apps = parse(out).unwrap();
        assert_eq!(apps.len(), 2);
        assert_eq!((apps[0].domains.len(), apps[0].size, apps[0].db_user.as_str()), (2, Some(2 << 20), "shop_dbu"));
        assert_eq!((apps[1].size, apps[1].user_stays.as_str(), apps[1].db_stays.as_str()), (None, "it can use sudo", "SQLite"));
        assert_eq!(parse("end").unwrap(), []);
        assert_eq!(parse("app\t/var/www/shop"), None);
    }

    #[test]
    fn forgets_only_what_is_gone() {
        let srv = |id: &str, host: &str, user: &str| Server { id: id.into(), label: id.into(), host: host.into(), user: user.into(), ..Default::default() };
        let link = |id: &str, path: &str| Link { server_id: id.into(), remote_path: path.into(), ..Default::default() };
        let mut st = Store { servers: vec![srv("root", "1.1.1.1", "root"), srv("app", "1.1.1.1", "shop_user"), srv("far", "2.2.2.2", "shop_user")], ..Default::default() };
        st.projects.insert("/p/shop".into(), vec![link("root", "/var/www/shop/"), link("far", "/var/www/shop")]);
        st.projects.insert("/p/shop2".into(), vec![link("root", "/var/www/shop2")]);
        let gone = Gone { path: "/var/www/shop".into(), user: "shop_user".into(), db_user: String::new() };
        let s = store::view(&st.servers[0], None, "");
        let mut kept = st.clone();
        assert_eq!(gone.forget(&mut kept, &s, false), (vec![], 1));
        assert_eq!(kept.servers.len(), 3);
        assert_eq!(gone.forget(&mut st, &s, true).0, [("app".to_string(), "app".to_string())]);
        assert_eq!(st.servers.iter().map(|x| x.id.as_str()).collect::<Vec<_>>(), ["root", "far"]);
        assert_eq!(st.projects["/p/shop"], [link("far", "/var/www/shop")]);
        assert_eq!(st.projects["/p/shop2"].len(), 1);
    }
}
