#!/bin/bash
# Fetches the official scrcpy release (the mirroring program) and refuses it unless every file matches versions.env.
# Output: native/.out/scrcpy. desktop-suite/scripts/stage-native.sh calls this; after the first time it needs no network.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=versions.env
source "$HERE/versions.env"
OUT="${NATIVE_OUT:-$HERE/.out}/scrcpy"
ARCHIVE="$HERE/.cache/scrcpy/$(basename "$SCRCPY_URL")"

matches() { [ -f "$1" ] && echo "$2  $1" | shasum -a 256 -c - >/dev/null 2>&1; }

if ! matches "$ARCHIVE" "$SCRCPY_SHA256"; then
  mkdir -p "$(dirname "$ARCHIVE")"
  curl -fsSL --retry 3 -o "$ARCHIVE.new" "$SCRCPY_URL"
  matches "$ARCHIVE.new" "$SCRCPY_SHA256" || { rm -f "$ARCHIVE.new"; echo "error: the scrcpy archive does not match versions.env" >&2; exit 1; }
  mv -f "$ARCHIVE.new" "$ARCHIVE"
fi
rm -rf "$OUT"
mkdir -p "$OUT"
# Its own adb stays behind: Droidwire tells scrcpy to use the adb built here
tar xzf "$ARCHIVE" -C "$OUT" --strip-components 1 --exclude '*/adb'
matches "$OUT/scrcpy" "$SCRCPY_CLIENT_SHA256" || { echo "error: unexpected scrcpy client" >&2; exit 1; }
matches "$OUT/scrcpy-server" "$SCRCPY_SERVER_SHA256" || { echo "error: unexpected scrcpy server" >&2; exit 1; }
echo "scrcpy $SCRCPY_VERSION verified"
