//! Browsing and moving files on a remote server over SFTP.

use super::config::RemoteServer;
use super::conn::{Conn, Remotes};
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::OpenFlags;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::watch;

const CHUNK: usize = 255 * 1024;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub is_link: bool,
    pub size: u64,
    /// Seconds since the epoch.
    pub mtime: u64,
    /// Permission bits, e.g. 0o644.
    pub mode: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Listing {
    /// The folder's full path (`~` and `..` resolved).
    pub path: String,
    pub entries: Vec<Entry>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub transfer_id: String,
    pub server_id: String,
    /// `upload` or `download`.
    pub direction: &'static str,
    pub name: String,
    pub transferred: u64,
    pub total: u64,
    pub done: bool,
    pub error: Option<String>,
}

/// Bigger files open in a download, not the editor.
const MAX_EDIT: u64 = 2 * 1024 * 1024;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextFile {
    pub text: String,
    /// Seconds since the epoch; sent back on save to catch changes made on the server meanwhile.
    pub mtime: u64,
    pub size: u64,
}

/// Text Bauxite can edit: UTF-8 with no NUL bytes (binary files usually have some early on).
fn as_text(bytes: Vec<u8>, path: &str) -> Result<String, String> {
    if bytes.iter().take(8192).any(|&b| b == 0) {
        return Err(format!("{} isn't a text file", base_name(path)));
    }
    String::from_utf8(bytes).map_err(|_| format!("{} isn't UTF-8 text", base_name(path)))
}

pub fn join(dir: &str, name: &str) -> String {
    if dir.ends_with('/') { format!("{dir}{name}") } else { format!("{dir}/{name}") }
}

