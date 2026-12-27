cd /
fail() { echo "$*" >&2; exit 1; }
DB="$DB_NAME"
[ -n "$DB" ] || fail "Fill in the database name"
case "$DB" in *[!A-Za-z0-9_]*) fail "The database name can only use letters, digits and _" ;; esac
[ ${#DB} -le 64 ] || fail "The database name can be at most 64 characters"
# a re-run of the LEMP recipe sets a root password, after which socket login no longer works
root_mysql() {
  if mysql -e 'SELECT 1' >/dev/null 2>&1; then mysql "$@"; else MYSQL_PWD="$DB_ROOT_PASSWORD" mysql -uroot "$@"; fi
}
db_client() { root_mysql --binary-mode --default-character-set=utf8mb4 --max-allowed-packet=1G "$DB"; }
# @include db-import
