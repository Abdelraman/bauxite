//! Interactive shells over a PTY, one per terminal tab.
//!
//! Project terminals: `orb -m <machine> -w /mnt/mac/<project>` with no command
//! opens the machine user's login shell (Linux, inside OrbStack) in the project
//! folder as the machine sees it.
//!
//! Mac terminals: the user's own login shell on macOS, in their home folder,
//! like a new Terminal.app window.

use crate::orb;
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

struct Session {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    child: Box<dyn Child + Send + Sync>,
}

#[derive(Default)]
pub struct Terms {
    next: AtomicU32,
    sessions: Mutex<HashMap<u32, Session>>,
}

#[derive(Clone, Serialize)]
pub struct Output {
    pub id: u32,
    pub data: String,
}

/// Splits bytes into the longest valid UTF-8 prefix and the incomplete tail,
/// so a character cut between two reads isn't turned into U+FFFD.
pub(crate) fn utf8_split(buf: &[u8]) -> usize {
    match std::str::from_utf8(buf) {
        Ok(_) => buf.len(),
        Err(e) if e.error_len().is_none() => e.valid_up_to(),
        Err(_) => buf.len(),
    }
}

impl Terms {
    /// Starts a shell; output goes to `on_data`, and `on_exit` runs once when it ends.
    pub fn open(
        self: &Arc<Self>,
        machine: &str,
        dir: &str,
        cols: u16,
        rows: u16,
        on_data: impl Fn(Output) + Send + 'static,
        on_exit: impl FnOnce(u32) + Send + 'static,
    ) -> Result<u32, String> {
        let mut cmd = CommandBuilder::new(orb::orb()?);
        let inside = orb::machine_path(dir);
        cmd.args(["-m", orb::checked(machine)?, "-w", &inside]);
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        // Pass the colour settings through to the Linux side.
        cmd.env("ORBENV", "TERM:COLORTERM");
        self.spawn(cmd, cols, rows, on_data, on_exit)
    }

    /// Starts the user's macOS login shell in their home folder (not OrbStack).
    pub fn open_mac(
        self: &Arc<Self>,
        cols: u16,
        rows: u16,
        on_data: impl Fn(Output) + Send + 'static,
        on_exit: impl FnOnce(u32) + Send + 'static,
    ) -> Result<u32, String> {
        let home = std::env::var("HOME").map_err(|_| "Can't find your home folder".to_string())?;
        let shell = mac_shell();
        let mut cmd = CommandBuilder::new(&shell);
        // A login shell, like Terminal.app: reads /etc/zprofile (path_helper) and the
        // user's profile, so PATH is the one they know, not the app's bare one.
        cmd.arg("-l");
        cmd.cwd(&home);
        cmd.env("HOME", &home);
        cmd.env("SHELL", &shell);
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        cmd.env("LANG", std::env::var("LANG").unwrap_or_else(|_| "en_US.UTF-8".into()));
        cmd.env("TERM_PROGRAM", "Bauxite");
        self.spawn(cmd, cols, rows, on_data, on_exit)
    }

