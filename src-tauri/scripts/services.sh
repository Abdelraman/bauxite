# Lists the services Bauxite knows about that exist in the machine.
# For each: "@<id>|<unit>|<version>" then that unit's `systemctl show` lines.
# Last: "ports|<listening TCP ports>".
export PATH="/usr/local/bin:$PATH"
has() { command -v "$1" >/dev/null 2>&1; }
unit_exists() { [ -n "$(systemctl list-unit-files "$1.service" --no-legend 2>/dev/null)" ]; }
show() {
    echo "@$1|$2|$3"
    systemctl show --timestamp=unix "$2.service" -p ActiveState,SubState,UnitFileState,ActiveEnterTimestamp,MainPID,MemoryCurrent 2>/dev/null
}

unit_exists nginx && show nginx nginx "$(nginx -v 2>&1 | sed 's/.*nginx\///')"

for f in /lib/systemd/system/php*-fpm.service; do
    [ -e "$f" ] || continue
    u="$(basename "$f" .service)"; v="${u#php}"; v="${v%-fpm}"
    full="$(has "php$v" && "php$v" -r 'echo PHP_VERSION;' 2>/dev/null)"
    show "php-$v" "$u" "${full:-$v}"
done

if unit_exists mariadb; then
    show mariadb mariadb "$( (mariadbd --version || mysqld --version) 2>/dev/null | head -1 | sed -E 's/.*Ver ([^ -]+).*/\1/')"
elif unit_exists mysql; then
    show mariadb mysql "$(mysqld --version 2>/dev/null | head -1 | sed -E 's/.*Ver ([^ ]+).*/\1/')"
fi

# Debian runs each PostgreSQL cluster as postgresql@<version>-main.
pg="$(systemctl list-units 'postgresql@*' --all --plain --no-legend 2>/dev/null | awk '{print $1}' | head -1)"
if [ -n "$pg" ]; then
    pg="${pg%.service}"; v="${pg#postgresql@}"; show postgres "$pg" "${v%-main}"
fi

unit_exists redis-server && show redis redis-server "$(redis-server -v 2>/dev/null | sed -E 's/.*v=([^ ]+).*/\1/')"
unit_exists mailpit && show mailpit mailpit "$(mailpit version 2>/dev/null | head -1 | awk '{print $2}' | sed 's/^v//')"
unit_exists memcached && show memcached memcached "$(memcached -V 2>/dev/null | awk '{print $2}')"
unit_exists orb-rust && show orb-rust orb-rust ""

# The version the php command (and so the .test sites) runs.
echo "php_default|$(has php && php -r 'echo PHP_MAJOR_VERSION.".".PHP_MINOR_VERSION;' 2>/dev/null)"
echo "ports|$(ss -ltnH 2>/dev/null | awk '{n=split($4,a,":"); print a[n]}' | sort -un | tr '\n' ' ')"
