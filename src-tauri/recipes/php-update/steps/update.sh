# @include php-packages
versions=$(php_versions)
install=$(versioned_pkgs)
remove=""
held=""
for p in $(unversioned_pkgs); do
  # php, php-cli, php-fpm, php-mysql...: they only point at a PHP version; held, so neither this nor a
  # later apt upgrade installs Ondřej's newest PHP version through them
  if [ "$(dpkg-query -W -f='${source:Package}' "$p")" = php-defaults ]; then
    held="$held $p"
    continue
  fi
  # an extension (php-redis): replaced by each PHP version's own package from Ondřej (php8.3-redis)
  repl=""
  for v in $versions; do
    if ondrej_candidate "php$v-${p#php-}"; then repl="$repl php$v-${p#php-}"; fi
  done
  if [ -n "$repl" ]; then
    echo "Replacing $p with$repl"
    install="$install$repl"
    remove="$remove $p-"
  fi
done
if [ -n "$held" ]; then apt-mark hold $held; fi
# only each installed version's own packages are named, so the version can't change; edited
# php.ini (kept by ucf) and pool files are kept
UCF_FORCE_CONFFOLD=1 apt-get install -y --no-install-recommends --allow-downgrades \
  -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold \
  $install $remove
