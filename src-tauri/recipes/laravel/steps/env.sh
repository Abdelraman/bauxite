# @include laravel-vars
cd "$APP_DIR"
# APP_URL always starts with https://, however it was typed in the form
url=$(printf '%s' "$APP_URL" | sed -E 's#^[[:space:]]+##; s#[[:space:]]+$##; s#^https?://##I; s#^/+##')
case "$url" in *://*) fail "The app URL must be a web address, e.g. https://shop.example.com" ;; esac
if [ -z "$url" ] && [ -n "$NGINX" ]; then url="$DOMAIN"; fi
if [ -n "$url" ]; then url="https://$url"; fi
case "$DB_PASSWORD$url" in *"'"*) fail "The database password and app URL can't contain a single quote" ;; esac
# the folder belongs to the project user: never let root follow a link they planted
[ ! -L .env ] || fail ".env is a symlink; replace it with a regular file"
if [ ! -f .env ]; then
  [ -f .env.example ] || fail "The project has no .env.example to start from"
  as_owner cp .env.example .env
  echo "Created .env from .env.example"
fi
debug=true
if [ "$LARAVEL_ENV" = production ]; then debug=false; fi
if [ -n "$APP_TITLE" ]; then
  case "$APP_TITLE" in *$'\n'*|*$'\r'*) fail "The app name can't contain a line break" ;; esac
  # double-quoted for phpdotenv, with \ " and $ escaped
  title=${APP_TITLE//\\/\\\\}
  title=${title//\"/\\\"}
  title=${title//\$/\\\$}
  set_env APP_NAME "\"$title\""
fi
set_env APP_ENV "$LARAVEL_ENV"
set_env APP_DEBUG "$debug"
if [ -n "$url" ]; then
  set_env APP_URL "'$url'"
else
  # nothing to go by in the form: the address already in .env gets https:// too, unless it's this machine
  as_owner sed -i -E "/^APP_URL=[\"']?(https:|(http:\/\/)?(localhost|127\.0\.0\.1)([:\/\"' ]|\$))/I! s#^(APP_URL=[\"']?)(http://)?([a-z0-9])#\1https://\3#I" .env
fi
if [ -z "$HTTPS" ] && as_owner grep -q "^APP_URL=[\"']\?https:" .env; then
  echo "Note: APP_URL uses https, but HTTPS is off in this recipe: the site needs a certificate, or a proxy such as Cloudflare in front of it"
fi
# key:generate needs the line to exist
as_owner grep -q '^APP_KEY=' .env || set_env APP_KEY ''
set_env DB_CONNECTION mysql
set_env DB_HOST 127.0.0.1
set_env DB_PORT 3306
set_env DB_DATABASE "$DB"
set_env DB_USERNAME "$DBU"
set_env DB_PASSWORD "'$DB_PASSWORD'"
# apps sharing Redis must not share a prefix, or one app's workers take another's jobs
prefix="${NAME}_"
old=$(as_owner sed -n 's/^REDIS_PREFIX=//p' .env | tail -n 1 | tr -d "\"' \r")
set_env REDIS_PREFIX "\"$prefix\""
[ "$old" = "$prefix" ] || echo "REDIS_PREFIX: ${old:-(unset)} → $prefix"
if [ -n "$S3" ]; then
  [ -n "$S3_KEY" ] && [ -n "$S3_SECRET" ] && [ -n "$S3_REGION" ] && [ -n "$S3_BUCKET" ] \
    || fail "Fill in the S3 access key, secret, region and bucket"
  case "$S3_KEY$S3_SECRET$S3_REGION$S3_BUCKET$S3_URL$S3_ENDPOINT" in
    *"'"*|*$'\n'*) fail "The S3 settings can't contain a single quote or a line break" ;;
  esac
  set_env FILESYSTEM_DISK s3
  set_env AWS_ACCESS_KEY_ID "'$S3_KEY'"
  set_env AWS_SECRET_ACCESS_KEY "'$S3_SECRET'"
  set_env AWS_DEFAULT_REGION "'$S3_REGION'"
  set_env AWS_BUCKET "'$S3_BUCKET'"
  set_env_or_unset AWS_URL "$S3_URL"
  set_env_or_unset AWS_ENDPOINT "$S3_ENDPOINT"
else
  set_env FILESYSTEM_DISK local
fi
if [ -n "$REVERB" ]; then
  check_reverb_port
  case "$REVERB_APP_ID$REVERB_APP_KEY$REVERB_APP_SECRET" in
    *"'"*|*'"'*|*' '*|*$'\n'*) fail "The Reverb app ID, key and secret can't contain quotes, spaces or line breaks" ;;
  esac
  # the value in .env, without quotes (empty when it isn't there)
  cur_env() { as_owner sed -n "s/^$1=//p" .env | tail -n 1 | tr -d "\"' \r"; }
  id="$REVERB_APP_ID"
  [ -n "$id" ] || id=$(cur_env REVERB_APP_ID)
  if [ -z "$id" ]; then id=$(shuf -i 100000-999999 -n 1); echo "Generated REVERB_APP_ID=$id"; fi
  key="$REVERB_APP_KEY"
  [ -n "$key" ] || key=$(cur_env REVERB_APP_KEY)
  [ -n "$key" ] || fail "Fill in the Reverb app key: .env has no REVERB_APP_KEY. Use the VITE_REVERB_APP_KEY your frontend was built with"
  set_env REVERB_APP_ID "'$id'"
  set_env REVERB_APP_KEY "'$key'"
  set_env REVERB_APP_SECRET "'$REVERB_APP_SECRET'"
  # Laravel broadcasts to Reverb on this server; browsers go through the Nginx site
  set_env REVERB_HOST 127.0.0.1
  set_env REVERB_PORT "$REVERB_PORT"
  set_env REVERB_SCHEME http
  # Reverb serves plain http on 127.0.0.1; HTTPS is Nginx's (Let's Encrypt). A cert here (e.g. a
  # dev path copied from a laptop) would make Reverb speak TLS to a proxy that expects http
  unset_env REVERB_LOCAL_CERT
  unset_env REVERB_LOCAL_PK
  unset_env REVERB_VERIFY_PEER
  echo "Reverb app $id, key $key (browsers must use this key)"
fi
case "$REDIS_SERVER" in
  local|external)
    redis_target
    set_env REDIS_HOST "$RHOST"
    set_env REDIS_PORT "$RPORT"
    if [ -n "$REDIS_SERVER_PASSWORD" ]; then set_env REDIS_PASSWORD "'$REDIS_SERVER_PASSWORD'"; else set_env REDIS_PASSWORD null; fi
    # a REDIS_URL would take over from the host, port and password
    unset_env REDIS_URL
    ;;
esac
dedupe_env
as_owner grep -E '^(APP_NAME|APP_ENV|APP_DEBUG|APP_URL|DB_CONNECTION|DB_HOST|DB_PORT|DB_DATABASE|DB_USERNAME|REDIS_HOST|REDIS_PORT|REDIS_PREFIX|FILESYSTEM_DISK|AWS_DEFAULT_REGION|AWS_BUCKET|AWS_URL|AWS_ENDPOINT|REVERB_APP_ID|REVERB_HOST|REVERB_PORT|REVERB_SCHEME)=' .env
