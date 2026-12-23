# @include laravel-vars
resolve_runtime
if [ "$RT" = php-fpm ]; then
  echo "PHP-FPM serves this project; an old Octane process is stopped once Nginx has switched over"
  exit 0
fi
command -v supervisorctl >/dev/null || apt-get install -y supervisor
systemctl enable --now supervisor
# without OCTANE_SERVER, artisan octane:* run by hand falls back to roadrunner and fails on FrankenPHP
envf="$APP_DIR/.env"
if [ "$SERVER" = frankenphp ] && [ -f "$envf" ] && [ ! -L "$envf" ] && ! as_owner grep -q '^OCTANE_SERVER=frankenphp' "$envf"; then
  # a last line without a newline would swallow the new one
  [ -z "$(as_owner tail -c 1 "$envf")" ] || echo | as_owner tee -a "$envf" > /dev/null
  echo "OCTANE_SERVER=frankenphp" | as_owner tee -a "$envf" > /dev/null
  echo "Added OCTANE_SERVER=frankenphp to .env"
  # a cached config wouldn't have it yet
  if [ -f "$APP_DIR/bootstrap/cache/config.php" ]; then (cd "$APP_DIR" && as_owner php artisan config:cache); fi
fi
# the program runs artisan with this exact PHP binary: it must exist before it goes into the config
[ -n "$PHPV" ] || fail "Couldn't detect the PHP version (php -r failed); is PHP installed?"
PHP_BIN="/usr/bin/php$PHPV"
[ -x "$PHP_BIN" ] || fail "php runs PHP $PHPV, but $PHP_BIN doesn't exist; install php$PHPV-cli"
echo "Octane runs on PHP $PHPV ($PHP_BIN, $("$PHP_BIN" -r 'echo PHP_VERSION;'))"
args="--server=$SERVER --host=127.0.0.1 --port=$OPORT --workers=$OWORKERS --max-requests=$OMAXREQ"
envline=""
if [ "$SERVER" = frankenphp ]; then
  args="$args --admin-port=$ADMIN_PORT"
  # a Caddyfile in the project (e.g. Octane's stub plus php_ini limits) replaces Octane's built-in one
  if [ -f "$APP_DIR/Caddyfile" ]; then
    args="$args --caddyfile=$APP_DIR/Caddyfile"
    echo "Using the project's Caddyfile: $APP_DIR/Caddyfile"
  fi
  # FrankenPHP's bundled PHP ignores /etc/php: its php.ini is found through PHPRC (shared by every
  # FrankenPHP project on the server)
  mkdir -p /etc/frankenphp
  ini=/etc/frankenphp/php.ini
  # only the memory_limit line is Termy's: other settings added to the file by hand stay
  if ! grep -qxF 'memory_limit = 512M' "$ini" 2>/dev/null; then
    if grep -qE '^[[:space:]]*memory_limit[[:space:]]*=' "$ini" 2>/dev/null; then
      sed -i -E 's/^[[:space:]]*memory_limit[[:space:]]*=.*/memory_limit = 512M/' "$ini"
    else
      # a last line without a newline would swallow the new one
      [ -z "$(tail -c 1 "$ini" 2>/dev/null)" ] || echo >> "$ini"
      echo "memory_limit = 512M" >> "$ini"
    fi
    echo "Set memory_limit = 512M in $ini"
  fi
  chmod 644 "$ini"
  envline='environment=PHPRC="/etc/frankenphp"'
fi
new=$(mktemp)
{
  echo "[program:$OCTANE_PROG]"
  echo "command=$PHP_BIN $APP_DIR/artisan octane:start $args"
  echo "directory=$APP_DIR"
  echo "user=$OWNER"
  if [ -n "$envline" ]; then echo "$envline"; fi
  cat <<CONF
autostart=true
autorestart=true
stopasgroup=true
killasgroup=true
stopwaitsecs=60
redirect_stderr=true
stdout_logfile=$OCTANE_LOG
CONF
} > "$new"
# the Octane block now running: in $SUP_FILE, else in a file of its own from an older Termy version
cur=$(mktemp)
octane_block "$SUP_FILE" > "$cur"
for f in $OLD_OCTANE_FILES; do
  if [ ! -s "$cur" ] && [ -e "$f" ]; then sup_section "$f" "" 0 > "$cur"; fi
done
same=""
if [ -s "$cur" ] && cmp -s "$new" "$cur"; then same=1; fi
if [ -z "$same" ]; then
  # a new port must be free (ports in the old config are this project's own Octane)
  for p in $OCTANE_PORTS; do
    if grep -qE -- "port=$p( |$)" "$cur"; then continue; fi
    if port_in_use "$p"; then
      rm -f "$new" "$cur"
      fail "Port $p is already in use on this server ($(ss -ltnpH "sport = :$p" | head -n 1)); pick another Octane port"
    fi
  done
fi
# this project's other programs stay as they are; the Laravel recipe's Supervisor step rewrites those
others=$(mktemp)
sup_section "$SUP_FILE" "$OCTANE_PROG" 0 > "$others"
before=$(cat "$SUP_FILE" 2>/dev/null || true)
write_sup_file "$others" "$new"
old_progs=$(remove_old_octane_files)
rm -f "$new" "$cur" "$others"
if [ "$before" != "$(cat "$SUP_FILE")" ]; then
  echo "Wrote $SUP_FILE:"
  cat "$SUP_FILE"
fi
supervisorctl reread
# adds Octane, restarts it if its config changed, and stops it under an old name
# shellcheck disable=SC2086
sup_update "$OCTANE_PROG" "$OLD_OCTANE_PROG" $old_progs
if [ -n "$same" ] && supervisorctl status "$OCTANE_PROG" 2>/dev/null | grep -q RUNNING; then
  # a deploy: workers finish their requests and boot again on the new code, no downtime
  echo "Reloading Octane's workers on the new code"
  if ! (cd "$APP_DIR" && as_owner php artisan octane:reload --server="$SERVER"); then
    echo "octane:reload failed, restarting Octane instead" >&2
    supervisorctl restart "$OCTANE_PROG"
  fi
else
  supervisorctl start "$OCTANE_PROG" 2>/dev/null || true
fi
for i in $(seq 1 30); do port_in_use "$OPORT" && break; sleep 1; done
if ! port_in_use "$OPORT"; then
  tail -n 40 "$OCTANE_LOG" >&2 || true
  fail "Octane isn't listening on 127.0.0.1:$OPORT; the end of $OCTANE_LOG is above"
fi
supervisorctl status "$OCTANE_PROG"
if command -v curl >/dev/null; then
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 "http://127.0.0.1:$OPORT/" || true)
  echo "Octane answers GET / with HTTP $code"
fi
