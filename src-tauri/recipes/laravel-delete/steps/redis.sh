# @include delete-vars
env="$APP_DIR/.env"
[ -f "$env" ] || { echo "No .env, so its Redis keys can't be told apart"; exit 0; }
command -v redis-cli >/dev/null || { echo "Redis isn't used on this server"; exit 0; }
case "$(env_val "$env" REDIS_HOST)" in
  ''|127.0.0.1|localhost) ;;
  *) echo "Its Redis is on another server, $(env_val "$env" REDIS_HOST): keys there stay"; exit 0 ;;
esac
# the prefixes an app's keys start with: Laravel's, then Horizon's (from the app's name unless set)
prefixes() {
  local slug p
  slug=$(env_val "$1" APP_NAME | tr '[:upper:]' '[:lower:]' | sed -E -e 's/[ -]+/_/g' -e 's/[^a-z0-9_]//g')
  [ -n "$slug" ] || slug=laravel
  p=$(env_val "$1" REDIS_PREFIX)
  if [ -n "$p" ]; then printf '%s\n' "$p"; else printf '%s\n' "${slug}_database_" "${slug}-database-"; fi
  p=$(env_val "$1" HORIZON_PREFIX)
  printf '%s\n' "${p:-${slug}_horizon:}"
}
port=$(env_val "$env" REDIS_PORT)
port=${port:-6379}
# through the environment, not the command line; in a function, so the password isn't in the output
auth() {
  local pw
  pw=$(env_val "$env" REDIS_PASSWORD)
  if [ -n "$pw" ] && [ "$pw" != null ]; then export REDISCLI_AUTH="$pw"; fi
}
auth
r() { redis-cli -h 127.0.0.1 -p "$port" "$@"; }
[ "$(r ping 2>/dev/null || true)" = PONG ] || { echo "Redis doesn't answer, so its keys were left" >&2; exit 0; }
OTHERS=$(for d in $(other_apps "$APP_DIR"); do prefixes "$d/.env"; done)
export OTHERS
# the keys in database $1 starting with $2, but not those of a project whose prefix is longer
# (shop_ also finds shop_test_…)
own_keys() {
  r -n "$1" --scan --pattern "$2*" | awk -v p="$2" '
    BEGIN { n = split(ENVIRON["OTHERS"], o, "\n") }
    { for (i = 1; i <= n; i++) if (length(o[i]) > length(p) && index($0, o[i]) == 1) next; print }'
}
total=0
for p in $(prefixes "$env"); do
  case "$p" in ???*) ;; *) continue ;; esac
  case "$p" in *[!A-Za-z0-9_:.-]*) echo "Left the keys starting with $p: it has characters Redis reads as a pattern" >&2; continue ;; esac
  if printf '%s\n' "$OTHERS" | grep -xF -- "$p" >/dev/null; then
    echo "Left the keys starting with $p: another project uses the same prefix" >&2
    continue
  fi
  for n in $(r info keyspace | sed -n 's/^db\([0-9]*\):.*/\1/p'); do
    gone=$(own_keys "$n" "$p" | tr '\n' '\0' | xargs -0 -r -n 500 redis-cli -h 127.0.0.1 -p "$port" -n "$n" del | awk '{ s += $NF } END { print s + 0 }')
    total=$((total + gone))
  done
done
echo "Removed $total Redis keys"