fn base_name(p: &str) -> String {
    p.trim_end_matches('/').rsplit('/').next().unwrap_or(p).to_string()
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/// `~` and `~/x` → the login folder; SFTP doesn't expand them itself.
async fn resolve(sftp: &SftpSession, path: &str) -> Result<String, String> {
    let path = path.trim();
    let full = if path.is_empty() || path == "~" {
        ".".to_string()
    } else if let Some(rest) = path.strip_prefix("~/") {
        rest.to_string()
    } else {
        path.to_string()
    };
    sftp.canonicalize(full).await.map_err(|e| format!("{path}: {e}"))
}

/// Folders that must never be deleted as a whole.
fn protected(path: &str) -> bool {
    let p = path.trim_end_matches('/');
    p.is_empty() || p.matches('/').count() < 2 && ["", "/home", "/root", "/var", "/etc", "/usr"].contains(&p)
}

impl Remotes {
    /// The server's SFTP session; reconnects once if the old one went away.
    async fn sftp_for(&self, s: &RemoteServer) -> Result<(Arc<Conn>, Arc<SftpSession>), String> {
        let conn = self.get(s).await?;
        match conn.sftp().await {
            Ok(x) => Ok((conn, x)),
            Err(_) => {
                self.forget(&s.id).await;
                let conn = self.get(s).await?;
                let x = conn.sftp().await?;
                Ok((conn, x))
            }
        }
    }

    pub async fn sftp_list(&self, s: &RemoteServer, path: &str) -> Result<Listing, String> {
        let (conn, sftp) = self.sftp_for(s).await?;
        let r = list(&sftp, path).await;
        if r.is_err() {
            conn.drop_sftp().await;
        }
        r
    }

    pub async fn sftp_mkdir(&self, s: &RemoteServer, path: &str) -> Result<(), String> {
        let (_, sftp) = self.sftp_for(s).await?;
        sftp.create_dir(path).await.map_err(|e| format!("Can't create {path}: {e}"))
    }

    pub async fn sftp_rename(&self, s: &RemoteServer, from: &str, to: &str) -> Result<(), String> {
        let (_, sftp) = self.sftp_for(s).await?;
        if sftp.try_exists(to).await.unwrap_or(false) {
            return Err(format!("{} already exists", base_name(to)));
        }
        sftp.rename(from, to).await.map_err(|e| format!("Can't rename: {e}"))
    }

    /// A text file's contents, for the editor.
    pub async fn sftp_read_text(&self, s: &RemoteServer, path: &str) -> Result<TextFile, String> {
        let (_, sftp) = self.sftp_for(s).await?;
        let md = sftp.metadata(path).await.map_err(|e| format!("{path}: {e}"))?;
        if md.is_dir() {
            return Err(format!("{} is a folder", base_name(path)));
        }
        let size = md.size.unwrap_or(0);
        if size > MAX_EDIT {
            return Err(format!("{} is too big to edit here ({} MB); download it instead", base_name(path), size / (1024 * 1024)));
        }
        let bytes = sftp.read(path).await.map_err(|e| format!("Can't read {path}: {e}"))?;
        let size = bytes.len() as u64;
        Ok(TextFile { text: as_text(bytes, path)?, mtime: md.mtime.unwrap_or(0) as u64, size })
    }

    /// Saves the editor's text over the file, keeping its owner and permissions.
    /// With `expected_mtime`, refuses if the file changed on the server since it was opened.
    pub async fn sftp_write_text(&self, s: &RemoteServer, path: &str, text: &str, expected_mtime: Option<u64>) -> Result<TextFile, String> {
        let (_, sftp) = self.sftp_for(s).await?;
        if let Some(want) = expected_mtime {
            let md = sftp.metadata(path).await.map_err(|e| format!("{path}: {e}"))?;
            if md.mtime.unwrap_or(0) as u64 != want {
                return Err(format!("CHANGED: {} was changed on the server after you opened it", base_name(path)));
            }
        }
        let mut f = sftp
            .open_with_flags(path, OpenFlags::WRITE | OpenFlags::TRUNCATE | OpenFlags::CREATE)
            .await
            .map_err(|e| format!("Can't write {path}: {e}"))?;
        f.write_all(text.as_bytes()).await.map_err(|e| format!("Writing {path}: {e}"))?;
        f.shutdown().await.map_err(|e| format!("Writing {path}: {e}"))?;
        let md = sftp.metadata(path).await.map_err(|e| format!("{path}: {e}"))?;
        Ok(TextFile { text: String::new(), mtime: md.mtime.unwrap_or(0) as u64, size: md.size.unwrap_or(text.len() as u64) })
    }

    /// Deletes files and folders (recursively).
    pub async fn sftp_delete(&self, s: &RemoteServer, paths: &[String]) -> Result<(), String> {
        let (_, sftp) = self.sftp_for(s).await?;
        for p in paths {
            if protected(p) {
                return Err(format!("Bauxite won't delete {p}"));
            }
            let md = sftp.symlink_metadata(p.as_str()).await.map_err(|e| format!("{p}: {e}"))?;
            if md.is_dir() {
                remove_tree(&sftp, p).await?;
            } else {
                sftp.remove_file(p.as_str()).await.map_err(|e| format!("Can't delete {p}: {e}"))?;
            }
        }
        Ok(())
    }

    /// Copies remote files/folders into `local_dir` in the background.
    pub async fn sftp_download(
        self: &Arc<Self>,
        s: RemoteServer,
        paths: Vec<String>,
        local_dir: PathBuf,
        transfer_id: String,
        emit: impl Fn(Progress) + Send + Sync + 'static,
    ) -> Result<(), String> {
        let (_, sftp) = self.sftp_for(&s).await?;
        let key = format!("transfer:{transfer_id}");
        let mut stop = self.start_job(&key)?;
        let me = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let name = match paths.as_slice() {
                [one] => base_name(one),
                many => format!("{} items", many.len()),
            };
            let mut p = Progress {
                transfer_id: transfer_id.clone(),
                server_id: s.id.clone(),
                direction: "download",
                name,
                transferred: 0,
                total: 0,
                done: false,
                error: None,
            };
            let r = download(&sftp, &paths, &local_dir, &mut p, &mut stop, &emit).await;
            p.done = true;
            p.error = r.err();
            emit(p);
            me.end_job(&key);
        });
        Ok(())
    }

    /// Copies local files/folders into `remote_dir` in the background.
    pub async fn sftp_upload(
        self: &Arc<Self>,
        s: RemoteServer,
        paths: Vec<PathBuf>,
        remote_dir: String,
        transfer_id: String,
        emit: impl Fn(Progress) + Send + Sync + 'static,
    ) -> Result<(), String> {
        let (_, sftp) = self.sftp_for(&s).await?;
        let key = format!("transfer:{transfer_id}");
        let mut stop = self.start_job(&key)?;
        let me = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let name = match paths.as_slice() {
                [one] => one.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
                many => format!("{} items", many.len()),
            };
            let mut p = Progress {
                transfer_id: transfer_id.clone(),
                server_id: s.id.clone(),
                direction: "upload",
                name,
                transferred: 0,
                total: 0,
                done: false,
                error: None,
            };
            let r = upload(&sftp, &paths, &remote_dir, &mut p, &mut stop, &emit).await;
            p.done = true;
            p.error = r.err();
            emit(p);
            me.end_job(&key);
        });
        Ok(())
    }
}

