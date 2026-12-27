//! Against throwaway containers with SSH and a database on 127.0.0.1:42201 (MariaDB, root
//! has the password `rootpw`) and :42202 (MySQL 8, root logs in by socket).
//! `cargo test db_live -- --ignored --nocapture`

use super::tunnel::{connect, Target, Via};
use crate::remote::config::{Auth, RemoteServer};
use crate::remote::recipes::root::Root;
use crate::remote::Remotes;
use mysql_async::prelude::*;
use mysql_async::{Conn, OptsBuilder, Row, Value};
use std::sync::Arc;

/// They share the containers' databases, so one at a time.
static ONE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

const PW: &str = "sh'op $1\"x";

pub fn server(port: u16, user: &str) -> RemoteServer {
    RemoteServer {
        id: format!("db-live-{port}-{user}"),
        // BX_DB_HOST=::1 when this Mac's 127.0.0.1 ports are used up
        host: std::env::var("BX_DB_HOST").unwrap_or("127.0.0.1".into()),
        port: if std::env::var("BX_DB_HOST").is_ok() { port + 2 } else { port },
        user: user.into(),
        auth: Auth::Key,
        key_path: Some("/private/tmp/bauxite-dbtest/id_test".into()),
        remote_path: "/srv/shop".into(),
        ..Default::default()
    }
}

pub async fn remotes(s: &RemoteServer) -> Arc<Remotes> {
    let f = std::env::temp_dir().join(format!("bx-known-{}-{}-{:?}", s.port, s.user, std::thread::current().id()));
    let _ = std::fs::remove_file(&f);
    let r = Arc::new(Remotes { known_hosts: Some(f), ..Default::default() });
    if let Err(e) = r.get(s).await {
        let fp = e.split('|').nth(1).expect(&e).to_string();
        r.trust(s, &fp).unwrap();
    }
    r
}

