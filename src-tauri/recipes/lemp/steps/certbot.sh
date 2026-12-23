# @include nginx-site
apt-get install -y certbot python3-certbot-nginx
# the domain's DNS must already point at this server
get_cert -m "$LE_EMAIL"
conf="/etc/nginx/sites-available/$DOMAIN"
# a site that can't be laid out but already has HTTPS is left serving as it is
site_layout "$conf" https || grep -qE '^[[:space:]]*listen[^;#]*443' "$conf" || fail "The certificate is there, but the site wasn't moved to HTTPS"
nginx -t
systemctl reload nginx
systemctl is-active --quiet nginx || { echo "Nginx isn't running" >&2; exit 1; }
# the certbot package renews on a systemd timer; make sure it's on
systemctl enable --now certbot.timer
systemctl list-timers certbot.timer --no-pager
# a renewal against the Let's Encrypt staging server, nothing is changed
certbot renew --dry-run --cert-name "$DOMAIN"
