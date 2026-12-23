# @include laravel-vars
# the queue worker or Horizon and Reverb all go in one file, $SUP_FILE, next to Octane's program (the Octane step's).
# When the file already exists, only these programs are replaced (or removed when turned off); its other
# programs, Octane's and any added by hand, are kept
# older versions could work the queue from cron instead
remove_cron_worker
need_pkg() {
  [ -d "$APP_DIR/vendor/laravel/$1" ] || fail "$2 is on, but laravel/$1 isn't installed in the project (composer require laravel/$1)"
}
# the programs run artisan with /usr/bin/php<version>: that exact binary must exist before it goes into the config
php_checked=""
need_php_bin() {
  [ -z "$php_checked" ] || return 0
  [ -n "$PHPV" ] || fail "Couldn't detect the PHP version (php -r failed); is PHP installed?"
  [ -x "/usr/bin/php$PHPV" ] || fail "php runs PHP $PHPV, but /usr/bin/php$PHPV doesn't exist; install php$PHPV-cli"
  echo "Supervisor programs run on PHP $PHPV (/usr/bin/php$PHPV, $("/usr/bin/php$PHPV" -r 'echo PHP_VERSION;'))"
  php_checked=1
}
progs=$(mktemp)
add() { need_php_bin; printf '%s\n\n' "$1" >> "$progs"; }
case "$QUEUE" in
  supervisor)
    [ -n "$SUPERVISOR_CONF" ] || fail "Fill in the Supervisor config"
    add "$(fill "$SUPERVISOR_CONF" "$SUP_NAME")"
    ;;
  horizon)
    need_pkg horizon Horizon
    [ -n "$HORIZON_CONF" ] || fail "Fill in the Horizon Supervisor config"
    add "$(fill "$HORIZON_CONF" "$SUP_NAME")"
    as_owner grep -qE '^QUEUE_CONNECTION=["'"'"']?redis' "$APP_DIR/.env" \
      || echo "Warning: Horizon only works Redis queues, and QUEUE_CONNECTION in .env isn't redis" >&2
    ;;
