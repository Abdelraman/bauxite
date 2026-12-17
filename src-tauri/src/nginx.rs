//! The nginx visit log auto-start reads: one line per request to a `.test`
//! site, `<msec> <document_root>`. Sites with their own nginx file inherit the
//! http-level log from conf.d; the catch-all site sets its own logs, so the
//! line is added to it too. (Neither is part of the installed config yet.)

use crate::orb;

pub const VISIT_LOG: &str = "/var/log/nginx/bauxite.log";

/// conf.d/bauxite-log.conf: the log format (and http-level log) the sites use.
pub const LOG_CONF: &str = "# Added by Bauxite: the site root of each request, for auto-start.
log_format bauxite '$msec $document_root';
access_log /var/log/nginx/bauxite.log bauxite;";

/// Writes conf.d/bauxite-log.conf (log format + http-level log), adds the log
/// line to the catch-all site after its own `access_log`, checks the config and
/// reloads nginx. Puts everything back when `nginx -t` fails. Safe to run
/// again: prints OK when nothing changes.
const ENSURE_SCRIPT: &str = r##"SITE=/etc/nginx/sites-available/bauxite
CONF=/etc/nginx/conf.d/bauxite-log.conf
LOG="$1"
sudo -n true 2>/dev/null || { echo NO_SUDO; exit 0; }
[ -d /etc/nginx/conf.d ] || { echo NO_NGINX; exit 0; }
want="# Added by Bauxite: the site root of each request, for auto-start.
log_format bauxite '\$msec \$document_root';
access_log $LOG bauxite;"
conf_changed=0; had_conf=0; patched=0
if [ "$(cat "$CONF" 2>/dev/null)" != "$want" ]; then
    [ -f "$CONF" ] && { had_conf=1; sudo cp "$CONF" /tmp/bauxite-log.conf.bak; }
    printf '%s\n' "$want" | sudo tee "$CONF" >/dev/null
    conf_changed=1
fi
if [ -f "$SITE" ] && ! grep -q "$LOG" "$SITE"; then
    sudo cp "$SITE" /tmp/bauxite-site.bak
    sudo sed -i "s#^\([[:space:]]*\)access_log /var/log/nginx/access.log;#&\n\1access_log $LOG bauxite;#" "$SITE"
    grep -q "$LOG" "$SITE" && patched=1
fi
[ $conf_changed = 0 ] && [ $patched = 0 ] && { echo OK; exit 0; }
if out="$(sudo nginx -t 2>&1)"; then
    sudo systemctl reload nginx && echo PATCHED || echo RELOAD_FAILED
else
    [ $patched = 1 ] && sudo cp /tmp/bauxite-site.bak "$SITE"
    if [ $conf_changed = 1 ]; then
        if [ $had_conf = 1 ]; then sudo cp /tmp/bauxite-log.conf.bak "$CONF"; else sudo rm -f "$CONF"; fi
    fi
    echo TEST_FAILED
    echo "$out" | tail -n 3
fi"##;

/// Makes sure nginx writes the visit log. `Ok(true)` when it was just added.
pub fn ensure_visit_log(machine: &str) -> Result<bool, String> {
    let out = orb::run_script(machine, ENSURE_SCRIPT, &[VISIT_LOG])?;
    let mut lines = out.lines().map(str::trim).filter(|l| !l.is_empty());
    match lines.next() {
        Some("OK") => Ok(false),
        Some("PATCHED") => Ok(true),
        Some("NO_NGINX") => Err("nginx isn't installed in this machine".into()),
        Some("NO_SUDO") => Err("Bauxite needs passwordless sudo in the machine to add the visit log".into()),
        Some("RELOAD_FAILED") => Err("Added the visit log, but nginx didn't reload".into()),
        Some("TEST_FAILED") => Err(format!(
            "nginx rejected the visit log, so it was left out: {}",
            lines.collect::<Vec<_>>().join(" ")
        )),
        _ => Err(format!("Unexpected answer while adding the visit log: {}", out.trim())),
    }
}

/// One visit log line: the request time (Unix seconds) and the site root in the machine.
pub fn parse_visit(line: &str) -> Option<(f64, &str)> {
    let (t, dir) = line.trim().split_once(' ')?;
    let dir = dir.trim();
    (!dir.is_empty()).then_some(())?;
    Some((t.parse().ok()?, dir))
}

/// A folder in the machine (`/mnt/mac/Users/…`) → its path on the Mac.
pub fn mac_path(machine_dir: &str) -> &str {
    machine_dir.strip_prefix("/mnt/mac").filter(|p| p.starts_with('/')).unwrap_or(machine_dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn visits() {
        assert_eq!(
            parse_visit("1766012345.123 /mnt/mac/Users/a/www/dine\n"),
            Some((1766012345.123, "/mnt/mac/Users/a/www/dine"))
        );
        assert_eq!(parse_visit("garbage"), None);
        assert_eq!(parse_visit("12 "), None);
        assert_eq!(parse_visit("x /a"), None);
        assert_eq!(mac_path("/mnt/mac/Users/a/www/dine"), "/Users/a/www/dine");
        assert_eq!(mac_path("/Users/a/www/dine"), "/Users/a/www/dine");
    }

    /// `cargo test nginx::tests::live -- --ignored --nocapture` against the ubuntu machine.
    #[test]
    #[ignore]
    fn live_visit_log() {
        let first = ensure_visit_log("ubuntu").unwrap();
        println!("added now: {first}");
        assert!(!ensure_visit_log("ubuntu").unwrap(), "a second run must change nothing");
    }
}
