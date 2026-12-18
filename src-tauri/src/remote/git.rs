//! Git access for deploys: lets `git pull` on the server run without a token, through a
//! read-only deploy key made on the server itself.
//!
//! The private key never leaves the server. Bauxite makes it (`~/.ssh/bauxite_<host>_<repo>`),
//! shows the public half for the user to add to the repository, then, once it works, points
//! `origin` at the SSH URL and sets `core.sshCommand` in that repository only.

use super::actions::{exec_stream, Ended};
use super::config::{shq, RemoteServer};
use super::conn::{Conn, Remotes};
use serde::Serialize;
use std::time::Duration;
use tokio::sync::watch;

/// GitHub's published host key fingerprints (docs: "GitHub's SSH key fingerprints").
const GITHUB_FINGERPRINTS: [&str; 3] = [
    "SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU",
    "SHA256:p2QAMXNIC1TJYWeIOttrVc98/R1BUFWu3/LiyKgUfQM",
    "SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s",
];

/// Where `origin` points, without any credentials that were in it.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RepoRemote {
    /// The URL as shown to the user (any `user:token@` removed).
    pub url: String,
    pub host: String,
    /// `owner/repo` (`group/sub/repo` on GitLab), no `.git`.
    pub path: String,
    /// `https` or `ssh`.
    pub scheme: &'static str,
    /// SSH port when not 22.
    pub port: Option<u16>,
    /// `github`, `gitlab`, `bitbucket` or `other`.
    pub provider: &'static str,
    /// The URL `origin` would get: `git@host:owner/repo.git`.
    pub ssh_url: String,
    /// The repository page where deploy keys are added, when the provider is known.
    pub keys_url: Option<String>,
    /// A password or token is written into the remote URL (readable in `.git/config`).
    pub token_in_url: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DeployKey {
    /// `~/.ssh/bauxite_github.com_owner_repo`.
    pub path: String,
    /// The `.pub` line to paste into the repository's deploy keys.
    pub public_key: String,
    /// The repository's `core.sshCommand` uses this key.
    pub in_use: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GitAccess {
    /// `ok`, `needs-token`, `denied`, `host-key`, `not-found`, `no-folder`, `no-repo`,
    /// `no-remote`, `timeout` or `error`.
    pub access: &'static str,
    /// What git said, last lines (for `error` and friends).
    pub detail: String,
    pub remote: Option<RepoRemote>,
    pub key: Option<DeployKey>,
}

/// Reads a git remote URL: `https://[user[:token]@]host/path[.git]`, `git@host:path[.git]`
/// or `ssh://[user@]host[:port]/path[.git]`.
pub fn parse_remote(url: &str) -> Option<RepoRemote> {
    let url = url.trim();
    let (scheme, host, port, path, token) = if let Some(rest) = url.strip_prefix("https://").or_else(|| url.strip_prefix("http://")) {
        let (auth, rest) = match rest.split_once('/') {
            Some((authority, path)) => (authority, path),
            None => return None,
        };
        let (creds, hostport) = match auth.rsplit_once('@') {
            Some((c, h)) => (Some(c), h),
            None => (None, auth),
        };
        let host = hostport.split(':').next().unwrap_or(hostport);
        ("https", host.to_string(), None, rest.to_string(), creds.is_some_and(|c| c.contains(':') || c.len() > 20))
    } else if let Some(rest) = url.strip_prefix("ssh://") {
        let (auth, path) = rest.split_once('/')?;
        let hostport = auth.rsplit_once('@').map(|(_, h)| h).unwrap_or(auth);
        let (host, port) = match hostport.split_once(':') {
            Some((h, p)) => (h, p.parse::<u16>().ok().filter(|&p| p != 22)),
            None => (hostport, None),
        };
        ("ssh", host.to_string(), port, path.to_string(), false)
    } else if let Some((auth, path)) = url.split_once(':').filter(|(a, _)| a.contains('@') && !a.contains('/')) {
        let host = auth.rsplit_once('@').map(|(_, h)| h).unwrap_or(auth);
        ("ssh", host.to_string(), None, path.to_string(), false)
    } else {
        return None;
    };
    let path = path.trim_matches('/').trim_end_matches(".git").trim_matches('/').to_string();
    if host.is_empty() || path.is_empty() || !path.contains('/') {
        return None;
    }
    let lower = host.to_lowercase();
    let provider = if lower == "github.com" || lower.ends_with(".github.com") {
        "github"
    } else if lower.contains("gitlab") {
        "gitlab"
    } else if lower == "bitbucket.org" {
        "bitbucket"
    } else {
        "other"
    };
    let ssh_url = match port {
        Some(p) => format!("ssh://git@{host}:{p}/{path}.git"),
        None => format!("git@{host}:{path}.git"),
    };
    let keys_url = match provider {
        "github" => Some(format!("https://{host}/{path}/settings/keys/new")),
        "gitlab" => Some(format!("https://{host}/{path}/-/settings/repository#js-deploy-keys-settings")),
        "bitbucket" => Some(format!("https://{host}/{path}/admin/access-keys/")),
        _ => None,
    };
    let shown = match scheme {
        "https" => format!("https://{host}/{path}.git"),
        _ => url.to_string(),
    };
    Some(RepoRemote { url: shown, host, path, scheme, port, provider, ssh_url, keys_url, token_in_url: token })
}

/// The key's file name under `~/.ssh`: `bauxite_github.com_owner_repo`.
pub fn key_name(r: &RepoRemote) -> String {
    let raw = format!("bauxite_{}_{}", r.host, r.path.replace('/', "_"));
    raw.chars().map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') { c } else { '_' }).collect()
}

/// Sorts git's complaint into what the user can do about it.
pub fn classify(code: Option<u32>, err: &str) -> &'static str {
    let e = err.to_lowercase();
    match code {
        Some(0) => "ok",
        Some(124) => "timeout",
        _ if e.contains("host key verification failed") => "host-key",
        _ if e.contains("permission denied (publickey") || e.contains("permission denied, please try again") => "denied",
        _ if e.contains("could not read username")
            || e.contains("could not read password")
            || e.contains("terminal prompts disabled")
            || e.contains("authentication failed")
            || e.contains("invalid username or password") =>
        {
            "needs-token"
        }
        _ if e.contains("repository not found") || e.contains("not found") || e.contains("does not appear to be a git repository") => {
            "not-found"
        }
        _ => "error",
    }
}

