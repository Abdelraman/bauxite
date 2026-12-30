# @include laravel-vars
# @include nginx-backup
resolve_runtime
write_php_snippet
sites=$(project_sites)
if [ -z "$sites" ]; then
  echo "No Nginx site serves $APP_DIR/public"
  if [ "$RT" != php-fpm ]; then
    echo "Warning: Octane only listens on 127.0.0.1:$OPORT, so the app isn't reachable from outside without an Nginx site" >&2
  fi
  exit 0
fi
for conf in $sites; do
  backup_site "$conf"
  use_php_snippet "$conf" || no_php_location "$conf"
  echo "$conf -> $RT (through $PHP_SNIP)"
done
nginx -t
systemctl reload nginx
if [ "$RT" != php-fpm ]; then
  echo
  echo "Behind Nginx, Laravel must trust the proxy to see https and the client's IP. In bootstrap/app.php:"
  echo "  ->withMiddleware(function (Middleware \$middleware) { \$middleware->trustProxies(at: '127.0.0.1'); })"
fi
