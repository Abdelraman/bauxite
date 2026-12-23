# @include laravel-vars
resolve_runtime
if [ "$RT" = php-fpm ]; then
  old_progs=$(remove_old_octane_files)
  had=""
  if [ -n "$(octane_block "$SUP_FILE")" ]; then
    had=1
    others=$(mktemp)
    sup_section "$SUP_FILE" "$OCTANE_PROG" 0 > "$others"
    write_sup_file "$others" /dev/null
    rm -f "$others"
    echo "Removed Octane from $SUP_FILE"
  fi
  if [ -n "$had$old_progs" ]; then
    supervisorctl reread
    # stops Octane (only it: the project's other programs keep running)
    progs="$old_progs"
    if [ -n "$had" ]; then progs="$progs $OCTANE_PROG $OLD_OCTANE_PROG"; fi
    # shellcheck disable=SC2086
    sup_update $progs
    echo "Stopped Octane"
  fi
  if [ -e "$OCTANE_LOG" ]; then
    rm -f "$OCTANE_LOG"
    echo "Removed $OCTANE_LOG"
  fi
else
  if [ -e "$POOL_FILE" ]; then
    users=$(grep -rlF "$SOCK" /etc/nginx/sites-enabled/ /etc/nginx/snippets/ /etc/nginx/conf.d/ 2>/dev/null || true)
    if [ -n "$users" ]; then
      echo "Keeping the PHP-FPM pool $POOL_FILE: still used by $users" >&2
    else
      rm -f "$POOL_FILE"
      "php-fpm$PHPV" -t
      systemctl reload "php$PHPV-fpm"
      echo "Removed the PHP-FPM pool $POOL_FILE"
    fi
  fi
fi
# FrankenPHP's binary lives in the project folder: remove it unless FrankenPHP still serves the project
if [ "$SERVER" != frankenphp ]; then
  if [ -e "$APP_DIR/frankenphp" ]; then
    if [ -d "$APP_DIR/.git" ] && as_owner git -C "$APP_DIR" ls-files --error-unmatch frankenphp >/dev/null 2>&1; then
      echo "Keeping $APP_DIR/frankenphp: it's part of the repository"
    else
      rm -f "$APP_DIR/frankenphp"
      echo "Removed $APP_DIR/frankenphp"
    fi
  fi
  ex="$APP_DIR/.git/info/exclude"
  if [ -f "$ex" ] && grep -qxF /frankenphp "$ex"; then
    sed -i '\#^/frankenphp$#d' "$ex"
    echo "Removed /frankenphp from $ex"
  fi
fi
mkdir -p /etc/termy
printf '# written by Termy: the PHP runtime its Laravel recipes keep for %s\nruntime=%s\nport=%s\nenv=%s\n' "$NAME" "$RT" "$OPORT" "$SUP_ENV" > "$RT_FILE"
echo "$NAME runs on $RT (recorded in $RT_FILE)"
