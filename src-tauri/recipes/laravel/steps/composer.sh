# @include laravel-vars
cd "$APP_DIR"
as_owner mkdir -p storage/app/public storage/framework/cache/data storage/framework/sessions storage/framework/views storage/logs bootstrap/cache
flags="--no-interaction --prefer-dist --optimize-autoloader"
if [ -n "$NO_DEV" ]; then flags="$flags --no-dev"; fi
# lets Composer fetch private GitHub packages with the same token
export COMPOSER_AUTH='{"github-oauth":{"github.com":"'"$GITHUB_TOKEN"'"}}'
echo "composer install $flags"
as_owner composer install $flags
