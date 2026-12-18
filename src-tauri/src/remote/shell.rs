//! Interactive terminals on a remote server, opened in the project's folder there.

use super::config::{shq, RemoteServer};
use super::conn::Remotes;
use crate::term::{utf8_split, Output};
use russh::ChannelMsg;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tokio::sync::mpsc;

pub enum Input {
    Data(Vec<u8>),
    Resize(u32, u32),
    Close,
}

/// Input goes through one queue per terminal, so keystrokes keep their order.
pub struct ShellHandle {
    tx: mpsc::UnboundedSender<Input>,
}

impl Remotes {
    pub async fn open_shell(
        self: &Arc<Self>,
        s: &RemoteServer,
        cols: u16,
        rows: u16,
        on_data: impl Fn(Output) + Send + Sync + 'static,
        on_exit: impl FnOnce(u32) + Send + Sync + 'static,
    ) -> Result<u32, String> {
        let conn = self.get(s).await?;
        let ch = conn.handle.channel_open_session().await.map_err(|e| format!("Can't open a terminal: {e}"))?;
        ch.request_pty(false, "xterm-256color", cols.max(10) as u32, rows.max(2) as u32, 0, 0, &[])
            .await
            .map_err(|e| e.to_string())?;
        let _ = ch.set_env(false, "COLORTERM", "truecolor").await;
        let _ = ch.set_env(false, "TERM_PROGRAM", "Bauxite").await;
        // Start in the project folder (or home if it's missing), then hand over to the user's login shell.
        let cmd = format!(
            "cd {} 2>/dev/null || {{ echo 'bauxite: {} not found, starting in home'; cd; }}; exec \"${{SHELL:-/bin/sh}}\" -l",
            shq(&s.remote_path),
            s.remote_path.replace('\'', "")
        );
        ch.exec(false, cmd).await.map_err(|e| format!("Can't start the shell: {e}"))?;

        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        let (tx, mut rx) = mpsc::unbounded_channel();
        self.shells.lock().unwrap().insert(id, ShellHandle { tx });
        let (mut read, write) = ch.split();
        let me = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let mut pending: Vec<u8> = vec![];
            let emit = |bytes: &[u8], pending: &mut Vec<u8>| {
                pending.extend_from_slice(bytes);
                let cut = utf8_split(pending);
                if cut > 0 {
                    let data = String::from_utf8_lossy(&pending[..cut]).into_owned();
                    pending.drain(..cut);
                    on_data(Output { id, data });
                }
            };
            loop {
                tokio::select! {
                    msg = read.wait() => match msg {
                        Some(ChannelMsg::Data { data }) => emit(&data, &mut pending),
                        Some(ChannelMsg::ExtendedData { data, .. }) => emit(&data, &mut pending),
                        Some(ChannelMsg::Close) | None => break,
                        _ => {}
                    },
                    input = rx.recv() => match input {
                        Some(Input::Data(d)) => { if write.data_bytes(d).await.is_err() { break; } }
                        Some(Input::Resize(c, r)) => { let _ = write.window_change(c, r, 0, 0).await; }
                        Some(Input::Close) | None => { let _ = write.close().await; break; }
                    },
                }
            }
            me.shells.lock().unwrap().remove(&id);
            on_exit(id);
        });
        Ok(id)
    }

    fn send(&self, id: u32, input: Input) -> Result<(), String> {
        let shells = self.shells.lock().unwrap();
        let s = shells.get(&id).ok_or("This terminal has closed")?;
        s.tx.send(input).map_err(|_| "This terminal has closed".to_string())
    }

    pub fn shell_write(&self, id: u32, data: &str) -> Result<(), String> {
        self.send(id, Input::Data(data.as_bytes().to_vec()))
    }

    pub fn shell_resize(&self, id: u32, cols: u16, rows: u16) -> Result<(), String> {
        self.send(id, Input::Resize(cols.max(10) as u32, rows.max(2) as u32)).or(Ok(()))
    }

    pub fn shell_close(&self, id: u32) {
        let _ = self.send(id, Input::Close);
    }

    pub fn shell_count(&self) -> usize {
        self.shells.lock().unwrap().len()
    }
}
