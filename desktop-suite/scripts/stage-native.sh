#!/bin/bash
# Puts adb, libusb, the video thumbnail helper and scrcpy into resources/, from where tauri bundles them.
# Input: the output of `bash ../native/build.sh`, which compiles pinned sources, and the pinned scrcpy release, which
# ../native/scrcpy.sh fetches. Nothing comes from Homebrew or the PATH.
set -euo pipefail
cd "$(dirname "$0")/.."
NATIVE="$(cd ../native && pwd)"
OUT="${NATIVE_OUT:-$NATIVE/.out}"
PREFIX="${NATIVE_PREFIX:-$OUT/prefix}"
RES=resources
STAGED="libusb-1.0.0.dylib adb droidwire-thumb"

for f in "$PREFIX/bin/adb" "$PREFIX/lib/libusb-1.0.0.dylib" "$OUT/thumb/droidwire-thumb"; do
  [ -f "$f" ] || { echo "error: $f is missing. Run: bash native/build.sh" >&2; exit 1; }
done
LIBUSB="$(otool -L "$PREFIX/bin/adb" | awk '/libusb/ {print $1; exit}')"
[ -n "$LIBUSB" ] || { echo "error: could not read adb's libusb install name" >&2; exit 1; }

mkdir -p "$RES"
# Remove first: overwriting a signed program in place can make macOS kill the next copy that runs
for f in $STAGED; do rm -f "${RES:?}/$f"; done
cp "$PREFIX/lib/libusb-1.0.0.dylib" "$PREFIX/bin/adb" "$OUT/thumb/droidwire-thumb" "$RES/"
for f in $STAGED; do chmod 755 "$RES/$f"; done
# Debug symbols carry this machine's folder names
for f in $STAGED; do strip -S -x "$RES/$f" 2>/dev/null || true; done
install_name_tool -id @loader_path/libusb-1.0.0.dylib "$RES/libusb-1.0.0.dylib"
install_name_tool -change "$LIBUSB" @loader_path/libusb-1.0.0.dylib "$RES/adb"
for f in $STAGED; do codesign -f -s - "$RES/$f"; done

# scrcpy stays byte for byte as released. macOS shows the file name in the Dock, and the icon beside it.
bash "$NATIVE/scrcpy.sh"
rm -rf "${RES:?}/mirror"
mkdir "$RES/mirror"
cp "$OUT/scrcpy/scrcpy" "$RES/mirror/Droidwire Mirror"
cp "$OUT/scrcpy/scrcpy-server" "$OUT/scrcpy/disconnected.png" "$RES/mirror/"
cp icons/dock/mirror.png "$RES/mirror/scrcpy.png"
cp icons/dock/desktop.png "$RES/mirror/desktop.png"
cp "$OUT/scrcpy/LICENSE" "$PREFIX/licenses/scrcpy-LICENSE.txt"
cp "$NATIVE/licences/SDL.txt" "$PREFIX/licenses/SDL-LICENSE.txt"
cp "$NATIVE/licences/dav1d.txt" "$PREFIX/licenses/dav1d-COPYING.txt"

node scripts/native-licences.mjs "$PREFIX/licenses" "$RES/NATIVE-LICENSES.txt"
bash "$NATIVE/verify.sh" "$RES"
for f in $STAGED; do codesign --verify "$RES/$f"; done
codesign --verify "$RES/mirror/Droidwire Mirror"
"$RES/adb" version | head -1
