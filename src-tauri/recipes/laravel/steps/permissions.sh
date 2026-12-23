# @include laravel-vars
GROUP=$(id -gn "$OWNER")
chown -R "$OWNER:$GROUP" "$APP_DIR"
# the project user can write, its group (Nginx) can only read, others get nothing
chmod -R u=rwX,g=rX,o= "$APP_DIR"
# only PHP, running as the project user, needs the secrets (as that user: a symlinked .env can't
# make root change another file; chown/chmod -R above don't follow links)
as_owner chmod 600 "$APP_DIR/.env"
# the uploaded files stay private too
if [ -n "$FILES" ]; then
  while IFS=$'\t' read -r src rel key <&3; do as_owner chmod 600 "$APP_DIR/$rel" 2>/dev/null || true; done 3< "$FILES"
fi
# files PHP creates in storage stay in the group, so Nginx can serve public uploads
find "$APP_DIR/storage" "$APP_DIR/bootstrap/cache" -type d -exec chmod g+s {} +
# Nginx workers pick up their new group on reload
systemctl reload nginx
runuser -u www-data -- test -r "$APP_DIR/public/index.php" \
  || fail "Nginx (www-data) can't read $APP_DIR/public/index.php; check the permissions of $BASE_DIR"
ls -la "$APP_DIR"
