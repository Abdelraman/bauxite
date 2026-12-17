# Removes one service: bash -c "$script" bauxite <id> <keep|delete>.
# keep: packages go (apt remove), config and data stay, so reinstalling picks them up.
# delete: packages are purged and the data folders deleted too.
set -euo pipefail
ID="$1"; DATA="${2:-keep}"
export DEBIAN_FRONTEND=noninteractive
say() { printf '==> %s\n' "$*"; }
# apt remove or purge whatever of these packages is installed.
drop() {
    local pkgs=()
    for p in "$@"; do
        while read -r name; do [ -n "$name" ] && pkgs+=("$name"); done \
            < <(dpkg-query -W -f '${Package} ${db:Status-Status}\n' "$p" 2>/dev/null | awk '$2=="installed"||$2=="config-files"{print $1}')
    done
    [ ${#pkgs[@]} -gt 0 ] || { say "No packages left to remove"; return 0; }
    if [ "$DATA" = delete ]; then
        say "Purging ${pkgs[*]}"; sudo -E apt-get purge -y -q "${pkgs[@]}"
    else
        say "Removing ${pkgs[*]} (config and data stay)"; sudo -E apt-get remove -y -q "${pkgs[@]}"
    fi
    sudo -E apt-get autoremove -y -q >/dev/null 2>&1 || true
}
wipe() {
    [ "$DATA" = delete ] || return 0
    for d in "$@"; do [ -e "$d" ] && { say "Deleting $d"; sudo rm -rf "$d"; }; done
    return 0
}

case "$ID" in
nginx)
    sudo systemctl disable --now nginx 2>/dev/null || true
    drop nginx nginx-common nginx-core nginx-full nginx-light
    wipe /etc/nginx /var/log/nginx ;;
php-*)
    V="${ID#php-}"
    [[ "$V" =~ ^[0-9]+\.[0-9]+$ ]] || { echo "bad PHP version: $V" >&2; exit 2; }
    # The default before removing: apt may move the php alternative on its own.
    cur="$(php -r 'echo PHP_MAJOR_VERSION.".".PHP_MINOR_VERSION;' 2>/dev/null || true)"
    sudo systemctl disable --now "php$V-fpm" 2>/dev/null || true
    drop "php$V-*"
    wipe "/etc/php/$V"
    # If that was the default, point php at the newest version left, if any.
    # Removing another version leaves the default alone.
    other="$(ls /usr/bin/php[0-9]* 2>/dev/null | grep -E 'php[0-9]+\.[0-9]+$' | sort -V | tail -1 || true)"
    if [ -n "$other" ] && { [ -z "$cur" ] || [ "$cur" = "$V" ]; }; then
        o="${other#/usr/bin/php}"
        for alt in php phar phar.phar phpize php-config; do
            [ -e "/usr/bin/$alt$o" ] && sudo update-alternatives --set "$alt" "/usr/bin/$alt$o" >/dev/null 2>&1 || true
        done
        sudo systemctl enable --now "php$o-fpm" 2>/dev/null || true
        say "php now runs PHP $o"
    fi ;;
mariadb)
    sudo systemctl disable --now mariadb 2>/dev/null || sudo systemctl disable --now mysql 2>/dev/null || true
    drop 'mariadb-server*' 'mariadb-client*' mariadb-common 'mysql-server*' 'mysql-client*' mysql-common galera-4
    wipe /var/lib/mysql /etc/mysql /var/log/mysql ;;
postgres)
    sudo systemctl disable --now postgresql 2>/dev/null || true
    # Purging postgresql-NN drops its clusters, so keep uses remove only.
    drop postgresql 'postgresql-[0-9]*' 'postgresql-client-[0-9]*' postgresql-common postgresql-client-common
    wipe /var/lib/postgresql /etc/postgresql /var/log/postgresql ;;
redis)
    sudo systemctl disable --now redis-server 2>/dev/null || true
    drop redis-server redis-tools redis
    wipe /var/lib/redis /etc/redis ;;
memcached)
    sudo systemctl disable --now memcached 2>/dev/null || true
    drop memcached ;;
mailpit)
    sudo systemctl disable --now mailpit 2>/dev/null || true
    say "Removing the Mailpit service and binary"
    sudo rm -f /etc/systemd/system/mailpit.service /usr/local/bin/mailpit
    sudo systemctl daemon-reload
    wipe /var/lib/mailpit ;;
*)
    echo "Bauxite can't remove $ID" >&2; exit 2 ;;
esac
sudo systemctl reset-failed >/dev/null 2>&1 || true
say "Removed: $ID"
