# @include delete-vars
command -v supervisorctl >/dev/null || { echo "Supervisor isn't installed"; exit 0; }
old=$(mktemp -d)
progs=""
logs=""
for f in /etc/supervisor/conf.d/*.conf; do
  [ -f "$f" ] || continue
  mine=$(sup_sections "$APP_DIR" 1 "$f")
  [ -n "$mine" ] || continue
  names=$(printf '%s\n' "$mine" | sed -nE 's/^[[:space:]]*\[[a-z-]+:([^]]+)\].*/\1/p')
  progs="$progs $names"
  logs="$logs $(printf '%s\n' "$mine" | awk '
    /^[ \t]*\[/ { n = $0; sub(/^[^:]*:/, "", n); sub(/\].*/, "", n) }
    /^[ \t]*std(out|err)_logfile[ \t]*=/ { v = $0; sub(/^[^=]*=[ \t]*/, "", v); sub(/[ \t].*/, "", v); gsub(/%\(program_name\)s/, n, v); print v }')"
  cp -a --parents "$f" "$old"
  rest=$(sup_sections "$APP_DIR" 0 "$f")
  # other projects' programs in the same file stay
  if printf '%s\n' "$rest" | grep '^[[:space:]]*\[' >/dev/null; then
    printf '%s\n' "$rest" > "$f"
    echo "Took" $names "out of $f"
  else
    rm -f -- "$f"
    echo "Removed $f"
  fi
done
if [ -z "$progs" ]; then
  rm -rf "$old"
  echo "Supervisor runs nothing in $APP_DIR"
  exit 0
fi
systemctl is-active --quiet supervisor || systemctl start supervisor
out=$(supervisorctl reread 2>&1) || out="ERROR $out"
echo "$out"
case "$out" in
  *ERROR*)
    put_back "$old"
    fail "Supervisor rejects its configuration without $NAME, so its files were put back" ;;
esac
rm -rf "$old"
# only these: programs of other projects keep running. A name Supervisor doesn't know makes update fail
known=$({ supervisorctl avail; supervisorctl status; } 2>/dev/null | awk '{ sub(/:.*/, "", $1); print $1 }' | sort -u || true)
for p in $progs; do
  if printf '%s\n' "$known" | grep -xF -- "$p" >/dev/null; then supervisorctl update "$p"; fi
done
for l in $logs; do
  if ! grep -qsF "$l" /etc/supervisor/conf.d/*.conf; then rm_log "$l"; fi
done
echo "Stopped and removed:" $progs
