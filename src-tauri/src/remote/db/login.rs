//! Who logs in to the database: the project's `.env`, root, or details typed by hand.

use super::super::config::{self, shq, RemoteServer};
use super::super::conn::Conn as Ssh;
use super::super::recipes::{root, secret_account};
use super::tunnel::Target;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// Details typed by hand, kept in the Keychain as JSON.
#[derive(Clone, Serialize, Deserialize)]
pub struct Custom {
    pub user: String,
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub database: String,
}

/// A login, and the places to try it.
#[derive(Clone)]
pub struct Creds {
    pub user: String,
    pub pass: String,
    pub db: Option<String>,
    pub targets: Vec<Target>,
}

/// The Keychain account of the details typed for a project on a server.
pub fn custom_account(s: &RemoteServer) -> String {
    // account names can't hold spaces, and a project's path can: FNV-1a of it
    let h = s.project.bytes().fold(0xcbf29ce484222325u64, |h, b| (h ^ b as u64).wrapping_mul(0x100000001b3));
    format!("{}|db|{h:016x}", s.id)
}

/// The Keychain account of root's password: the one the recipes set and use.
pub fn root_account(server_id: &str) -> String {
    secret_account(server_id, "db_root_password")
}

/// Reads a `.env` the way phpdotenv does: quotes, escapes in double quotes, comments, and
/// `${OTHER}` outside single quotes.
pub fn parse(text: &str) -> HashMap<String, String> {
    let mut env: HashMap<String, String> = HashMap::new();
    for line in text.lines() {
        let line = line.trim();
        let line = line.strip_prefix("export ").unwrap_or(line);
        if line.starts_with('#') {
            continue;
        }
        let Some((k, v)) = line.split_once('=') else { continue };
        let v = v.trim_start();
        let quote = v.chars().next().filter(|c| matches!(c, '"' | '\''));
        let mut out = String::new();
        let mut rest = &v[quote.map_or(0, |_| 1)..];
        while let Some(c) = rest.chars().next() {
            rest = &rest[c.len_utf8()..];
            match (c, quote) {
                (c, Some(q)) if c == q => break,
                ('#', None) if out.is_empty() || out.ends_with([' ', '\t']) => break,
                ('\\', Some('"')) => {
                    let Some(n) = rest.chars().next() else { break };
                    rest = &rest[n.len_utf8()..];
                    match n {
                        'n' => out.push('\n'),
                        'r' => out.push('\r'),
                        't' => out.push('\t'),
                        '"' | '\\' | '$' => out.push(n),
                        n => out.extend(['\\', n]),
                    }
                }
                ('$', q) if q != Some('\'') && rest.starts_with('{') && rest.contains('}') => {
                    let end = rest.find('}').unwrap();
                    match env.get(&rest[1..end]) {
                        Some(v) => out.push_str(v),
                        None => out.push_str(&format!("${}", &rest[..=end])),
                    }
                    rest = &rest[end + 1..];
                }
                _ => out.push(c),
            }
        }
        if quote.is_none() {
            out.truncate(out.trim_end().len());
        }
        env.insert(k.trim().to_string(), out);
    }
    env
}

/// The places a host, port and socket stand for. `socket`: where the server has one.
fn targets(host: &str, port: u16, socket: Option<String>) -> Vec<Target> {
    match host {
        "" | "localhost" => socket.map(Target::Socket).into_iter().chain([Target::Tcp("127.0.0.1".into(), port)]).collect(),
        h => vec![Target::Tcp(h.trim_matches(['[', ']']).into(), port)],
    }
}

/// The login in a project's `.env`; the error says what's missing.
pub fn from_env(env: &HashMap<String, String>, socket: Option<String>) -> Result<Creds, String> {
    let get = |k: &str| env.get(k).map(String::as_str).filter(|v| !v.is_empty() && *v != "null");
    match get("DB_CONNECTION") {
        None | Some("mysql" | "mariadb") => {}
        Some(other) => return Err(format!("This project uses {other}. The Database tab works with MariaDB and MySQL.")),
    }
    let (mut user, mut pass, mut db) = (get("DB_USERNAME").map(String::from), get("DB_PASSWORD").unwrap_or_default().to_string(), get("DB_DATABASE").map(String::from));
    let mut host = get("DB_HOST").unwrap_or("127.0.0.1").to_string();
    let mut port = get("DB_PORT").and_then(|p| p.parse().ok()).unwrap_or(3306);
    if let Some(url) = get("DB_URL").or(get("DATABASE_URL")) {
        let url = url.strip_prefix("mariadb://").map(|r| format!("mysql://{r}")).unwrap_or_else(|| url.to_string());
        let bare = url.split('?').next().unwrap_or_default();
        let o = mysql_async::Opts::from_url(bare).map_err(|_| "DB_URL in .env isn't a MySQL address".to_string())?;
        host = o.ip_or_hostname().to_string();
        port = o.tcp_port();
        user = o.user().map(String::from).or(user);
        pass = o.pass().map(String::from).unwrap_or(pass);
        db = o.db_name().map(String::from).or(db);
    }
    Ok(Creds {
        user: user.ok_or("There's no DB_USERNAME in the project's .env")?,
        pass,
        db,
        targets: match get("DB_SOCKET") {
            Some(s) => vec![Target::Socket(s.into())],
            None => targets(&host, port, socket),
        },
    })
}

