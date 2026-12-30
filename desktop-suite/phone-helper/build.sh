#!/bin/bash
# Builds helper.jar, which src-tauri/src/helper.rs embeds in the app. Needs the Android SDK and Java.
# The jar is committed, so this is only needed after changing one of the Java files.
set -euo pipefail
cd "$(dirname "$0")"
sdk=${ANDROID_HOME:-$HOME/Library/Android/sdk}
tools=$(ls -d "$sdk"/build-tools/* | sort -V | tail -1)
platform=$(ls -d "$sdk"/platforms/* | sort -V | tail -1)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/stubs"
javac --release 8 -Xlint:-options -cp "$platform/android.jar" -d "$work/stubs" $(find stubs -name '*.java')
javac --release 8 -Xlint:-options -cp "$platform/android.jar:$work/stubs" -d "$work" *.java
"$tools/d8" --release --min-api 26 --lib "$platform/android.jar" --classpath "$work/stubs" --output "$work" "$work"/*.class
touch -t 202001010000 "$work/classes.dex"
rm -f helper.jar
(cd "$work" && TZ=UTC zip -qX9 helper.jar classes.dex)
mv "$work/helper.jar" helper.jar
shasum -a 256 helper.jar
