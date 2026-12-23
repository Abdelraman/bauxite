# @include php-packages
found=""
for v in $(php_versions); do
  [ -x "/usr/sbin/php-fpm$v" ] || continue
  found=1
  "php-fpm$v" -t
  # a reload re-executes PHP-FPM, so it runs the new PHP without dropping requests
  if systemctl is-active --quiet "php$v-fpm"; then systemctl reload "php$v-fpm"; else systemctl start "php$v-fpm"; fi
  sleep 1
  systemctl is-active --quiet "php$v-fpm" || fail "PHP-FPM $v isn't running; see journalctl -u php$v-fpm"
  echo "PHP-FPM $v: $("php-fpm$v" -v | head -n 1)"
done
[ -n "$found" ] || echo "PHP-FPM isn't installed, nothing to reload"
