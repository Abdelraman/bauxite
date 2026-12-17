# Reports what is installed in the machine, one "key|value" line each.
# Runs as the machine's default user. Empty value = not installed.
export PATH="$HOME/.cargo/bin:/usr/local/bin:$PATH"
v() { "$@" 2>&1 | head -1; }
has() { command -v "$1" >/dev/null 2>&1; }

. /etc/os-release 2>/dev/null
echo "os|${ID:-}"
echo "codename|${VERSION_CODENAME:-}"
echo "apt|$(has apt-get && echo yes)"

for t in curl git zip unzip; do has "$t" || miss="$miss $t"; done
echo "base|$([ -z "$miss" ] && v git --version)"
echo "nginx|$(has nginx && v nginx -v | sed 's/.*nginx\///')"

php_inst=""
for f in /usr/sbin/php-fpm[0-9]*; do [ -e "$f" ] && php_inst="$php_inst ${f#/usr/sbin/php-fpm}"; done
echo "php|${php_inst# }"
echo "php_default|$(has php && php -r 'echo PHP_MAJOR_VERSION.".".PHP_MINOR_VERSION;' 2>/dev/null)"
echo "php_available|$(has apt-cache && apt-cache search --names-only '^php[0-9]+\.[0-9]+-fpm$' 2>/dev/null | sed -E 's/^php([0-9.]+)-fpm.*/\1/' | sort -t. -k1,1nr -k2,2nr | tr '\n' ' ')"
echo "sury|$([ -f /etc/apt/sources.list.d/php.sources ] && echo yes)"
echo "composer|$(has composer && composer --version 2>/dev/null | head -1 | awk '{print $3}')"
echo "node|$(has node && node -v)"
echo "rust|$(has cargo && cargo -V | awk '{print $2}')"
echo "redis|$(has redis-server && redis-server -v | sed -E 's/.*v=([^ ]+).*/\1/')"
echo "mysql|$(has mysqld && v mysqld --version | sed -E 's/.*Ver ([^ ]+).*/\1/')"
echo "postgres|$(ls /usr/lib/postgresql 2>/dev/null | sort -n | tail -1)"
echo "mailpit|$(has mailpit && mailpit version 2>/dev/null | head -1 | awk '{print $2}' | sed 's/^v//')"
echo "zsh|$( [ -d "$HOME/.oh-my-zsh" ] && has zsh && zsh --version | awk '{print $2}')"
