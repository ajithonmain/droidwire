# Licensing

Droidwire's own source code is licensed under the **MIT License** (`LICENSE`, (c) 2026 Ajith M Jose). MIT covers only that code. Droidwire Suite also contains third-party programs and libraries under their **own** licenses. This document says which, and what each requires. It is not legal advice. The Electron versions up to 1.4.1 are described in [electron/LICENSING.md](electron/LICENSING.md).

The summary [THIRD-PARTY-NOTICES.md](../desktop-suite/THIRD-PARTY-NOTICES.md) and the full texts, `THIRD-PARTY-LICENSES.txt`, are inside the app and shown under **Droidwire > Licenses…**. The full texts are generated at every build from what is really built in: the Rust crates, the JavaScript packages and the native programs.

## What is distributed

| Component | License | How the obligation is met |
|---|---|---|
| **adb** (AOSP platform-tools 37.0.0, built from source by `native/build.sh`) | Apache-2.0 | License and notices included. Droidwire does not change the source; the build patches are those of [android-tools](https://github.com/nmeum/android-tools/tree/master/patches) |
| BoringSSL, {fmt}, zstd, LZ4, Brotli, PCRE2, Abseil, Protocol Buffers (inside adb) | Permissive (OpenSSL/ISC-style, MIT, BSD, Apache-2.0) | Texts included |
| **libusb** 1.0.29 | LGPL-2.1-or-later | A separate shared library in the app's Resources, so it can be replaced. Text, source address and build recipe provided |
| **scrcpy** 5.0.1 (official release, unmodified, shipped as "Droidwire Mirror") | Apache-2.0 | Text included |
| FFmpeg 9.0.2 and libusb 1.0.30 (inside scrcpy) | LGPL-2.1-or-later | Texts included. To change them, rebuild scrcpy with its `release/build_macos.sh` and replace the program in Resources |
| SDL 3.4.18, dav1d 1.5.4 (inside scrcpy) | Zlib, BSD-2-Clause | Texts included |
| Rust crates (Tauri, Tokio, rusqlite and their dependencies) | Mostly MIT or Apache-2.0, some MPL-2.0 | Texts included. The MPL crates are used unmodified and their source addresses are listed |
| JavaScript packages (React, qrcode, the Tauri API and their dependencies) | MIT, ISC | Texts included |
| `droidwire-thumb`, `helper.jar` | MIT (Droidwire's own code) | - |

Not bundled: Google's prebuilt platform-tools, Homebrew libraries, libmtp, and a separate ffmpeg program (one the user installed is used only for stills of videos macOS cannot decode).

## Why adb is built from source

Google's prebuilt `platform-tools` come under the Android SDK License Agreement, whose section 3.4 does not allow redistribution (https://developer.android.com/studio/terms). The adb **source** in AOSP is Apache-2.0, which does, provided the license and notices accompany it. Do not switch to bundling Google's binary because other apps do it.

## Artwork, name and fonts

- **Logo and icons** are derived from the Android robot, which Google allows under Creative Commons Attribution 3.0 with this line: *"The Android robot is reproduced or modified from work created and shared by Google and used according to terms described in the Creative Commons 3.0 Attribution License."* It is in the README and in the app's notices, together with "Android is a trademark of Google LLC".
- **Name:** "Droidwire" contains "Droid", a word other companies have used as a trademark. Whether that matters is a legal question for the owner; no conclusion is drawn here.
- **Fonts:** none are bundled; the app names Inter and falls back to system fonts.
- **Icons in the app** are SVG written for this project. Icons of phone apps are read from the phone and are not distributed.

## Sources

Addresses and SHA-256 sums of adb, libusb and scrcpy are in `native/versions.env`, the build recipe in `native/build.sh`. Droidwire's own source is this repository.
