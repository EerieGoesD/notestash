#!/bin/bash
# Builds the Mac App Store package: the signed universal .app, checked, then
# wrapped in a signed .pkg for Transporter.
# (app-related/apple/app_store_requirements.txt, SECTION 20)
set -euo pipefail
cd "$(dirname "$0")/.."

APP_ID="R8G3Q53T4G.com.eeriegoesd.notestash"
# Certificate hashes from `security find-identity -v`.
APP_SIGN="A031462F3BA6A12574FDD4115E735CFA1F000875"     # Apple Distribution
PKG_SIGN="C5F9A8C0534ADC8906B27DFACC19D3B9F884B9EB"     # 3rd Party Mac Developer Installer
PROFILE="src-tauri/embedded.provisionprofile"
OUT="src-tauri/target/universal-apple-darwin/release/bundle/macos"
APP="$OUT/NoteStash.app"
PKG="$OUT/NoteStash.pkg"

if [ ! -f "$PROFILE" ]; then
  echo "Missing $PROFILE: download the Mac App Store Connect profile and move it there first."
  exit 1
fi
INSIDE=$(security cms -D -i "$PROFILE" 2>/dev/null | plutil -extract 'Entitlements.com\.apple\.application-identifier' raw -o - - || true)
if [ "$INSIDE" != "$APP_ID" ]; then
  echo "$PROFILE is for '$INSIDE', not $APP_ID."
  exit 1
fi
xattr -c "$PROFILE"

# A .app left behind by an earlier package step can belong to root, and then
# the build cannot replace it.
rm -rf "$APP" "$PKG"

APPLE_SIGNING_IDENTITY="$APP_SIGN" npx tauri build --bundles app --target universal-apple-darwin \
  --config src-tauri/tauri.appstore.conf.json

if [ ! -d "$APP" ]; then
  echo "The build did not produce $APP"
  exit 1
fi

# Downloaded-file flags are refused by App Store Connect (error 91109).
xattr -cr "$APP"

echo "--- checks"
echo "version: $(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$APP/Contents/Info.plist") build $(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$APP/Contents/Info.plist")"
echo "category: $(/usr/libexec/PlistBuddy -c 'Print :LSApplicationCategoryType' "$APP/Contents/Info.plist")"
ls "$APP/Contents/embedded.provisionprofile" >/dev/null && echo "profile: embedded"
codesign -d --entitlements - --xml "$APP" 2>/dev/null | plutil -p - | grep -E "sandbox|network|user-selected|application-identifier|team-identifier"
if xattr -lr "$APP" | grep -q quarantine; then echo "quarantine flag still on the app"; exit 1; fi

xcrun productbuild --sign "$PKG_SIGN" --component "$APP" /Applications "$PKG"
echo "--- done: $PKG"