/// `timeout` where the server has it; ssh's own timeout covers the rest.
const TIMEOUT: &str = "T=; command -v timeout >/dev/null 2>&1 && T='timeout 25'";
/// Git never asks for a username (ssh runs in batch mode, so it never asks either).
const NO_PROMPTS: &str = "GIT_TERMINAL_PROMPT=0";

fn status_script(s: &RemoteServer) -> String {
    format!(
        r#"cd {dir} 2>/dev/null || {{ echo NOFOLDER; exit 0; }}
git rev-parse --git-dir >/dev/null 2>&1 || {{ echo NOREPO; exit 0; }}
echo "URL $(git remote get-url origin 2>/dev/null)"
echo "SSHCMD $(git config --get core.sshCommand)"
for f in "$HOME"/.ssh/bauxite_*.pub; do [ -f "$f" ] && echo "KEY $(basename "$f" .pub) $(head -n 1 "$f")"; done
git remote get-url origin >/dev/null 2>&1 || exit 0
{TIMEOUT}
sc=$(git config --get core.sshCommand || echo ssh)
out=$({NO_PROMPTS} GIT_SSH_COMMAND="$sc -o BatchMode=yes -o ConnectTimeout=10" $T git ls-remote origin HEAD 2>&1 >/dev/null)
echo "RC $?"
printf '%s\n' "$out" | grep -v -e 'Could not read from remote' -e 'correct access rights' -e 'repository exists' | tail -n 4 | sed 's/^/ERR /'"#,
        dir = shq(&s.remote_path)
    )
}

