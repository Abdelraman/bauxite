# the one file of a single files option ($1: its list): the uploaded copy and its name on this computer
read_dump() {
  [ -n "$1" ] && [ -s "$1" ] || fail "Pick the database dump to import"
  IFS=$'\t' read -r DUMP DUMP_NAME _ < "$1" || true
  [ -s "$DUMP" ] || fail "The uploaded dump is empty"
}
# install a tool ($1) from its package ($2) when it's missing
need_tool() {
  command -v "$1" >/dev/null && return 0
  echo "Installing $2 to read the dump"
  apt-get update -qq
  apt-get install -y -qq "$2"
}
# the one .sql file in an archive's list of entries (on stdin)
one_sql_entry() {
  local all sql n
  all=$(cat)
  sql=$(printf '%s\n' "$all" | grep -iE '\.sql$' || true)
  n=$(printf '%s' "$sql" | grep -c '' || true)
  if [ "$n" -ne 1 ]; then
    echo "$DUMP_NAME holds:" >&2
    printf '%s\n' "$all" | head -n 20 >&2
    fail "$DUMP_NAME should hold exactly one .sql file; it has $n"
  fi
  printf '%s\n' "$sql"
}
# the dump's format, from its first bytes (and its name, for tar): sets DEC (the command that
# decompresses it, or zip) and ENTRY (the .sql file inside an archive)
prepare_dump() {
  local lower magic
  lower=$(printf '%s' "$DUMP_NAME" | tr '[:upper:]' '[:lower:]')
  magic=$(head -c 6 "$DUMP" | od -An -tx1 | tr -d ' \n')
  case "$magic" in
    1f8b*) DEC="gzip -dc"; need_tool gzip gzip ;;
    425a68*) DEC="bzip2 -dc"; need_tool bzip2 bzip2 ;;
    fd377a585a00) DEC="xz -dc"; need_tool xz xz-utils ;;
    28b52ffd*) DEC="zstd -dc"; need_tool zstd zstd ;;
    504b0304*) DEC=zip; need_tool unzip unzip ;;
    377abcaf271c) fail "$DUMP_NAME is a 7z archive; use .sql, .sql.gz, .zip, .tar.gz, .bz2, .xz or .zst" ;;
    526172211a07) fail "$DUMP_NAME is a RAR archive; use .sql, .sql.gz, .zip, .tar.gz, .bz2, .xz or .zst" ;;
    *) DEC=cat ;;
  esac
  # a progress bar while importing, when it can be had
  command -v pv >/dev/null || apt-get install -y -qq pv >/dev/null 2>&1 || true
  ENTRY=
  if [ "$DEC" = zip ]; then
    ENTRY=$(unzip -Z1 "$DUMP" | one_sql_entry)
  else
    case "$lower" in
      *.tar|*.tar.*|*.tgz|*.tbz|*.tbz2|*.txz|*.tzst) ENTRY=$($DEC < "$DUMP" | tar -tf - | one_sql_entry) ;;
    esac
  fi
  echo "Dump:     $DUMP_NAME ($(numfmt --to=iec --suffix=B "$(stat -c %s "$DUMP")"))"
  case "$DEC" in
    cat) echo "Format:   plain SQL" ;;
    zip) echo "Format:   zip, reading $ENTRY" ;;
    *) echo "Format:   ${DEC%% *}${ENTRY:+ compressed tar, reading $ENTRY}" ;;
  esac
}
# tables and views in $DB
db_table_count() {
  root_mysql -N -B -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = '$DB'"
}
# an import goes into an empty database: stop when $DB has tables, unless $1 is "replace", which
# drops it (with its views, triggers and routines) and creates it again with the same character set.
# Grants on it stay: they're kept by name
prepare_db_for_import() {
  local n cs bt='`'
  n=$(db_table_count)
  if [ "$n" -eq 0 ]; then
    echo "$DB is empty, importing into it"
    return 0
  fi
  [ "$1" = replace ] || fail "$DB already has $n tables, so nothing was imported. Turn on \"Replace existing tables\" to drop them and import the dump."
  cs=$(root_mysql -N -B -e "SELECT CONCAT('CHARACTER SET ', default_character_set_name, ' COLLATE ', default_collation_name) FROM information_schema.schemata WHERE schema_name = '$DB'")
  echo "Dropping $DB ($n tables, with its views, triggers and routines) and creating it again, empty" >&2
  root_mysql -e "DROP DATABASE $bt$DB$bt; CREATE DATABASE $bt$DB$bt $cs;"
}
# read a file (or stdin) with a progress bar when pv is there
read_raw() {
  if command -v pv >/dev/null; then pv -f -w 72 -i 2 "$@"; else cat "$@"; fi
}
# the dump as SQL, decompressed
dump_sql() {
  if [ "$DEC" = zip ]; then
    unzip -p "$DUMP" "$ENTRY" | read_raw
  elif [ -n "$ENTRY" ]; then
    read_raw "$DUMP" | $DEC | tar -xOf - "$ENTRY"
  else
    read_raw "$DUMP" | $DEC
  fi
}
# make a dump from another server fit this database: drop the statements that create or switch
# databases (it goes into $DB), DEFINER clauses (the importing user owns the views, triggers and
# routines; the dump's users don't exist here), and GTID lines that need SUPER. On a MariaDB without
# MySQL 8's utf8mb4_0900 collations, use utf8mb4_unicode_ci. The first line of a newer MariaDB dump
# (its sandbox mode) stops other clients. Rows (INSERT lines) are left as they are
sql_filter() {
  local args=(
    -e '1{/^\/\*M!999999.*sandbox mode/d;}'
    -e '/^(CREATE DATABASE|USE) /Id'
    -e '/^SET @@GLOBAL\.GTID_PURGED/,/;[[:space:]]*$/d'
    -e '/^SET @@SESSION\.SQL_LOG_BIN/d'
    -e '/^INSERT /!s/DEFINER=`[^`]*`@`[^`]*`//g'
  )
  if [ -z "$(root_mysql -N -B -e "SHOW COLLATION LIKE 'utf8mb4\\_0900\\_ai\\_ci'")" ]; then
    args+=(-e '/^INSERT /!s/utf8mb4_0900_[a-z_]+/utf8mb4_unicode_ci/g')
  fi
  LC_ALL=C sed -E "${args[@]}"
}
# db_client needs --binary-mode: without it a dump can run shell commands here (\! and system)
run_import() {
  local started=$SECONDS
  echo "Importing into $DB"
  dump_sql | sql_filter | db_client
  echo "Imported in $((SECONDS - started))s; $DB now has $(db_table_count) tables"
}

