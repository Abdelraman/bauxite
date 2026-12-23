apt-get install -y certbot python3-certbot-nginx
# the domain's DNS must already point at this server
certbot --nginx -d "$DOMAIN" --non-interactive --agree-tos -m "$LE_EMAIL" --redirect --keep-until-expiring
# certbot edited the site for HTTPS; make sure Nginx still accepts it
nginx -t
systemctl reload nginx
systemctl is-active --quiet nginx || { echo "Nginx isn't running" >&2; exit 1; }
# the certbot package renews on a systemd timer; make sure it's on
systemctl enable --now certbot.timer
systemctl list-timers certbot.timer --no-pager
# a renewal against the Let's Encrypt staging server, nothing is changed
certbot renew --dry-run --cert-name "$DOMAIN"
