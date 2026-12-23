# @include laravel-vars
if [ -z "$FILES" ]; then echo "No files picked"; exit 0; fi
cd "$APP_DIR"
# check every row before writing any
while IFS=$'\t' read -r src rel key <&3; do
  check_rel "$rel"
  [ -z "$key" ] || case "$key" in
    [A-Z_]*[!A-Z0-9_]*|[!A-Z_]*) fail "$key: an .env key uses uppercase letters, digits and _, e.g. FIREBASE_CREDENTIALS" ;;
  esac
done 3< "$FILES"
while IFS=$'\t' read -r src rel key <&3; do
  # as the project user: a link they planted can't make root write somewhere else
  as_owner mkdir -p "$(dirname "$rel")"
  as_owner sh -c 'umask 077; cat > "$1"' sh "$rel" < "$src"
  as_owner chmod 600 "$rel"
  echo "Wrote $APP_DIR/$rel ($(wc -c < "$src" | tr -d ' ') bytes)"
  if [ -n "$key" ]; then
    set_env "$key" "$rel"
    echo "  set $key=$rel in .env"
  fi
done 3< "$FILES"