async fn list(sftp: &SftpSession, path: &str) -> Result<Listing, String> {
    let dir = resolve(sftp, path).await?;
    let mut entries = vec![];
    for e in sftp.read_dir(dir.as_str()).await.map_err(|e| format!("Can't open {dir}: {e}"))? {
        let name = e.file_name();
        if name == "." || name == ".." {
            continue;
        }
        let md = e.metadata();
        let full = join(&dir, &name);
        let is_link = md.is_symlink();
        let mut is_dir = md.is_dir();
        if is_link {
            if let Ok(target) = sftp.metadata(full.as_str()).await {
                is_dir = target.is_dir();
            }
        }
        entries.push(Entry {
            name,
            path: full,
            is_dir,
            is_link,
            size: md.size.unwrap_or(0),
            mtime: md.mtime.unwrap_or(0) as u64,
            mode: md.permissions.unwrap_or(0) & 0o7777,
        });
    }
    entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(Listing { path: dir, entries })
}

fn remove_tree<'a>(sftp: &'a SftpSession, dir: &'a str) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + 'a>> {
    Box::pin(async move {
        for e in sftp.read_dir(dir).await.map_err(|e| format!("Can't open {dir}: {e}"))? {
            let name = e.file_name();
            if name == "." || name == ".." {
                continue;
            }
            let full = join(dir, &name);
            let md = e.metadata();
            if md.is_dir() && !md.is_symlink() {
                remove_tree(sftp, &full).await?;
            } else {
                sftp.remove_file(full.as_str()).await.map_err(|e| format!("Can't delete {full}: {e}"))?;
            }
        }
        sftp.remove_dir(dir).await.map_err(|e| format!("Can't delete {dir}: {e}"))
    })
}

/// Sends progress at most ten times a second.
pub(super) struct Throttle(pub(super) Instant);

impl Throttle {
    pub(super) fn due(&mut self) -> bool {
        if self.0.elapsed() >= Duration::from_millis(100) {
            self.0 = Instant::now();
            true
        } else {
            false
        }
    }
}

fn stopped(stop: &watch::Receiver<bool>) -> Result<(), String> {
    if *stop.borrow() { Err("Canceled".into()) } else { Ok(()) }
}

/// `name`, or `name (2)`, `name (3)`… when it's taken in `dir`.
pub(super) fn free_local(dir: &Path, name: &str) -> PathBuf {
    let first = dir.join(name);
    if !first.exists() {
        return first;
    }
    let (stem, ext) = match name.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() => (s.to_string(), format!(".{e}")),
        _ => (name.to_string(), String::new()),
    };
    (2..).map(|n| dir.join(format!("{stem} ({n}){ext}"))).find(|p| !p.exists()).unwrap()
}

/// A name from the server that is safe to use as one local path component.
fn safe_name(name: &str) -> Result<&str, String> {
    if name.is_empty() || name == "." || name == ".." || name.contains(['/', '\\', '\0']) {
        return Err(format!("The server sent an unsafe file name: {name:?}"));
    }
    Ok(name)
}

/// Lists every file under the remote paths: (remote file, local file, size), plus folders to create.
async fn plan_download(
    sftp: &SftpSession,
    paths: &[String],
    local_dir: &Path,
) -> Result<(Vec<PathBuf>, Vec<(String, PathBuf, u64)>), String> {
    let mut dirs = vec![];
    let mut files = vec![];
    let mut stack: Vec<(String, PathBuf)> = vec![];
    for p in paths {
        let local = free_local(local_dir, safe_name(&base_name(p))?);
        let md = sftp.metadata(p.as_str()).await.map_err(|e| format!("{p}: {e}"))?;
        if md.is_dir() {
            dirs.push(local.clone());
            stack.push((p.clone(), local));
        } else {
            files.push((p.clone(), local, md.size.unwrap_or(0)));
        }
    }
    while let Some((remote, local)) = stack.pop() {
        for e in sftp.read_dir(remote.as_str()).await.map_err(|e| format!("Can't open {remote}: {e}"))? {
            let name = e.file_name();
            if name == "." || name == ".." {
                continue;
            }
            let md = e.metadata();
            let (r, l) = (join(&remote, &name), local.join(safe_name(&name)?));
            if md.is_dir() && !md.is_symlink() {
                dirs.push(l.clone());
                stack.push((r, l));
            } else if !md.is_symlink() {
                files.push((r, l, md.size.unwrap_or(0)));
            }
        }
    }
    Ok((dirs, files))
}

