# @include laravel-vars
# @include db-import
[ -n "$REPO" ] || fail "Fill in the GitHub repository"
[ -n "$BRANCH" ] || fail "Fill in the branch"
missing=""
for cmd in php composer nginx mariadb; do command -v "$cmd" >/dev/null || missing="$missing $cmd"; done
[ -z "$missing" ] || fail "Not installed:$missing. Run the PHP + Nginx + MariaDB recipe first, with Composer on."
[ -d "/etc/php/$PHPV/fpm/pool.d" ] || fail "php runs PHP $PHPV, but PHP-FPM $PHPV isn't installed"
[ "$NAME" != www ] || fail "Pick another project name: www is PHP-FPM's default pool"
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
