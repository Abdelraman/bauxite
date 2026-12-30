# @include delete-vars
# nothing is changed here: this makes sure the server still looks the way the form showed it
[ -f "$APP_DIR/artisan" ] || fail "$APP_DIR isn't a Laravel project (it has no artisan file)"
for d in $(other_apps "$APP_DIR"); do
  case "$d" in "$APP_DIR"/*) fail "Another project, $d, is inside this one. Delete that one first" ;; esac
  [ "$(basename "$d")" != "$NAME" ] || fail "$d has the same name, so their pools, cron files and snippets can't be told apart"
done
owner=$(stat -c %U "$APP_DIR/artisan")
if [ -n "$DELETE_USER" ] && [ -n "$APP_USER" ]; then
  [ "$owner" = "$APP_USER" ] || fail "$APP_DIR belongs to $owner, not $APP_USER"
  why=$(user_keep "$APP_DIR" "$APP_USER")
  [ -z "$why" ] || fail "The Linux user $APP_USER has to stay: $why. Turn off \"Delete the Linux user\""
fi
if [ -n "$DELETE_DB" ] && [ -n "$DB_NAME" ]; then
  why=$(db_keep "$APP_DIR")
  [ -z "$why" ] || fail "The database has to stay: $why. Turn off \"Delete the database\""
  now=$(env_val "$APP_DIR/.env" DB_DATABASE)
  [ "$now" = "$DB_NAME" ] || fail ".env uses the database $now, not $DB_NAME"
  root_mysql -e 'SELECT 1' >/dev/null || fail "Can't log in to MariaDB as root, check the root password"
fi
if command -v nginx >/dev/null; then
  nginx -t || fail "Nginx's configuration already has an error (above). Fix it first, so removing the site can be checked"
fi
app_sites "$APP_DIR" | while IFS= read -r f; do
  other=$(site_roots "$f" | grep -vxF -e "$APP_DIR/public" -e "$APP_DIR" -e /var/www/html | grep -v letsencrypt | tr '\n' ' ' || true)
  [ -z "$other" ] || fail "$f also serves $other: move that to a file of its own first"
done
echo "Project:   $APP_DIR ($(du -sh "$APP_DIR" 2>/dev/null | cut -f1))"
echo "Sites:     $(app_domains "$APP_DIR" | tr '\n' ' ')"
if [ -n "$DELETE_DB" ]; then echo "Database:  ${DB_NAME:-none to delete}"; else echo "Database:  stays"; fi
if [ -n "$DELETE_USER" ]; then echo "User:      ${APP_USER:-stays ($owner)}"; else echo "User:      stays"; fi