    fn spawn(
        self: &Arc<Self>,
        cmd: CommandBuilder,
        cols: u16,
        rows: u16,
        on_data: impl Fn(Output) + Send + 'static,
        on_exit: impl FnOnce(u32) + Send + 'static,
    ) -> Result<u32, String> {
        let pty = native_pty_system()
            .openpty(PtySize { rows: rows.max(2), cols: cols.max(10), pixel_width: 0, pixel_height: 0 })
            .map_err(|e| format!("can't open a terminal: {e}"))?;
        let child = pty.slave.spawn_command(cmd).map_err(|e| format!("can't start the shell: {e}"))?;
        drop(pty.slave);
        let mut reader = pty.master.try_clone_reader().map_err(|e| e.to_string())?;
        let writer = pty.master.take_writer().map_err(|e| e.to_string())?;

        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        self.sessions
            .lock()
            .unwrap()
            .insert(id, Session { master: pty.master, writer, child });

        let me = Arc::clone(self);
        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            let mut pending: Vec<u8> = vec![];
            while let Ok(n) = reader.read(&mut buf) {
                if n == 0 {
                    break;
                }
                pending.extend_from_slice(&buf[..n]);
                let cut = utf8_split(&pending);
                if cut > 0 {
                    let data = String::from_utf8_lossy(&pending[..cut]).into_owned();
                    pending.drain(..cut);
                    on_data(Output { id, data });
                }
            }
            if let Some(mut s) = me.sessions.lock().unwrap().remove(&id) {
                let _ = s.child.wait();
            }
            on_exit(id);
        });
        Ok(id)
    }

    pub fn write(&self, id: u32, data: &str) -> Result<(), String> {
        let mut map = self.sessions.lock().unwrap();
        let s = map.get_mut(&id).ok_or("This terminal has closed")?;
        s.writer.write_all(data.as_bytes()).map_err(|e| e.to_string())?;
        s.writer.flush().map_err(|e| e.to_string())
    }

    pub fn resize(&self, id: u32, cols: u16, rows: u16) -> Result<(), String> {
        let map = self.sessions.lock().unwrap();
        let Some(s) = map.get(&id) else { return Ok(()) };
        s.master
            .resize(PtySize { rows: rows.max(2), cols: cols.max(10), pixel_width: 0, pixel_height: 0 })
            .map_err(|e| e.to_string())
    }

    /// Ends the shell; the reader thread then sees EOF and cleans up.
    pub fn close(&self, id: u32) {
        if let Some(s) = self.sessions.lock().unwrap().get_mut(&id) {
            let _ = s.child.kill();
        }
    }

    /// Shells still open, so a restart can warn before ending them.
    pub fn count(&self) -> usize {
        self.sessions.lock().unwrap().len()
    }

    pub fn close_all(&self) {
        for s in self.sessions.lock().unwrap().values_mut() {
            let _ = s.child.kill();
        }
    }
}

/// The user's login shell: `$SHELL` (set by launchd for apps), else their
/// account's shell from Directory Services, else zsh (the macOS default).
fn mac_shell() -> String {
    let ok = |s: &str| s.starts_with('/') && std::path::Path::new(s).is_file();
    if let Ok(s) = std::env::var("SHELL") {
        if ok(&s) {
            return s;
        }
    }
    if let Ok(user) = std::env::var("USER") {
        if let Ok(out) = std::process::Command::new("/usr/bin/dscl")
            .args([".", "-read", &format!("/Users/{user}"), "UserShell"])
            .output()
        {
            let text = String::from_utf8_lossy(&out.stdout);
            if let Some(s) = text.split_whitespace().nth(1) {
                if ok(s) {
                    return s.to_string();
                }
            }
        }
    }
    "/bin/zsh".into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_cut_characters() {
        let s = "a→b".as_bytes(); // → is 3 bytes
        assert_eq!(utf8_split(&s[..2]), 1);
        assert_eq!(utf8_split(s), s.len());
        assert_eq!(utf8_split(&[0x61, 0xff, 0x62]), 3);
    }

    /// Opens the real Mac shell and runs a command in it: `cargo test mac_shell_runs`.
    #[test]
    fn mac_shell_runs() {
        let terms = Arc::new(Terms::default());
        let (tx, rx) = std::sync::mpsc::channel::<String>();
        let id = terms.open_mac(80, 24, move |o| { let _ = tx.send(o.data); }, |_| {}).unwrap();
        terms.write(id, "echo BAUX_$((40+2)) $PWD\r").unwrap();
        let mut got = String::new();
        let end = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !got.contains("BAUX_42") && std::time::Instant::now() < end {
            if let Ok(d) = rx.recv_timeout(std::time::Duration::from_millis(200)) { got.push_str(&d); }
        }
        terms.close(id);
        assert!(got.contains("BAUX_42"), "no output: {got}");
        assert!(got.contains(&std::env::var("HOME").unwrap()));
    }
}
