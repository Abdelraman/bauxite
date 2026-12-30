# the Laravel apps on this server, and what belongs to each. Reading only: nothing here changes the server.
# "| grep … >/dev/null" rather than grep -q: that one stops reading early, which pipefail takes for "no match"
# a key's value in the .env file $1, without quotes; the last line wins, as in Laravel
env_val() {
  [ -f "$1" ] && [ ! -L "$1" ] || return 0
  sed -n "s/^[[:space:]]*$2=//p" "$1" | tail -n 1 | tr -d '\r' \
    | sed -E -e 's/^"([^"]*)".*/\1/' -e t -e "s/^'([^']*)'.*/\1/" -e t -e 's/(^|[[:space:]]+)#.*//' -e 's/[[:space:]]+$//'
}
# every file Nginx can load a site from, links followed, each once
nginx_files() {
  local f
  for f in /etc/nginx/sites-available/* /etc/nginx/sites-enabled/* /etc/nginx/conf.d/*.conf; do
    if [ -f "$f" ]; then readlink -f "$f"; fi
  done | sort -u
}
# the folders the site file $1 serves
site_roots() { sed -nE "s/^[[:space:]]*root[[:space:]]+[\"']?([^;\"']+)[\"']?[[:space:]]*;.*/\1/p" "$1" | sed 's#/*$##' | sort -u; }
site_names() {
  sed -nE 's/^[[:space:]]*server_name[[:space:]]+([^;]*);.*/\1/p' "$1" | tr -s ' \t' '\n\n' | grep -vxE '_|' | sort -u || true
}
# the site files that serve the app in $1
app_sites() {
  local f
  nginx_files | while IFS= read -r f; do
    if site_roots "$f" | grep -xF -e "$1/public" -e "$1" >/dev/null; then printf '%s\n' "$f"; fi
  done
}
app_domains() { app_sites "$1" | while IFS= read -r f; do site_names "$f"; done | sort -u; }
# names of the Let's Encrypt certificates those sites use
app_certs() {
  app_sites "$1" | while IFS= read -r f; do
    sed -nE 's#^[[:space:]]*ssl_certificate[[:space:]]+/etc/letsencrypt/live/([^/;]+)/.*#\1#p' "$f"
  done | sort -u
}
# is $1 a folder only an app would be in? Never /var/www itself, a home folder or a system one
app_path_ok() {
  case "$1" in
    *[!A-Za-z0-9/._-]*|*//*|*/|*/.|*/..|*/./*|*/../*) return 1 ;;
    /srv/?*|/opt/?*) return 0 ;;
    /var/www/?*|/home/?*/?*|/data/?*/?*|/mnt/?*/?*|/srv/?*/?*|/usr/share/nginx/?*) return 0 ;;
    /bin/*|/boot/*|/dev/*|/etc/*|/lib*|/proc/*|/root/*|/run/*|/sbin/*|/sys/*|/usr/*|/var/*) return 1 ;;
    /?*/?*/?*) return 0 ;;
  esac
  return 1
}
# every Laravel app: from the Nginx sites, the Supervisor programs, and /var/www
app_dirs() {
  local f d
  {
    nginx_files | while IFS= read -r f; do site_roots "$f"; done | sed 's#/public$##'
    for f in /etc/supervisor/conf.d/*.conf; do
      if [ -f "$f" ]; then sed -nE 's/^[[:space:]]*directory[[:space:]]*=[[:space:]]*([^[:space:];]+).*/\1/p' "$f"; fi
    done
    for f in /var/www/*/artisan; do
      if [ -f "$f" ]; then dirname "$f"; fi
    done
  } | sed 's#/*$##' | sort -u | while IFS= read -r d; do
    if app_path_ok "$d" && [ -f "$d/artisan" ] && [ "$(readlink -f "$d")" = "$d" ]; then printf '%s\n' "$d"; fi
  done
}
other_apps() { app_dirs | grep -vxF -e "$1" || true; }
# lines of a file (or stdin) that name the folder $1 or something in it (keep=1), or the others (keep=0);
# /var/www/shop doesn't match /var/www/shop2
AWK_HIT='function hit(s,  i, c) {
  while ((i = index(s, d)) > 0) {
    c = substr(s, i + length(d), 1)
    if (c !~ /[A-Za-z0-9._-]/) return 1
    s = substr(s, i + length(d))
  }
  return 0
}'
app_lines() {
  local d=$1 keep=$2
  shift 2
  awk -v d="$d" -v keep="$keep" "$AWK_HIT"' { if (hit($0) == keep) print }' "$@"
}
# the [program:…] sections of a Supervisor file ($3) that run the app in $1 (keep=1), or all the rest (keep=0)
sup_sections() {
  awk -v d="$1" -v keep="$2" "$AWK_HIT"'
    function flush() { if (sec != "" && (mine == keep)) printf "%s", sec; sec = ""; mine = 0 }
    /^[ \t]*\[/ { flush(); prog = ($0 ~ /^[ \t]*\[(program|fcgi-program|eventlistener):/) }
    { sec = sec $0 "\n"; if (prog && $0 ~ /^[ \t]*(directory|command)[ \t]*=/ && hit($0)) mine = 1 }
    END { flush() }' "$3"
}
# why the Linux user $2 of the app $1 has to stay (nothing when it can go)
user_keep() {
  local dir=$1 u=$2 name d f
  name=$(basename "$dir")
  case "$u" in ''|root|www-data|nobody|UNKNOWN|*[!a-z0-9_-]*) echo "a system user"; return 0 ;; esac
  id "$u" >/dev/null 2>&1 || return 0
  [ "$(id -u "$u")" != 0 ] || { echo "a system user"; return 0; }
  [ "$(getent passwd "$u" | cut -d: -f6)" = "/home/$u" ] || { echo "not a project user: its home isn't /home/$u"; return 0; }
  [ "$u" != "$SUDO_USER" ] || { echo "the user this server is managed with"; return 0; }
  if id -nG "$u" | tr ' ' '\n' | grep -xE 'sudo|admin|wheel|docker' >/dev/null || grep -rqsE "^[[:space:]]*$u[[:space:]]" /etc/sudoers /etc/sudoers.d; then
    echo "it can use sudo"; return 0
  fi
  for d in $(other_apps "$dir"); do
    if [ "$(stat -c %U "$d/artisan")" = "$u" ]; then echo "it also owns $d"; return 0; fi
  done
  for f in /etc/php/*/fpm/pool.d/*.conf; do
    if [ -f "$f" ] && [ "$(basename "$f")" != "$name.conf" ] && grep -qE "^[[:space:]]*user[[:space:]]*=[[:space:]]*$u[[:space:]]*$" "$f"; then
      echo "PHP-FPM also runs $f as it"; return 0
    fi
  done
  for f in /etc/supervisor/conf.d/*.conf; do
    if [ -f "$f" ] && sup_sections "$dir" 0 "$f" | grep -E "^[[:space:]]*user[[:space:]]*=[[:space:]]*$u[[:space:]]*$" >/dev/null; then
      echo "other programs in $f run as it"; return 0
    fi
  done
  # deleting the user deletes its home
  d=$(nginx_files | while IFS= read -r f; do site_roots "$f"; done | grep -F "/home/$u/" | grep -vxF -e "$dir" -e "$dir/public" | head -n 1 || true)
  if [ -n "$d" ]; then echo "another site is in its home, $d"; fi
}
# why the database of the app $1 has to stay (nothing when it can go)
db_keep() {
  local env="$1/.env" db d
  [ -f "$env" ] && [ ! -L "$env" ] || { echo "there's no .env to read it from"; return 0; }
  [ -z "$(env_val "$env" DB_URL)$(env_val "$env" DATABASE_URL)" ] || { echo ".env sets it with a URL"; return 0; }
  case "$(env_val "$env" DB_CONNECTION)" in
    mysql|mariadb) ;;
    '') echo ".env doesn't name one"; return 0 ;;
    sqlite) echo "SQLite: a file in the project folder"; return 0 ;;
    *) echo "$(env_val "$env" DB_CONNECTION), which this recipe doesn't delete"; return 0 ;;
  esac
  case "$(env_val "$env" DB_HOST)" in ''|localhost|127.0.0.1|::1) ;; *) echo "on another server, $(env_val "$env" DB_HOST)"; return 0 ;; esac
  db=$(env_val "$env" DB_DATABASE)
  case "$db" in
    '') echo ".env doesn't name one"; return 0 ;;
    *[!A-Za-z0-9_-]*) echo "its name has characters this recipe doesn't handle"; return 0 ;;
  esac
  case "$(printf '%s' "$db" | tr '[:upper:]' '[:lower:]')" in mysql|sys|information_schema|performance_schema) echo "a system database"; return 0 ;; esac
  for d in $(other_apps "$1"); do
    if [ "$(env_val "$d/.env" DB_DATABASE)" = "$db" ]; then echo "$d uses it too"; return 0; fi
  done
}
