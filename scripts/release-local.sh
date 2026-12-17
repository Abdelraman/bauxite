#!/usr/bin/env bash
# Builds, signs, notarizes and publishes the current package.json version from this Mac to
# github.com/Abdelraman/bauxite-releases, where installed copies pick it up through the updater.
#
# Credentials are read from ~/.apple-release.env (override with APPLE_RELEASE_ENV), shared with Claudy:
#   APPLE_ID=…  APPLE_APP_SPECIFIC_PASSWORD=…  APPLE_TEAM_ID=…
#   TAURI_SIGNING_PRIVATE_KEY_PATH=~/.tauri/bauxite.key  TAURI_SIGNING_PRIVATE_KEY_PASSWORD=…
#   [GH_TOKEN=…, defaults to `gh auth token`]
# Release notes: NOTES="Fixed X, added Y" npm run release:local
set -euo pipefail
cd "$(dirname "$0")/.."

REPO=Abdelraman/bauxite-releases
TARGET=aarch64-apple-darwin

ENV_FILE="${APPLE_RELEASE_ENV:-$HOME/.apple-release.env}"
if [ -f "$ENV_FILE" ]; then
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
fi
export GH_TOKEN="${GH_TOKEN:-$(gh auth token)}"
for v in GH_TOKEN APPLE_ID APPLE_APP_SPECIFIC_PASSWORD APPLE_TEAM_ID TAURI_SIGNING_PRIVATE_KEY_PATH TAURI_SIGNING_PRIVATE_KEY_PASSWORD; do
  [ -n "${!v:-}" ] || { echo "error: $v is not set (put it in $ENV_FILE)" >&2; exit 1; }
done
KEY="${TAURI_SIGNING_PRIVATE_KEY_PATH/#\~/$HOME}"
[ -f "$KEY" ] || { echo "error: update signing key not found at $KEY" >&2; exit 1; }

IDENTITY=$(security find-identity -v -p codesigning | sed -n 's/.*"\(Developer ID Application: [^"]*\)".*/\1/p' | head -n 1)
[ -n "$IDENTITY" ] || { echo "error: no Developer ID Application identity in the keychain" >&2; exit 1; }

# Names Tauri expects.
export APPLE_SIGNING_IDENTITY="$IDENTITY"
export APPLE_PASSWORD="$APPLE_APP_SPECIFIC_PASSWORD"
export TAURI_SIGNING_PRIVATE_KEY="$(cat "$KEY")"

VERSION=$(node -p "require('./package.json').version")
TAG="v$VERSION"
if gh release view "$TAG" --repo "$REPO" --json isDraft -q '.isDraft' 2>/dev/null | grep -q false; then
  echo "error: $TAG is already published. Run npm run version:bump first." >&2
  exit 1
fi
echo "Releasing $TAG, signed by $IDENTITY"

# beforeBuildCommand runs `npm run build` (tsc + vite); Tauri then signs, notarizes and staples.
npx tauri build --target "$TARGET"

BUNDLE="src-tauri/target/$TARGET/release/bundle"
APP_TGZ="$BUNDLE/macos/Bauxite.app.tar.gz"
DMG=$(ls "$BUNDLE"/dmg/*.dmg | head -n 1)
[ -f "$APP_TGZ" ] && [ -f "$APP_TGZ.sig" ] && [ -f "$DMG" ] || { echo "error: build output missing in $BUNDLE" >&2; exit 1; }

OUT=dist-local/release
rm -rf "$OUT" && mkdir -p "$OUT"
TGZ_NAME="Bauxite_${VERSION}_aarch64.app.tar.gz"
DMG_NAME="Bauxite_${VERSION}_aarch64.dmg"
cp "$APP_TGZ" "$OUT/$TGZ_NAME"
cp "$DMG" "$OUT/$DMG_NAME"
node scripts/make-latest-json.mjs "$VERSION" "https://github.com/$REPO/releases/download/$TAG/$TGZ_NAME" "$APP_TGZ.sig" "${NOTES:-}" > "$OUT/latest.json"

# Upload to a draft and publish only when every file is there, so the updater never sees a
# "latest" release without its latest.json.
gh release view "$TAG" --repo "$REPO" >/dev/null 2>&1 ||
  gh release create "$TAG" --repo "$REPO" --draft --title "$VERSION" --notes "${NOTES:-}"
gh release upload "$TAG" --repo "$REPO" --clobber "$OUT/$DMG_NAME" "$OUT/$TGZ_NAME" "$OUT/latest.json"
gh release edit "$TAG" --repo "$REPO" --draft=false --latest

echo "Published $TAG: https://github.com/$REPO/releases/tag/$TAG"
