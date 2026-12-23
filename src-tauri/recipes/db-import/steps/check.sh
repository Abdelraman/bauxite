# @include db-import-vars
command -v mysql >/dev/null || fail "No MariaDB or MySQL client here. Run the PHP + Nginx + MariaDB recipe first."
root_mysql -e 'SELECT 1' >/dev/null || fail "Can't log in to MariaDB as root, check the root password"
read_dump "$DB_DUMP"
prepare_dump
echo "Server:   $(root_mysql -N -B -e 'SELECT VERSION()')"
echo "Database: $DB"
