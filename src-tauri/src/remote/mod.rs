//! Remote servers (shared by projects): SSH terminals, SFTP files, deploys and log tails.

pub mod actions;
pub mod config;
pub mod conn;
pub mod db;
pub mod git;
pub mod history;
pub mod recipes;
pub mod sftp;
pub mod shell;
pub mod store;
pub mod transfer;

pub use conn::Remotes;

/// Against a real SSH server: OrbStack's (127.0.0.1:32222, its own key), with a
/// throwaway known_hosts. `cargo test remote_live -- --ignored --nocapture`
#[cfg(test)]
mod live {
    use super::config::{Auth, RemoteServer};
    use super::conn::UNKNOWN_HOST;
    use super::*;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    fn server(dir: &str) -> RemoteServer {
        RemoteServer {
            id: "live-test".into(),
            label: "OrbStack".into(),
            host: "127.0.0.1".into(),
            port: 32222,
            user: "ubuntu".into(),
            auth: Auth::Key,
            key_path: Some("~/.orbstack/ssh/id_ed25519".into()),
            remote_path: dir.into(),
            deploy_steps: vec!["echo step-one".into(), "pwd".into(), "false".into(), "echo never".into()],
            log_file: "app.log".into(),
            ..Default::default()
        }
    }

    async fn wait_for(cond: impl Fn() -> bool) {
        for _ in 0..100 {
            if cond() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("timed out");
    }

    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn remote_live() {
        let tmp = std::env::temp_dir().join(format!("bauxite-live-{}", std::process::id()));
        std::fs::create_dir_all(&tmp).unwrap();
        let remotes = Arc::new(Remotes { known_hosts: Some(tmp.join("known_hosts")), ..Default::default() });
        let dir = format!("/tmp/bauxite-live-{}", std::process::id());
        let s = server(&dir);

        // Unknown host key → fingerprint → trust → connects.
        let e = remotes.test(&s).await.unwrap_err();
        let fp = e.strip_prefix(&format!("{UNKNOWN_HOST}|")).expect(&e).split('|').next().unwrap().to_string();
        assert!(fp.starts_with("SHA256:"), "{fp}");
        remotes.trust(&s, &fp).unwrap();
        let t = remotes.test(&s).await.unwrap();
        assert!(t.system.starts_with("Linux"), "{t:?}");
        assert!(!t.folder_ok);

        // SFTP: mkdir, upload, list, download, rename, delete.
        remotes.sftp_mkdir(&s, &dir).await.unwrap();
        assert!(remotes.test(&s).await.unwrap().folder_ok);
        let local = tmp.join("up");
        std::fs::create_dir_all(local.join("sub")).unwrap();
        std::fs::write(local.join("a.txt"), "hello").unwrap();
        std::fs::write(local.join("sub/b.txt"), vec![7u8; 600_000]).unwrap();
        let done = Arc::new(Mutex::new(None::<sftp::Progress>));
        let d = Arc::clone(&done);
        remotes
            .sftp_upload(s.clone(), vec![local.clone()], dir.clone(), "t1".into(), move |p| {
                if p.done { *d.lock().unwrap() = Some(p) }
            })
            .await
            .unwrap();
        wait_for(|| done.lock().unwrap().is_some()).await;
        let p = done.lock().unwrap().take().unwrap();
        assert_eq!(p.error, None);
        assert_eq!((p.transferred, p.total), (600_005, 600_005));
        let l = remotes.sftp_list(&s, &format!("{dir}/up")).await.unwrap();
        let names: Vec<_> = l.entries.iter().map(|e| (e.name.as_str(), e.is_dir)).collect();
        assert_eq!(names, [("sub", true), ("a.txt", false)]);

        let back = tmp.join("down");
        std::fs::create_dir_all(&back).unwrap();
        let d = Arc::clone(&done);
        remotes
            .sftp_download(s.clone(), vec![format!("{dir}/up")], back.clone(), "t2".into(), move |p| {
                if p.done { *d.lock().unwrap() = Some(p) }
            })
            .await
            .unwrap();
        wait_for(|| done.lock().unwrap().is_some()).await;
        assert_eq!(done.lock().unwrap().take().unwrap().error, None);
        assert_eq!(std::fs::read_to_string(back.join("up/a.txt")).unwrap(), "hello");
        assert_eq!(std::fs::read(back.join("up/sub/b.txt")).unwrap().len(), 600_000);

        // Search finds files in subfolders, any case.
        let found = remotes.search(&s, &dir, "B.TX").await.unwrap();
        assert_eq!(found.entries.iter().map(|e| e.path.as_str()).collect::<Vec<_>>(), [format!("{dir}/up/sub/b.txt")]);
        assert_eq!(found.entries[0].size, 600_000);
        assert!(!found.entries[0].is_dir && !found.truncated);
        assert!(remotes.search(&s, &dir, "nothing-like-this").await.unwrap().entries.is_empty());

        remotes.sftp_rename(&s, &format!("{dir}/up/a.txt"), &format!("{dir}/up/c.txt")).await.unwrap();
        let l = remotes.sftp_list(&s, &format!("{dir}/up/../up")).await.unwrap();
        assert_eq!(l.path, format!("{dir}/up"));
        assert!(l.entries.iter().any(|e| e.name == "c.txt"));

        // Shell opens in the project folder.
        let out = Arc::new(Mutex::new(String::new()));
        let o = Arc::clone(&out);
        let id = remotes
            .open_shell(&s, 100, 30, move |x| o.lock().unwrap().push_str(&x.data), |_| {})
            .await
            .unwrap();
        remotes.shell_write(id, "echo BAUX_$((40+2)) $PWD\r").unwrap();
        wait_for(|| out.lock().unwrap().contains(&format!("BAUX_42 {dir}"))).await;
        remotes.shell_close(id);
        wait_for(|| remotes.shell_count() == 0).await;

        // Deploy stops at the failing step.
        let events = Arc::new(Mutex::new(vec![]));
        let ev = Arc::clone(&events);
        remotes.deploy(s.clone(), 0, move |e| ev.lock().unwrap().push(e)).await.unwrap();
        wait_for(|| events.lock().unwrap().iter().any(|e| matches!(e, actions::DeployEvent::Done { .. }))).await;
        let ev = events.lock().unwrap();
        let log: String = ev.iter().filter_map(|e| match e { actions::DeployEvent::Output { data, .. } => Some(data.as_str()), _ => None }).collect();
        assert!(log.contains("step-one") && log.contains(&dir) && !log.contains("never"), "{log}");
        assert!(matches!(ev.last(), Some(actions::DeployEvent::Done { ok: false, stopped: false, failed_at: Some(2), .. })), "{ev:?}");
        drop(ev);

        // Tail follows the log and stops.
        let tail = Arc::new(Mutex::new(String::new()));
        let ended = Arc::new(Mutex::new(false));
        let (t, en) = (Arc::clone(&tail), Arc::clone(&ended));
        let id = remotes.open_shell(&s, 80, 24, |_| {}, |_| {}).await.unwrap();
        remotes.shell_write(id, "echo first-line > app.log\r").unwrap();
        tokio::time::sleep(Duration::from_millis(800)).await;
        remotes.tail(s.clone(), move |x| t.lock().unwrap().push_str(&x.data), move |_| *en.lock().unwrap() = true).await.unwrap();
        wait_for(|| tail.lock().unwrap().contains("first-line")).await;
        remotes.shell_write(id, "echo second-line >> app.log\r").unwrap();
        wait_for(|| tail.lock().unwrap().contains("second-line")).await;
        remotes.stop_job(&actions::tail_key(&s.job()));
        wait_for(|| *ended.lock().unwrap()).await;
        remotes.shell_close(id);

        remotes.sftp_delete(&s, &[dir.clone()]).await.unwrap();
        assert!(!remotes.test(&s).await.unwrap().folder_ok);
        std::fs::remove_dir_all(&tmp).unwrap();
    }
}
