cd /
fail() { echo "$*" >&2; exit 1; }
# @include apps
app_path_ok "$APP_DIR" || fail "$APP_DIR isn't a project folder this recipe can delete"
[ ! -L "$APP_DIR" ] || fail "$APP_DIR is a link; delete the folder it points to instead"
if [ -d "$APP_DIR" ]; then [ "$(readlink -f "$APP_DIR")" = "$APP_DIR" ] || fail "$APP_DIR is reached through a link"; fi
# what the Laravel recipe names its files after
NAME=$(basename "$APP_DIR")
case "$NAME" in ''|www|html|default|[!A-Za-z0-9]*|*[!A-Za-z0-9._-]*) fail "$NAME isn't a project name this recipe can delete" ;; esac
case "$DB_NAME$DB_USER" in *[!A-Za-z0-9_-]*) fail "The database name and user can only use letters, digits, _ and -" ;; esac
case "$APP_USER" in *[!a-z0-9_-]*|-*) fail "$APP_USER isn't a user this recipe can delete" ;; esac
case "$CERTS" in *[!A-Za-z0-9.\ _-]*) fail "A certificate has a name this recipe can't delete" ;; esac
# socket login first; a root password set by the PHP + Nginx + MariaDB recipe ends it
root_mysql() {
  if mysql -e 'SELECT 1' >/dev/null 2>&1; then mysql "$@"; else MYSQL_PWD="$DB_ROOT_PASSWORD" mysql -uroot "$@"; fi
}
has_db() { [ -n "$(root_mysql -NBe "SELECT 1 FROM information_schema.schemata WHERE schema_name = '$1'")" ]; }
# the files outside the project folder that are only this project's
pool_files() {
  local f
  for f in /etc/php/*/fpm/pool.d/"$NAME".conf; do
    if [ -f "$f" ]; then printf '%s\n' "$f"; fi
  done
}
# puts the files copied into the folder $1 back where they were. Folders that are there keep their
# owner and permissions (cp -a would give / those of the copy)
put_back() {
  tar -C "$1" -cf - etc | tar -C / --no-overwrite-dir -xpf -
  rm -rf -- "$1"
}
# deletes log files (and their rotated copies) under /var/log
rm_log() {
  local f=$1
  case "$f" in *..*|*[!A-Za-z0-9/._-]*) return 0 ;; /var/log/?*) ;; *) return 0 ;; esac
  if [ -f "$f" ]; then echo "Removed $f"; fi
  rm -f -- "$f" "$f".[0-9]*
}
