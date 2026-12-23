ini="/etc/php/$PHP/fpm/conf.d/99-termy-opcache.ini"
cat > "$ini" <<INI
; written by Termy's PHP + Nginx + MariaDB recipe; re-running it overwrites this file
opcache.enable=1
opcache.enable_cli=0
; room for a large Laravel app and its vendor folder
opcache.memory_consumption=256
opcache.interned_strings_buffer=32
opcache.max_accelerated_files=20000
opcache.max_wasted_percentage=10
; look for changed files at most once a minute; reload PHP-FPM after a deploy to pick them up at once
opcache.validate_timestamps=1
opcache.revalidate_freq=60
; Laravel and many packages read docblocks and attributes
opcache.save_comments=1
INI
echo "Wrote $ini"
php-fpm$PHP -t
systemctl reload php$PHP-fpm
php-fpm$PHP -i | grep -E '^opcache[.](enable|memory_consumption|interned_strings_buffer|max_accelerated_files|revalidate_freq) ' \
  || echo "OPcache isn't loaded in PHP-FPM $PHP; pick opcache in the PHP extensions (PHP 8.4 and older)" >&2
