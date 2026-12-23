# @include laravel-vars
if id "$OWNER" >/dev/null 2>&1; then
  echo "User $OWNER already exists"
else
  useradd --system --create-home --home-dir "/home/$OWNER" --shell /bin/bash --user-group "$OWNER"
  echo "Created user $OWNER"
fi
# SSH login as the project user, with its own password (through stdin: not in the process list)
[ -n "$APP_USER_PASSWORD" ] || fail "Fill in the Linux user password"
usermod -s /bin/bash "$OWNER"
mkdir -p "/home/$OWNER"
chown "$OWNER:$(id -gn "$OWNER")" "/home/$OWNER"
printf '%s:%s\n' "$OWNER" "$APP_USER_PASSWORD" | chpasswd
echo "$OWNER can log in over SSH with its password"
if command -v sshd >/dev/null; then
  pa=$(sshd -T -C "user=$OWNER,host=localhost,addr=127.0.0.1" 2>/dev/null | awk '$1 == "passwordauthentication" { print $2 }')
  if [ "$pa" = no ]; then
    echo "Warning: this server's SSH doesn't accept passwords (PasswordAuthentication no), so the project host won't connect until you allow it or add a key." >&2
  fi
fi
# Nginx reads the project through the project user's group
usermod -aG "$(id -gn "$OWNER")" www-data
id "$OWNER"
id www-data
