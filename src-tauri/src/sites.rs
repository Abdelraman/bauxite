//! `https://<folder>.test` for every folder in the projects folder, set up and
//! kept up to date by Bauxite alone:
//!
//! - **DNS**: `dns.rs` answers `*.test` → 127.0.0.1 from a LaunchAgent
//!   (`bauxite --dns`), and `/etc/resolver/test` sends `.test` lookups to it.
//!   OrbStack forwards the machine's ports 80/443 to 127.0.0.1.
//! - **HTTPS**: `tls.rs` makes Bauxite's CA (trusted in the login keychain) and
//!   one certificate naming every site.
//! - **nginx**: one catch-all site in the machine maps `<folder>.test` to the
//!   folder's `public/` (or the folder itself).
//! - **Watcher**: a new or removed folder rebuilds the certificate and reloads nginx.
//!   It replaces orb-dev's `test.www.certs` LaunchAgent, which Bauxite removes.

use crate::{dns, nginx, orb, projects, rustapps, settings, tls};
use serde::Serialize;
use std::fs;
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter};

pub const RESOLVER: &str = "/etc/resolver/test";
pub const AGENT_LABEL: &str = "dev.bauxite.dns";
/// orb-dev's LaunchAgent that rebuilt its certificate and reloaded nginx when
/// `~/www` changed. Bauxite's own watcher does that now, so it's removed.
pub const LEGACY_WATCHER: &str = "test.www.certs";
/// A name no folder is likely to have, for end-to-end lookups.
const PROBE_HOST: &str = "bauxite-check.test";

pub fn resolver_text() -> String {
    format!("# Added by Bauxite: .test names go to its DNS server.\nnameserver 127.0.0.1\nport {}\n", dns::PORT)
}

/// The hosts of the projects folder (`dine.test`, …), sorted.
pub fn hosts(projects_dir: &Path) -> Vec<String> {
    let mut h: Vec<String> = projects::scan(projects_dir)
        .unwrap_or_default()
        .into_iter()
        .filter_map(|p| p.host)
        .collect();
    h.sort();
    h.dedup();
    h
}

// ---- DNS agent and resolver (Mac side) ----

fn home() -> Result<PathBuf, String> {
    std::env::var("HOME").map(PathBuf::from).map_err(|_| "HOME isn't set".into())
}

fn launch_agent_path(label: &str) -> Result<PathBuf, String> {
    Ok(home()?.join("Library/LaunchAgents").join(format!("{label}.plist")))
}

fn agent_plist_path() -> Result<PathBuf, String> {
    launch_agent_path(AGENT_LABEL)
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

pub fn agent_plist(exe: &Path) -> String {
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>{AGENT_LABEL}</string>
    <key>ProgramArguments</key>
    <array>
        <string>{}</string>
        <string>--dns</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>ProcessType</key>
    <string>Background</string>
</dict>
</plist>
"#,
        xml_escape(&exe.display().to_string())
    )
}

