# @include delete-vars
umask 077
to="/var/backups/bauxite/$NAME-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$to"
chmod 700 /var/backups/bauxite
# not worth keeping: composer, npm and Octane bring these back
skip="--anchored --exclude=$NAME/vendor --exclude=$NAME/node_modules --exclude=$NAME/frankenphp"
need=$(du -sk --exclude="$APP_DIR/vendor" --exclude="$APP_DIR/node_modules" "$APP_DIR" | cut -f1)
dump=""
if [ -n "$DELETE_DB" ] && [ -n "$DB_NAME" ] && has_db "$DB_NAME"; then
  dump=$(command -v mariadb-dump || command -v mysqldump) || fail "Neither mariadb-dump nor mysqldump is installed"
  kb=$(root_mysql -NBe "SELECT CEIL(COALESCE(SUM(data_length), 0) / 1024) FROM information_schema.tables WHERE table_schema = '$DB_NAME'")
  need=$((need + kb))
fi
free=$(df -Pk "$to" | awk 'NR == 2 { print $4 }')
if [ "$need" -ge "$free" ]; then
  rmdir "$to"
  fail "The backup can need $((need / 1024)) MB and only $((free / 1024)) MB is free. Free some space, or turn the backup off. Nothing was deleted"
fi
if [ -n "$dump" ]; then
  opts="--single-transaction --quick --routines --triggers --events --default-character-set=utf8mb4"
  if mysql -e 'SELECT 1' >/dev/null 2>&1; then
    # shellcheck disable=SC2086
    "$dump" $opts "$DB_NAME" | gzip > "$to/database.sql.gz"
  else
    # shellcheck disable=SC2086
    MYSQL_PWD="$DB_ROOT_PASSWORD" "$dump" -uroot $opts "$DB_NAME" | gzip > "$to/database.sql.gz"
  fi
  gzip -t "$to/database.sql.gz"
  echo "Database:  $to/database.sql.gz ($(du -h "$to/database.sql.gz" | cut -f1))"
fi
# 1: a file changed while it was read, normal while the app still runs
rc=0
# shellcheck disable=SC2086
tar -czf "$to/files.tar.gz" -C "$(dirname "$APP_DIR")" $skip "$NAME" || rc=$?
[ "$rc" -le 1 ] || fail "Couldn't back up the files. Nothing was deleted"
gzip -t "$to/files.tar.gz"
echo "Files:     $to/files.tar.gz ($(du -h "$to/files.tar.gz" | cut -f1)), without vendor and node_modules"
list=$(mktemp)
{
  app_sites "$APP_DIR"
  pool_files
  for f in /etc/nginx/snippets/"$NAME"-php.conf /etc/nginx/snippets/"$NAME"-reverb.conf /etc/termy/"$NAME".runtime; do
    if [ -f "$f" ]; then echo "$f"; fi
  done
  for f in /etc/supervisor/conf.d/*.conf /etc/cron.d/*; do
    if [ -f "$f" ] && [ -n "$(app_lines "$APP_DIR" 1 "$f")" ]; then echo "$f"; fi
  done
} | sed 's#^/##' | sort -u > "$list"
if [ -s "$list" ]; then
  tar -czf "$to/config.tar.gz" -C / -T "$list"
  echo "Config:    $to/config.tar.gz (Nginx, PHP-FPM, Supervisor and cron files)"
fi
rm -f "$list"
