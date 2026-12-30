# @include laravel-vars
# @include db-import
[ -n "$REPO" ] || fail "Fill in the GitHub repository"
[ -n "$BRANCH" ] || fail "Fill in the branch"
missing=""
for cmd in php composer nginx mariadb; do command -v "$cmd" >/dev/null || missing="$missing $cmd"; done
[ -z "$missing" ] || fail "Not installed:$missing. Run the PHP + Nginx + MariaDB recipe first, with Composer on."
[ -d "/etc/php/$PHPV/fpm/pool.d" ] || fail "php runs PHP $PHPV, but PHP-FPM $PHPV isn't installed"
[ "$NAME" != www ] || fail "Pick another project name: www is PHP-FPM's default pool"
env_of() { sed -n "s/^$2=//p" "$1/.env" 2>/dev/null | tail -n 1 | tr -d "\"' \r" || true; }
owner_of() { stat -c %U "$1" 2>/dev/null || true; }
case "$NAME" in
  *_"$ENVIRONMENT")
    # deployed when the environment was still added twice (dine_test_test): going on with the new
    # names would point the app at a new, empty database
    twice="$NAME"_"$ENVIRONMENT"
    keep=""
    if [ "$DB" = "$NAME" ] && [ "$(env_of "$APP_DIR" DB_DATABASE)" = "$twice" ]; then keep="$keep
  Database name: $twice"; fi
    if [ "$DBU" = "$NAME"_user ] && [ "$(env_of "$APP_DIR" DB_USERNAME)" = "$twice"_user ]; then keep="$keep
  Database user: $twice""_user"; fi
    if [ "$OWNER" = "$NAME"_user ] && [ "$(owner_of "$APP_DIR")" = "$twice"_user ]; then keep="$keep
  Linux user: $twice""_user"; fi
    [ -z "$keep" ] || fail "$APP_DIR already runs under other names. Nothing was changed; type these in the form and run again (they're remembered):$keep"
    other="${NAME%_"$ENVIRONMENT"}"
    ;;
  *) other="$NAME"_"$ENVIRONMENT" ;;
esac
# dine and dine_test, both on test, come to the same names: neither may take over what the other uses
other_dir="${BASE_DIR%/}/$other"
if [ -d "$other_dir" ]; then
  if grep -qsE "^[[:space:]]*directory[[:space:]]*=[[:space:]]*$other_dir/?[[:space:]]*$" "$SUP_FILE"; then
    fail "$SUP_FILE already runs $other_dir; pick another project name or environment"
  fi
  [ "$(env_of "$other_dir" DB_DATABASE)" != "$DB" ] || fail "$other_dir already uses the database $DB; pick another database name"
  [ "$(env_of "$other_dir" DB_USERNAME)" != "$DBU" ] || fail "$other_dir already uses the database user $DBU; pick another one"
  [ "$(owner_of "$other_dir")" != "$OWNER" ] || fail "$other_dir already belongs to the Linux user $OWNER; pick another one"
fi
root_mysql -e 'SELECT 1' >/dev/null || fail "Can't log in to MariaDB as root, check the root password"
if [ -n "$IMPORT_DB" ]; then
  [ "$MIGRATE" != 'migrate:fresh --seed' ] || fail "migrate:fresh --seed would drop the imported tables; pick migrate (or off) to import a dump"
  read_dump "$DB_DUMP"
  prepare_dump
fi
if ! command -v git >/dev/null || ! command -v unzip >/dev/null; then
  apt-get update
  apt-get install -y git unzip
fi
case "$REDIS_SERVER" in
  ''|off) ;;
  local|external)
    redis_target
    if [ "$REDIS_SERVER" = local ]; then
      if ! command -v redis-server >/dev/null; then
        echo "Redis isn't installed on this server; installing redis-server"
        apt-get update
        apt-get install -y redis-server
      fi
      systemctl enable --now redis-server >/dev/null 2>&1 || true
    fi
    timeout 5 bash -c "</dev/tcp/$RHOST/$RPORT" 2>/dev/null       || fail "Can't reach Redis at $RHOST:$RPORT from this server (is it running? firewall or bind address?)"
    if command -v redis-cli >/dev/null; then
      # the password goes through the environment, not the command line;
      # an empty REDISCLI_AUTH still makes redis-cli send AUTH, so only set it with a password
      if [ -n "$REDIS_SERVER_PASSWORD" ]; then
        pong=$(REDISCLI_AUTH="$REDIS_SERVER_PASSWORD" timeout 5 redis-cli -h "$RHOST" -p "$RPORT" ping 2>&1 || true)
      else
        pong=$(timeout 5 redis-cli -h "$RHOST" -p "$RPORT" ping 2>&1 || true)
      fi
      case "$pong" in
        PONG) ;;
        *"without any password configured"*)
          fail "A Redis password was given, but Redis at $RHOST:$RPORT has none (no requirepass); clear the Redis password field" ;;
        *NOAUTH*|*WRONGPASS*|*"invalid password"*|*"invalid username"*)
          [ "$REDIS_SERVER" = external ]             || fail "The local Redis needs a password (requirepass); pick external Redis with host 127.0.0.1 and its password"
          fail "Redis at $RHOST:$RPORT refused the password: $pong" ;;
        *) fail "Redis at $RHOST:$RPORT didn't answer PING: $pong" ;;
      esac
    fi
    php -m 2>/dev/null | grep -qix redis       || echo "Warning: PHP $PHPV has no redis extension; install php$PHPV-redis or use predis (REDIS_CLIENT=predis)" >&2
    echo "Redis:    $REDIS_SERVER, $RHOST:$RPORT answers"
    ;;
  *) fail "Unknown Redis choice: $REDIS_SERVER" ;;
esac
echo "Project:  $APP_DIR"
echo "Env:      $ENVIRONMENT (APP_ENV=$LARAVEL_ENV)"
echo "User:     $OWNER"
echo "Database: $DB (user $DBU)"
echo "PHP:      $PHPV"
resolve_runtime
echo "Runtime:  $RT"
