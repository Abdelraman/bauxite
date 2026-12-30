SITE_BACKUPS=/var/backups/nginx-sites
# keep a copy of a site file before it's edited, outside /etc/nginx so Nginx never loads it; a file
# that is still the same as its newest copy isn't copied again
backup_site() {
  local conf=$1 name last to n=""
  name=$(basename "$conf")
  mkdir -p "$SITE_BACKUPS"
  chmod 700 "$SITE_BACKUPS"
  last=$(find "$SITE_BACKUPS" -maxdepth 1 -type f -name "$name.[0-9]*-[0-9]*" | sort | tail -n 1)
  if [ -n "$last" ] && cmp -s "$conf" "$last"; then
    echo "$conf is already backed up in $last"
    return 0
  fi
  to="$SITE_BACKUPS/$name.$(date +%Y%m%d-%H%M%S)"
  # two copies in the same second: the earlier one stays
  while [ -e "$to${n:+-$n}" ]; do n=$((n + 1)); done
  to="$to${n:+-$n}"
  cat "$conf" > "$to"
  echo "Backed up $conf to $to"
}
