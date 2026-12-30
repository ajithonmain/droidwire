#!/bin/bash
# Packs the app that `npm run build` made into release/Droidwire-Suite-<version>-arm64.dmg, with SHA256SUMS next to it.
# It does not build or change the app, so the disk image holds exactly the build that was tested.
set -euo pipefail
cd "$(dirname "$0")/.."

app="src-tauri/target/release/bundle/macos/Droidwire Suite.app"
[ -d "$app" ] || { echo "No app yet. Run: npm run build" >&2; exit 1; }
codesign --verify --deep --strict "$app"

version=$(/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$app/Contents/Info.plist")
[ "$version" = "$(node -p "require('./package.json').version")" ] || { echo "The app is $version, package.json is not. Build again." >&2; exit 1; }

name="Droidwire-Suite-$version-arm64.dmg"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
ditto "$app" "$stage/Droidwire Suite.app"
ln -s /Applications "$stage/Applications"

mkdir -p release
hdiutil create -quiet -ov -volname "Droidwire Suite" -srcfolder "$stage" -fs HFS+ -format UDZO "release/$name"
hdiutil verify -quiet "release/$name"
cd release && shasum -a 256 "$name" | tee SHA256SUMS