fn uid() -> Result<String, String> {
    let out = Command::new("/usr/bin/id").arg("-u").output().map_err(|e| e.to_string())?;
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn launchctl(args: &[&str]) -> Result<String, String> {
    let out = Command::new("/bin/launchctl").args(args).output().map_err(|e| e.to_string())?;
    let text = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    if out.status.success() { Ok(text) } else { Err(text.trim().to_string()) }
}

/// Installs (or points at this build of Bauxite) the LaunchAgent that runs the
/// DNS server, and makes sure it's loaded. `Ok(true)` when anything changed.
pub fn ensure_agent() -> Result<bool, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let plist = agent_plist_path()?;
    let want = agent_plist(&exe);
    let domain = format!("gui/{}", uid()?);
    let service = format!("{domain}/{AGENT_LABEL}");
    let loaded = || launchctl(&["print", &service]).is_ok();
    let changed = fs::read_to_string(&plist).ok().as_deref() != Some(want.as_str());
    // A dev build would point the agent at target/, and the installed app back
    // again on its next start: leave a working agent alone.
    if changed && cfg!(debug_assertions) && loaded() && dns::ask("bauxite.test").is_ok() {
        return Ok(false);
    }
    if changed {
        fs::create_dir_all(plist.parent().unwrap()).map_err(|e| e.to_string())?;
        fs::write(&plist, &want).map_err(|e| e.to_string())?;
        if loaded() {
            let _ = launchctl(&["bootout", &service]);
            // bootout returns before the service is gone, and bootstrapping it
            // meanwhile fails ("Input/output error"), leaving no DNS at all.
            for _ in 0..50 {
                if !loaded() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
        }
    } else if loaded() {
        return Ok(false);
    }
    let plist_s = plist.display().to_string();
    let mut last = String::new();
    for attempt in 0..5 {
        if attempt > 0 {
            std::thread::sleep(Duration::from_millis(500));
        }
        match launchctl(&["bootstrap", &domain, &plist_s]) {
            Ok(_) => return Ok(true),
            // Loaded after all (another Bauxite got there first).
            Err(_) if loaded() => return Ok(true),
            Err(e) => last = e,
        }
    }
    Err(format!("Couldn't start the DNS server: {last}"))
}

/// orb-dev's watcher is installed or loaded.
fn legacy_watcher() -> bool {
    let plist = launch_agent_path(LEGACY_WATCHER).is_ok_and(|p| p.exists());
    plist || uid().is_ok_and(|u| launchctl(&["print", &format!("gui/{u}/{LEGACY_WATCHER}")]).is_ok())
}

/// Stops and removes orb-dev's watcher, so only Bauxite's reacts to the
/// projects folder. `Ok(true)` when anything was stopped or removed.
pub fn retire_legacy_watcher() -> Result<bool, String> {
    let service = format!("gui/{}/{LEGACY_WATCHER}", uid()?);
    let loaded = launchctl(&["print", &service]).is_ok();
    if loaded {
        launchctl(&["bootout", &service]).map_err(|e| format!("Couldn't stop orb-dev's watcher: {e}"))?;
    }
    let plist = launch_agent_path(LEGACY_WATCHER)?;
    let had_plist = plist.exists();
    if had_plist {
        fs::remove_file(&plist).map_err(|e| format!("Couldn't remove {}: {e}", plist.display()))?;
    }
    Ok(loaded || had_plist)
}

/// Writes `/etc/resolver/test` with the admin password dialog of macOS.
pub fn install_resolver(tmp_dir: &Path) -> Result<(), String> {
    fs::create_dir_all(tmp_dir).map_err(|e| e.to_string())?;
    let tmp = tmp_dir.join("resolver-test");
    fs::write(&tmp, resolver_text()).map_err(|e| e.to_string())?;
    let out = Command::new("/usr/bin/osascript")
        .args([
            "-e", "on run argv",
            "-e", "do shell script \"/bin/mkdir -p /etc/resolver && /usr/bin/install -m 644 \" & quoted form of (item 1 of argv) & \" /etc/resolver/test && /usr/bin/dscacheutil -flushcache; /usr/bin/killall -HUP mDNSResponder 2>/dev/null; true\" with administrator privileges with prompt \"Bauxite wants to send .test addresses to its own DNS server.\"",
            "-e", "end run",
        ])
        .arg(&tmp)
        .output()
        .map_err(|e| e.to_string())?;
    let _ = fs::remove_file(&tmp);
    if out.status.success() {
        return Ok(());
    }
    let err = String::from_utf8_lossy(&out.stderr);
    Err(if err.contains("-128") { "The password dialog was cancelled".into() } else { format!("Couldn't write {RESOLVER}: {}", err.trim()) })
}

pub fn resolver_ok() -> bool {
    fs::read_to_string(RESOLVER).is_ok_and(|t| t == resolver_text())
}

/// What macOS itself resolves `name` to (through `/etc/resolver`), like a browser would.
fn system_lookup(name: &str) -> Option<String> {
    let out = Command::new("/usr/bin/dscacheutil").args(["-q", "host", "-a", "name", name]).output().ok()?;
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .find_map(|l| l.strip_prefix("ip_address:").map(|ip| ip.trim().to_string()))
}

fn port_open(port: u16) -> bool {
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    TcpStream::connect_timeout(&addr, Duration::from_millis(700)).is_ok()
}

// ---- nginx in the machine ----

/// The catch-all site. `__ROOT__` and `__PHP_SOCK__` are filled in the machine;
/// `#RUST{…#}RUST` lines stay only when the Rust apps daemon's port map is installed
/// (`rustapps.rs`), `#PHP{…#}PHP` lines only when it isn't.
const SITE_TEMPLATE: &str = r#"# Managed by Bauxite: every folder in __ROOT__ is https://<folder>.test.
# Bauxite rewrites this file; give a site its own file in sites-enabled to customise it
# (a server block with an exact server_name wins over this one).

# A folder with underscores is served under hyphens: event-demo.test -> event_demo.
map $bx_site $bx_site_underscored {
    ~^([^-]+)-([^-]+)$                                         $1_$2;
    ~^([^-]+)-([^-]+)-([^-]+)$                                 $1_$2_$3;
    ~^([^-]+)-([^-]+)-([^-]+)-([^-]+)$                         $1_$2_$3_$4;
    ~^([^-]+)-([^-]+)-([^-]+)-([^-]+)-([^-]+)$                 $1_$2_$3_$4_$5;
    ~^([^-]+)-([^-]+)-([^-]+)-([^-]+)-([^-]+)-([^-]+)$         $1_$2_$3_$4_$5_$6;
    ~^([^-]+)-([^-]+)-([^-]+)-([^-]+)-([^-]+)-([^-]+)-([^-]+)$ $1_$2_$3_$4_$5_$6_$7;
    default                                                    $bx_site;
}

map $http_upgrade $bx_connection_upgrade {
    default upgrade;
    ''      close;
}
#RUST{
log_format bx_rust '$msec $site_dir';
#}RUST

server {
    listen 80;
    server_name ~^(?:[^.]+\.)*(?<bx_site>[^.]+)\.test$;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    server_name ~^(?:[^.]+\.)*(?<bx_site>[^.]+)\.test$;

    ssl_certificate     /etc/nginx/bauxite/sites.crt;
    ssl_certificate_key /etc/nginx/bauxite/sites.key;

    client_max_body_size 100M;
    charset utf-8;
    access_log /var/log/nginx/access.log;
    access_log /var/log/nginx/bauxite.log bauxite;

    set $site_dir "__ROOT__/$bx_site";
    if (!-d $site_dir) {
        set $site_dir "__ROOT__/$bx_site_underscored";
    }
    set $site_root $site_dir/public;
    if (!-d $site_root) {
        set $site_root $site_dir;
    }
    root $site_root;
    index index.php index.html index.htm;

    # nginx only looks for a folder's index when try_files ends in a literal "/".
    # Rust apps get a path that never exists, so "/" reaches the app.
    set $try_dir "";
#RUST{
    # php | probe (Cargo.toml, not classified yet) | app (Rust app with a port)
    set $rust_mode php;
    set $rust_upstream 127.0.0.1:2399;
    if (-f $site_dir/Cargo.toml) {
        set $rust_mode probe;
    }
    if ($bx_rust_port ~ ^[0-9]+$) {
        set $rust_mode app;
        set $rust_upstream 127.0.0.1:$bx_rust_port;
    }
    if ($bx_rust_port = no) {
        set $rust_mode php;
    }
    set $rust_log "";
    if ($rust_mode != php) {
        set $rust_log 1;
        set $try_dir /.bauxite-none;
    }
    access_log /var/log/nginx/bauxite-rust.log bx_rust if=$rust_log;
#}RUST

    location / {
        try_files $uri $uri$try_dir/ @dynamic;
    }

#PHP{
    location @dynamic {
        rewrite ^ /index.php last;
    }
#}PHP
#RUST{
    location @dynamic {
        if ($rust_mode = php) {
            rewrite ^ /index.php last;
        }
        proxy_pass http://$rust_upstream;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $bx_connection_upgrade;
        proxy_set_header X-Bauxite-Site-Dir $site_dir;
        proxy_set_header X-Bauxite-Mode $rust_mode;
        proxy_set_header X-Bauxite-Uri $request_uri;
        proxy_read_timeout 300s;
        proxy_buffering off;
        proxy_intercept_errors on;
        error_page 502 504 = @rust_start;
    }

    location @rust_start {
        proxy_pass http://127.0.0.1:2399;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Bauxite-Site-Dir $site_dir;
        proxy_set_header X-Bauxite-Mode down;
        proxy_set_header X-Bauxite-Uri $request_uri;
        proxy_read_timeout 60s;
    }
#}RUST

    location ~ \.php$ {
        include snippets/fastcgi-php.conf;
        fastcgi_pass unix:__PHP_SOCK__;
        fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;
        fastcgi_buffers 16 16k;
        fastcgi_buffer_size 32k;
        fastcgi_read_timeout 300s;
        include fastcgi_params;
    }

    location ~ /\.(?!well-known) {
        deny all;
    }
}
"#;

/// Installs the certificate, the CA (for the machine's own trust store) and the
/// catch-all site, then checks and reloads nginx. Puts the previous files back
/// when `nginx -t` fails. Prints OK (nothing changed) or APPLIED.
/// Args: template, projects folder in the machine, TLS folder in the machine,
/// SHA-256 of sites.crt, the visit-log conf.
const APPLY_SCRIPT: &str = r##"TPL="$1"; ROOT="$2"; SRC="$3"; CRT_SHA="$4"; LOGCONF_TEXT="$5"
sudo -n true 2>/dev/null || { echo NO_SUDO; exit 0; }
command -v nginx >/dev/null 2>&1 || { echo NO_NGINX; exit 0; }
DIR=/etc/nginx/bauxite
SITE=/etc/nginx/sites-available/bauxite
LINK=/etc/nginx/sites-enabled/bauxite
OLD_LINK=/etc/nginx/sites-enabled/wildcard.test
LOGCONF=/etc/nginx/conf.d/bauxite-log.conf
BAK=/tmp/bauxite-apply.bak

# The Mac folder is a shared mount that can lag a moment behind a new file.
for _ in $(seq 1 40); do
    [ "$(sha256sum "$SRC/sites.crt" 2>/dev/null | cut -c1-64)" = "$CRT_SHA" ] && break
    sleep 0.25
done
[ "$(sha256sum "$SRC/sites.crt" 2>/dev/null | cut -c1-64)" = "$CRT_SHA" ] || { echo "NO_MOUNT $SRC"; exit 0; }

# The machine's default PHP serves the sites.
ver="$(php -r 'echo PHP_MAJOR_VERSION.".".PHP_MINOR_VERSION;' 2>/dev/null)"
sock="/run/php/php$ver-fpm.sock"
if [ -z "$ver" ] || [ ! -e "/usr/sbin/php-fpm$ver" ]; then
    f="$(ls /usr/sbin/php-fpm[0-9]* 2>/dev/null | sort -V | tail -n1)"
    sock="/run/php/php${f#/usr/sbin/php-fpm}-fpm.sock"
    [ -n "$f" ] || sock=/run/php/php-fpm.sock
fi

want="$(printf '%s' "$TPL" | sed -e "s#__ROOT__#$ROOT#g" -e "s#__PHP_SOCK__#$sock#g")"
if [ -f /etc/nginx/conf.d/bauxite-rust.conf ]; then
    want="$(printf '%s\n' "$want" | sed -e '/^#PHP{/,/^#}PHP/d' -e '/^#RUST{/d' -e '/^#}RUST/d')"
else
    want="$(printf '%s\n' "$want" | sed -e '/^#RUST{/,/^#}RUST/d' -e '/^#PHP{/d' -e '/^#}PHP/d')"
fi

changed=0
rm -rf "$BAK"; mkdir -p "$BAK"; : > "$BAK/list"; nsaved=0
# Copies a file (or symlink) aside, listed by path, so a failed nginx -t can put it back.
save() {
    [ -e "$1" ] || [ -L "$1" ] || return 0
    nsaved=$((nsaved + 1)); sudo cp -P "$1" "$BAK/$nsaved"; printf '%s\n' "$1" >> "$BAK/list"
}
restore() {
    n=0; while IFS= read -r p; do n=$((n + 1)); sudo cp -P "$BAK/$n" "$p"; done < "$BAK/list"
}

sudo mkdir -p "$DIR"
if ! sudo cmp -s "$SRC/sites.crt" "$DIR/sites.crt" || ! sudo cmp -s "$SRC/sites.key" "$DIR/sites.key"; then
    save "$DIR/sites.crt"; save "$DIR/sites.key"
    sudo install -m 644 "$SRC/sites.crt" "$DIR/sites.crt"
    # The default user's group can read the key, so Vite can serve https with it.
    sudo install -m 640 -g "$(id -g)" "$SRC/sites.key" "$DIR/sites.key"
    changed=1
fi
if ! cmp -s "$SRC/ca.crt" /usr/local/share/ca-certificates/bauxite-ca.crt 2>/dev/null; then
    sudo install -m 644 "$SRC/ca.crt" /usr/local/share/ca-certificates/bauxite-ca.crt
    sudo install -m 644 "$SRC/ca.crt" "$DIR/ca.crt"
    sudo update-ca-certificates >/dev/null 2>&1 || true
fi
if [ ! -f "$LOGCONF" ]; then
    printf '%s\n' "$LOGCONF_TEXT" | sudo tee "$LOGCONF" >/dev/null
    changed=1
fi
if [ "$(cat "$SITE" 2>/dev/null)" != "$want" ]; then
    save "$SITE"
    printf '%s\n' "$want" | sudo tee "$SITE" >/dev/null
    changed=1
fi
if [ "$(readlink "$LINK" 2>/dev/null)" != "$SITE" ]; then
    sudo ln -sfn "$SITE" "$LINK"
    changed=1
fi
# orb-dev's Rust map; Bauxite's daemon writes its own (bauxite-rust.conf).
if [ -f /etc/nginx/conf.d/orb-dev-rust.conf ]; then
    save /etc/nginx/conf.d/orb-dev-rust.conf
    sudo rm -f /etc/nginx/conf.d/orb-dev-rust.conf
    changed=1
fi
# Sites with their own nginx file use Bauxite's certificate too (it lists their names),
# not certificate files from elsewhere. The first original of each file is kept in $DIR/originals.
for f in /etc/nginx/sites-enabled/*; do
    [ "$(basename "$f")" = bauxite ] && continue
    real="$(readlink -f "$f")"; [ -f "$real" ] || continue
    grep -Eq '^[[:space:]]*ssl_certificate(_key)?[[:space:]]' "$real" || continue
    grep -E '^[[:space:]]*ssl_certificate(_key)?[[:space:]]' "$real" | grep -Eqv "$DIR/sites\.(crt|key);" || continue
    sudo mkdir -p "$DIR/originals"
    [ -e "$DIR/originals/$(basename "$real")" ] || sudo cp "$real" "$DIR/originals/$(basename "$real")"
    save "$real"
    sudo sed -i -E -e "s#^([[:space:]]*ssl_certificate[[:space:]]+)[^;]*;#\1$DIR/sites.crt;#" \
        -e "s#^([[:space:]]*ssl_certificate_key[[:space:]]+)[^;]*;#\1$DIR/sites.key;#" "$real"
    changed=1
done
# orb-dev's catch-all answers the same names; Bauxite's replaces it (the file stays).
if [ -L "$OLD_LINK" ]; then
    save "$OLD_LINK"
    sudo rm -f "$OLD_LINK"
    changed=1
fi

[ $changed = 0 ] && systemctl is-active --quiet nginx && { echo OK; exit 0; }
if out="$(sudo nginx -t 2>&1)"; then
    if systemctl is-active --quiet nginx; then sudo systemctl reload nginx; else sudo systemctl start nginx; fi \
        && echo APPLIED || echo RELOAD_FAILED
else
    restore
    grep -qx "$LINK" "$BAK/list" || sudo rm -f "$LINK"
    echo TEST_FAILED
    echo "$out" | tail -n 4
fi"##;

/// What the machine reports about the sites, for the checks.
const MACHINE_CHECK_SCRIPT: &str = r#"CRT_SHA="$1"
command -v nginx >/dev/null 2>&1 && echo "nginx|yes"
systemctl is-active --quiet nginx && echo "nginx_active|yes"
[ -L /etc/nginx/sites-enabled/bauxite ] && echo "site|yes"
[ "$(sha256sum /etc/nginx/bauxite/sites.crt 2>/dev/null | cut -c1-64)" = "$CRT_SHA" ] && echo "cert|yes"
[ -L /etc/nginx/sites-enabled/wildcard.test ] && echo "old_site|yes"
n=0
for f in /etc/nginx/sites-enabled/*; do
    [ "$(basename "$f")" = bauxite ] && continue
    grep -E '^[[:space:]]*ssl_certificate[[:space:]]' "$f" 2>/dev/null | grep -qv '/etc/nginx/bauxite/sites.crt;' && n=$((n + 1))
done
echo "foreign|$n"
true"#;

/// The `.test` names of sites that have their own nginx file, one per line.
const CUSTOM_NAMES_SCRIPT: &str = r#"for f in /etc/nginx/sites-enabled/*; do
    [ "$(basename "$f")" = bauxite ] && continue
    sed -n 's/^[[:space:]]*server_name[[:space:]]\{1,\}\([^;]*\);.*/\1/p' "$f" 2>/dev/null
done | tr ' \t' '\n\n' | grep -E '\.test$' | sort -u
true"#;

/// Server names → hosts for the certificate: `.x.test` and `*.x.test` become
/// `x.test` (the certificate adds `*.x.test` for every host); regexes are skipped.
pub fn custom_hosts(server_names: &str) -> Vec<String> {
    let mut h: Vec<String> = server_names
        .split_whitespace()
        .filter(|n| !n.starts_with('~') && n.ends_with(".test"))
        .map(|n| n.trim_start_matches("*.").trim_start_matches('.').to_ascii_lowercase())
        .filter(|n| n.len() > ".test".len() && n.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.'))
        .collect();
    h.sort();
    h.dedup();
    h
}

pub fn machine_tls_dir(paths: &tls::Paths) -> String {
    orb::machine_path(&paths.dir.display().to_string())
}

/// Makes sure the certificate covers `hosts` and the machine serves it.
/// Returns whether nginx changed.
pub fn apply(machine: &str, projects_dir: &Path, paths: &tls::Paths, hosts: &[String]) -> Result<bool, String> {
    // Folders plus the sites with their own nginx file: one certificate covers both.
    let mut all = hosts.to_vec();
    all.extend(custom_hosts(&orb::run_script(machine, CUSTOM_NAMES_SCRIPT, &[])?));
    all.sort();
    all.dedup();
    tls::ensure_site_cert(paths, &all)?;
    let sha = tls::sha256_file(&paths.site_crt())?;
    let root = orb::machine_path(&projects_dir.display().to_string());
    if root.contains(['#', '"', '&', '\\', '\n']) {
        return Err(format!("The projects folder path can't contain #, &, \\ or \": {}", projects_dir.display()));
    }
    // Before the site: its Rust blocks are kept only when the daemon's map exists.
    // Not fatal: without it, Rust folders are served like PHP ones.
    if let Err(e) = rustapps::ensure(machine, &root) {
        eprintln!("Laravel-for-Rust apps: {e}");
    }
    let out = orb::run_script(
        machine,
        APPLY_SCRIPT,
        &[SITE_TEMPLATE, &root, &machine_tls_dir(paths), &sha, nginx::LOG_CONF],
    )?;
    let mut lines = out.lines().map(str::trim).filter(|l| !l.is_empty());
    match lines.next() {
        Some("OK") => Ok(false),
        Some("APPLIED") => Ok(true),
        Some("NO_SUDO") => Err("Bauxite needs passwordless sudo in the machine".into()),
        Some("NO_NGINX") => Err("nginx isn't installed in the machine yet (Manage → nginx)".into()),
        Some("RELOAD_FAILED") => Err("The site is installed, but nginx didn't reload".into()),
        Some(l) if l.starts_with("NO_MOUNT") => Err(format!("The machine can't read {}", machine_tls_dir(paths))),
        Some("TEST_FAILED") => Err(format!("nginx rejected the config, so the old one was kept: {}", lines.collect::<Vec<_>>().join(" "))),
        _ => Err(format!("Unexpected answer while setting up the sites: {}", out.trim())),
    }
}

// ---- checks ----

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Check {
    pub id: &'static str,
    pub label: &'static str,
    pub ok: bool,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// The user turned `.test` sites on (setup ran once).
    pub enabled: bool,
    pub checks: Vec<Check>,
    pub hosts: Vec<String>,
    /// An old orb-dev dnsmasq is still running (harmless, can be stopped).
    pub legacy_dnsmasq: bool,
    /// orb-dev's `test.www.certs` watcher is still installed (Bauxite removes it).
    pub legacy_watcher: bool,
    /// Last error of the watcher, if any.
    pub error: Option<String>,
}

fn check(id: &'static str, label: &'static str, ok: bool, detail: Option<String>) -> Check {
    Check { id, label, ok, detail }
}

fn legacy_dnsmasq() -> bool {
    Command::new("/usr/bin/pgrep").args(["-x", "dnsmasq"]).output().is_ok_and(|o| o.status.success())
}

pub fn checks(machine: Option<&str>, paths: &tls::Paths) -> Vec<Check> {
    let mut out = vec![];
    let ca = paths.ca_crt().exists();
    out.push(check("ca", "Bauxite certificate authority", ca, (!ca).then(|| "Not created yet".into())));
    let trusted = ca && tls::is_trusted(paths);
    out.push(check("trust", "Trusted by macOS", trusted, (!trusted).then(|| "Browsers will warn about the certificate".into())));
    let dns = dns::ask(PROBE_HOST);
    out.push(check(
        "dns",
        "DNS server",
        dns.as_ref().is_ok_and(|ip| *ip == Ipv4Addr::LOCALHOST),
        dns.err(),
    ));
    let resolver = resolver_ok();
    out.push(check("resolver", "macOS sends .test to it", resolver, (!resolver).then(|| format!("{RESOLVER} is missing or different"))));
    let sys = system_lookup(PROBE_HOST);
    let sys_ok = sys.as_deref() == Some("127.0.0.1");
    out.push(check(
        "lookup",
        "*.test resolves to this Mac",
        sys_ok,
        (!sys_ok).then(|| sys.map_or("Doesn't resolve".into(), |ip| format!("Resolves to {ip}"))),
    ));
    match machine {
        None => out.push(check("machine", "Machine serves the sites", false, Some("No machine chosen".into()))),
        Some(m) => {
            let sha = tls::sha256_file(&paths.site_crt()).unwrap_or_default();
            let facts = orb::run_script(m, MACHINE_CHECK_SCRIPT, &[&sha]).unwrap_or_default();
            let has = |k: &str| facts.lines().any(|l| l.trim() == format!("{k}|yes"));
            let (ok, detail) = if !has("nginx") {
                (false, Some("nginx isn't installed".into()))
            } else if !has("nginx_active") {
                (false, Some("nginx isn't running".into()))
            } else if !has("site") {
                (false, Some("The Bauxite site isn't installed".into()))
            } else if !has("cert") {
                (false, Some("The certificate in the machine is out of date".into()))
            } else if let Some(n) = facts.lines().find_map(|l| l.trim().strip_prefix("foreign|")).filter(|n| *n != "0") {
                (false, Some(format!("{n} sites with their own nginx file use other certificates")))
            } else {
                (true, None)
            };
            out.push(check("machine", "Machine serves the sites", ok, detail));
        }
    }
    let https = port_open(443);
    out.push(check("https", "Port 443 reaches the machine", https, (!https).then(|| "Nothing listens on 127.0.0.1:443".into())));
    out
}

// ---- setup and the watcher ----

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub step: &'static str,
    /// `running`, `done`, `skipped` or `failed`.
    pub state: &'static str,
    pub message: Option<String>,
}

#[derive(Default)]
pub struct Sites {
    /// What the watcher last applied: machine, projects folder, hosts.
    applied: Mutex<Option<(String, PathBuf, Vec<String>)>>,
    error: Mutex<Option<String>>,
    /// Setup and the watcher don't apply at the same time.
    busy: Mutex<()>,
}

impl Sites {
    /// Makes the watcher apply nginx again on its next round (about 3s), e.g. after
    /// the default PHP changed, since the site's FPM socket follows it.
    pub fn invalidate(&self) {
        *self.applied.lock().unwrap() = None;
    }

    pub fn error(&self) -> Option<String> {
        self.error.lock().unwrap().clone()
    }

    /// The full setup: CA and certificate, trust, DNS server, resolver, nginx.
    /// Each step is skipped when already done. Stops at the first failure.
    pub fn setup(&self, config_dir: &Path, emit: impl Fn(Progress)) -> Result<(), String> {
        let _guard = self.busy.lock().unwrap();
        let s = settings::load(config_dir);
        let machine = s.machine.clone().ok_or("Choose a machine first")?;
        let projects_dir = PathBuf::from(s.projects_dir.clone().ok_or("Choose a projects folder first")?);
        let paths = tls::Paths::new(config_dir);
        let hosts = hosts(&projects_dir);

        let step = |id: &'static str, f: &mut dyn FnMut() -> Result<bool, String>| -> Result<(), String> {
            emit(Progress { step: id, state: "running", message: None });
            match f() {
                Ok(did) => {
                    emit(Progress { step: id, state: if did { "done" } else { "skipped" }, message: None });
                    Ok(())
                }
                Err(e) => {
                    emit(Progress { step: id, state: "failed", message: Some(e.clone()) });
                    Err(e)
                }
            }
        };

        step("cert", &mut || {
            let new_ca = tls::ensure_ca(&paths)?;
            Ok(tls::ensure_site_cert(&paths, &hosts)? || new_ca)
        })?;
        step("trust", &mut || {
            if tls::is_trusted(&paths) {
                return Ok(false);
            }
            tls::trust(&paths)?;
            Ok(true)
        })?;
        step("dns", &mut || Ok(retire_legacy_watcher()? | ensure_agent()?))?;
        step("resolver", &mut || {
            if resolver_ok() {
                return Ok(false);
            }
            install_resolver(&config_dir.join("tmp"))?;
            Ok(true)
        })?;
        step("machine", &mut || apply(&machine, &projects_dir, &paths, &hosts))?;

        let mut s = settings::load(config_dir);
        s.sites_enabled = true;
        settings::save(config_dir, &s)?;
        *self.applied.lock().unwrap() = Some((machine, projects_dir, hosts));
        *self.error.lock().unwrap() = None;
        Ok(())
    }

    /// Keeps the certificate and nginx in step with the projects folder.
    pub fn run(self: &std::sync::Arc<Self>, app: AppHandle, config_dir: PathBuf) {
        let me = std::sync::Arc::clone(self);
        std::thread::spawn(move || {
            // Points the LaunchAgent at this build, so a moved or updated app keeps answering.
            if settings::load(&config_dir).sites_enabled {
                if let Err(e) = retire_legacy_watcher().and_then(|_| ensure_agent()) {
                    *me.error.lock().unwrap() = Some(e);
                }
            }
            let mut wait = Duration::from_secs(1);
            let mut dns_checked = std::time::Instant::now();
            loop {
                std::thread::sleep(wait);
                wait = Duration::from_secs(3);
                let s = settings::load(&config_dir);
                // Without the DNS server every .test lookup waits 5s for it, then
                // falls back to /etc/hosts (or fails): bring it back when it's gone.
                if s.sites_enabled && dns_checked.elapsed() >= Duration::from_secs(30) {
                    dns_checked = std::time::Instant::now();
                    if dns::ask("bauxite.test").is_err() {
                        match ensure_agent() {
                            Ok(_) if dns::ask("bauxite.test").is_ok() => {
                                eprintln!("sites: the DNS server was down; started it again");
                            }
                            Ok(_) => {}
                            Err(e) => *me.error.lock().unwrap() = Some(e),
                        }
                    }
                }
                let (true, Some(machine), Some(dir)) = (s.sites_enabled, s.machine, s.projects_dir) else { continue };
                let dir = PathBuf::from(dir);
                let hosts = hosts(&dir);
                let state = Some((machine.clone(), dir.clone(), hosts.clone()));
                if *me.applied.lock().unwrap() == state {
                    continue;
                }
                let Ok(_guard) = me.busy.try_lock() else { continue };
                let result = apply(&machine, &dir, &tls::Paths::new(&config_dir), &hosts);
                match &result {
                    Ok(_) => {
                        *me.applied.lock().unwrap() = state;
                        *me.error.lock().unwrap() = None;
                    }
                    Err(e) => {
                        *me.error.lock().unwrap() = Some(e.clone());
                        // The machine may be stopped; try again in a while.
                        wait = Duration::from_secs(30);
                    }
                }
                let _ = app.emit("sites-applied", result.err());
            }
        });
    }
}

