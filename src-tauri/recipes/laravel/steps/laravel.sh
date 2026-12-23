# @include laravel-vars
cd "$APP_DIR"
as_owner php artisan config:clear
key=$(as_owner sed -n 's/^APP_KEY=//p' .env | tr -d "\"' ")
if [ -n "$key" ]; then
  echo "APP_KEY is already set, keeping it"
else
  as_owner php artisan key:generate --force
fi
case "$MIGRATE" in
  off|'') echo "Migrations are off" ;;
  migrate) as_owner php artisan migrate --force ;;
  'migrate --seed') as_owner php artisan migrate --seed --force ;;
  'migrate:fresh --seed')
    echo "Dropping every table in $DB, then migrating and seeding from scratch" >&2
    as_owner php artisan migrate:fresh --seed --force
    ;;
  *) fail "Unknown migrations choice: $MIGRATE" ;;
esac
if [ ! -e public/storage ]; then as_owner php artisan storage:link; fi
as_owner php artisan config:cache
as_owner php artisan route:cache || echo "Couldn't cache the routes, skipping" >&2
as_owner php artisan view:cache || echo "Couldn't cache the views, skipping" >&2
