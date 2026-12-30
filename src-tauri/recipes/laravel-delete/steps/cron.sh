# @include delete-vars
found=""
for f in /etc/cron.d/*; do
  [ -f "$f" ] && [ ! -L "$f" ] || continue
  [ -n "$(app_lines "$APP_DIR" 1 "$f")" ] || continue
  found=1
  rest=$(app_lines "$APP_DIR" 0 "$f")
  # only comments and variables left: the whole file was this project's
  if printf '%s\n' "$rest" | grep -vE '^[[:space:]]*(#.*|[A-Za-z_]+[[:space:]]*=.*)?$' >/dev/null; then
    printf '%s\n' "$rest" > "$f"
    echo "Took its lines out of $f"
  else
    rm -f -- "$f"
    echo "Removed $f"
  fi
done
# and in the crontabs of root, the web server and the project's user
for u in $(printf '%s\n' root www-data "$(stat -c %U "$APP_DIR" 2>/dev/null || true)" $APP_USER | sort -u); do
  id "$u" >/dev/null 2>&1 && command -v crontab >/dev/null || continue
  tab=$(crontab -u "$u" -l 2>/dev/null || true)
  [ -n "$(printf '%s\n' "$tab" | app_lines "$APP_DIR" 1)" ] || continue
  found=1
  printf '%s\n' "$tab" | app_lines "$APP_DIR" 0 | crontab -u "$u" -
  echo "Took its lines out of $u's crontab"
done
[ -n "$found" ] || echo "No cron jobs for $APP_DIR"