pub fn status(sites: &Sites, config_dir: &Path) -> Status {
    let s = settings::load(config_dir);
    let paths = tls::Paths::new(config_dir);
    Status {
        enabled: s.sites_enabled,
        checks: checks(s.machine.as_deref(), &paths),
        hosts: s.projects_dir.map(|d| hosts(Path::new(&d))).unwrap_or_default(),
        legacy_dnsmasq: legacy_dnsmasq(),
        legacy_watcher: legacy_watcher(),
        error: sites.error(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plist_points_at_the_app() {
        let p = agent_plist(Path::new("/Applications/Bauxite & Co.app/Contents/MacOS/bauxite"));
        assert!(p.contains("<string>/Applications/Bauxite &amp; Co.app/Contents/MacOS/bauxite</string>"));
        assert!(p.contains("<string>--dns</string>"));
        assert!(p.contains(AGENT_LABEL));
    }

    #[test]
    fn legacy_watcher_plist_is_a_launch_agent() {
        let p = launch_agent_path(LEGACY_WATCHER).unwrap();
        assert!(p.ends_with("Library/LaunchAgents/test.www.certs.plist"));
    }

    #[test]
    fn custom_site_names() {
        let names = "asc.test\n.fpf.test\nvuex5.test\n*.vuex5.test\nlocalhost\n~^(.+)\\.test$\nDine.test\n.test\n";
        assert_eq!(custom_hosts(names), ["asc.test", "dine.test", "fpf.test", "vuex5.test"]);
    }

    #[test]
    fn resolver_uses_our_port() {
        assert!(resolver_text().contains(&format!("port {}", dns::PORT)));
        assert!(resolver_text().contains("nameserver 127.0.0.1"));
    }

    #[test]
    fn template_blocks_are_balanced() {
        let count = |s: &str| SITE_TEMPLATE.lines().filter(|l| l.starts_with(s)).count();
        assert_eq!(count("#RUST{"), count("#}RUST"));
        assert_eq!(count("#PHP{"), count("#}PHP"));
        assert!(SITE_TEMPLATE.contains("__ROOT__") && SITE_TEMPLATE.contains("__PHP_SOCK__"));
    }

    /// `cargo test sites::tests::live -- --ignored --nocapture`: installs the
    /// site in the `ubuntu` machine for ~/www and prints the checks.
    #[test]
    #[ignore]
    fn live_apply() {
        let home = std::env::var("HOME").unwrap();
        let config = PathBuf::from(format!("{home}/Library/Application Support/dev.bauxite.app"));
        let paths = tls::Paths::new(&config);
        let www = PathBuf::from(format!("{home}/www"));
        let h = hosts(&www);
        println!("{} hosts", h.len());
        println!("applied: {:?}", apply("ubuntu", &www, &paths, &h));
        println!("again:   {:?}", apply("ubuntu", &www, &paths, &h));
        for c in checks(Some("ubuntu"), &paths) {
            println!("{} {:<34} {:?}", if c.ok { "✓" } else { "✗" }, c.label, c.detail);
        }
    }
}
