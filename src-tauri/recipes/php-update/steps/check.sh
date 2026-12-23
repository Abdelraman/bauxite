# @include php-packages
. /etc/os-release
case " $ID $ID_LIKE " in
  *" ubuntu "*|*" debian "*) ;;
  *) fail "This recipe is for Ubuntu and Debian servers" ;;
esac
versions=$(php_versions)
[ -n "$versions" ] || fail "PHP isn't installed. Run the PHP + Nginx + MariaDB recipe first."
: > "$BEFORE"
for v in $versions; do
  p=$(php_patch "$v")
  echo "$v $p" >> "$BEFORE"
  echo "PHP $p ($(php_source "$v"))"
done
if command -v php >/dev/null; then echo "php -> $(readlink -f "$(command -v php)")"; fi