async fn check(c: &mut Conn) {
    let rows: Vec<Row> = c.query("SELECT name, bin, big, note, price FROM shop.users ORDER BY id").await.unwrap();
    let v = rows[0].clone().unwrap();
    assert_eq!(v[0], Value::Bytes("سارة محمود".into()));
    assert_eq!(v[1], Value::Bytes(vec![0, 255, 16]));
    assert_eq!(v[2], Value::Bytes(b"18446744073709551615".to_vec()));
    assert_eq!(v[3], Value::NULL);
    // more than one SSH window
    let big: Option<Vec<u8>> = c.query_first("SELECT REPEAT('x', 9000000)").await.unwrap();
    assert_eq!(big.unwrap().len(), 9_000_000);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn db_live_tunnel() {
    let _one = ONE.lock().await;
    let sock = Target::Socket("/run/mysqld/mysqld.sock".into());
    let tcp = Target::Tcp("127.0.0.1".into(), 3306);
    let shop = || OptsBuilder::default().user(Some("shop")).pass(Some(PW));
    for port in [42201, 42202] {
        let s = server(port, "app");
        let r = remotes(&s).await;
        let ssh = r.get(&s).await.unwrap();
        for (name, via) in [("forward", Via::Forward), ("pipe", Via::Pipe(None))] {
            for t in [&tcp, &sock] {
                check(&mut connect(&ssh, &via, t, shop()).await.unwrap_or_else(|e| panic!("{port} {name} {t:?}: {e:?}"))).await;
                println!("{port} {name} {t:?} ok");
            }
        }
        let e = connect(&ssh, &Via::Forward, &tcp, shop().pass(Some("no"))).await.unwrap_err().text();
        assert!(e.contains("Access denied"), "{e}");
        let e = connect(&ssh, &Via::Pipe(None), &Target::Socket("/nope".into()), shop()).await.unwrap_err().text();
        assert!(e.contains("No such file"), "{e}");
        if port == 42202 {
            let mut c = connect(&ssh, &Via::Pipe(Some(Root::Sudo)), &sock, OptsBuilder::default().user(Some("root"))).await.unwrap();
            check(&mut c).await;
        }
    }
}

use super::dump::{Import, Progress};
use super::query::Browse;
use super::session::Login;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const PORTS: [u16; 2] = [42201, 42202];

fn json(v: impl serde::Serialize) -> serde_json::Value {
    serde_json::to_value(v).unwrap()
}

/// `.env` holds the awkward password; the login user can't read it, root can.
#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn db_live_session() {
    let _one = ONE.lock().await;
    for port in PORTS {
        let mut s = server(port, "app");
        s.project = "/p/shop".into();
        s.color = "red".into();
        let r = remotes(&s).await;
        let i = r.db_open(&s, Login::Env).await.unwrap();
        assert_eq!((i.user.as_str(), i.database.as_deref(), i.writes, i.kind), ("shop", Some("shop"), false, "env"));
        assert_eq!(i.databases, ["shop"]);

        let t = json(r.db_tables(&s, "shop").await.unwrap());
        assert_eq!(t.as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect::<Vec<_>>(), ["orders", "users", "v"]);
        assert_eq!(t[2]["view"], true);
        let st = json(r.db_structure(&s, "shop", "orders").await.unwrap());
        assert_eq!(st["foreignKeys"][0]["table"], "users");
        assert_eq!(st["indexes"][0]["name"], "PRIMARY");
        assert_eq!(st["columns"][0]["extra"], "auto_increment");

        let b = |v: serde_json::Value| serde_json::from_value::<Browse>(v).unwrap();
        let p = json(r.db_browse(&s, b(serde_json::json!({"database":"shop","table":"orders","page":1}))).await.unwrap());
        assert_eq!((p["rows"].as_array().unwrap().len(), &p["more"]), (100, &json(true)));
        assert_eq!(p["rows"][0][2]["cut"].as_str().unwrap().len(), 2000);
        let p = json(r.db_browse(&s, b(serde_json::json!({"database":"shop","table":"users","search":"محمود"}))).await.unwrap());
        assert_eq!(p["rows"].as_array().unwrap().len(), 1, "{p}");
        assert_eq!((&p["rows"][0][3], &p["rows"][0][4], &p["rows"][0][6]), (&json("18446744073709551615"), &json(()), &json("2026-01-02 03:04:05")));
        assert_eq!(p["rows"][0][2]["bin"], "00ff10");
        for f in [r#"{"column":"price","op":"<","value":"1"}"#, r#"{"column":"made","op":"null"}"#, r#"{"column":"note","op":"contains","value":"b -- "}"#] {
            let f: serde_json::Value = serde_json::from_str(f).unwrap();
            let p = json(r.db_browse(&s, b(serde_json::json!({"database":"shop","table":"users","sort":"name","filters":[f]}))).await.unwrap());
            assert_eq!(p["rows"][0][1], "Mona", "{p}");
        }

        // read-only, first by Bauxite and then by the database itself
        assert!(r.db_run(&s, "shop", "SELECT 1; DELETE FROM orders", true).await.unwrap_err().contains("read-only"));
        let (session, ssh) = r.db(&s).await.unwrap();
        let e = session.read(&ssh, async |c| c.query_drop("DELETE FROM shop.orders").await).await.unwrap_err();
        assert!(e.to_uppercase().contains("READ ONLY"), "{e}");
        let v = json(r.db_run(&s, "shop", "SELECT id FROM orders LIMIT 2; SELECT nope; SELECT 1", false).await.unwrap());
        assert_eq!(v["results"].as_array().unwrap().len(), 2);
        assert!(v["results"][1]["error"].as_str().unwrap().contains("nope"));
        for limit in ["", " LIMIT 50000"] {
            let v = json(r.db_run(&s, "shop", &format!("SELECT a.id FROM orders a, orders b{limit}"), false).await.unwrap());
            assert_eq!((v["results"][0]["rows"].as_array().unwrap().len(), &v["results"][0]["more"], &v["results"][0]["error"]), (1000, &json(true), &json(())));
        }

        // stopping
        let (r2, s2) = (Arc::clone(&r), s.clone());
        let from = Instant::now();
        let slow = tokio::spawn(async move { r2.db_run(&s2, "shop", "SELECT SUM(a.id * b.id % 7 + c.id % 3 + d.id) FROM orders a, orders b, orders c, orders d", false).await });
        tokio::time::sleep(Duration::from_millis(700)).await;
        assert!(r.db_run(&s, "shop", "SELECT 1", false).await.unwrap_err().contains("already running"));
        r.db_stop(&s).await.unwrap();
        assert_eq!(json(slow.await.unwrap().unwrap())["stopped"], true);
        assert!(from.elapsed() < Duration::from_secs(5));

        // changes, once allowed; a transaction left open doesn't survive the switch
        r.db_set_writes(&s, true).await.unwrap();
        let v = json(r.db_run(&s, "shop", "DELETE FROM orders", false).await.unwrap());
        assert_eq!((v["confirm"].as_array().unwrap().len(), v["results"].as_array().unwrap().len()), (1, 0));
        let v = json(r.db_run(&s, "shop", "BEGIN; UPDATE users SET note = 'changed' WHERE id = 1", false).await.unwrap());
        assert_eq!(v["results"][1]["affected"], 1);
        r.db_set_writes(&s, false).await.unwrap();
        let v = json(r.db_run(&s, "shop", "SELECT note FROM users WHERE id = 1", false).await.unwrap());
        assert_eq!(v["results"][0]["rows"][0][0], json(()));

        r.forget(&s.id).await;
        assert!(r.db_tables(&s, "shop").await.unwrap_err().starts_with("DB_LOGIN|"));
        println!("{port} ok");
    }
}

