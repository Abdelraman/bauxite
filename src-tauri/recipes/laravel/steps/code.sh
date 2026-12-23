# @include laravel-vars
slug="$REPO"
slug="${slug%/}"
slug="${slug%.git}"
slug="${slug#https://}"
slug="${slug#http://}"
slug="${slug#git@github.com:}"
slug="${slug#github.com/}"
case "$slug" in
  */*/*|/*|*/|*[!A-Za-z0-9._/-]*) fail "The repository should look like owner/name or https://github.com/owner/name" ;;
  */*) ;;
  *) fail "The repository should look like owner/name or https://github.com/owner/name" ;;
esac
url="https://github.com/$slug.git"
GROUP=$(id -gn "$OWNER")
export GIT_TERMINAL_PROMPT=0
# the token reaches git through the environment only: it's not on the command line or in .git/config
git_owner() {
  env -u APP_USER_PASSWORD -u DB_ROOT_PASSWORD -u DB_PASSWORD -u S3_SECRET -u REVERB_APP_SECRET -u REDIS_SERVER_PASSWORD runuser -u "$OWNER" -- git -c credential.helper= \
    -c credential.helper='!f() { test "$1" = get || return 0; echo username=x-access-token; echo "password=$GITHUB_TOKEN"; }; f' "$@"
}
mkdir -p "$BASE_DIR"
if [ -d "$APP_DIR/.git" ]; then
  echo "Updating $APP_DIR from $slug ($BRANCH)"
  chown -R "$OWNER:$GROUP" "$APP_DIR"
  git_owner -C "$APP_DIR" remote set-url origin "$url"
  git_owner -C "$APP_DIR" fetch --prune origin "$BRANCH"
  git_owner -C "$APP_DIR" checkout -f -B "$BRANCH" FETCH_HEAD
else
  if [ -e "$APP_DIR" ] && [ -n "$(ls -A "$APP_DIR")" ]; then
    fail "$APP_DIR already has files and isn't a git checkout; empty it or pick another project name"
  fi
  mkdir -p "$APP_DIR"
  chown "$OWNER:$GROUP" "$APP_DIR"
  echo "Cloning $slug ($BRANCH) into $APP_DIR"
  git_owner clone --branch "$BRANCH" "$url" "$APP_DIR"
fi
git_owner -C "$APP_DIR" log -1 --format='Now at %h %s (%an, %ar)'
