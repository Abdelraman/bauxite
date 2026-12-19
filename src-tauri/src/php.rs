//! PHP-FPM tuning for many projects at once. Every `.test` site of a PHP
//! version shares that version's one OPcache, and Ubuntu's defaults (128M,
//! 10000 files, 8M strings) fill up after two or three Laravel apps. A full
//! cache stops caching new files, so they compile again on every request,
//! read from the Mac over virtiofs: the first page of each project gets slow.
//! `file_cache` also keeps compiled files across FPM and machine restarts.
//!
//! `install.sh` writes the same file when it installs a PHP version; this
//! brings versions installed before that (or by hand) up to date.
//!
//! Memory: pools run workers on demand, and versions no site uses are stopped,
//! so an installed version you don't use costs nothing.

use crate::orb;

pub const INI_PATH: &str = "conf.d/99-bauxite.ini";

/// `/etc/php/<v>/fpm/conf.d/99-bauxite.ini`. Keep in sync with install.sh
/// (a test checks it).
pub const TUNING_INI: &str = "; Added by Bauxite: all projects share this OPcache, so it needs room for
; many Laravel apps; file_cache keeps compiled files across restarts.
opcache.memory_consumption=512
opcache.interned_strings_buffer=64
opcache.max_accelerated_files=100000
opcache.file_cache=/var/cache/php-opcache
realpath_cache_size=16M
realpath_cache_ttl=600";

/// The `sed` expressions that turn a pool's process manager to on demand:
/// workers start on the first request and stop after 10s idle, so a version
/// costs only its master process while nobody uses it. Keep in sync with
/// install.sh (a test checks it).
pub const POOL_SED: [&str; 2] = [
    "s/^pm = .*/pm = ondemand/",
    "s/^;?pm.process_idle_timeout = .*/pm.process_idle_timeout = 10s/",
];

