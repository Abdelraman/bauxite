# Installs one catalog item: bash -c "$script" bauxite <item> [version] [password].
# Runs as the machine's default user (OrbStack gives it passwordless sudo).
# Defaults follow the reference dev machine: PHP with the Laravel extension set,
# php.ini limits raised for FPM, MariaDB with a root password, Redis, NodeSource Node.
set -euo pipefail
ITEM="$1"; VER="${2:-}"; PW="${3:-}"
export DEBIAN_FRONTEND=noninteractive
APT="sudo -E apt-get install -y -q"
say() { printf '==> %s\n' "$*"; }
apt_update() { sudo apt-get update -q --allow-releaseinfo-change-label; }

sury() {
    [ -f /etc/apt/sources.list.d/php.sources ] && return 0
    . /etc/os-release
    say "Adding the packages.sury.org PHP repository ($VERSION_CODENAME)"
    apt_update; $APT curl ca-certificates
    tmp="$(mktemp -d)"
    curl -fsSL https://packages.sury.org/debsuryorg-archive-keyring.deb -o "$tmp/key.deb"
    sudo dpkg -i "$tmp/key.deb"; rm -rf "$tmp"
    printf 'Types: deb\nURIs: https://packages.sury.org/php/\nSuites: %s\nComponents: main\nSigned-By: /usr/share/keyrings/debsuryorg-archive-keyring.gpg\n' \
        "$VERSION_CODENAME" | sudo tee /etc/apt/sources.list.d/php.sources >/dev/null
    sudo rm -f /etc/apt/sources.list.d/php.list /etc/apt/sources.list.d/ondrej-ubuntu-php-*
    apt_update
}

case "$ITEM" in
base)
    apt_update
    $APT ca-certificates curl wget git zip unzip openssl build-essential python3 pipx \
        ffmpeg htop tmux ripgrep vim aria2 neofetch net-tools gh ;;
nginx)
    apt_update; $APT nginx
    # Apache would hold port 80; nginx serves the sites.
    if systemctl list-unit-files apache2.service >/dev/null 2>&1; then sudo systemctl disable --now apache2 2>/dev/null || true; fi
    sudo systemctl enable --now nginx ;;
php)
    [ -n "$VER" ] || { echo "PHP version required" >&2; exit 2; }
    sury
    pkgs=()
    for e in fpm cli common curl zip xml mysql gd mbstring soap bcmath gmp intl imagick opcache readline; do
        if apt-cache show "php$VER-$e" >/dev/null 2>&1; then pkgs+=("php$VER-$e"); else say "skipping php$VER-$e (not available)"; fi
    done
    say "Installing PHP $VER (${#pkgs[@]} packages)"
    $APT "${pkgs[@]}"
    ini="/etc/php/$VER/fpm/php.ini"
    if [ -f "$ini" ]; then
        say "php.ini (FPM): memory_limit 512M, uploads 64M, max_execution_time 300"
        sudo sed -i -E \
            -e 's/^memory_limit = .*/memory_limit = 512M/' \
            -e 's/^upload_max_filesize = .*/upload_max_filesize = 64M/' \
            -e 's/^post_max_size = .*/post_max_size = 64M/' \
            -e 's/^max_execution_time = .*/max_execution_time = 300/' "$ini"
    fi
    pool="/etc/php/$VER/fpm/pool.d/www.conf"
    if [ -f "$pool" ]; then
        # Workers start on the first request and stop when idle, so versions you
        # aren't using cost almost nothing while they stay ready.
        say "FPM pool: workers on demand (stop after 10s idle)"
        sudo sed -i -E \
            -e 's/^pm = .*/pm = ondemand/' \
            -e 's/^;?pm.process_idle_timeout = .*/pm.process_idle_timeout = 10s/' "$pool"
    fi
    if [ -d "/etc/php/$VER/fpm/conf.d" ]; then
        # All projects share one OPcache per version: room for many Laravel
        # apps, and a file cache so a restart doesn't start it cold (php.rs).
        say "OPcache: 512M, 100000 files, file cache across restarts"
        sudo install -d -o www-data -g www-data -m 755 /var/cache/php-opcache
        sudo tee "/etc/php/$VER/fpm/conf.d/99-bauxite.ini" >/dev/null <<'INI'
; Added by Bauxite: all projects share this OPcache, so it needs room for
; many Laravel apps; file_cache keeps compiled files across restarts.
opcache.memory_consumption=512
opcache.interned_strings_buffer=64
opcache.max_accelerated_files=100000
opcache.file_cache=/var/cache/php-opcache
realpath_cache_size=16M
realpath_cache_ttl=600
INI
    fi
    if ! command -v php >/dev/null || [ "$(ls /usr/sbin/php-fpm[0-9]* | wc -l)" = 1 ]; then
        for alt in php phar phar.phar phpize php-config; do
            [ -e "/usr/bin/$alt$VER" ] && sudo update-alternatives --set "$alt" "/usr/bin/$alt$VER"
        done
    fi
    if [ "$(php -r 'echo PHP_MAJOR_VERSION.".".PHP_MINOR_VERSION;' 2>/dev/null)" = "$VER" ]; then
        sudo systemctl enable --now "php$VER-fpm"
        sudo systemctl restart "php$VER-fpm"
    else
        # apt starts every FPM it installs; only the default serves the sites,
        # so an extra version stays off until it's made the default (php.rs).
        say "PHP $VER installed; it starts once you make it the default"
        sudo systemctl disable --now "php$VER-fpm" >/dev/null 2>&1 || true
    fi
    php -v | head -1 ;;
