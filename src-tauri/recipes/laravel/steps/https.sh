# @include laravel-vars
if [ -z "$NGINX" ] || [ -z "$DOMAIN" ]; then
  echo "The Nginx site is off, so there's no site to set up HTTPS for"
  exit 0
fi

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
command -v certbot >/dev/null || fail "HTTPS is on, but certbot isn't installed, so $DOMAIN is served over http only.
Run the PHP + Nginx + MariaDB recipe with Let's Encrypt on for $DOMAIN, then this recipe again (or turn HTTPS off)."
cert="/etc/letsencrypt/live/$DOMAIN/fullchain.pem"
if [ -s "$cert" ]; then echo "Using the existing certificate for $DOMAIN"; else echo "Getting a certificate for $DOMAIN"; fi
# certbot's account normally comes from the LEMP recipe; without one, register without an email
reg=""
find /etc/letsencrypt/accounts -name regr.json 2>/dev/null | grep -q . || reg="--register-unsafely-without-email"
# reuses a certificate that isn't close to expiring and (re)adds the HTTPS lines to the site
# --expand: a certificate for the domain alone gets www added (same name, same files)
if ! certbot --nginx $(printf -- '-d %s ' $SITE_NAMES) --expand --non-interactive --agree-tos $reg --redirect --keep-until-expiring; then
  # certbot undoes its temporary changes, but the site must keep being served over http
  nginx -t && systemctl reload nginx
  fail "certbot couldn't get a certificate for $SITE_NAMES, so it has no HTTPS site: https://$DOMAIN is answered by another site on this server, if it has one.
Check that the DNS (A and AAAA records) of $SITE_NAMES points at this server only and port 80 is open.
Behind Cloudflare's proxy (orange cloud), set the records to DNS only while certbot runs, then turn the proxy back on with SSL/TLS set to Full (strict).
Then run this recipe again."
fi
# names without an HTTPS site of their own (www., the server's IP, a domain not set up yet) would get the
# first HTTPS site Nginx loaded, often another project's: a default HTTPS server refuses them instead
dflt=/etc/nginx/sites-available/000-termy-default-ssl
dflt_link=/etc/nginx/sites-enabled/000-termy-default-ssl
if [ ! -e "$dflt_link" ]; then
  other=$(grep -lE '^[[:space:]]*listen[^;#]*443[^;#]*default_server' /etc/nginx/sites-enabled/* /etc/nginx/conf.d/*.conf 2>/dev/null || true)
  ngv=$(nginx -v 2>&1 | sed -n 's#.*nginx/##p')
  if [ -n "$other" ]; then
    echo "HTTPS default server: already set in $other"
  elif [ "$(printf '1.19.4\n%s\n' "$ngv" | sort -V | sed -n 1p)" != 1.19.4 ]; then
    echo "Nginx $ngv can't refuse unknown names on HTTPS (needs 1.19.4+): names without a site of their own get the first HTTPS site" >&2
  else
    cat > "$dflt" <<'NGINX'
# written by Termy's Laravel recipe: HTTPS requests for a name no site on this server has
# (www., the server's IP, a domain not set up yet) are refused instead of getting another project's site
server {
    listen 443 ssl default_server;
    listen [::]:443 ssl default_server;
    ssl_reject_handshake on;
}
NGINX
    ln -sf "$dflt" "$dflt_link"
    if ngerr=$(nginx -t 2>&1); then
      echo "Added $dflt: HTTPS requests for names without a site of their own are refused"
    else
      rm -f "$dflt_link" "$dflt"
      echo "Couldn't add the default HTTPS server, left it out:" >&2
      echo "$ngerr" >&2
    fi
  fi
fi
nginx -t
systemctl reload nginx
# an APP_URL left empty in the form follows the site to https
if [ -z "$APP_URL" ] && [ -s "$cert" ]; then
  cd "$APP_DIR"
  if as_owner grep -qxF "APP_URL='http://$DOMAIN'" .env; then
    as_owner sed -i "s#^APP_URL='http://$DOMAIN'\$#APP_URL='https://$DOMAIN'#" .env
    as_owner php artisan config:cache
    echo "APP_URL is now https://$DOMAIN"
    # the programs started in earlier steps still have the old config (this step runs last, so a
    # failed certificate doesn't skip them)
    if [ -e "$SUP_FILE" ]; then
      for prog in $(sup_programs "$SUP_FILE"); do
        echo "Restarting $prog for the new APP_URL"
        supervisorctl restart "$prog:*"
      done
    fi
  fi
fi
echo "https://$DOMAIN is live ($SITE_NAMES); certbot's timer renews the certificate"
