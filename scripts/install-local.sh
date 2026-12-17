#!/usr/bin/env bash
# Builds Bauxite for this Mac with an ad-hoc signature (no Developer ID, no notarization, no update
# artifacts) and installs it into /Applications, replacing the existing copy. Also writes
# dist-local/Bauxite-<version>-arm64-local.zip for copying to another Mac. Nothing is uploaded.
set -euo pipefail
cd "$(dirname "$0")/.."

# "-" is codesign's ad-hoc identity; keeps a Developer ID in the keychain from being picked up.
export APPLE_SIGNING_IDENTITY=-
unset APPLE_ID APPLE_PASSWORD APPLE_TEAM_ID

npx tauri build --bundles app --config '{"bundle":{"createUpdaterArtifacts":false}}'

APP=src-tauri/target/release/bundle/macos/Bauxite.app
DEST=/Applications/Bauxite.app
VERSION=$(node -p "require('./package.json').version")
ZIP="dist-local/Bauxite-$VERSION-arm64-local.zip"

rm -rf "$DEST"
ditto "$APP" "$DEST"
xattr -dr com.apple.quarantine "$DEST" 2>/dev/null || true

# ditto keeps the signature, symlinks and extended attributes intact; plain zip or Finder can break the bundle
mkdir -p dist-local
rm -f "$ZIP"
ditto -c -k --keepParent "$APP" "$ZIP"

echo "Installed Bauxite $VERSION to $DEST"
echo "Portable copy: $ZIP"
echo "  On another Mac: unzip, move Bauxite.app to /Applications, then run"
echo "  xattr -dr com.apple.quarantine /Applications/Bauxite.app"
if pgrep -fq "/Applications/Bauxite.app/"; then echo "Bauxite is running: quit and reopen it to use the new build"; fi
