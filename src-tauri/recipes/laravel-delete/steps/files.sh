# @include delete-vars
[ -e "$APP_DIR" ] || { echo "$APP_DIR is already gone"; exit 0; }
for d in $(other_apps "$APP_DIR"); do
  case "$d" in "$APP_DIR"/*) fail "Another project, $d, is inside this one" ;; esac
done
# links inside are removed, never followed; another disk mounted inside is left alone
rm -rf --one-file-system -- "$APP_DIR"
echo "Deleted $APP_DIR"
