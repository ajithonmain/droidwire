#!/bin/bash
# Builds a tiny throwaway Android app (com.droidwire.installtest, one empty screen, no code, no permissions).
#   harness/make-apk.sh <output.apk>     Needs the Android SDK build tools and Java.
set -euo pipefail
out=$1
sdk=${ANDROID_HOME:-$HOME/Library/Android/sdk}
tools=$(ls -d "$sdk"/build-tools/* | sort -V | tail -1)
platform=$(ls -d "$sdk"/platforms/* | sort -V | tail -1)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cat > "$work/AndroidManifest.xml" <<'XML'
<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="com.droidwire.installtest"
    android:versionCode="1" android:versionName="1">
  <uses-sdk android:minSdkVersion="26" android:targetSdkVersion="34" />
  <application android:label="Droidwire test" android:hasCode="false">
    <activity android:name="android.app.Activity" android:exported="true">
      <intent-filter>
        <action android:name="android.intent.action.MAIN" />
        <category android:name="android.intent.category.LAUNCHER" />
      </intent-filter>
    </activity>
  </application>
</manifest>
XML
"$tools/aapt2" link -o "$work/raw.apk" -I "$platform/android.jar" --manifest "$work/AndroidManifest.xml"
"$tools/zipalign" 4 "$work/raw.apk" "$work/aligned.apk"
keytool -genkeypair -keystore "$work/key.jks" -storepass throwaway -keypass throwaway -alias test -keyalg RSA -validity 2 -dname CN=test 2>/dev/null
"$tools/apksigner" sign --ks "$work/key.jks" --ks-pass pass:throwaway --out "$out" "$work/aligned.apk"
rm -f "$out.idsig"
