# @include delete-vars
[ -n "$CERTS" ] || { echo "Its sites have no Let's Encrypt certificate"; exit 0; }
command -v certbot >/dev/null || { echo "certbot isn't installed"; exit 0; }
for c in $CERTS; do
  [ -d "/etc/letsencrypt/live/$c" ] || { echo "The certificate $c is already gone"; continue; }
  # another site, or a mail server, may use the same one
  used=$(grep -rlsF "/etc/letsencrypt/live/$c/" /etc --exclude-dir=letsencrypt | tr '\n' ' ' || true)
  if [ -n "$used" ]; then
    echo "Keeping the certificate $c: $used still uses it" >&2
    continue
  fi
  certbot delete --cert-name "$c" --non-interactive
done
