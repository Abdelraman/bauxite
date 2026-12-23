# @include db-import-vars
bt='`'
if [ -z "$(root_mysql -N -B -e "SELECT 1 FROM information_schema.schemata WHERE schema_name = '$DB'")" ]; then
  [ -n "$CREATE_DB" ] || fail "There's no database $DB; turn on \"Create it if it doesn't exist\" or check the name"
  root_mysql -e "CREATE DATABASE $bt$DB$bt CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
  echo "Created $DB"
fi
prepare_db_for_import "$([ -n "$DB_REPLACE" ] && echo replace)"
