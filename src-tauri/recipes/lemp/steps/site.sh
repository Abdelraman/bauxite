# @include nginx-site
if [ -z "$DOMAIN" ] || [ -z "$LE_EMAIL" ]; then
  echo "Fill in the domain and the Let's Encrypt email" >&2
  exit 1
fi
mkdir -p "/var/www/$DOMAIN/public"
conf="/etc/nginx/sites-available/$DOMAIN"
# keep an existing site (and the HTTPS lines certbot added to it) on re-runs
if [ -e "$conf" ]; then
  echo "$conf already exists, keeping it"
else
  cat > "$conf" <<NGINX
server {
    listen 80;
    listen [::]:80;
    server_name $DOMAIN;
    root /var/www/$DOMAIN/public;
    index index.php index.html;

    location / {
        try_files \$uri \$uri/ /index.php?\$query_string;
    }

    location ~ \.php\$ {
        include snippets/fastcgi-php.conf;
        fastcgi_pass unix:/run/php/php$PHP-fpm.sock;
    }

    location ~ /\.(?!well-known) {
        deny all;
    }
}
NGINX
fi
ln -sf "$conf" "/etc/nginx/sites-enabled/$DOMAIN"
nginx -t
site_layout "$conf" || true
systemctl reload nginx
