# @include php-packages
# @include php-repo
echo "PHP packages are pinned to Ondřej Surý's repository (/etc/apt/preferences.d/termy-php)"
. /etc/os-release
for v in $(php_versions); do
  ondrej_candidate "php$v-common" || fail "Ondřej Surý's repository has no PHP $v for $PRETTY_NAME"
  echo "PHP $v: newest is $(apt-cache policy "php$v-common" | awk '/Candidate:/ { print $2 }')"
done
