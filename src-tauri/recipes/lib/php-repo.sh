if ! command -v curl >/dev/null || [ ! -e /etc/ssl/certs/ca-certificates.crt ]; then
  apt-get update
  apt-get install -y ca-certificates curl
fi
curl -fsSL https://packages.sury.org/debsuryorg-archive-keyring.deb -o /tmp/debsuryorg-archive-keyring.deb
dpkg -i /tmp/debsuryorg-archive-keyring.deb
rm -f /tmp/debsuryorg-archive-keyring.deb
# the frozen PPA and older sources for the same repository (two sources for it with different keys stop apt)
rm -f /etc/apt/sources.list.d/ondrej-ubuntu-php-*.list /etc/apt/sources.list.d/ondrej-ubuntu-php-*.sources \
  /etc/apt/sources.list.d/sury-php.list /etc/apt/sources.list.d/php.list /usr/share/keyrings/sury-php.gpg
. /etc/os-release
cat > /etc/apt/sources.list.d/php.sources <<SOURCES
Types: deb
URIs: https://packages.sury.org/php/
Suites: $VERSION_CODENAME
Components: main
Signed-By: /usr/share/keyrings/debsuryorg-archive-keyring.gpg
SOURCES
cat > /etc/apt/preferences.d/termy-php <<'PIN'
# written by Termy: PHP always comes from Ondřej Surý's repository, not the distribution's own
# packages (same names), also when those have a higher version number
Package: php* libapache2-mod-php*
Pin: origin packages.sury.org
Pin-Priority: 1001
PIN
apt-get update
