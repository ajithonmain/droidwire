#!/bin/bash
# Builds dwwin, the window-bounds helper (Swift, macOS system frameworks only). Output: native/.out/mirror-win/dwwin.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/../versions.env"
OUT="${NATIVE_OUT:-$HERE/../.out}/mirror-win"
ARCH="${NATIVE_ARCH:-arm64}"
mkdir -p "$OUT"
command -v swiftc >/dev/null || { echo "error: swiftc not found (install Xcode command line tools)" >&2; exit 1; }
swiftc -O -target "$ARCH-apple-macos$DEPLOYMENT_TARGET" -file-compilation-dir /droidwire/native/mirror-win \
  -debug-prefix-map "$HERE=/droidwire/native/mirror-win" -o "$OUT/dwwin" "$HERE/dwwin.swift"
codesign -f -s - --identifier com.droidwire.dwwin "$OUT/dwwin"
echo "built $OUT/dwwin"
shasum -a 256 "$OUT/dwwin"
