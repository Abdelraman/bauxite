# @include delete-vars
found=""
for f in $(pool_files); do
  v=${f#/etc/php/}
  v=${v%%/*}
  sock="php$v-fpm-$NAME.sock"
  used=$(grep -rlF "$sock" /etc/nginx 2>/dev/null || true)
  if [ -n "$used" ]; then
    echo "Keeping the PHP-FPM pool $f: $used still uses it" >&2
    continue
  fi
  found=1
  old=$(mktemp)
  cat "$f" > "$old"
  rm -f -- "$f"
  if ! ls /etc/php/"$v"/fpm/pool.d/*.conf >/dev/null 2>&1; then
    # PHP-FPM can't run without a pool
    systemctl disable --now "php$v-fpm"
    echo "Removed $f, the last pool of PHP $v, and turned php$v-fpm off"
  elif "php-fpm$v" -t; then
    systemctl reload "php$v-fpm"
    echo "Removed the PHP-FPM pool $f"
  else
    cat "$old" > "$f"
    rm -f "$old"
    fail "PHP-FPM $v rejects its configuration without $NAME, so its pool was put back"
  fi
  rm -f "$old" "/run/php/$sock"
  rm_log "/var/log/php$v-fpm-$NAME-slow.log"
done
[ -n "$found" ] || echo "No PHP-FPM pool of its own"
if [ -f "/etc/termy/$NAME.runtime" ]; then
  rm -f "/etc/termy/$NAME.runtime"
  echo "Removed /etc/termy/$NAME.runtime"
fi
