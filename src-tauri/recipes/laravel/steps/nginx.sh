# @include laravel-vars
[ -n "$DOMAIN" ] || fail "Fill in the domain"
case "$DOMAIN" in *[!A-Za-z0-9.-]*) fail "The domain can only use letters, digits, . and -" ;; esac
conf="/etc/nginx/sites-available/$DOMAIN"

SITE_NAMES="$DOMAIN"
case "$DOMAIN" in
  www.*) ;;
  *)
    if [ -n "$WWW" ]; then
      if getent ahosts "www.$DOMAIN" >/dev/null 2>&1; then
        SITE_NAMES="$DOMAIN www.$DOMAIN"
      else
        echo "www.$DOMAIN has no DNS record, so the site answers to $DOMAIN only; add one (e.g. a CNAME to $DOMAIN) and run this again to serve www too" >&2
      fi
    fi
    ;;
esac
resolve_runtime
write_php_snippet
if [ -e "$conf" ]; then
  # keep the rest of the site (e.g. the HTTPS lines certbot added), point it at this project
  sed -i -E "s#^([[:space:]]*root[[:space:]]+)[^;]+;#\1$APP_DIR/public;#" "$conf"
  use_php_snippet "$conf"
  # server_name lines naming the domain (with or without www) answer to SITE_NAMES
  d_re=$(printf '%s' "$DOMAIN" | sed 's/[.]/[.]/g')
  sed -i -E "s#^([[:space:]]*server_name)[[:space:]]+(www[.])?$d_re([[:space:]]+(www[.])?$d_re)?[[:space:]]*;#\1 $SITE_NAMES;#" "$conf"
  echo "Pointed the existing $conf at $APP_DIR/public ($SITE_NAMES)"
else
  cat > "$conf" <<NGINX
server {
    listen 80;
    listen [::]:80;
    server_name $SITE_NAMES;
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
  echo "Created $conf"
fi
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
  grep -qF "$inc" "$conf" || fail "Couldn't add the Reverb proxy to $conf: it has no root line"
  echo "Proxying Reverb (/app, /apps) to 127.0.0.1:$REVERB_PORT through $snip"
elif [ -e "$snip" ] || grep -qF "$inc" "$conf"; then
  sed -i "\#$inc#d" "$conf"
  rm -f "$snip"
  echo "Removed the Reverb proxy"
fi
ln -sf "$conf" "/etc/nginx/sites-enabled/$DOMAIN"
nginx -t
systemctl reload nginx
echo "$SITE_NAMES -> $APP_DIR/public"
