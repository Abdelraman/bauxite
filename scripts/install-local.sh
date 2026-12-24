#!/usr/bin/env bash
# Builds Bauxite for this Mac without notarization or update artifacts and installs it into
# /Applications, replacing the existing copy. Also writes dist-local/Bauxite-<version>-arm64-local.zip
# for copying to another Mac. Nothing is uploaded.
#
# Signed with the Developer ID in the keychain when there is one: macOS then knows every build as the
# same app (bundle id + team), so what was allowed for Bauxite (Keychain access to the SSH vault with
# "Always Allow") carries over to the next build. Signed here in one codesign pass without Apple's
# timestamp (which only notarization needs); Tauri itself builds with an ad-hoc signature. Without a
# Developer ID the ad-hoc signature stays, which macOS sees as a new app on every build: the Keychain
# asks again.
set -euo pipefail
cd "$(dirname "$0")/.."

IDENTITY=$(security find-identity -v -p codesigning 2>/dev/null | sed -n 's/.*"\(Developer ID Application: [^"]*\)".*/\1/p' | head -n 1)

# "-" is codesign's ad-hoc identity: Tauri doesn't sign with the Developer ID (or ask Apple's timestamp
# server) and, without APPLE_ID, doesn't notarize. The bundle is re-signed below.
export APPLE_SIGNING_IDENTITY=-
unset APPLE_ID APPLE_PASSWORD APPLE_TEAM_ID

npx tauri build --bundles app --config '{"bundle":{"createUpdaterArtifacts":false}}'

APP=src-tauri/target/release/bundle/macos/Bauxite.app
if [ -n "$IDENTITY" ]; then
  echo "Signing with $IDENTITY (one pass, no timestamp, not notarized)"
  codesign --force --deep --options runtime --timestamp=none --entitlements src-tauri/Entitlements.plist --sign "$IDENTITY" "$APP"
else
  echo "No Developer ID in the keychain: ad-hoc signature (the Keychain asks again after each build)"
fi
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
