//! Interactive shells inside a machine, one per terminal tab, over a PTY.
//!
//! `orb -m <machine> -w /mnt/mac/<project>` with no command opens the machine
//! user's login shell (Linux, inside OrbStack) in the project folder as the
//! machine sees it.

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
fn utf8_split(buf: &[u8]) -> usize {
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
        let pty = native_pty_system()
            .openpty(PtySize { rows: rows.max(2), cols: cols.max(10), pixel_width: 0, pixel_height: 0 })
            .map_err(|e| format!("can't open a terminal: {e}"))?;
        let mut cmd = CommandBuilder::new(orb::orb()?);
        let inside = orb::machine_path(dir);
        cmd.args(["-m", orb::checked(machine)?, "-w", &inside]);
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        // Pass the colour settings through to the Linux side.
        cmd.env("ORBENV", "TERM:COLORTERM");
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
}
