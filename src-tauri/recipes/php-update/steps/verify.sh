# @include php-packages
bad=""
for p in $(versioned_pkgs); do from_ondrej "$p" || bad="$bad $p"; done
[ -z "$bad" ] || fail "Still the distribution's build:$bad"
for v in $(php_versions); do
  old=$(awk -v v="$v" '$1 == v { print $2 }' "$BEFORE" 2>/dev/null || true)
  new=$(php_patch "$v")
  if [ -z "$old" ]; then echo "PHP $new"
  elif [ "$old" = "$new" ]; then echo "PHP $new, already the latest patch"
  else echo "PHP $old -> $new"
  fi
done
rm -f "$BEFORE"
other=""
for p in $(unversioned_pkgs); do from_ondrej "$p" || other="$other $p"; done
if [ -n "$other" ]; then
  echo "Not from Ondřej Surý's repository, left as they are:$other" >&2
  echo "(php, php-cli, php-mysql... are held: they only point at a PHP version; others have no versioned package from Ondřej)" >&2
fi
if command -v php >/dev/null; then php -v; fi
