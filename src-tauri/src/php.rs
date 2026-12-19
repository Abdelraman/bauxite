//! PHP-FPM tuning for many projects at once. Every `.test` site of a PHP
//! version shares that version's one OPcache, and Ubuntu's defaults (128M,
//! 10000 files, 8M strings) fill up after two or three Laravel apps. A full
//! cache stops caching new files, so they compile again on every request,
//! read from the Mac over virtiofs: the first page of each project gets slow.
//! `file_cache` also keeps compiled files across FPM and machine restarts.
//!
//! `install.sh` writes the same file when it installs a PHP version; this
//! brings versions installed before that (or by hand) up to date.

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

/// Writes the ini into every installed FPM version that lacks it (or has an
/// older one) and restarts those versions. Prints `OK` plus the versions it
/// changed, so a second run prints a bare `OK`.
const ENSURE_SCRIPT: &str = r#"want="$1"
sudo -n true 2>/dev/null || { echo NO_SUDO; exit 0; }
changed=""
for d in /etc/php/*/fpm/conf.d; do
    [ -d "$d" ] || continue
    v="${d#/etc/php/}"; v="${v%%/*}"
    f="$d/99-bauxite.ini"
    [ "$(cat "$f" 2>/dev/null)" = "$want" ] && continue
    printf '%s\n' "$want" | sudo tee "$f" >/dev/null
    changed="$changed $v"
done
[ -d /var/cache/php-opcache ] || sudo install -d -o www-data -g www-data -m 755 /var/cache/php-opcache
for v in $changed; do
    systemctl is-active --quiet "php$v-fpm" && sudo systemctl restart "php$v-fpm"
done
echo "OK$changed""#;

/// Makes sure every PHP version in the machine has the tuning. Returns the
/// versions it changed (empty when all were already tuned).
pub fn ensure_tuning(machine: &str) -> Result<Vec<String>, String> {
    let out = orb::run_script(machine, ENSURE_SCRIPT, &[TUNING_INI])?;
    let last = out.lines().map(str::trim).filter(|l| !l.is_empty()).last().unwrap_or("");
    if last == "NO_SUDO" {
        return Err("Bauxite needs passwordless sudo in the machine to tune PHP".into());
    }
    match last.strip_prefix("OK") {
        Some(rest) => Ok(rest.split_whitespace().map(String::from).collect()),
        None => Err(format!("Unexpected answer while tuning PHP: {}", out.trim())),
    }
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
    }

    /// `cargo test php::tests::live -- --ignored --nocapture` against the ubuntu machine.
    #[test]
    #[ignore]
    fn live_tuning() {
        println!("changed: {:?}", ensure_tuning("ubuntu").unwrap());
        assert!(ensure_tuning("ubuntu").unwrap().is_empty(), "a second run must change nothing");
    }
}
