# Droidwire - Third-Party Notices

Droidwire is (c) 2026 Ajith M Jose and is released under the MIT License (see the
LICENSE file in the project repository: https://github.com/ajithonmain/droidwire).

Droidwire ships third-party software under its own licenses. This summary comes
first; the full license texts of everything bundled follow it below.

## Bundled programs and libraries

- **Android Debug Bridge (adb)** - built from the Android Open Source Project
  source (platform-tools 37.0.0) with the android-tools build system -
  Apache License 2.0. Droidwire does not redistribute Google's prebuilt SDK
  platform-tools binaries. adb statically includes BoringSSL, {fmt}, zstd, LZ4,
  Brotli, PCRE2, Abseil and Protocol Buffers (licenses below).
  https://source.android.com - https://github.com/nmeum/android-tools
- **libusb** 1.0.29 - LGPL-2.1 or later - https://github.com/libusb/libusb
- **scrcpy** 5.0.1 by Genymobile and Romain Vimont - Apache License 2.0 -
  https://github.com/Genymobile/scrcpy. Shows and controls the phone's screen. It is
  the official release, unmodified; its Mac program is shipped under the file name
  "Droidwire Mirror". It statically includes FFmpeg 9.0.2 (LGPL-2.1 or later),
  libusb 1.0.30 (LGPL-2.1 or later), SDL 3.4.18 (Zlib) and dav1d 1.5.4 (BSD-2-Clause).

libusb is shipped as a separate shared library (Resources folder). Per the LGPL
you may replace it with your own build of the same library; its source and the
exact build recipe (native/build.sh, pinned in native/versions.env) are in the
Droidwire repository.

To change the FFmpeg or libusb inside scrcpy, rebuild scrcpy with its own
release/build_macos.sh and replace "mirror/Droidwire Mirror" in the Resources folder.

## Rust crates in the app

- **Tauri** (MIT or Apache-2.0), **Tokio** (MIT), **rusqlite** (MIT) and their
  dependencies. See the full list and texts below.
- Some crates are under the **Mozilla Public License 2.0**. They are used
  unmodified; their source code is at the addresses listed below.

## JavaScript packages in the app

React, React DOM, qrcode, the Tauri API and their dependencies. See the full list and
texts below.

## Artwork and trademarks

The Android robot is reproduced or modified from work created and shared by
Google and used according to terms described in the Creative Commons 3.0
Attribution License (https://creativecommons.org/licenses/by/3.0/).

Android is a trademark of Google LLC. Droidwire is an independent project and
is not affiliated with or endorsed by Google.