async fn wait(p: &Arc<Mutex<Vec<Progress>>>) -> Progress {
    for _ in 0..600 {
        if let Some(d) = p.lock().unwrap().iter().find(|p| p.done).cloned() {
            return d;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("timed out: {:?}", p.lock().unwrap().last());
}

#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn db_live_dump() {
    let _one = ONE.lock().await;
    let tmp = std::env::temp_dir().join(format!("bx-dump-{}", std::process::id()));
    std::fs::create_dir_all(&tmp).unwrap();
    for port in PORTS {
        let mut s = server(port, "app");
        s.project = "/p/shop".into();
        let r = remotes(&s).await;
        assert!(r.db_open(&s, Login::Env).await.unwrap().writes);
        let export = async |tables: Vec<String>, to: PathBuf| {
            let p = Arc::new(Mutex::new(vec![]));
            let q = Arc::clone(&p);
            r.db_export(s.clone(), "shop".into(), tables, to, move |x| q.lock().unwrap().push(x)).await.unwrap();
            wait(&p).await
        };
        let import = async |file: &PathBuf, replace: bool, backup: Option<PathBuf>, stop: bool| {
            let p = Arc::new(Mutex::new(vec![]));
            let q = Arc::clone(&p);
            let i = Import { database: "shop".into(), file: file.clone(), replace, backup_dir: backup };
            r.db_import(s.clone(), i, move |x| q.lock().unwrap().push(x)).await?;
            if stop {
                while !p.lock().unwrap().iter().any(|p| p.phase == "importing" || p.done) {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                tokio::time::sleep(Duration::from_millis(500)).await;
                r.db_transfer_stop(&s);
            }
            Ok::<_, String>(wait(&p).await)
        };
        let sums = async || json(r.db_run(&s, "shop", "CHECKSUM TABLE users, orders; SELECT * FROM v", false).await.unwrap())["results"].as_array().unwrap().iter().map(|x| x["rows"].clone()).collect::<Vec<_>>();
        let gunzip = |f: &PathBuf| String::from_utf8_lossy(&std::process::Command::new("gunzip").arg("-c").arg(f).output().unwrap().stdout).into_owned();

        let before = sums().await;
        let whole = tmp.join(format!("whole {port}'s.sql.gz"));
        let p = export(vec![], whole.clone()).await;
        assert_eq!((p.error, p.file.as_deref()), (None, whole.to_str()));
        assert!(gunzip(&whole).contains("Dump completed"));
        let one = tmp.join(format!("one-{port}.sql.gz"));
        export(vec!["users".into()], one.clone()).await;
        let text = gunzip(&one);
        assert!(text.contains("سارة محمود") && !text.contains("CREATE TABLE `orders`"));
        let bad = tmp.join("bad.sql.gz");
        let p = export(vec!["nope".into()], bad.clone()).await;
        assert!(p.error.as_deref().unwrap().contains("nope"), "{p:?}");
        assert!(!bad.exists() && !tmp.join("bad.sql.gz.part").exists());

        // refused with tables in it, and when the backup can't be written
        assert!(import(&whole, false, None, false).await.unwrap_err().contains("already has tables"));
        let p = import(&whole, true, Some(tmp.join("no-such-folder")), false).await.unwrap();
        assert!(p.error.unwrap().starts_with("The backup failed, so nothing was imported"));
        assert_eq!(sums().await, before);

        // round trip, over a change
        r.db_run(&s, "shop", "DELETE FROM orders", true).await.unwrap();
        let p = import(&whole, true, Some(tmp.clone()), false).await.unwrap();
        assert_eq!(p.error, None);
        assert!(PathBuf::from(p.file.unwrap()).exists());
        assert_eq!(sums().await, before);

        // an error in the dump is told as the database said it
        let broken = tmp.join("broken.sql");
        std::fs::write(&broken, "CREATE TABLE a (id int);\nNOT SQL;\n").unwrap();
        let p = import(&broken, true, None, false).await.unwrap();
        assert!(p.error.as_deref().unwrap().starts_with("ERROR 1064"), "{p:?}");

        // importing tells how far it is, and never goes back
        let long = tmp.join("long.sql");
        let mut noise = vec![0u8; 60 * 30_000];
        getrandom::fill(&mut noise).unwrap();
        let hex = |b: &[u8]| b.iter().map(|x| format!("{x:02x}")).collect::<String>();
        let rows: String = noise.chunks(30_000).map(|b| format!("INSERT INTO l SELECT SLEEP(0.05), '{}';\n", hex(b))).collect();
        std::fs::write(&long, "CREATE TABLE l (id int, t text);\n".to_string() + &rows).unwrap();
        for zipped in [false, true] {
            let file = if zipped {
                assert!(std::process::Command::new("gzip").arg("-1kf").arg(&long).status().unwrap().success());
                tmp.join("long.sql.gz")
            } else {
                long.clone()
            };
            let size = std::fs::metadata(&file).unwrap().len();
            let seen = Arc::new(Mutex::new(vec![]));
            let q = Arc::clone(&seen);
            let i = Import { database: "shop".into(), file, replace: true, backup_dir: None };
            r.db_import(s.clone(), i, move |x| q.lock().unwrap().push(x)).await.unwrap();
            assert_eq!(wait(&seen).await.error, None);
            let at: Vec<_> = seen.lock().unwrap().iter().filter(|p| p.phase == "importing" && p.total > 0 && !p.done).map(|p| (p.transferred, p.total)).collect();
            println!("{port} gz={zipped} size {size}: {at:?}");
            assert!(at.len() > 2 && at.last().unwrap().0 == size && at.is_sorted() && at.iter().all(|p| p.1 == size && p.0 <= size), "{at:?}");
        }

        // stopping ends the client on the server too
        let slow = tmp.join("slow.sql");
        std::fs::write(&slow, "CREATE TABLE s (id int);\n".to_string() + &"INSERT INTO s SELECT SLEEP(0.2);\n".repeat(200)).unwrap();
        let p = import(&slow, true, None, true).await.unwrap();
        assert!(p.stopped, "{p:?}");
        let count = async || json(r.db_run(&s, "shop", "SELECT COUNT(*) FROM s", false).await.unwrap())["results"][0]["rows"][0][0].clone();
        tokio::time::sleep(Duration::from_millis(500)).await;
        let a = count().await;
        tokio::time::sleep(Duration::from_millis(900)).await;
        assert_eq!(count().await, a);

        assert_eq!(import(&whole, true, None, false).await.unwrap().error, None);
        assert_eq!(sums().await, before);
        let ssh = r.get(&s).await.unwrap();
        let left = crate::remote::recipes::root::exec(&ssh, "ls -d /tmp/bauxite-import.* 2>/dev/null", "").await.unwrap();
        assert_eq!(left.out, "");
        println!("{port} ok");
    }
    std::fs::remove_dir_all(&tmp).unwrap();
}

/// Without touching the Keychain: the saved password isn't read for a server that has none.
#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn db_live_root() {
    let _one = ONE.lock().await;
    // MySQL: root by being root, through sudo and as the SSH login
    for user in ["app", "root"] {
        let s = server(42202, user);
        let r = remotes(&s).await;
        let i = r.db_open(&s, Login::Root { password: None }).await.unwrap();
        assert_eq!((i.user.as_str(), i.database), ("root", None));
        assert!(i.databases.contains(&"shop".into()) && i.databases.contains(&"mysql".into()));
        let p = Arc::new(Mutex::new(vec![]));
        let q = Arc::clone(&p);
        let to = std::env::temp_dir().join(format!("bx-root-{user}-{}.sql.gz", std::process::id()));
        r.db_export(s.clone(), "shop".into(), vec!["users".into()], to.clone(), move |x| q.lock().unwrap().push(x)).await.unwrap();
        assert_eq!(wait(&p).await.error, None);
        std::fs::remove_file(to).unwrap();
    }
    // MariaDB: root has a password
    let s = server(42201, "app");
    let r = remotes(&s).await;
    let e = r.db_open(&s, Login::Root { password: None }).await.unwrap_err();
    assert!(e.starts_with("DB_LOGIN|Access denied"), "{e}");
}

#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn db_live_edit() {
    let _one = ONE.lock().await;
    for port in PORTS {
        let mut s = server(port, "app");
        s.project = "/p/shop".into();
        let r = remotes(&s).await;
        r.db_open(&s, Login::Env).await.unwrap();
        let run = async |q: &str| {
            let v = json(r.db_run(&s, "shop", q, true).await.unwrap());
            for x in v["results"].as_array().unwrap() {
                assert_eq!(x["error"], json(()), "{x}");
            }
            v["results"].as_array().unwrap().last().unwrap()["rows"].clone()
        };
        run("DROP TABLE IF EXISTS ed, nokey; CREATE TABLE ed (id bigint unsigned, k varchar(20), name varchar(20), d date, at datetime(3) NULL, t time, f float, dbl double, \
             p decimal(8,2), st enum('new','paid') NOT NULL, j json, body longtext, up timestamp NULL ON UPDATE CURRENT_TIMESTAMP, PRIMARY KEY (id, k)); \
             INSERT INTO ed (id,k,name,d,at,t,f,dbl,p,st,j,body) VALUES (18446744073709551615,'a''b','سارة','2026-01-23','2026-01-23 04:21:28.120','04:05:06',0.1,1.5e10,12.50,'new','{\"a\": 1}',REPEAT('ب',5000)), \
             (18446744073709551614,'a''b','other','2026-01-23',NULL,NULL,0.3,1,1,'new',NULL,NULL); CREATE TABLE nokey (a int); INSERT INTO nokey VALUES (1)").await;
        let page = async |extra: &str| {
            let b: Browse = serde_json::from_str(&format!(r#"{{"database":"shop","table":"ed","sort":"id","desc":true{extra}}}"#)).unwrap();
            json(r.db_browse(&s, b).await.unwrap())["rows"].clone()
        };
        let spot = |column: &str| serde_json::from_value::<super::edit::Spot>(serde_json::json!({"database":"shop","table":"ed","column":column,"key":[["id","18446744073709551615"],["k","a'b"]]})).unwrap();
        let first = page("").await;
        // the driver's two ways of reading give the same text
        assert_eq!(page(r#","filters":[{"column":"st","op":"=","value":"new"}]"#).await, first);
        assert_eq!((&first[0][3], &first[0][4], &first[0][5]), (&json("2026-01-23"), &json("2026-01-23 04:21:28.120"), &json("04:05:06")));

        // each kind of value, from the text the grid shows
        for (col, i, to) in [("name", 2, "O'Brien \"نور\""), ("d", 3, "2027-02-28"), ("at", 4, "2027-02-28 23:59:58.500"), ("t", 5, "10:11:12"), ("f", 6, "2.5"), ("dbl", 7, "3.25"), ("p", 8, "99.90"), ("st", 9, "paid")] {
            let old = first[0][i].as_str().map(String::from);
            let row = json(r.db_edit(&s, spot(col), Some(to.into()), old).await.unwrap_or_else(|e| panic!("{port} {col}: {e}")));
            assert_eq!(row[i], to, "{col}");
            assert_ne!(row[12], json(()), "updated by the database");
        }
        let body = r.db_value(&s, spot("body")).await.unwrap();
        assert_eq!(body.as_ref().unwrap().chars().count(), 5000);
        assert_eq!(json(r.db_edit(&s, spot("body"), None, body).await.unwrap())[11], json(()));
        let j = r.db_value(&s, spot("j")).await.unwrap();
        assert!(r.db_edit(&s, spot("j"), Some("{nope".into()), j.clone()).await.is_err());
        assert!(json(r.db_edit(&s, spot("j"), Some(r#"{"b": [1, 2]}"#.into()), j).await.unwrap())[10].as_str().unwrap().contains("[1, 2]"));

        // refused, and nothing changed
        let before = page("").await;
        for (col, i, to) in [("name", 2, Some("x".repeat(21))), ("d", 3, Some("2026-02-31".into())), ("p", 8, Some("12abc".into())), ("st", 9, Some("gone".into())), ("st", 9, None), ("id", 0, Some("1".into()))] {
            let old = before[0][i].as_str().map(String::from);
            let e = r.db_edit(&s, spot(col), to, old).await.unwrap_err();
            println!("{port} {col}: {e}");
        }
        assert!(r.db_edit(&s, spot("name"), Some("mine".into()), Some("stale".into())).await.unwrap_err().starts_with("Someone changed"));
        assert_eq!(page("").await, before);
        assert_eq!(before[1], first[1], "the row with nearly the same id is as it was");
        let nokey = super::edit::Spot { table: "nokey".into(), column: "a".into(), ..spot("a") };
        assert!(r.db_edit(&s, nokey, Some("2".into()), Some("1".into())).await.unwrap_err().contains("no primary key"));
        r.db_set_writes(&s, false).await.unwrap();
        assert!(r.db_edit(&s, spot("name"), Some("x".into()), None).await.unwrap_err().contains("read-only"));
        r.db_set_writes(&s, true).await.unwrap();
        run("DROP TABLE ed, nokey").await;
        println!("{port} ok");
    }
}
