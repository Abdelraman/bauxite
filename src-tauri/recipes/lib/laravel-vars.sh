cd /
fail() { echo "$*" >&2; exit 1; }
NAME="$APP_NAME"
case "$NAME" in
  ''|*[!a-z0-9_]*|_*) fail "Project name: use lowercase letters, digits and _ (e.g. shop)" ;;
esac
case "$BASE_DIR" in
  /*) ;;
  *) fail "The install folder must be an absolute path, e.g. /var/www" ;;
esac
case "$BASE_DIR" in *[!A-Za-z0-9/._-]*) fail "The install folder can only use letters, digits, / . _ and -" ;; esac
APP_DIR="${BASE_DIR%/}/$NAME"
# the form fills these in (<project>_<environment>_user and the project name) unless edited
OWNER="$APP_USER"
case "$OWNER" in
  ''|*[!a-z0-9_-]*|[-0-9_]*) fail "Linux user: start with a letter, then lowercase letters, digits, - and _" ;;
esac
[ ${#OWNER} -le 32 ] || fail "The Linux user can be at most 32 characters ($OWNER is ${#OWNER})"
DB="$DB_NAME"
DBU="$DB_USER"
[ -n "$DB" ] && [ -n "$DBU" ] || fail "Fill in the database name and user"
case "$DB$DBU" in *[!A-Za-z0-9_]*) fail "The database name and user can only use letters, digits and _" ;; esac
[ ${#DB} -le 64 ] || fail "The database name can be at most 64 characters"
[ ${#DBU} -le 80 ] || fail "The database user can be at most 80 characters"
case "$ENVIRONMENT" in
  production) LARAVEL_ENV=production ;;
  dev) LARAVEL_ENV=local ;;
  # not "testing": Laravel takes that for a PHPUnit run (no CSRF check, for one)
  test) LARAVEL_ENV=test ;;
  staging) LARAVEL_ENV=staging ;;
  *) fail "Unknown environment: $ENVIRONMENT" ;;
esac
PHPV=$(php -r 'echo PHP_MAJOR_VERSION.".".PHP_MINOR_VERSION;' 2>/dev/null || true)
SOCK="/run/php/php$PHPV-fpm-$NAME.sock"
# run as the project user, without the run's secrets in its environment
as_owner() { env -u GITHUB_TOKEN -u APP_USER_PASSWORD -u DB_ROOT_PASSWORD -u DB_PASSWORD -u S3_SECRET -u REVERB_APP_SECRET -u REDIS_SERVER_PASSWORD runuser -u "$OWNER" -- "$@"; }
# a re-run of the LEMP recipe sets a root password, after which socket login no longer works
root_mysql() {
  if mysql -e 'SELECT 1' >/dev/null 2>&1; then mysql "$@"; else MYSQL_PWD="$DB_ROOT_PASSWORD" mysql -uroot "$@"; fi
}
# Reverb's port from the form
check_reverb_port() {
  case "$REVERB_PORT" in ''|*[!0-9]*) fail "The Reverb port must be a number, e.g. 8080" ;; esac
}
# REVERB_SERVER_PORT as it is in .env, without quotes (empty when it isn't there)
env_reverb_port() {
  as_owner sed -n 's/^REVERB_SERVER_PORT=//p' "$APP_DIR/.env" 2>/dev/null | tail -n 1 | tr -d "\"' \r"
}
# fill in a config template's {{placeholders}}. {{env}} is the environment (production, test, ...) and
# {{name}} the project name; in a template without {{env}} (saved before it existed), {{name}} is $2 when
# given (Supervisor programs: $SUP_NAME, i.e. <project>_<environment>)
fill() {
  local t=$1 n=${2:-$NAME}
  if [[ $t == *'{{env}}'* ]]; then
    n=$NAME
    # the project and its environment together: once when the name already ends in it
    t=${t//'{{name}}_{{env}}'/$SUP_NAME}
    # no environment (projects deployed before environments): dine_{{env}}_horizon → dine_horizon
    [ -n "$SUP_ENV" ] || t=${t//'_{{env}}'/}
    t=${t//'{{env}}'/$SUP_ENV}
  fi
  t=${t//'{{name}}'/$n}
  t=${t//'{{path}}'/$APP_DIR}
  t=${t//'{{user}}'/$OWNER}
  t=${t//'{{php}}'/$PHPV}
  printf '%s\n' "$t"
}
QCRON_FILE="/etc/cron.d/$NAME-queue"
SCHED_FILE="/etc/cron.d/$NAME-scheduler"
remove_cron_worker() {
  [ -e "$QCRON_FILE" ] || return 0
  rm -f "$QCRON_FILE"
  echo "Removed the cron queue worker ($QCRON_FILE)"
}
ensure_cron() {
  command -v cron >/dev/null || apt-get install -y cron
  systemctl enable --now cron
}
# cron only reads /etc/cron.d files that are root-owned and not writable by others
write_cron() {
  {
    echo "# written by Termy's Laravel recipe; re-running it overwrites this file"
    echo "SHELL=/bin/sh"
    echo "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
    fill "$2"
  } > "$1"
  chmod 644 "$1"
  echo "Wrote $1:"
  cat "$1"
}
# set KEY=value in .env (run from the project folder), replacing the first KEY= line (or a
# commented-out one), else adding it; later active KEY= lines are dropped, so the key is set once.
# .env is read and written as the project user; root only touches its own temp file
set_env() {
  local tmp
  tmp=$(mktemp)
  as_owner cat .env | KEY="$1" VAL="$2" awk '
    $0 ~ ("^#? *" ENVIRON["KEY"] "=") {
      if (!done) { print ENVIRON["KEY"] "=" ENVIRON["VAL"]; done = 1; next }
      if ($0 ~ ("^" ENVIRON["KEY"] "=")) next
    }
    { print }
    END { if (!done) print ENVIRON["KEY"] "=" ENVIRON["VAL"] }
  ' > "$tmp"
  as_owner tee .env < "$tmp" > /dev/null
  rm -f "$tmp"
}
# comment out every KEY= line in .env, so env() sees null rather than '' (set_env re-enables it later)
unset_env() {
  local tmp
  tmp=$(mktemp)
  as_owner cat .env | KEY="$1" awk '
    $0 ~ ("^" ENVIRON["KEY"] "=") { print "#" $0; next }
    { print }
  ' > "$tmp"
  as_owner tee .env < "$tmp" > /dev/null
  rm -f "$tmp"
}
# remove keys that appear more than once in .env, keeping the last line of each (the value Laravel uses)
dedupe_env() {
  local tmp log
  tmp=$(mktemp)
  log=$(mktemp)
  as_owner cat .env | LOG="$log" awk '
    {
      line[NR] = $0
      if (match($0, /^[A-Za-z_][A-Za-z0-9_]*=/)) { k = substr($0, 1, RLENGTH - 1); key[NR] = k; last[k] = NR }
    }
    END {
      for (i = 1; i <= NR; i++) {
        if ((i in key) && last[key[i]] != i) {
          printf "Removed duplicate %s= (line %d), kept the last one\n", key[i], i > ENVIRON["LOG"]
          continue
        }
        print line[i]
      }
    }
  ' > "$tmp"
  if [ -s "$log" ]; then
    cat "$log"
    as_owner tee .env < "$tmp" > /dev/null
  else
    echo "No duplicate keys in .env"
  fi
  rm -f "$tmp" "$log"
}
# the Redis server from the form: local (127.0.0.1:6379) or external
redis_target() {
  if [ "$REDIS_SERVER" = external ]; then
    RHOST="$REDIS_SERVER_HOST"
    RPORT="${REDIS_SERVER_PORT:-6379}"
    [ -n "$RHOST" ] || fail "Fill in the Redis host"
    case "$RHOST" in *[!A-Za-z0-9.:_-]*) fail "The Redis host can only use letters, digits, . : _ and -" ;; esac
    case "$REDIS_SERVER_PASSWORD" in *"'"*|*$'\n'*) fail "The Redis password can't contain a single quote or a line break" ;; esac
  else
    RHOST=127.0.0.1
    RPORT=6379
    # local Redis has no password; ignore one remembered from an earlier external setup
    REDIS_SERVER_PASSWORD=
  fi
  case "$RPORT" in ''|*[!0-9]*) fail "The Redis port must be a number, e.g. 6379" ;; esac
}
# set KEY to a quoted value, or comment it out when the value is empty: Laravel treats KEY='' as set
# (an empty AWS_URL makes Storage::url() return /path on the app's own domain)
set_env_or_unset() {
  if [ -n "$2" ]; then set_env "$1" "'$2'"; else unset_env "$1"; fi
}
# an uploaded file's path in the project ($1), checked
check_rel() {
  case "$1" in
    ''|/*|*..*) fail "$1: use a path inside the project folder, e.g. storage/app/firebase-auth.json" ;;
    *[!A-Za-z0-9/._-]*) fail "$1: a file path can only use letters, digits, / . _ and -" ;;
  esac
}
# the "Use Laravel Octane" toggle and server, as the runtime the shared Octane helpers expect
if [ -n "$OCTANE" ]; then RUNTIME="octane-$OCTANE_SERVER"; else RUNTIME=php-fpm; fi
# @include runtime