/// Reads the status script's tagged lines.
pub fn parse_status(out: &str) -> GitAccess {
    let mut access = GitAccess { access: "no-remote", detail: String::new(), remote: None, key: None };
    let mut ssh_cmd = String::new();
    let mut keys: Vec<(String, String)> = vec![];
    let mut code = None;
    let mut err: Vec<&str> = vec![];
    for line in out.lines().map(|l| l.trim_end_matches('\r')) {
        let (tag, rest) = line.split_once(' ').unwrap_or((line, ""));
        match tag {
            "NOFOLDER" => access.access = "no-folder",
            "NOREPO" => access.access = "no-repo",
            "URL" => access.remote = parse_remote(rest),
            "SSHCMD" => ssh_cmd = rest.to_string(),
            "KEY" => {
                if let Some((name, key)) = rest.split_once(' ') {
                    keys.push((name.to_string(), key.trim().to_string()));
                }
            }
            "RC" => code = rest.trim().parse::<u32>().ok(),
            "ERR" if !rest.trim().is_empty() => err.push(rest.trim()),
            _ => {}
        }
    }
    if let Some(r) = &access.remote {
        let name = key_name(r);
        access.key = keys.into_iter().find(|(n, _)| *n == name).map(|(n, public_key)| DeployKey {
            in_use: ssh_cmd.contains(&format!("/.ssh/{n}")),
            path: format!("~/.ssh/{n}"),
            public_key,
        });
    }
    access.detail = err.join("\n");
    if code.is_some() {
        access.access = classify(code, &access.detail);
    } else if matches!(access.access, "no-remote") && out.contains("URL ") && access.remote.is_none() {
        // origin exists but isn't a URL we understand (a local path…).
        let has_url = out.lines().any(|l| l.strip_prefix("URL ").is_some_and(|u| !u.trim().is_empty()));
        if has_url {
            access.access = "error";
            access.detail = "origin isn't a GitHub, GitLab, Bitbucket or other SSH/HTTPS remote".into();
        }
    }
    access
}

fn create_script(r: &RepoRemote, s: &RemoteServer) -> String {
    let comment = format!("bauxite-deploy {}@{} {}", s.user, s.host, r.path);
    format!(
        r#"umask 077
mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh" || exit 1
K="$HOME/.ssh/{name}"
[ -f "$K" ] || ssh-keygen -t ed25519 -N '' -q -C {comment} -f "$K" || exit 1
echo "PUB $(head -n 1 "$K.pub")""#,
        name = key_name(r),
        comment = shq(&comment),
    )
}

fn connect_script(r: &RepoRemote, s: &RemoteServer) -> String {
    let (lookup, scan_port) = match r.port {
        Some(p) => (format!("[{}]:{p}", r.host), format!("-p {p} ")),
        None => (r.host.clone(), String::new()),
    };
    let check = if r.provider == "github" && r.host.eq_ignore_ascii_case("github.com") {
        let pats: String = GITHUB_FINGERPRINTS.iter().map(|f| format!(" -e {}", shq(f))).collect();
        format!(
            r#"ssh-keygen -lf "$tmp" | grep -qF{pats} || {{ echo HOSTKEY_MISMATCH; ssh-keygen -lf "$tmp" | sed 's/^/ERR /'; rm -f "$tmp"; exit 0; }}"#
        )
    } else {
        String::new()
    };
    format!(
        r#"cd {dir} || exit 1
K="$HOME/.ssh/{name}"
[ -f "$K" ] || {{ echo NOKEY; exit 0; }}
touch "$HOME/.ssh/known_hosts" && chmod 600 "$HOME/.ssh/known_hosts"
if ! ssh-keygen -F {lookup} >/dev/null 2>&1; then
  tmp=$(mktemp)
  ssh-keyscan -T 10 {scan_port}-t ed25519,ecdsa,rsa {host} 2>/dev/null > "$tmp"
  [ -s "$tmp" ] || {{ echo KEYSCAN_FAIL; rm -f "$tmp"; exit 0; }}
  {check}
  cat "$tmp" >> "$HOME/.ssh/known_hosts"; rm -f "$tmp"
  echo LEARNED
fi
{TIMEOUT}
SC="ssh -i '$K' -o IdentitiesOnly=yes"
out=$({NO_PROMPTS} GIT_SSH_COMMAND="$SC -o BatchMode=yes -o ConnectTimeout=10" $T git ls-remote {url} HEAD 2>&1 >/dev/null)
rc=$?
echo "RC $rc"
printf '%s\n' "$out" | grep -v -e 'Could not read from remote' -e 'correct access rights' -e 'repository exists' | tail -n 4 | sed 's/^/ERR /'
[ "$rc" = 0 ] || exit 0
git remote set-url origin {url} && git config core.sshCommand "$SC" && echo APPLIED"#,
        dir = shq(&s.remote_path),
        name = key_name(r),
        lookup = shq(&lookup),
        host = shq(&r.host),
        url = shq(&r.ssh_url),
    )
}

