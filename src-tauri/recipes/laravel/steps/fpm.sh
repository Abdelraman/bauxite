# @include laravel-vars
resolve_runtime
if [ "$RT" != php-fpm ]; then
  echo "Octane serves this project; an old PHP-FPM pool is removed once Nginx has switched over"
  exit 0
fi
GROUP=$(id -gn "$OWNER")
# max workers: the form's (Laravel recipe), else the pool's current value (switch/remove recipes), else 20
WORKERS="$FPM_WORKERS"
if [ -z "$WORKERS" ] && [ -f "$POOL_FILE" ]; then
  WORKERS=$(sed -n 's/^pm\.max_children[[:space:]]*=[[:space:]]*//p' "$POOL_FILE" | tail -n 1 | tr -d ' \r')
fi
[ -n "$WORKERS" ] || WORKERS=20
case "$WORKERS" in ''|*[!0-9]*) fail "PHP-FPM max workers must be a number, e.g. 20" ;; esac
[ "$WORKERS" -ge 2 ] || fail "PHP-FPM max workers must be at least 2"
# spare workers scaled from the max: 20 -> start 4, idle 2..6; 60 -> start 12, idle 6..20
START=$((WORKERS / 5)); [ "$START" -ge 2 ] || START=2
MIN_SPARE=$((WORKERS / 10)); [ "$MIN_SPARE" -ge 1 ] || MIN_SPARE=1
MAX_SPARE=$((WORKERS / 3)); [ "$MAX_SPARE" -ge 3 ] || MAX_SPARE=3
[ "$MAX_SPARE" -le "$WORKERS" ] || MAX_SPARE=$WORKERS
[ "$START" -le "$MAX_SPARE" ] || START=$MAX_SPARE
[ "$START" -ge "$MIN_SPARE" ] || START=$MIN_SPARE
SLOWLOG="/var/log/php$PHPV-fpm-$NAME-slow.log"
cat > "$POOL_FILE" <<POOL
; written by Termy's Laravel recipes; re-running them overwrites this file
[$NAME]
user = $OWNER
group = $GROUP
listen = $SOCK
listen.owner = www-data
listen.group = www-data
listen.mode = 0660
pm = dynamic
pm.max_children = $WORKERS
pm.start_servers = $START
pm.min_spare_servers = $MIN_SPARE
pm.max_spare_servers = $MAX_SPARE
pm.max_requests = 500
; requests slower than 1s get a PHP stack trace in the slow log
request_slowlog_timeout = 1s
slowlog = $SLOWLOG
POOL
# the slow logs of every project's pool, rotated weekly
cat > /etc/logrotate.d/termy-php-fpm-slow <<'ROTATE'
/var/log/php*-fpm-*-slow.log {
    weekly
    rotate 4
    missingok
    notifempty
    compress
    delaycompress
    copytruncate
}
ROTATE
echo "Pool $NAME: up to $WORKERS workers (start $START, idle $MIN_SPARE-$MAX_SPARE), slow log $SLOWLOG"
"php-fpm$PHPV" -t
systemctl reload "php$PHPV-fpm"
for i in 1 2 3 4 5; do [ -S "$SOCK" ] && break; sleep 1; done
[ -S "$SOCK" ] || fail "PHP-FPM didn't open $SOCK"
echo "PHP $PHPV runs $NAME as $OWNER on $SOCK"