composer)
    command -v php >/dev/null || { echo "Install PHP first" >&2; exit 2; }
    tmp="$(mktemp -d)"
    curl -fsSL https://getcomposer.org/installer -o "$tmp/composer-setup.php"
    expected="$(curl -fsSL https://composer.github.io/installer.sig)"
    actual="$(php -r "echo hash_file('sha384', '$tmp/composer-setup.php');")"
    [ "$expected" = "$actual" ] || { rm -rf "$tmp"; echo "Composer installer signature mismatch" >&2; exit 1; }
    sudo php "$tmp/composer-setup.php" --install-dir=/usr/local/bin --filename=composer
    rm -rf "$tmp"; composer --version ;;
node)
    [ -n "$VER" ] || { echo "Node major version required" >&2; exit 2; }
    apt_update; $APT curl ca-certificates
    tmp="$(mktemp -d)"
    curl -fsSL "https://deb.nodesource.com/setup_${VER}.x" -o "$tmp/setup.sh"
    sudo -E bash "$tmp/setup.sh"; rm -rf "$tmp"
    $APT nodejs
    echo "node $(node -v), npm $(npm -v)" ;;
rust)
    apt_update; $APT curl build-essential pkg-config libssl-dev
    if [ -x "$HOME/.cargo/bin/rustup" ]; then "$HOME/.cargo/bin/rustup" update stable
    else curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal; fi
    "$HOME/.cargo/bin/cargo" -V ;;
redis)
    apt_update; $APT redis-server redis-tools
    sudo systemctl enable --now redis-server ;;
mysql)
    [ -n "$PW" ] || { echo "Root password required" >&2; exit 2; }
    apt_update; $APT mariadb-server mariadb-client
    sudo systemctl enable --now mariadb
    sqlpw="$(printf '%s' "$PW" | sed -e "s/\\\\/\\\\\\\\/g" -e "s/'/''/g")"
    # A fresh install lets root in through sudo (unix socket); once a password
    # is set that stops working, so a rerun keeps the existing password.
    if sudo mariadb -e 'SELECT 1' >/dev/null 2>&1; then
        say "Setting the MariaDB root password"
        sudo mariadb -e "ALTER USER 'root'@'localhost' IDENTIFIED VIA mysql_native_password USING PASSWORD('$sqlpw'); FLUSH PRIVILEGES;"
    else
        say "MariaDB root already has a password; leaving it as it is"
    fi
    mariadb --version ;;
postgres)
    [ -n "$PW" ] || { echo "Password required" >&2; exit 2; }
    apt_update; $APT postgresql
    sudo systemctl enable --now postgresql
    sqlpw="$(printf '%s' "$PW" | sed "s/'/''/g")"
    say "Setting the password of the postgres user"
    sudo -u postgres psql -q -c "ALTER USER postgres PASSWORD '$sqlpw';"
    psql --version ;;
mailpit)
    apt_update; $APT curl ca-certificates
    case "$(uname -m)" in
        aarch64|arm64) arch=arm64 ;;
        x86_64|amd64) arch=amd64 ;;
        *) echo "Mailpit has no build for $(uname -m)" >&2; exit 2 ;;
    esac
    tmp="$(mktemp -d)"
    say "Downloading the latest Mailpit ($arch)"
    curl -fsSL "https://github.com/axllent/mailpit/releases/latest/download/mailpit-linux-$arch.tar.gz" -o "$tmp/mailpit.tar.gz"
    tar -xzf "$tmp/mailpit.tar.gz" -C "$tmp" mailpit
    sudo install -m 755 "$tmp/mailpit" /usr/local/bin/mailpit; rm -rf "$tmp"
    say "Running Mailpit as a service: SMTP on 1025, inbox on 8025"
    # --tags-username: mail sent with MAIL_USERNAME=<project> is tagged with it,
    # which is how Bauxite shows each project its own mail.
    printf '%s\n' \
        '[Unit]' 'Description=Mailpit (catches outgoing mail for Bauxite)' 'After=network.target' '' \
        '[Service]' "User=$(id -un)" 'StateDirectory=mailpit' \
        'ExecStart=/usr/local/bin/mailpit --database /var/lib/mailpit/mailpit.db --max 1000 --smtp-auth-accept-any --smtp-auth-allow-insecure --tags-username' \
        'Restart=on-failure' '' '[Install]' 'WantedBy=multi-user.target' \
        | sudo tee /etc/systemd/system/mailpit.service >/dev/null
    sudo systemctl daemon-reload
    sudo systemctl enable mailpit
    sudo systemctl restart mailpit
    mailpit version | head -1 ;;
zsh)
    apt_update; $APT zsh git curl
    [ -d "$HOME/.oh-my-zsh" ] || RUNZSH=no CHSH=no sh -c "$(curl -fsSL https://raw.githubusercontent.com/ohmyzsh/ohmyzsh/master/tools/install.sh)" "" --unattended
    p="$HOME/.oh-my-zsh/custom/plugins/zsh-autosuggestions"
    [ -d "$p" ] || git clone -q https://github.com/zsh-users/zsh-autosuggestions "$p"
    if grep -q '^plugins=(' "$HOME/.zshrc"; then sed -i 's/^plugins=(.*)/plugins=(git zsh-autosuggestions)/' "$HOME/.zshrc"; fi
    sudo chsh -s "$(command -v zsh)" "$(id -un)" ;;
*)
    echo "unknown item: $ITEM" >&2; exit 2 ;;
esac
say "Done: $ITEM${VER:+ $VER}"
