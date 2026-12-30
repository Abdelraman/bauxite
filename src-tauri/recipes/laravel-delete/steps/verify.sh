# @include delete-vars
[ ! -e "$APP_DIR" ] || fail "$APP_DIR is still there"
echo "Gone: $APP_DIR"
if [ -n "$DELETE_DB" ] && [ -n "$DB_NAME" ]; then
  if has_db "$DB_NAME"; then fail "The database $DB_NAME is still there"; fi
  echo "Gone: the database $DB_NAME"
  if [ -n "$DB_USER" ] && [ -z "$(root_mysql -NBe "SELECT 1 FROM mysql.user WHERE User = '$DB_USER' LIMIT 1")" ]; then echo "Gone: the database user $DB_USER"; fi
fi
if [ -n "$DELETE_USER" ] && [ -n "$APP_USER" ]; then
  if id "$APP_USER" >/dev/null 2>&1; then fail "The Linux user $APP_USER is still there"; fi
  echo "Gone: the Linux user $APP_USER"
fi
# files set up by hand that nothing above knows about
left=""
for f in $(grep -rIlsF "$APP_DIR" /etc/nginx /etc/supervisor /etc/systemd/system /etc/php /etc/cron.d /etc/crontab /etc/logrotate.d /var/spool/cron || true); do
  if [ -n "$(app_lines "$APP_DIR" 1 "$f")" ]; then left="$left $f"; fi
done
if [ -n "$left" ]; then
  echo "Still mention $APP_DIR, check them by hand:$left" >&2
else
  echo "Nothing in the server's configuration mentions $APP_DIR anymore"
fi
