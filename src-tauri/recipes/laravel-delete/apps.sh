# lists the Laravel apps on the server for the form, one line each, fields split by tabs. Changes nothing
# @include apps
clean() { tr '\t\n' '  ' | sed 's/ *$//'; }
for dir in $(app_dirs); do
  env="$dir/.env"
  name=$(basename "$dir")
  owner=$(stat -c %U "$dir/artisan")
  rt=""
  if [ -f "/etc/termy/$name.runtime" ]; then rt=$(sed -n 's/^runtime=//p' "/etc/termy/$name.runtime" | tail -n 1); fi
  kb=$(timeout 8 du -sk "$dir" 2>/dev/null | cut -f1)
  dbwhy=$(db_keep "$dir" | clean)
  db=""
  dbuser=""
  if [ -z "$dbwhy" ]; then
    db=$(env_val "$env" DB_DATABASE)
    dbuser=$(env_val "$env" DB_USERNAME)
    case "$dbuser" in *[!A-Za-z0-9_-]*) dbuser="" ;; esac
  fi
  printf 'app\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
    "$dir" "$(app_domains "$dir" | clean)" "$(app_certs "$dir" | clean)" "$(env_val "$env" APP_ENV | clean)" "$rt" "$kb" \
    "$owner" "$(user_keep "$dir" "$owner" | clean)" "$db" "$dbuser" "$dbwhy"
done
echo end
