# @include laravel-vars
# @include nginx-site
# @include nginx-backup
[ -n "$DOMAIN" ] || fail "Fill in the domain"
case "$DOMAIN" in *[!A-Za-z0-9.-]*) fail "The domain can only use letters, digits, . and -" ;; esac
conf="/etc/nginx/sites-available/$DOMAIN"

# the standard Laravel site for this project, on the listen (and TLS) lines in $1
write_site() {
  cat > "$conf" <<NGINX
server {
$1
    server_name $DOMAIN;
    root $APP_DIR/public;
    index index.php;
    charset utf-8;
    client_max_body_size 64m;

    add_header X-Frame-Options "SAMEORIGIN";
    add_header X-Content-Type-Options "nosniff";

    location / {
        try_files \$uri \$uri/ /index.php?\$query_string;
    }

    location = /favicon.ico { access_log off; log_not_found off; }
    location = /robots.txt  { access_log off; log_not_found off; }

    error_page 404 /index.php;

    location ~ ^/index\.php(/|\$) {
        include $PHP_SNIP;
    }

    location ~ /\.(?!well-known).* {
        deny all;
    }
}
NGINX
}
HTTP_LISTEN="    listen 80;
    listen [::]:80;"
# for a site file that is about to be replaced: the listen 443 and TLS lines of $DOMAIN's HTTPS server
# (nothing when it has none). Returns 1 when the file also has servers for other names
site_tls() {
  SITE_D="$DOMAIN" perl -0777 - "$1" <<'PERL'
use strict;
use warnings;
my $d = $ENV{SITE_D};
my $t = <>;
$t = '' unless defined $t;
$t =~ s/(?<![^\s;{}])\#[^\n]*//g;
my (undef, @servers) = split /(?<![^\s;{}])server\s*\{/, $t;
my ($tls, $own);
for my $s (@servers) {
  my @n = map { split ' ' } $s =~ /(?<![^\s;{}])server_name\s+([^;]*);/g;
  exit 1 if !@n || grep { $_ ne $d && $_ ne "www.$d" } @n;
  next unless $s =~ /(?<![^\s;{}])listen\s+(?:\S*:)?443\b/;
  my $is = grep { $_ eq $d } @n;
  next if defined $tls && ($own || !$is);
  ($tls, $own) = (join("\n", map { "    $_" } $s =~ /(?<![^\s;{}])((?:listen\s+(?:\S*:)?443\b|http2\s|ssl_\w+\s|include\s+\/etc\/letsencrypt\/)[^;]*;)/g), $is);
}
print $tls if defined $tls;
PERL
}

old=""
was_enabled=""
if [ -e "/etc/nginx/sites-enabled/$DOMAIN" ]; then was_enabled=1; fi
# put an existing site back as it was before this step, then fail
undo_site() {
  if [ -n "$old" ]; then
    cat "$old" > "$conf"
    rm -f "$old"
    [ -n "$was_enabled" ] || rm -f "/etc/nginx/sites-enabled/$DOMAIN"
    echo "Put $conf back as it was" >&2
  fi
  fail "$1"
}

resolve_runtime
write_php_snippet
if [ -e "$conf" ]; then
  backup_site "$conf"
  old=$(mktemp)
  cat "$conf" > "$old"
  found=0
  use_php_snippet "$conf" || found=$?
  if [ "$found" -eq 0 ]; then
    # keep the rest of the site (e.g. the HTTPS lines certbot added), point it at this project
    sed -i -E "s#^([[:space:]]*root[[:space:]]+)[^;]+;#\1$APP_DIR/public;#" "$conf"
    echo "Pointed the existing $conf at $APP_DIR/public"
  elif [ "$found" -ne 1 ]; then
    undo_site "Couldn't read $conf (see above), so it wasn't changed; fix it, then run this again"
  else
    # a proxy to something else, a static page, a redirect, an empty file: nothing in it runs PHP
    tls=$(site_tls "$conf") \
      || undo_site "$conf has no PHP location, and has servers for names other than $DOMAIN (or without a name), so it wasn't replaced. Move those to a file of their own, or add a location with fastcgi_pass, then run this again"
    write_site "${tls:-$HTTP_LISTEN}"
    echo "The existing $conf had no PHP location: replaced it with a standard Laravel site${tls:+, keeping its HTTPS lines}. The old one is in $SITE_BACKUPS"
  fi
else
  write_site "$HTTP_LISTEN"
  echo "Created $conf"
fi
drop_snip=""
# Reverb's proxy lives in a snippet, included after each root line (so also in certbot's HTTPS block)
snip="/etc/nginx/snippets/$NAME-reverb.conf"
inc="include $snip;"
if [ -n "$REVERB" ]; then
  check_reverb_port
  mkdir -p /etc/nginx/snippets
  cat > "$snip" <<SNIP
# written by Termy's Laravel recipe; re-running it overwrites this file
# Reverb for $NAME, listening on 127.0.0.1:$REVERB_PORT
# websocket connections; other requests to /app/... still go to Laravel
location ~ ^/app/[^/]+\$ {
    if (\$http_upgrade = "") { rewrite ^ /index.php last; }
    proxy_http_version 1.1;
    proxy_set_header Host \$http_host;
    proxy_set_header Scheme \$scheme;
    proxy_set_header SERVER_PORT \$server_port;
    proxy_set_header REMOTE_ADDR \$remote_addr;
    proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
    proxy_set_header Upgrade \$http_upgrade;
    proxy_set_header Connection "Upgrade";
    proxy_read_timeout 300s;
    proxy_pass http://127.0.0.1:$REVERB_PORT;
}
# the HTTP API Laravel sends broadcasts to
location ~ ^/apps/[^/]+/ {
    proxy_http_version 1.1;
    proxy_set_header Host \$http_host;
    proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
    proxy_pass http://127.0.0.1:$REVERB_PORT;
}
SNIP
  if ! grep -qF "$inc" "$conf"; then
    sed -i -E "s#^([[:space:]]*)root[[:space:]]+[^;]+;#&\n\1$inc#" "$conf"
  fi
  grep -qF "$inc" "$conf" || undo_site "Couldn't add the Reverb proxy to $conf: it has no root line"
  echo "Proxying Reverb (/app, /apps) to 127.0.0.1:$REVERB_PORT through $snip"
elif [ -e "$snip" ] || grep -qF "$inc" "$conf"; then
  sed -i "\#$inc#d" "$conf"
  drop_snip=1
  echo "Removed the Reverb proxy"
fi
ln -sf "$conf" "/etc/nginx/sites-enabled/$DOMAIN"
nginx -t || undo_site "Nginx rejects the site (see above)"
rm -f ${old:+"$old"}
if [ -n "$drop_snip" ]; then rm -f "$snip"; fi
# a site laid out in a way this can't follow is still served as it is
if site_layout "$conf" && [ -n "$WWW_NAME" ]; then echo "$WWW_NAME redirects to $DOMAIN"; fi
systemctl reload nginx
echo "$DOMAIN -> $APP_DIR/public"
