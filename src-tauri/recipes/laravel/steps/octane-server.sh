# @include laravel-vars
resolve_runtime
[ "$RT" != php-fpm ] || { echo "PHP-FPM needs no Octane server"; exit 0; }
has_swoole() { "php$PHPV" -r 'exit(extension_loaded("swoole") ? 0 : 1);'; }
if [ "$SERVER" = swoole ]; then
  if has_swoole; then
    echo "Swoole is already loaded in PHP $PHPV"
  else
    apt-get update
    if apt-get install -y "php$PHPV-swoole"; then
      echo "Installed php$PHPV-swoole"
    else
      echo "No php$PHPV-swoole package, building Swoole with PECL (a few minutes)"
      apt-get install -y "php$PHPV-dev" php-pear build-essential libssl-dev libcurl4-openssl-dev libbrotli-dev
      pecl -d php_suffix="$PHPV" install -f swoole
      echo "extension=swoole.so" > "/etc/php/$PHPV/mods-available/swoole.ini"
      phpenmod -v "$PHPV" -s cli swoole
    fi
  fi
  has_swoole || fail "Swoole doesn't load in PHP $PHPV's CLI (php$PHPV -m)"
  "php$PHPV" --ri swoole | sed -n '1,8p'
  exit 0
fi
# FrankenPHP: a single binary in the project folder, where Octane looks for it
bin="$APP_DIR/frankenphp"
if [ -x "$bin" ]; then
  echo "Using $bin"
else
  arch=$(uname -m)
  case "$arch" in x86_64|aarch64) ;; *) fail "FrankenPHP has no Linux build for $arch" ;; esac
  tmp=$(mktemp)
  echo "Downloading FrankenPHP for $arch"
  curl -fL --retry 3 -o "$tmp" "https://github.com/php/frankenphp/releases/latest/download/frankenphp-linux-$arch"
  install -m 750 -o "$OWNER" -g "$(id -gn "$OWNER")" "$tmp" "$bin"
  rm -f "$tmp"
fi
# not part of the repository: keep it out of git status
if [ -d "$APP_DIR/.git" ] && ! grep -qxF /frankenphp "$APP_DIR/.git/info/exclude" 2>/dev/null; then
  as_owner mkdir -p "$APP_DIR/.git/info"
  echo /frankenphp | as_owner tee -a "$APP_DIR/.git/info/exclude" > /dev/null
fi
as_owner "$bin" version
# FrankenPHP runs its own PHP: list extensions the server's PHP has and it lacks
probe=$(mktemp --suffix=.php)
chmod 644 "$probe"
echo '<?php echo implode("\n", array_map("strtolower", get_loaded_extensions())), "\n";' > "$probe"
theirs=$(as_owner "$bin" php-cli "$probe" 2>/dev/null | sort -u || true)
ours=$("php$PHPV" "$probe" | sort -u)
rm -f "$probe"
if [ -z "$theirs" ]; then
  echo "Couldn't list FrankenPHP's PHP extensions; check them with: $bin php-cli -m" >&2
else
  missing=$(comm -23 <(echo "$ours") <(echo "$theirs") | tr '\n' ' ')
  if [ -n "$missing" ]; then
    echo "Warning: FrankenPHP's PHP lacks extensions PHP $PHPV has: $missing" >&2
    echo "If the app needs any of them, use octane-swoole, or a FrankenPHP build that includes them." >&2
  else
    echo "FrankenPHP has every extension PHP $PHPV has"
  fi
fi
