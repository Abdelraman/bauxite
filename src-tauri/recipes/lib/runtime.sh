
RT_FILE="/etc/termy/$NAME.runtime"
SUP_HEADER="; written by Termy's Laravel recipes; re-running them rewrites their own programs here and keeps the others"
# the environment (production, test, ...): the form's, else what an earlier run recorded on the server,
# else the one file of this project's a run already wrote
SUP_ENV="$ENVIRONMENT"
if [ -z "$SUP_ENV" ] && [ -f "$RT_FILE" ]; then SUP_ENV=$(sed -n 's/^env=//p' "$RT_FILE" | tail -n 1); fi
if [ -z "$SUP_ENV" ]; then
  found=""
  n=0
  # prod: what production was called before
  for e in production prod test staging dev; do
    if [ -e "/etc/supervisor/conf.d/$NAME"_"$e.conf" ]; then found="$e"; n=$((n + 1)); fi
  done
  [ "$n" -ne 1 ] || SUP_ENV="$found"
fi
case "$SUP_ENV" in *[!a-z0-9_]*) fail "Environment: lowercase letters, digits and _ (e.g. production)" ;; esac
# all of the project's Supervisor programs (queue worker or Horizon, Reverb, Octane) are in this one
# file, <project>_<environment>.conf (e.g. dine_test.conf), named <project>_<environment>_<program>
# (dine_test_worker, dine_test_reverb, dine_test_octane). A project name that already ends in the
# environment doesn't get it twice: dine_test on test is dine_test_worker, not dine_test_test_worker
OLD_SUP_FILE="/etc/supervisor/conf.d/$NAME.conf"
if [ -n "$SUP_ENV" ]; then
  SUP_NAME="$NAME"_"$SUP_ENV"
  SUP_FILE="/etc/supervisor/conf.d/$SUP_NAME.conf"
  case "$NAME" in
    *_"$SUP_ENV")
      # deployed when it was still added twice: the file and the programs stay as they are on the
      # server until they're renamed by hand
      if [ ! -f "$SUP_FILE" ] || [ -e "$OLD_SUP_FILE" ]; then SUP_FILE="$OLD_SUP_FILE"; fi
      grep -qsE "^[[:space:]]*\[program:$SUP_NAME"_ "$SUP_FILE" || SUP_NAME="$NAME"
      ;;
  esac
else
  SUP_NAME="$NAME"
  SUP_FILE="$OLD_SUP_FILE"
fi
OCTANE_PROG="$SUP_NAME"_octane
OCTANE_LOG=/var/log/supervisor/"$OCTANE_PROG".log
# what older Termy versions called the Octane program, stopped when Octane is updated
OLD_OCTANE_PROG="$NAME"_octane
# older Termy versions named the file <project>.conf and the programs <project>_<program>: renamed
# here; the next supervisorctl update stops the programs under the old names and starts the new ones
if [ "$SUP_FILE" != "$OLD_SUP_FILE" ] && [ -f "$OLD_SUP_FILE" ] && [ ! -e "$SUP_FILE" ] \
  && head -n 1 "$OLD_SUP_FILE" | grep -qF "; written by Termy's Laravel recipes"; then
  mv "$OLD_SUP_FILE" "$SUP_FILE"
  echo "Renamed $OLD_SUP_FILE to $SUP_FILE" >&2
fi
if [ "$SUP_NAME" != "$NAME" ] && [ -f "$SUP_FILE" ] \
  && grep -qE "^[[:space:]]*\[program:$NAME"_"(worker|horizon|reverb|octane)\]" "$SUP_FILE"; then
  sed -i -E "s/^([[:space:]]*)\[program:$NAME"_"(worker|horizon|reverb|octane)\]/\1[program:$SUP_NAME"_"\2]/" "$SUP_FILE"
  echo "Renamed the programs in $SUP_FILE to $SUP_NAME"_"<program>" >&2
