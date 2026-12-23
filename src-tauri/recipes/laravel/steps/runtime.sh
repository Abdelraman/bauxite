# @include laravel-vars
resolve_runtime
echo "Runtime: $RT"
[ "$RT" != php-fpm ] || exit 0
grep -q '"laravel/octane"' "$APP_DIR/composer.json" 2>/dev/null || fail "$RT needs Laravel Octane, but $APP_DIR/composer.json doesn't require laravel/octane.
In the project: composer require laravel/octane, commit composer.json and composer.lock, push, then run this again."
[ -d "$APP_DIR/vendor/laravel/octane" ] || fail "laravel/octane is in composer.json but not in vendor/; run composer install (the Laravel recipe does)"
if [ -n "$REVERB" ] && [ "$REVERB_PORT" = "$OPORT" ]; then fail "Octane and Reverb can't both use port $OPORT"; fi
for p in $OCTANE_PORTS; do
  # other projects' files, and the other programs in this project's own (its Octane block is this one)
  clash=$(grep -lE -- "--(admin-)?port=$p( |$)" /etc/supervisor/conf.d/*.conf 2>/dev/null | grep -vxF -e "$SUP_FILE" $(printf -- '-e %s ' $OLD_OCTANE_FILES) || true)
  [ -z "$clash" ] || fail "Port $p is already used by $clash; pick another Octane port"
  if sup_section "$SUP_FILE" "$OCTANE_PROG" 0 | grep -qE -- "--(admin-)?port=$p( |$)"; then
    fail "Port $p is already used by another program in $SUP_FILE; pick another Octane port"
  fi
done
echo "Octane: $SERVER on 127.0.0.1:$OPORT, $OWORKERS workers, replaced every $OMAXREQ requests"
if [ "$SERVER" = frankenphp ]; then echo "FrankenPHP admin API: 127.0.0.1:$ADMIN_PORT"; fi