/// A friendly reason for a failed check through the new key.
fn connect_error(access: &str, detail: &str, r: &RepoRemote) -> String {
    let place = match r.provider {
        "github" => "the repository's Settings → Deploy keys",
        "gitlab" => "the project's Settings → Repository → Deploy keys",
        "bitbucket" => "the repository's Settings → Access keys",
        _ => "the repository's deploy keys",
    };
    match access {
        "denied" => format!("{} doesn't accept the key yet. Add it in {place}, then check again.", r.host),
        "not-found" => format!(
            "{} accepts the key but not for {}. Check it was added to this repository (a deploy key works for one repository only).",
            r.host, r.path
        ),
        "timeout" => format!("{} didn't answer in time. Check the server can reach it.", r.host),
        _ if detail.is_empty() => "git couldn't reach the repository through the key".into(),
        _ => format!("git said: {detail}"),
    }
}

async fn run(conn: &Conn, cmd: &str, secs: u64) -> Result<String, String> {
    let (_tx, mut stop) = watch::channel(false);
    let mut out = String::new();
    let wrapped = format!("sh -c {}", shq(cmd));
    let ended = tokio::time::timeout(Duration::from_secs(secs), exec_stream(conn, &wrapped, false, &mut stop, |d| out.push_str(&d)))
        .await
        .map_err(|_| "The server took too long to answer".to_string())??;
    match ended {
        Ended::Exit(0) => Ok(out),
        _ => Err(out.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("The command failed on the server").trim().to_string()),
    }
}

impl Remotes {
    /// Whether `git` in the project folder can reach `origin` without asking for anything.
    pub async fn git_access(&self, s: &RemoteServer) -> Result<GitAccess, String> {
        let conn = self.get(s).await?;
        Ok(parse_status(&run(&conn, &status_script(s), 40).await?))
    }

    /// Makes the deploy key on the server (keeps an existing one); gives the new status.
    pub async fn git_create_key(&self, s: &RemoteServer) -> Result<GitAccess, String> {
        let conn = self.get(s).await?;
        let st = parse_status(&run(&conn, &status_script(s), 40).await?);
        let r = st.remote.as_ref().ok_or("This folder has no origin remote to make a key for")?;
        let out = run(&conn, &create_script(r, s), 30).await.map_err(|e| format!("Couldn't make the key: {e}"))?;
        if !out.lines().any(|l| l.starts_with("PUB ssh-")) {
            return Err("Couldn't make the key: ssh-keygen gave no public key".into());
        }
        Ok(parse_status(&run(&conn, &status_script(s), 40).await?))
    }