/// Brings every installed FPM version up to date and stops the ones no site
/// uses. Args: the ini, the two pool sed expressions, then `INI_PATH`.
///
/// - Writes the ini into versions that lack it (or have an older one).
/// - Switches pools still on `dynamic`/`static` to `ondemand`.
/// - Restarts the versions it changed that are running.
/// - Stops and disables versions that neither an enabled nginx site points at
///   nor are the default `php` (Bauxite's own site always runs the default, so
///   its file is left out: it may still name the previous default until nginx
///   is applied again). Making a version the default starts it again.
///
/// Last line: `OK tuned=<v,v> stopped=<v,v>` (empty lists when nothing changed).
const ENSURE_SCRIPT: &str = r#"want="$1"; sed1="$2"; sed2="$3"; ini="$4"
sudo -n true 2>/dev/null || { echo NO_SUDO; exit 0; }
tuned=""
for d in /etc/php/*/fpm; do
    [ -d "$d" ] || continue
    v="${d#/etc/php/}"; v="${v%%/*}"
    changed=0
    f="$d/$ini"
    if [ -d "${f%/*}" ] && [ "$(cat "$f" 2>/dev/null)" != "$want" ]; then
        printf '%s\n' "$want" | sudo tee "$f" >/dev/null
        changed=1
    fi
    pool="$d/pool.d/www.conf"
    if [ -f "$pool" ] && ! grep -qE '^pm = ondemand' "$pool"; then
        sudo sed -i -E -e "$sed1" -e "$sed2" "$pool"
        changed=1
    fi
    [ "$changed" = 1 ] && tuned="$tuned $v"
done
[ -d /var/cache/php-opcache ] || sudo install -d -o www-data -g www-data -m 755 /var/cache/php-opcache
for v in $tuned; do
    systemctl is-active --quiet "php$v-fpm" && sudo systemctl restart "php$v-fpm"
done

default="$(php -r 'echo PHP_MAJOR_VERSION.".".PHP_MINOR_VERSION;' 2>/dev/null || true)"
used=" $default "
for s in /etc/nginx/sites-enabled/* /etc/nginx/conf.d/*.conf; do
    [ -e "$s" ] || continue
    [ "$(readlink -f "$s")" = /etc/nginx/sites-available/bauxite ] && continue
    for v in $(grep -hoE 'php[0-9]+\.[0-9]+-fpm\.sock' "$s" 2>/dev/null | sed -E 's/^php([0-9.]+)-fpm\.sock$/\1/'); do
        used="$used$v "
    done
done
stopped=""
if [ -n "$default" ]; then
    for fpm in /usr/sbin/php-fpm[0-9]*; do
        [ -x "$fpm" ] || continue
        v="${fpm#/usr/sbin/php-fpm}"
        case "$used" in *" $v "*) continue ;; esac
        if systemctl is-active --quiet "php$v-fpm" || systemctl is-enabled --quiet "php$v-fpm" 2>/dev/null; then
            sudo systemctl disable --now "php$v-fpm" >/dev/null 2>&1 && stopped="$stopped $v"
        fi
    done
fi
csv() ( set -- $1; IFS=,; printf '%s' "$*" )
echo "OK tuned=$(csv "$tuned") stopped=$(csv "$stopped")""#;

#[derive(Debug, Default, PartialEq)]
pub struct Ensured {
    /// Versions whose ini or pool changed (restarted when running).
    pub tuned: Vec<String>,
    /// Versions no site uses that were stopped and disabled.
    pub stopped: Vec<String>,
}

fn parse(out: &str) -> Result<Ensured, String> {
    let last = out.lines().map(str::trim).rfind(|l| !l.is_empty()).unwrap_or("");
    if last == "NO_SUDO" {
        return Err("Bauxite needs passwordless sudo in the machine to tune PHP".into());
    }
    let rest = last.strip_prefix("OK ").ok_or_else(|| format!("Unexpected answer while tuning PHP: {}", out.trim()))?;
    let list = |key: &str| -> Vec<String> {
        rest.split_whitespace()
            .find_map(|w| w.strip_prefix(key))
            .map(|v| v.split(',').filter(|s| !s.is_empty()).map(String::from).collect())
            .unwrap_or_default()
    };
    Ok(Ensured { tuned: list("tuned="), stopped: list("stopped=") })
}

/// Makes sure every PHP version in the machine has the tuning and that only
/// the versions in use run. Returns what it changed (empty on a second run).
pub fn ensure_tuning(machine: &str) -> Result<Ensured, String> {
    parse(&orb::run_script(machine, ENSURE_SCRIPT, &[TUNING_INI, POOL_SED[0], POOL_SED[1], INI_PATH])?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn install_script_writes_the_same_ini() {
        let script = crate::catalog::INSTALL_SCRIPT;
        assert!(script.contains(INI_PATH));
        for line in TUNING_INI.lines() {
            assert!(script.contains(line), "install.sh is missing: {line}");
        }
        for e in POOL_SED {
            assert!(script.contains(&format!("-e '{e}'")), "install.sh is missing: {e}");
        }
    }

    #[test]
    fn parses_the_answer() {
        assert_eq!(parse("OK tuned= stopped=").unwrap(), Ensured::default());
        let e = parse("noise\nOK tuned=8.3,8.5 stopped=8.5\n").unwrap();
        assert_eq!(e.tuned, ["8.3", "8.5"]);
        assert_eq!(e.stopped, ["8.5"]);
        assert!(parse("NO_SUDO").is_err());
        assert!(parse("OK").is_err());
    }

    /// `cargo test php::tests::live -- --ignored --nocapture` against the ubuntu machine.
    #[test]
    #[ignore]
    fn live_tuning() {
        println!("changed: {:?}", ensure_tuning("ubuntu").unwrap());
        assert_eq!(ensure_tuning("ubuntu").unwrap(), Ensured::default(), "a second run must change nothing");
    }
}
