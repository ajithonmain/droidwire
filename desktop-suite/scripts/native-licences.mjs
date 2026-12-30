// Writes the licence texts of adb, libusb and the thumbnail helper. Called by stage-native.sh; licences.mjs adds the rest.
//   node scripts/native-licences.mjs <folder with the texts collected by native/build.sh> <output file>
import fs from 'node:fs'
import path from 'node:path'

const [texts, output] = process.argv.slice(2)
const env = fs.readFileSync(new URL('../../native/versions.env', import.meta.url), 'utf8')
const versions = Object.fromEntries(
  env.split('\n').map(l => l.replace(/\s+#.*$/, '').trim()).filter(l => l && !l.startsWith('#')).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
)
const NATIVE = [
  { name: 'adb (Android Debug Bridge)', version: `platform-tools ${versions.ANDROID_TOOLS_VERSION}, built from AOSP source with android-tools`, license: 'Apache-2.0 (plus the third-party code below, statically linked)', files: ['android-tools-LICENSE.txt', 'aosp-adb-NOTICE.txt', 'aosp-libbase-NOTICE.txt'], source: versions.ANDROID_TOOLS_URL },
  { name: 'BoringSSL (inside adb)', version: 'vendored with android-tools', license: 'OpenSSL / ISC / SSLeay-style (see text)', files: ['aosp-boringssl-LICENSE.txt'], source: 'https://boringssl.googlesource.com/boringssl' },
  { name: '{fmt} (inside adb)', version: 'vendored with android-tools', license: 'MIT', files: ['aosp-fmtlib-LICENSE.txt'], source: 'https://github.com/fmtlib/fmt' },
  { name: 'libusb', version: versions.LIBUSB_VERSION, license: 'LGPL-2.1-or-later (shared library: you may replace it)', files: ['libusb-COPYING.txt'], source: versions.LIBUSB_URL },
  { name: 'zstd (inside adb)', version: versions.ZSTD_VERSION, license: 'BSD-3-Clause (dual-licensed; BSD option used)', files: ['zstd-LICENSE.txt'], source: versions.ZSTD_URL },
  { name: 'LZ4 (inside adb)', version: versions.LZ4_VERSION, license: 'BSD-2-Clause (library)', files: ['lz4-LICENSE.txt'], source: versions.LZ4_URL },
  { name: 'Brotli (inside adb)', version: versions.BROTLI_VERSION, license: 'MIT', files: ['brotli-LICENSE.txt'], source: versions.BROTLI_URL },
  { name: 'PCRE2 (inside adb)', version: versions.PCRE2_VERSION, license: 'BSD-3-Clause with PCRE2 exception', files: ['pcre2-LICENCE.md.txt'], source: versions.PCRE2_URL },
  { name: 'Abseil (inside adb)', version: versions.ABSEIL_VERSION, license: 'Apache-2.0', files: ['abseil-LICENSE.txt'], source: versions.ABSEIL_URL },
  { name: 'Protocol Buffers (inside adb)', version: versions.PROTOBUF_VERSION, license: 'BSD-3-Clause', files: ['protobuf-LICENSE.txt'], source: versions.PROTOBUF_URL },
  { name: 'googletest header gtest_prod.h (compile-time only, nothing linked)', version: versions.GOOGLETEST_VERSION, license: 'BSD-3-Clause', files: ['googletest-LICENSE.txt'], source: versions.GOOGLETEST_URL },
  { name: 'scrcpy (mirroring: "Droidwire Mirror" and scrcpy-server)', version: `${versions.SCRCPY_VERSION}, the official release, unmodified`, license: 'Apache-2.0 (plus the code below, statically linked)', files: ['scrcpy-LICENSE.txt'], source: 'https://github.com/Genymobile/scrcpy' },
  { name: 'FFmpeg (inside scrcpy)', version: `${versions.SCRCPY_FFMPEG_VERSION}, built without its GPL parts`, license: 'LGPL-2.1-or-later (text: see libusb above)', files: [], source: `https://ffmpeg.org/releases/ffmpeg-${versions.SCRCPY_FFMPEG_VERSION}.tar.xz` },
  { name: 'libusb (inside scrcpy)', version: versions.SCRCPY_LIBUSB_VERSION, license: 'LGPL-2.1-or-later (text: see libusb above)', files: [], source: `https://github.com/libusb/libusb/archive/refs/tags/v${versions.SCRCPY_LIBUSB_VERSION}.tar.gz` },
  { name: 'SDL (inside scrcpy)', version: versions.SCRCPY_SDL_VERSION, license: 'Zlib', files: ['SDL-LICENSE.txt'], source: 'https://github.com/libsdl-org/SDL' },
  { name: 'dav1d (inside scrcpy)', version: versions.SCRCPY_DAV1D_VERSION, license: 'BSD-2-Clause', files: ['dav1d-COPYING.txt'], source: 'https://code.videolan.org/videolan/dav1d' },
  { name: 'droidwire-thumb (video poster frames)', version: 'part of Droidwire', license: 'MIT (Droidwire); uses only macOS system frameworks', files: [], source: 'native/thumb/droidwire-thumb.swift in the Droidwire repository' },
]

const ROBOT = `The Android robot is reproduced or modified from work created and shared by Google and used
according to terms described in the Creative Commons 3.0 Attribution License
(https://creativecommons.org/licenses/by/3.0/). Android is a trademark of Google LLC. Droidwire is not
affiliated with or endorsed by Google.`

const rule = '='.repeat(78)
const out = [rule, 'Native components', rule, '']
for (const n of NATIVE) {
  out.push(`--- ${n.name}`, `Version: ${n.version}`, `License: ${n.license}`, `Source: ${n.source}`, '')
  // A missing text stops the build: the app must not ship without it
  for (const f of n.files) out.push(fs.readFileSync(path.join(texts, f), 'utf8').trim(), '')
}
out.push(
  'LGPL notice: libusb is shipped as a separate shared library (libusb-1.0.0.dylib in the app\'s',
  'Resources folder). You may replace it with your own build of the same library. Its complete source is at the URL above;',
  'the exact build recipe is native/build.sh in the Droidwire repository.', '',
  'scrcpy contains FFmpeg and another copy of libusb, both LGPL. You may change them: rebuild scrcpy from its source with',
  'its release/build_macos.sh and replace "mirror/Droidwire Mirror" in the app\'s Resources folder.', '',
  rule, 'Artwork', rule, ROBOT, '',
)
fs.writeFileSync(output, out.join('\n'))