esac
if [ -n "$REVERB" ]; then
  need_pkg reverb Reverb
  check_reverb_port
  # another project's Reverb on the same port would keep this one from starting
  clash=$(grep -lE "reverb:start.*--port=$REVERB_PORT( |\$)" /etc/supervisor/conf.d/*.conf 2>/dev/null | grep -vxF "$SUP_FILE" || true)
  [ -z "$clash" ] || fail "Port $REVERB_PORT is already used by Reverb in $clash; pick another Reverb port"
  # keep .env in step with the form, so the app (e.g. broadcasting) uses the same port
  cur=$(env_reverb_port)
  if [ "$cur" = "$REVERB_PORT" ]; then
    echo "REVERB_SERVER_PORT in .env is already $REVERB_PORT"
  else
    env="$APP_DIR/.env"
    if as_owner grep -q '^REVERB_SERVER_PORT=' "$env"; then
      # read and written as the project user; root only touches its own temp file
      tmp=$(mktemp)
      as_owner cat "$env" | awk -v p="$REVERB_PORT" '/^REVERB_SERVER_PORT=/ { print "REVERB_SERVER_PORT=" p; next } { print }' > "$tmp"
      as_owner tee "$env" < "$tmp" > /dev/null
      rm -f "$tmp"
    else
      # start on a new line if .env doesn't end with one
      if [ -n "$(as_owner tail -c 1 "$env")" ]; then echo | as_owner tee -a "$env" > /dev/null; fi
      echo "REVERB_SERVER_PORT=$REVERB_PORT" | as_owner tee -a "$env" > /dev/null
    fi
    echo "Changed REVERB_SERVER_PORT in .env from ${cur:-(not set)} to $REVERB_PORT"
    (cd "$APP_DIR" && as_owner php artisan config:cache)
  fi
  echo "Reverb listens on port $REVERB_PORT"
  # behind the Nginx proxy, only that should reach it
  host=0.0.0.0
  if [ -n "$NGINX" ]; then host=127.0.0.1; fi
  add "[program:${SUP_NAME}_reverb]
command=/usr/bin/php$PHPV $APP_DIR/artisan reverb:start --host=$host --port=$REVERB_PORT
directory=$APP_DIR
user=$OWNER
autostart=true
autorestart=true
stopasgroup=true
killasgroup=true
redirect_stderr=true
stdout_logfile=/var/log/supervisor/${SUP_NAME}_reverb.log"
fi
if [ ! -s "$progs" ] && [ ! -e "$SUP_FILE" ]; then
  rm -f "$progs"
  echo "No Supervisor processes to set up"
  exit 0
fi
if [ -s "$progs" ]; then
  # a config set up by hand for this project would run everything twice (two Horizons, or two Reverbs on one port)
  re=$(printf '%s' "$APP_DIR" | sed 's/[.]/\\./g')
  others=""
  for f in /etc/supervisor/conf.d/*.conf; do
    [ -e "$f" ] && [ "$f" != "$SUP_FILE" ] || continue
    case " $OLD_OCTANE_FILES " in *" $f "*) continue ;; esac
    if grep -qE "^[[:space:]]*directory[[:space:]]*=[[:space:]]*$re/?[[:space:]]*$" "$f" || grep -qF "$APP_DIR/artisan" "$f"; then
      others="$others $f"
    fi
  done
  if [ -n "$others" ]; then
    rm -f "$progs"
    fail "Already running programs in $APP_DIR:$others
Bauxite writes its own $SUP_FILE, so they would run twice. Stop and remove the old config first, e.g.:
  supervisorctl stop all && rm$others && supervisorctl reread && supervisorctl update"
  fi
  if ! command -v supervisorctl >/dev/null; then apt-get install -y supervisor; fi
  systemctl enable --now supervisor
fi
# the file's other programs stay as they are (Octane's as the Octane steps left it)
kept=$(mktemp)
sup_without "$SUP_FILE" "$SUP_NAME"_worker "$SUP_NAME"_horizon "$SUP_NAME"_reverb > "$kept"
# one of those already doing what's being added here (under another name) would run twice
dup=""
if grep -qF 'artisan queue:work' "$progs" && grep -qF 'artisan queue:work' "$kept"; then dup="$dup queue:work"; fi
if grep -qF 'artisan horizon' "$progs" && grep -qE 'artisan horizon( |$)' "$kept"; then dup="$dup horizon"; fi
if grep -qF 'artisan reverb:start' "$progs" && grep -qF 'artisan reverb:start' "$kept"; then dup="$dup reverb:start"; fi
if [ -n "$dup" ]; then
  rm -f "$progs" "$kept"
  fail "$SUP_FILE already has programs running$dup under other names, so they would run twice.
Remove those sections (or rename them $SUP_NAME""_worker, $SUP_NAME""_horizon, $SUP_NAME""_reverb) and run again"
fi
write_sup_file "$kept" "$progs"
rm -f "$progs" "$kept"
if [ -e "$SUP_FILE" ]; then
  echo "Wrote $SUP_FILE:"
  cat "$SUP_FILE"
fi
supervisorctl reread
supervisorctl update
# restart this project's programs (not "all": other projects' would restart too) on the new code.
# Supervisor sends SIGTERM and waits up to stopwaitsecs: queue workers and Horizon finish their current job first.
# Not Octane: its step already reloaded it without dropping requests
if [ -e "$SUP_FILE" ]; then
  for prog in $(sup_programs "$SUP_FILE"); do
    [ "$prog" != "$OCTANE_PROG" ] || continue
    echo "Restarting $prog"
    supervisorctl restart "$prog:*"
  done
fi
sleep 2
supervisorctl status || true