fi
# older Termy versions gave Octane a file of its own: moved into $SUP_FILE on the next run
OLD_OCTANE_FILES="/etc/supervisor/conf.d/$NAME-octane.conf /etc/supervisor/conf.d/$OLD_OCTANE_PROG.conf"
OLD_OCTANE_LOG="/var/log/supervisor/$NAME-octane.log"
PHP_SNIP="/etc/nginx/snippets/$NAME-php.conf"
POOL_FILE="/etc/php/$PHPV/fpm/pool.d/$NAME.conf"
# a Supervisor file's [program:$2] section (keep=1), or its other sections (keep=0, without the
# comments above the first section); no trailing blank lines
sup_section() {
  [ -f "$1" ] || return 0
  awk -v h="[program:$2]" -v keep="$3" '
    function out(l) { if (l ~ /^[ \t]*$/) { blank = blank l "\n"; return } printf "%s%s\n", blank, l; blank = "" }
    { t = $0; gsub(/^[ \t]+|[ \t]+$/, "", t) }
    t ~ /^\[/ { seen = 1; inb = (t == h) }
    keep == 1 && inb { out($0) }
    keep == 0 && seen && !inb { out($0) }' "$1"
}
octane_block() { sup_section "$1" "$OCTANE_PROG" 1; }
# a Supervisor file without the [program:...] sections named in $2... (and without Termy's header);
# no trailing blank lines
sup_without() {
  local f=$1
  shift
  [ -f "$f" ] || return 0
  awk -v names=" $* " '
    function out(l) { if (l ~ /^[ \t]*$/) { blank = blank l "\n"; return } printf "%s%s\n", blank, l; blank = "" }
    { t = $0; gsub(/^[ \t]+|[ \t]+$/, "", t) }
    t ~ /^\[/ { seen = 1; n = t; drop = sub(/^\[program:/, "", n) && sub(/\]$/, "", n) && index(names, " " n " ") > 0 }
    !seen && t !~ /^; written by Termy/ && (t != "" || started) { started = 1; out($0) }
    seen && !drop { out($0) }' "$f"
}
# the program names in a Supervisor file
sup_programs() { sed -n 's/^[[:space:]]*\[program:\([^]]*\)\].*/\1/p' "$1"; }
# supervisorctl update for just the groups named in $@ that Supervisor knows (configured, or still
# running from a removed config): an unknown name, like an old name this server never used, makes
# supervisorctl update fail with "no such group"
sup_update() {
  local known n names=""
  # status exits non-zero when a program isn't running
  known=$({ supervisorctl avail; supervisorctl status; } 2>/dev/null | awk '{ sub(/:.*/, "", $1); print $1 }' | sort -u || true)
  for n in $(printf '%s\n' "$@" | sort -u); do
    if printf '%s\n' "$known" | grep -qxF -- "$n"; then names="$names $n"; fi
  done
  if [ -z "$names" ]; then return 0; fi
  # shellcheck disable=SC2086
  supervisorctl update $names
}
# writes $SUP_FILE from two files of sections (either may be empty), or removes it when both are
write_sup_file() {
  if ! cat "$1" "$2" | grep -q '^[[:space:]]*\['; then
    if [ -e "$SUP_FILE" ]; then
      rm -f "$SUP_FILE"
      echo "Removed $SUP_FILE: no Supervisor programs left"
    fi
    return 0
  fi
  {
    echo "$SUP_HEADER"
    if [ -s "$1" ]; then echo; cat "$1"; fi
    if [ -s "$2" ]; then echo; cat "$2"; fi
  } > "$SUP_FILE.tmp"
  chmod 644 "$SUP_FILE.tmp"
  mv "$SUP_FILE.tmp" "$SUP_FILE"
}
# removes the old separate Octane files, printing their program names (for supervisorctl update)
remove_old_octane_files() {
  local f
  for f in $OLD_OCTANE_FILES; do
    [ -e "$f" ] || continue
    sup_programs "$f"
    rm -f "$f"
    echo "Removed the old Octane file $f" >&2
  done
  rm -f "$OLD_OCTANE_LOG"
}
# the runtime and Octane settings: the form's, else what an earlier run recorded on the server
resolve_runtime() {
  STORED_RT=""
  STORED_PORT=""
  if [ -f "$RT_FILE" ]; then
    STORED_RT=$(sed -n 's/^runtime=//p' "$RT_FILE" | tail -n 1)
    STORED_PORT=$(sed -n 's/^port=//p' "$RT_FILE" | tail -n 1)
  fi
  RT="$RUNTIME"
  [ -n "$RT" ] || RT="$STORED_RT"
  [ -n "$RT" ] || RT=php-fpm
  case "$RT" in
    php-fpm) SERVER="" ;;
    octane-swoole) SERVER=swoole ;;
    octane-frankenphp) SERVER=frankenphp ;;
    *) fail "Unknown PHP runtime: $RT" ;;
  esac
  OPORT="$OCTANE_PORT"
  # a port recorded while the project ran PHP-FPM was never used
  if [ -z "$OPORT" ] && [ "$STORED_RT" != php-fpm ]; then OPORT="$STORED_PORT"; fi
  # Octane with no port given or recorded: the one this project's Octane program already has (an
  # earlier step of this run started it), else the first free one from 8000 up
  if [ -z "$OPORT" ] && [ -n "$SERVER" ]; then
    OPORT=$(own_octane_port)
    if [ -z "$OPORT" ]; then
      OPORT=$(free_octane_port) || fail "No free Octane port between 8000 and 65000"
      echo "Octane port: $OPORT (the first free one from 8000)" >&2
    fi
  fi
  case "$OPORT" in *[!0-9]*) fail "The Octane port must be a number, e.g. 8000" ;; esac
  if [ -n "$OPORT" ]; then
    { [ "$OPORT" -ge 1024 ] && [ "$OPORT" -le 65000 ]; } || fail "Pick an Octane port between 1024 and 65000"
  fi
  ADMIN_PORT=$((OPORT + 1))
  OWORKERS="$OCTANE_WORKERS"
  [ -n "$OWORKERS" ] || OWORKERS=auto
  case "$OWORKERS" in auto) ;; *[!0-9]*|0) fail "Octane workers: auto or a number" ;; esac
  OMAXREQ="$OCTANE_MAX_REQUESTS"
  [ -n "$OMAXREQ" ] || OMAXREQ=500
  case "$OMAXREQ" in *[!0-9]*|0) fail "Requests per worker must be a number, e.g. 500" ;; esac
  OCTANE_PORTS="$OPORT"
  if [ "$SERVER" = frankenphp ]; then OCTANE_PORTS="$OPORT $ADMIN_PORT"; fi
}
# something is listening on a TCP port
port_in_use() { [ -n "$(ss -ltnH "sport = :$1" 2>/dev/null)" ]; }
# the --port of this project's Octane program: in $SUP_FILE, else in a file of its own from an older Termy version
own_octane_port() {
  local f p
  p=$(octane_block "$SUP_FILE" | sed -n '/ --port=[0-9]/{s/.* --port=\([0-9][0-9]*\).*/\1/p;q;}')
  for f in $OLD_OCTANE_FILES; do
    if [ -z "$p" ] && [ -e "$f" ]; then p=$(sed -n '/ --port=[0-9]/{s/.* --port=\([0-9][0-9]*\).*/\1/p;q;}' "$f"); fi
  done
  echo "$p"
}
# a port nothing listens on, that no other Supervisor program (another project's, or this project's
# own besides Octane) is set to use, and that isn't Reverb's
octane_port_free() {
  local re="--(admin-)?port=$1( |$)" used
  [ "$1" != "$REVERB_PORT" ] || return 1
  ! port_in_use "$1" || return 1
  used=$(grep -lE -- "$re" /etc/supervisor/conf.d/*.conf 2>/dev/null | grep -vxF -e "$SUP_FILE" $(printf -- '-e %s ' $OLD_OCTANE_FILES) || true)
  [ -z "$used" ] || return 1
  used=$(sup_section "$SUP_FILE" "$OCTANE_PROG" 0)
  ! grep -qE -- "$re" <<< "$used"
}
# the first free Octane port from 8000 up (with FrankenPHP, the next port for its admin API too)
free_octane_port() {
  local p=8000
  while [ "$p" -lt 65000 ]; do
    if octane_port_free "$p" && { [ "$SERVER" != frankenphp ] || octane_port_free $((p + 1)); }; then
      echo "$p"
      return 0
    fi
    p=$((p + 1))
  done
  return 1
}
# Nginx site files whose root is this project's public folder (sites-enabled entries are usually links to these)
project_sites() {
  local f
  for f in /etc/nginx/sites-available/* /etc/nginx/sites-enabled/*; do
    [ -f "$f" ] && [ ! -L "$f" ] || continue
    if grep -qE "^[[:space:]]*root[[:space:]]+$APP_DIR/public/?[[:space:]]*;" "$f"; then echo "$f"; fi
  done
}
# the PHP handler the project's Nginx sites include: PHP-FPM's socket or Octane's port
write_php_snippet() {
  mkdir -p /etc/nginx/snippets
  if [ "$RT" = php-fpm ]; then
    cat > "$PHP_SNIP" <<SNIP
# written by Termy's Laravel recipes; re-running them overwrites this file
# PHP for $NAME: PHP-FPM $PHPV on $SOCK
fastcgi_pass unix:$SOCK;
fastcgi_param SCRIPT_FILENAME \$realpath_root\$fastcgi_script_name;
include fastcgi_params;
fastcgi_hide_header X-Powered-By;
SNIP
  else
    cat > "$PHP_SNIP" <<SNIP
# written by Termy's Laravel recipes; re-running them overwrites this file
# PHP for $NAME: Laravel Octane ($SERVER) on 127.0.0.1:$OPORT
proxy_http_version 1.1;
proxy_set_header Host \$http_host;
proxy_set_header Connection "";
proxy_set_header X-Real-IP \$remote_addr;
proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
proxy_set_header X-Forwarded-Proto \$scheme;
proxy_set_header X-Forwarded-Host \$host;
proxy_set_header X-Forwarded-Port \$server_port;
proxy_read_timeout 300s;
# the original URI: try_files hands requests to /index.php, Octane needs the path that was asked for
proxy_pass http://127.0.0.1:$OPORT\$request_uri;
SNIP
  fi
}
# make the PHP location(s) of the site file $1 include the snippet instead of their own fastcgi_pass
# lines. Otherwise the file is untouched: returns 1 when it has no PHP location, 2 when it can't be read
use_php_snippet() {
  local conf=$1 new rc=0
  command -v perl >/dev/null || apt-get install -y perl
  new=$(mktemp)
  SNIP="$PHP_SNIP" perl -0777 - "$conf" > "$new" <<'PERL' || rc=$?
use strict;
use warnings;
sub bad { print STDERR "unbalanced braces\n"; exit 2 }
my $snip = $ENV{SNIP};
my $t = <>;
$t = '' unless defined $t;
# walk the directives, skipping comments and quotes; a fastcgi_pass belongs to the location around it,
# also from inside an if
my (@open, @php, $done);
my $from = 0;
while ($t =~ /\G(?:((?<![^\s;{}])\#[^\n]*)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\\.|\$\{\w+\}|([{};])|.)/gs) {
  if (defined $1) { $from = pos($t) if substr($t, $from, $-[1] - $from) !~ /\S/; next; }
  next unless defined $2;
  my $head = substr($t, $from, $-[2] - $from);
  $from = pos($t);
  if ($2 eq '{') { push @open, { location => $head =~ /^\s*location\s/ ? 1 : 0, body => pos($t) }; }
  elsif ($2 eq '}') {
    my $b = pop @open or bad();
    push @php, [$b->{body}, $-[2]] if $b->{php};
  }
  elsif ($head =~ /^\s*fastcgi_pass\s/) {
    my ($l) = grep { $_->{location} } reverse @open;
    $l->{php} = 1 if $l;
  }
  elsif ($head =~ /^\s*include\s+["']?\Q$snip\E["']?\s*$/) { $done = 1; }
}
bad() if @open;
# the outermost ones, last first so the positions stay right
my @outer = grep { my $p = $_; !grep { $_->[0] < $p->[0] && $_->[1] > $p->[1] } @php } @php;
exit 1 unless @outer || $done;
substr($t, $_->[0], $_->[1] - $_->[0]) = "\n        include $snip;\n    " for sort { $b->[0] <=> $a->[0] } @outer;
print $t;
PERL
  if [ "$rc" -ne 0 ]; then
    rm -f "$new"
    [ "$rc" -eq 1 ] || return 2
    return 1
  fi
  cmp -s "$new" "$conf" || cat "$new" > "$conf"
  rm -f "$new"
}
no_php_location() { fail "$1 has no PHP location (a location with fastcgi_pass, or include $PHP_SNIP); add one by hand"; }
