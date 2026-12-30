# @include delete-vars
command -v nginx >/dev/null || { echo "Nginx isn't installed"; exit 0; }
old=$(mktemp -d)
logs=""
# keeps a copy (links stay links), so a rejected change can be undone
take() {
  cp -a --parents "$1" "$old"
  rm -f -- "$1"
  echo "Removed $1"
}
undo() {
  put_back "$old"
  fail "Nginx rejects its configuration without $NAME (see above), so its site was put back"
}
sites=$(app_sites "$APP_DIR")
while IFS= read -r f; do
  [ -n "$f" ] || continue
  logs="$logs $(sed -nE 's#^[[:space:]]*(access|error)_log[[:space:]]+(/var/log/[^;[:space:]]+).*#\2#p' "$f" | tr '\n' ' ')"
  for l in /etc/nginx/sites-enabled/*; do
    if [ -L "$l" ] && [ "$(readlink -f "$l")" = "$f" ]; then take "$l"; fi
  done
  take "$f"
done <<< "$sites"
for s in /etc/nginx/snippets/"$NAME"-php.conf /etc/nginx/snippets/"$NAME"-reverb.conf; do
  [ -f "$s" ] || continue
  used=$(grep -rlF "$s" /etc/nginx 2>/dev/null | grep -vxF "$s" || true)
  if [ -n "$used" ]; then echo "Keeping $s: $used still includes it" >&2; else take "$s"; fi
done
nginx -t || undo
rm -rf "$old"
systemctl reload nginx
[ -n "$sites" ] || echo "No Nginx site serves $APP_DIR"
# logs of its own, not ones other sites write to
for l in $logs; do
  case "$l" in /var/log/nginx/access.log|/var/log/nginx/error.log) continue ;; esac
  if ! grep -rqF "$l" /etc/nginx; then rm_log "$l"; fi
done
