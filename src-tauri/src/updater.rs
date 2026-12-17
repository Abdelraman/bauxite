//! Keeps Bauxite itself up to date from GitHub Releases (`Abdelraman/bauxite-releases`).
//!
//! The release's `latest.json` names the newest version and its signed `.app.tar.gz`; the updater
//! plugin checks the signature against the public key in `tauri.conf.json`. Bauxite checks when it
//! opens and every hour, downloads in the background when auto-update is on, and swaps the bundle
//! when the user restarts.

use crate::{config_dir, settings};
use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};
use tauri_plugin_updater::{Update, UpdaterExt};

const CHECK_EVERY: Duration = Duration::from_secs(60 * 60);
pub const RELEASES_URL: &str = "https://github.com/Abdelraman/bauxite-releases/releases";

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum State {
    Idle,
    Checking,
    UpToDate,
    Available,
    Downloading,
    Ready,
    Error,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub state: State,
    pub current: String,
    /// The newest published version, once a check has seen one.
    pub latest: Option<String>,
    /// Release notes of `latest`.
    pub notes: Option<String>,
    pub progress: f64,
    pub received: u64,
    pub total: u64,
    pub error: Option<String>,
    /// Unix time in ms of the last finished check.
    pub last_checked: Option<u64>,
    /// Release builds only: dev builds check but never download or install.
    pub can_install: bool,
}

pub struct AppUpdater {
    status: Mutex<Status>,
    /// The downloaded update and its bytes, waiting for a restart.
    ready: Mutex<Option<(Update, Vec<u8>)>>,
    busy: AtomicBool,
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Turns plugin errors into something a person can act on.
fn friendly(e: tauri_plugin_updater::Error) -> String {
    let s = e.to_string();
    if s.contains("404") || s.contains("Could not fetch a valid release JSON") {
        "No releases published yet".into()
    } else if s.contains("error sending request") || s.contains("dns") || s.contains("connect") {
        "Couldn't reach GitHub. Check your connection.".into()
    } else if s.contains("signature") {
        "The update's signature didn't match, so it wasn't installed".into()
    } else {
        s
    }
}

impl AppUpdater {
    pub fn new(current: String) -> Self {
        AppUpdater {
            status: Mutex::new(Status {
                state: State::Idle,
                current,
                latest: None,
                notes: None,
                progress: 0.0,
                received: 0,
                total: 0,
                error: None,
                last_checked: None,
                can_install: !cfg!(debug_assertions),
            }),
            ready: Mutex::new(None),
            busy: AtomicBool::new(false),
        }
    }

    pub fn status(&self) -> Status {
        self.status.lock().unwrap().clone()
    }

    fn set(&self, app: &AppHandle, f: impl FnOnce(&mut Status)) {
        let s = {
            let mut s = self.status.lock().unwrap();
            f(&mut s);
            s.clone()
        };
        let _ = app.emit("update-status", s);
    }

    /// Checks GitHub for a newer version. `manual` (the Check button) downloads it even when
    /// auto-update is off and reports failures; background checks keep failures quiet.
    pub async fn check(&self, app: &AppHandle, manual: bool) -> Status {
        if self.busy.swap(true, Ordering::SeqCst) {
            return self.status();
        }
        let out = self.check_inner(app, manual).await;
        self.busy.store(false, Ordering::SeqCst);
        if let Err(e) = out {
            if manual || self.status().state == State::Downloading {
                self.set(app, |s| {
                    s.state = State::Error;
                    s.error = Some(e);
                    s.last_checked = Some(now_ms());
                });
            } else {
                // Offline or GitHub hiccup: try again next hour without alarming anyone.
                self.set(app, |s| {
                    if s.state == State::Checking {
                        s.state = if s.latest.is_some() { State::UpToDate } else { State::Idle };
                    }
                });
            }
        }
        self.status()
    }

    async fn check_inner(&self, app: &AppHandle, manual: bool) -> Result<(), String> {
        let prev = self.status().state;
        if prev != State::Ready {
            self.set(app, |s| {
                s.state = State::Checking;
                s.error = None;
            });
        }
        let update = app.updater().map_err(friendly)?.check().await.map_err(friendly)?;
        let Some(update) = update else {
            self.set(app, |s| {
                if s.state != State::Ready {
                    s.state = State::UpToDate;
                    s.latest = Some(s.current.clone());
                }
                s.last_checked = Some(now_ms());
            });
            return Ok(());
        };

        let version = update.version.clone();
        let already = self.ready.lock().unwrap().as_ref().is_some_and(|(u, _)| u.version == version);
        self.set(app, |s| {
            s.latest = Some(version.clone());
            s.notes = update.body.clone().filter(|b| !b.trim().is_empty());
            s.last_checked = Some(now_ms());
        });
        if already {
            self.set(app, |s| s.state = State::Ready);
            return Ok(());
        }
        let auto = settings::load(&config_dir(app)?).auto_update;
        if !self.status().can_install || !(manual || auto) {
            self.set(app, |s| s.state = State::Available);
            return Ok(());
        }
        self.download(app, update).await
    }

    async fn download(&self, app: &AppHandle, update: Update) -> Result<(), String> {
        self.set(app, |s| {
            s.state = State::Downloading;
            s.progress = 0.0;
            s.received = 0;
            s.total = 0;
        });
        let mut received: u64 = 0;
        let mut last = Instant::now();
        let bytes = update
            .download(
                |chunk, total| {
                    received += chunk as u64;
                    if last.elapsed() >= Duration::from_millis(250) {
                        last = Instant::now();
                        let total = total.unwrap_or(0);
                        self.set(app, |s| {
                            s.received = received;
                            s.total = total;
                            s.progress = if total > 0 { received as f64 / total as f64 } else { 0.0 };
                        });
                    }
                },
                || {},
            )
            .await
            .map_err(friendly)?;
        let size = bytes.len() as u64;
        *self.ready.lock().unwrap() = Some((update, bytes));
        self.set(app, |s| {
            s.state = State::Ready;
            s.progress = 1.0;
            s.received = size;
            s.total = size;
        });
        Ok(())
    }

    /// Downloads the update if needed, swaps the app bundle and restarts into the new version.
    pub async fn install(&self, app: &AppHandle) -> Result<(), String> {
        if !self.status().can_install {
            return Err("Updates install only in release builds".into());
        }
        if self.status().state != State::Ready {
            self.check(app, true).await;
        }
        let pending = self.ready.lock().unwrap().take();
        let Some((update, bytes)) = pending else {
            return Err(self.status().error.unwrap_or_else(|| "No update is ready to install".into()));
        };
        if let Err(e) = update.install(&bytes) {
            let msg = format!("Couldn't install the update: {e}");
            self.set(app, |s| {
                s.state = State::Error;
                s.error = Some(msg.clone());
            });
            return Err(msg);
        }
        // Goes through RunEvent::Exit, so terminals and workers are stopped like on a normal quit.
        app.request_restart();
        Ok(())
    }

    /// Checks now and then every hour.
    pub fn run(self: std::sync::Arc<Self>, app: AppHandle) {
        tauri::async_runtime::spawn(async move {
            // Let the window come up first.
            tokio::time::sleep(Duration::from_secs(5)).await;
            loop {
                self.check(&app, false).await;
                tokio::time::sleep(CHECK_EVERY).await;
            }
        });
    }
}
