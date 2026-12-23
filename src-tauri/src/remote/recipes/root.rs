//! How a run gets root on a login, and running single commands with it.

use super::super::config::{self, shq, Auth, RemoteServer};
use super::super::conn::Conn;
use russh::ChannelMsg;

/// The UI looks for this prefix to ask for the password sudo wants: `SUDO_PASSWORD|<why>`.
pub const SUDO_PASSWORD: &str = "SUDO_PASSWORD";

#[derive(Clone)]
pub enum Root {
    /// Logged in as root.
    Login,
    /// sudo without a password.
    Sudo,
    SudoPassword(String),
}

/// The Keychain account of the password a server's sudo takes, when it isn't the login one.
pub fn sudo_account(id: &str) -> String {
    format!("{id}|sudo")
}

impl Root {
    pub fn label(&self) -> &'static str {
        match self {
            Root::Login => "root",
            Root::Sudo => "sudo",
            Root::SudoPassword(_) => "sudo-password",
        }
    }

    /// `cmd` as root. With a sudo password, stdin must start with [`Root::stdin`].
    pub fn wrap(&self, cmd: &str) -> String {
        match self {
            Root::Login => format!("bash -c {}", shq(cmd)),
            Root::Sudo => format!("sudo -n -- bash -c {}", shq(cmd)),
            // -k: sudo always reads the password, so it's never left over for the command
            Root::SudoPassword(_) => format!("sudo -S -k -p '' -- bash -c {}", shq(cmd)),
        }
    }

    /// What sudo reads before the command's own stdin.
    pub fn stdin(&self) -> String {
        match self {
            Root::SudoPassword(p) => format!("{p}\n"),
            _ => String::new(),
        }
    }
}

pub struct Out {
    pub code: Option<u32>,
    pub out: String,
    pub err: String,
}

/// Runs a short command as the login user, feeding it `stdin`.
pub async fn exec(conn: &Conn, cmd: &str, stdin: &str) -> Result<Out, String> {
    let ch = conn.handle.channel_open_session().await.map_err(|e| e.to_string())?;
    ch.exec(true, cmd).await.map_err(|e| e.to_string())?;
    let (mut read, write) = ch.split();
    // a command that ends without reading its stdin closes the channel: not an error here
    if !stdin.is_empty() {
        let _ = write.data_bytes(stdin.as_bytes().to_vec()).await;
    }
    let _ = write.eof().await;
    let (mut out, mut err, mut code) = (vec![], vec![], None);
    while let Some(msg) = read.wait().await {
        match msg {
            ChannelMsg::Data { data } => out.extend_from_slice(&data),
            ChannelMsg::ExtendedData { data, .. } => err.extend_from_slice(&data),
            ChannelMsg::ExitStatus { exit_status } => code = Some(exit_status),
            ChannelMsg::Close => break,
            _ => {}
        }
    }
    let s = |v: Vec<u8>| String::from_utf8_lossy(&v).trim().to_string();
    Ok(Out { code, out: s(out), err: s(err) })
}

/// Runs a short command as root.
pub async fn exec_root(conn: &Conn, root: &Root, cmd: &str) -> Result<Out, String> {
    exec(conn, &root.wrap(cmd), &root.stdin()).await
}

/// Works out how this login gets root. `given`: a sudo password just typed.
pub async fn find(conn: &Conn, s: &RemoteServer, given: Option<String>) -> Result<Root, String> {
    if exec(conn, "id -u", "").await?.out == "0" {
        return Ok(Root::Login);
    }
    let user = &s.user;
    match exec(conn, "sudo -n true", "").await?.code {
        Some(0) => return Ok(Root::Sudo),
        Some(127) => {
            return Err(format!("Recipes run as root, but {user} isn't root and sudo isn't installed. Log in as root, or install sudo for {user}."));
        }
        _ => {}
    }
    let typed = given.is_some();
    let login = (s.auth == Auth::Password).then(|| config::get_secret(&s.id)).flatten();
    let tries: Vec<String> = match given {
        Some(p) => vec![p],
        None => config::get_secret(&sudo_account(&s.id)).into_iter().chain(login).collect(),
    };
    for p in &tries {
        let got = exec(conn, "sudo -S -k -p '' true", &format!("{p}\n")).await?;
        if got.code == Some(0) {
            return Ok(Root::SudoPassword(p.clone()));
        }
        if got.err.contains("not in the sudoers") || got.err.contains("not allowed") {
            return Err(format!("Recipes run as root, but {user} isn't allowed to use sudo on this server. Log in as root, or give {user} sudo access."));
        }
    }
    Err(match (typed, tries.is_empty()) {
        (true, _) => format!("{SUDO_PASSWORD}|sudo didn't accept that password"),
        (_, true) => format!("{SUDO_PASSWORD}|sudo asks {user} for a password on this server"),
        _ => format!("{SUDO_PASSWORD}|sudo didn't accept the saved password for {user}"),
    })
}