pub fn from_custom(c: &Custom, socket: Option<String>) -> Result<Creds, String> {
    if c.user.trim().is_empty() {
        return Err("Enter the database user".into());
    }
    Ok(Creds {
        user: c.user.trim().into(),
        pass: c.password.clone(),
        db: Some(c.database.trim().to_string()).filter(|d| !d.is_empty()),
        targets: targets(c.host.trim(), c.port.unwrap_or(3306), socket),
    })
}

pub fn from_root(pass: String, socket: Option<String>) -> Creds {
    Creds { user: "root".into(), pass, db: None, targets: targets("localhost", 3306, socket) }
}

/// Where the server's database has its socket.
pub async fn find_socket(ssh: &Ssh) -> Option<String> {
    let cmd = "for s in /run/mysqld/mysqld.sock /var/run/mysqld/mysqld.sock /var/lib/mysql/mysql.sock /tmp/mysql.sock; do [ -S \"$s\" ] && echo \"$s\" && break; done";
    root::exec(ssh, &format!("sh -c {}", shq(cmd)), "").await.ok().map(|o| o.out).filter(|o| o.starts_with('/'))
}

/// The text of the project's `.env` on the server, read as root when the login can't.
pub async fn read_env(ssh: &Ssh, s: &RemoteServer) -> Result<String, String> {
    let file = format!("{}/.env", s.remote_path.trim_end_matches('/'));
    let cmd = format!("cat {}", shq(&file));
    let got = root::exec(ssh, &cmd, "").await?;
    if got.code == Some(0) {
        return Ok(got.out);
    }
    if got.err.contains("No such file") {
        return Err(format!("There's no {file} on the server"));
    }
    if !file.starts_with('~') {
        if let Ok(r) = root::find(ssh, s, None).await {
            let got = root::exec_root(ssh, &r, &cmd).await?;
            if got.code == Some(0) {
                return Ok(got.out);
            }
        }
    }
    Err(format!("{} can't read {file}", s.user))
}

pub fn saved_custom(s: &RemoteServer) -> Option<Custom> {
    serde_json::from_str(&config::get_secret(&custom_account(s))?).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_dotenv() {
        let e = parse(concat!(
            "# c\nA=plain # note\nB='sh$1${A}\"x' # note\nC=\"a\\\"b\\\\c\\$d ${A}\"\nexport D = x#y \nE=\n",
            "F=\"${F}\"\nG=${NOPE}\nH=\"سارة\"\r\nI=\"open\nJ= # none\nK='a\\b'\n"
        ));
        let g = |k: &str| e[k].as_str();
        assert_eq!((g("A"), g("B"), g("C"), g("D"), g("E")), ("plain", "sh$1${A}\"x", "a\"b\\c$d plain", "x#y", ""));
        assert_eq!((g("F"), g("G"), g("H"), g("I"), g("J"), g("K")), ("${F}", "${NOPE}", "سارة", "open", "", "a\\b"));
    }

    #[test]
    fn env_logins() {
        let sock = || Some("/s".to_string());
        let c = from_env(&parse("DB_USERNAME=u\nDB_PASSWORD='p'\nDB_DATABASE=d"), sock()).unwrap();
        assert_eq!((c.user.as_str(), c.pass.as_str(), c.db.as_deref()), ("u", "p", Some("d")));
        assert_eq!(c.targets, [Target::Tcp("127.0.0.1".into(), 3306)]);
        let c = from_env(&parse("DB_USERNAME=u\nDB_HOST=localhost\nDB_PORT=3307"), sock()).unwrap();
        assert_eq!(c.targets, [Target::Socket("/s".into()), Target::Tcp("127.0.0.1".into(), 3307)]);
        let c = from_env(&parse("DB_URL=mysql://u:p%40x@db.host:3308/shop?charset=utf8"), None).unwrap();
        assert_eq!((c.user.as_str(), c.pass.as_str(), c.db.as_deref()), ("u", "p@x", Some("shop")));
        assert_eq!(c.targets, [Target::Tcp("db.host".into(), 3308)]);
        assert!(from_env(&parse("DB_CONNECTION=sqlite"), None).err().unwrap().contains("sqlite"));
        assert!(from_env(&parse("APP=1"), None).err().unwrap().contains("DB_USERNAME"));
    }
}
