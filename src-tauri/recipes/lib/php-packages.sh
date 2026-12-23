fail() { echo "$*" >&2; exit 1; }
# installed PHP packages
php_pkgs() {
  { dpkg-query -W -f='${db:Status-Abbrev} ${Package}\n' 'php*' 'libapache2-mod-php*' 2>/dev/null || true; } \
    | awk '$1 == "ii" { print $2 }'
}
# the packages that are PHP itself: versioned ones (php8.3-fpm, libapache2-mod-php8.3) and php-common
VERSIONED='^(php[0-9]+[.][0-9]+-.+|libapache2-mod-php[0-9]+[.][0-9]+|php-common)$'
versioned_pkgs() { php_pkgs | grep -E "$VERSIONED" || true; }
# unversioned ones (php, php-cli, php-redis...): from Ondřej's repository they depend on his newest
# PHP version, so they must not be upgraded from it
unversioned_pkgs() { php_pkgs | grep -vE "$VERSIONED" || true; }
# installed PHP versions (8.3, 8.4...)
php_versions() { php_pkgs | sed -nE 's/^php([0-9]+[.][0-9]+)-.*/\1/p' | sort -uV; }
pkg_version() { dpkg-query -W -f='${Version}' "$1"; }
from_ondrej() { [[ $(pkg_version "$1" 2>/dev/null) == *sury* ]]; }
# apt would install the package from Ondřej's repository
ondrej_candidate() { [[ $(apt-cache policy "$1" 2>/dev/null | awk '/Candidate:/ { print $2 }') == *sury* ]]; }
# the full version a PHP version runs (8.3.28), from its CLI or else its php<v>-common package
php_patch() {
  "/usr/bin/php$1" -r 'echo PHP_VERSION;' 2>/dev/null \
    || pkg_version "php$1-common" 2>/dev/null | sed -E 's/^[0-9]+://; s/[-+~].*//'
}
php_source() { if from_ondrej "php$1-common"; then echo "Ondřej Surý"; else echo "distribution build"; fi; }
BEFORE=/var/tmp/termy-php-before