    /// Checks the key works against the repository and only then switches `origin` to SSH
    /// and sets `core.sshCommand`. Learns the host key first (GitHub's checked against its
    /// published fingerprints).
    pub async fn git_connect(&self, s: &RemoteServer) -> Result<GitAccess, String> {
        let conn = self.get(s).await?;
        let st = parse_status(&run(&conn, &status_script(s), 40).await?);
        let r = st.remote.as_ref().ok_or("This folder has no origin remote")?;
        let out = run(&conn, &connect_script(r, s), 60).await?;
        let has = |tag: &str| out.lines().any(|l| l.trim_end_matches('\r') == tag);
        if has("NOKEY") {
            return Err("The deploy key isn't on the server anymore. Create it again.".into());
        }
        if has("KEYSCAN_FAIL") {
            return Err(format!("Couldn't read {}'s host key from the server. Check it can reach {} on port {}.", r.host, r.host, r.port.unwrap_or(22)));
        }
        if has("HOSTKEY_MISMATCH") {
            return Err(format!(
                "The host key the server got for {} doesn't match GitHub's published fingerprints, so nothing was changed. Something between the server and GitHub may be intercepting the connection.",
                r.host
            ));
        }
        if !has("APPLIED") {
            let code = out.lines().find_map(|l| l.strip_prefix("RC ")).and_then(|c| c.trim().parse().ok());
            let detail: Vec<&str> = out.lines().filter_map(|l| l.strip_prefix("ERR ")).map(str::trim).filter(|l| !l.is_empty()).collect();
            let detail = detail.join("\n");
            let access = classify(code, &detail);
            if access == "ok" {
                return Err("The key works, but git couldn't update the repository's settings. Check the folder is writable by this user.".into());
            }
            return Err(connect_error(access, &detail, r));
        }
        Ok(parse_status(&run(&conn, &status_script(s), 40).await?))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_remotes() {
        let r = parse_remote("https://github.com/acme/shop.git").unwrap();
        assert_eq!((r.host.as_str(), r.path.as_str(), r.scheme, r.provider), ("github.com", "acme/shop", "https", "github"));
        assert_eq!(r.ssh_url, "git@github.com:acme/shop.git");
        assert_eq!(r.keys_url.as_deref(), Some("https://github.com/acme/shop/settings/keys/new"));
        assert!(!r.token_in_url);

        let r = parse_remote("https://x-access-token:ghp_abcdefghijklmnop@github.com/acme/shop").unwrap();
        assert!(r.token_in_url);
        assert_eq!(r.url, "https://github.com/acme/shop.git");
        assert!(!r.url.contains("ghp_"));

        let r = parse_remote("git@gitlab.com:acme/web/shop.git").unwrap();
        assert_eq!((r.scheme, r.provider, r.path.as_str()), ("ssh", "gitlab", "acme/web/shop"));
        assert_eq!(r.ssh_url, "git@gitlab.com:acme/web/shop.git");

        let r = parse_remote("ssh://git@git.acme.dev:2222/acme/shop.git").unwrap();
        assert_eq!((r.port, r.provider), (Some(2222), "other"));
        assert_eq!(r.ssh_url, "ssh://git@git.acme.dev:2222/acme/shop.git");
        assert_eq!(r.keys_url, None);

        let r = parse_remote("https://bitbucket.org/acme/shop.git").unwrap();
        assert_eq!(r.keys_url.as_deref(), Some("https://bitbucket.org/acme/shop/admin/access-keys/"));

        assert!(parse_remote("/srv/git/shop.git").is_none());
        assert!(parse_remote("").is_none());
        assert!(parse_remote("https://github.com/").is_none());
    }

    #[test]
    fn names_keys() {
        let r = parse_remote("git@github.com:Acme/my shop.git").unwrap();
        assert_eq!(key_name(&r), "bauxite_github.com_Acme_my_shop");
    }

    #[test]
    fn classifies() {
        assert_eq!(classify(Some(0), ""), "ok");
        assert_eq!(classify(Some(128), "fatal: could not read Username for 'https://github.com': terminal prompts disabled"), "needs-token");
        assert_eq!(classify(Some(128), "git@github.com: Permission denied (publickey)."), "denied");
        assert_eq!(classify(Some(128), "Host key verification failed."), "host-key");
        assert_eq!(classify(Some(128), "ERROR: Repository not found."), "not-found");
        assert_eq!(classify(Some(124), ""), "timeout");
        assert_eq!(classify(Some(128), "fatal: detected dubious ownership"), "error");
    }

    #[test]
    fn reads_status() {
        let out = "URL https://github.com/acme/shop.git\nSSHCMD \nKEY bauxite_github.com_acme_shop ssh-ed25519 AAAAC3 bauxite-deploy\nKEY bauxite_github.com_other_x ssh-ed25519 BBBB\nRC 128\nERR fatal: could not read Username for 'https://github.com': terminal prompts disabled\n";
        let st = parse_status(out);
        assert_eq!(st.access, "needs-token");
        let k = st.key.unwrap();
        assert_eq!(k.path, "~/.ssh/bauxite_github.com_acme_shop");
        assert_eq!(k.public_key, "ssh-ed25519 AAAAC3 bauxite-deploy");
        assert!(!k.in_use);

        let out = "URL git@github.com:acme/shop.git\nSSHCMD ssh -i '/home/forge/.ssh/bauxite_github.com_acme_shop' -o IdentitiesOnly=yes\nKEY bauxite_github.com_acme_shop ssh-ed25519 AAAA\nRC 0\n";
        let st = parse_status(out);
        assert_eq!(st.access, "ok");
        assert!(st.key.unwrap().in_use);

        assert_eq!(parse_status("NOFOLDER\n").access, "no-folder");
        assert_eq!(parse_status("NOREPO\n").access, "no-repo");
        assert_eq!(parse_status("URL \nSSHCMD \n").access, "no-remote");
        assert_eq!(parse_status("URL /srv/git/shop.git\nSSHCMD \n").access, "error");
    }

    #[test]
    fn checks_github_host_key() {
        let s = RemoteServer { remote_path: "/home/forge/shop".into(), ..Default::default() };
        let gh = parse_remote("https://github.com/acme/shop").unwrap();
        let script = connect_script(&gh, &s);
        assert!(script.contains("HOSTKEY_MISMATCH") && script.contains(GITHUB_FINGERPRINTS[0]));
        assert!(script.contains("git remote set-url origin 'git@github.com:acme/shop.git'"));
        let other = parse_remote("ssh://git@git.acme.dev:2222/acme/shop.git").unwrap();
        let script = connect_script(&other, &s);
        assert!(!script.contains("HOSTKEY_MISMATCH"));
        assert!(script.contains("ssh-keygen -F '[git.acme.dev]:2222'") && script.contains("-p 2222 "));
    }
}

/// Against OrbStack's SSH server: `cargo test git_live -- --ignored --nocapture`
#[cfg(test)]
mod live {
    use super::super::config::Auth;
    use super::*;

    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn git_live() {
        let tmp = std::env::temp_dir().join(format!("bauxite-git-{}", std::process::id()));
        std::fs::create_dir_all(&tmp).unwrap();
        let remotes = Remotes { known_hosts: Some(tmp.join("known_hosts")), ..Default::default() };
        let dir = format!("/tmp/bauxite-git-{}", std::process::id());
        let s = RemoteServer {
            id: "git-live".into(),
            host: "127.0.0.1".into(),
            port: 32222,
            user: "ubuntu".into(),
            auth: Auth::Key,
            key_path: Some("~/.orbstack/ssh/id_ed25519".into()),
            remote_path: dir.clone(),
            ..Default::default()
        };
        if let Err(e) = remotes.git_access(&s).await {
            let fp = e.split('|').nth(1).unwrap().to_string();
            remotes.trust(&s, &fp).unwrap();
        }
        assert_eq!(remotes.git_access(&s).await.unwrap().access, "no-folder");
        let conn = remotes.get(&s).await.unwrap();
        // A private-looking repo over HTTPS: git can't log in without a token.
        run(&conn, &format!("mkdir -p {dir} && cd {dir} && git init -q && git remote add origin https://github.com/bauxite-test/definitely-private-repo-x9.git"), 20).await.unwrap();
        let st = remotes.git_access(&s).await.unwrap();
        println!("{st:#?}");
        assert_eq!(st.access, "needs-token");
        assert!(st.key.is_none());

        let st = remotes.git_create_key(&s).await.unwrap();
        let key = st.key.clone().unwrap();
        assert!(key.public_key.starts_with("ssh-ed25519 ") && !key.in_use, "{key:?}");
        // Again keeps the same key.
        assert_eq!(remotes.git_create_key(&s).await.unwrap().key.unwrap().public_key, key.public_key);

        // GitHub doesn't know the key: nothing changes.
        let e = remotes.git_connect(&s).await.unwrap_err();
        println!("{e}");
        assert!(e.contains("doesn't accept the key"), "{e}");
        let st = remotes.git_access(&s).await.unwrap();
        assert_eq!(st.remote.unwrap().scheme, "https");

        run(&conn, &format!("rm -rf {dir} \"$HOME/.ssh/{}\" \"$HOME/.ssh/{}.pub\"", key.path.trim_start_matches("~/.ssh/"), key.path.trim_start_matches("~/.ssh/")), 20).await.unwrap();
        std::fs::remove_dir_all(&tmp).unwrap();
    }
}
