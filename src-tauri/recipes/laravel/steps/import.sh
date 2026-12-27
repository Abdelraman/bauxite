# @include laravel-vars
# @include db-import
# as the project's database user: the dump can only change this database
db_client() { MYSQL_PWD="$DB_PASSWORD" mysql --binary-mode --default-character-set=utf8mb4 --max-allowed-packet=1G -u"$DBU" "$DB"; }
read_dump "$DB_DUMP"
prepare_dump
prepare_db_for_import "$([ -n "$DB_REPLACE" ] && echo replace)"
run_import
