# @include delete-vars
[ -n "$APP_USER" ] || { echo "No Linux user to delete"; exit 0; }
id "$APP_USER" >/dev/null 2>&1 || { echo "The Linux user $APP_USER is already gone"; exit 0; }
why=$(user_keep "$APP_DIR" "$APP_USER")
[ -z "$why" ] || fail "The Linux user $APP_USER has to stay: $why"
group=$(id -gn "$APP_USER")
if command -v crontab >/dev/null; then crontab -r -u "$APP_USER" 2>/dev/null || true; fi
# whatever it still runs: a login, a stray worker
pkill -TERM -u "$APP_USER" || true
for i in 1 2 3 4 5; do pgrep -u "$APP_USER" >/dev/null || break; sleep 1; done
pkill -KILL -u "$APP_USER" || true
sleep 1
# Nginx read the project through this group, and a group with members isn't removed with its user
if [ "$group" = "$APP_USER" ]; then gpasswd -d www-data "$group" >/dev/null 2>&1 || true; fi
rc=0
userdel -r "$APP_USER" || rc=$?
# 12: the user is gone, but not all of its home
[ "$rc" = 0 ] || [ "$rc" = 12 ] || fail "Couldn't delete the Linux user $APP_USER"
if [ "$group" = "$APP_USER" ] && getent group "$group" >/dev/null; then groupdel "$group"; fi
if [ -d "/home/$APP_USER" ]; then echo "/home/$APP_USER wasn't fully removed" >&2; fi
if command -v nginx >/dev/null; then systemctl reload nginx || true; fi
echo "Deleted the Linux user $APP_USER and /home/$APP_USER"
