# @include db-import-vars
read_dump "$DB_DUMP"
prepare_dump >/dev/null
run_import