async fn download(
    sftp: &SftpSession,
    paths: &[String],
    local_dir: &Path,
    p: &mut Progress,
    stop: &mut watch::Receiver<bool>,
    emit: &(impl Fn(Progress) + Sync),
) -> Result<(), String> {
    let (dirs, files) = plan_download(sftp, paths, local_dir).await?;
    p.total = files.iter().map(|f| f.2).sum();
    emit(p.clone());
    for d in dirs {
        tokio::fs::create_dir_all(&d).await.map_err(|e| format!("{}: {e}", d.display()))?;
    }
    let mut tick = Throttle(Instant::now());
    let mut buf = vec![0u8; CHUNK];
    for (remote, local, _) in files {
        let mut src = sftp.open(remote.as_str()).await.map_err(|e| format!("Can't open {remote}: {e}"))?;
        let mut dst = tokio::fs::File::create(&local).await.map_err(|e| format!("{}: {e}", local.display()))?;
        loop {
            stopped(stop)?;
            let n = src.read(&mut buf).await.map_err(|e| format!("Reading {remote}: {e}"))?;
            if n == 0 {
                break;
            }
            dst.write_all(&buf[..n]).await.map_err(err)?;
            p.transferred += n as u64;
            if tick.due() {
                emit(p.clone());
            }
        }
        dst.flush().await.map_err(err)?;
        let _ = src.shutdown().await;
    }
    Ok(())
}

async fn upload(
    sftp: &SftpSession,
    paths: &[PathBuf],
    remote_dir: &str,
    p: &mut Progress,
    stop: &mut watch::Receiver<bool>,
    emit: &(impl Fn(Progress) + Sync),
) -> Result<(), String> {
    // Walk the local side first so the total is known.
    let mut dirs = vec![];
    let mut files = vec![];
    for path in paths {
        let name = path.file_name().ok_or("Not a file")?.to_string_lossy().into_owned();
        walk_local(path, join(remote_dir, &name), &mut dirs, &mut files).map_err(|e| format!("{}: {e}", path.display()))?;
    }
    p.total = files.iter().map(|f: &(PathBuf, String, u64)| f.2).sum();
    emit(p.clone());
    for d in dirs {
        if !sftp.try_exists(d.as_str()).await.unwrap_or(false) {
            sftp.create_dir(d.as_str()).await.map_err(|e| format!("Can't create {d}: {e}"))?;
        }
    }
    let mut tick = Throttle(Instant::now());
    let mut buf = vec![0u8; CHUNK];
    for (local, remote, _) in files {
        let mut src = tokio::fs::File::open(&local).await.map_err(|e| format!("{}: {e}", local.display()))?;
        let mut dst = sftp.create(remote.as_str()).await.map_err(|e| format!("Can't write {remote}: {e}"))?;
        loop {
            stopped(stop)?;
            let n = src.read(&mut buf).await.map_err(err)?;
            if n == 0 {
                break;
            }
            dst.write_all(&buf[..n]).await.map_err(|e| format!("Writing {remote}: {e}"))?;
            p.transferred += n as u64;
            if tick.due() {
                emit(p.clone());
            }
        }
        dst.shutdown().await.map_err(|e| format!("Writing {remote}: {e}"))?;
    }
    Ok(())
}

fn walk_local(
    path: &Path,
    remote: String,
    dirs: &mut Vec<String>,
    files: &mut Vec<(PathBuf, String, u64)>,
) -> std::io::Result<()> {
    let md = std::fs::symlink_metadata(path)?;
    if md.is_dir() {
        dirs.push(remote.clone());
        for e in std::fs::read_dir(path)? {
            let e = e?;
            let name = e.file_name().to_string_lossy().into_owned();
            if name == ".DS_Store" {
                continue;
            }
            walk_local(&e.path(), join(&remote, &name), dirs, files)?;
        }
    } else if md.is_file() {
        files.push((path.to_path_buf(), remote, md.len()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths() {
        assert_eq!(join("/var/www", "app"), "/var/www/app");
        assert_eq!(join("/", "etc"), "/etc");
        assert_eq!(base_name("/var/www/app/"), "app");
        assert!(protected("/") && protected("/home") && protected("/var/") && protected(""));
        assert!(!protected("/var/www") && !protected("/home/forge/app"));
    }

    #[test]
    fn unsafe_names() {
        assert!(safe_name("app.php").is_ok() && safe_name(".env").is_ok());
        for bad in ["", ".", "..", "../x", "a/b", "a\\b", "a\0b"] {
            assert!(safe_name(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn free_names() {
        let dir = std::env::temp_dir().join(format!("bauxite-free-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(free_local(&dir, "a.txt"), dir.join("a.txt"));
        std::fs::write(dir.join("a.txt"), "").unwrap();
        assert_eq!(free_local(&dir, "a.txt"), dir.join("a (2).txt"));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
