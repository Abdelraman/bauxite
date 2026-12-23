pkgs="php$PHP-fpm php$PHP-cli php$PHP-common"
for ext in $PHP_EXT; do
  # OPcache is compiled into PHP 8.5+, there is no separate package
  if [ "$ext" = opcache ] && dpkg --compare-versions "$PHP" ge 8.5; then continue; fi
  pkgs="$pkgs php$PHP-$ext"
done
apt-get install -y $pkgs
systemctl enable --now php$PHP-fpm
# make the chosen version the default php, other versions may already be installed
update-alternatives --set php /usr/bin/php$PHP
for tool in phar phar.phar; do
  if [ -e /usr/bin/$tool$PHP ]; then update-alternatives --set $tool /usr/bin/$tool$PHP; fi
done
hash -r
echo "php -> $(which php) ($(readlink -f "$(which php)"))"
active=$(php -r 'echo PHP_MAJOR_VERSION.".".PHP_MINOR_VERSION;')
if [ "$active" != "$PHP" ]; then
  echo "Expected PHP $PHP but php runs $active" >&2
  exit 1
fi
php -v
