# Droidwire

Use an Android phone from a Mac: files, photos, storage, apps, notifications, clipboard, calls, screen mirroring and a desktop with the phone's apps in windows. Droidwire Suite is a macOS app written in Rust (Tauri) with React screens, and it talks to the phone over **USB ADB** or **wireless ADB**. Nothing is installed on the phone, and your data only travel over the cable or your local network - there is no cloud service, account or sign-up.

> **Droidwire Suite** is out as an early test version: [1.5.0-alpha.1](https://github.com/ajithonmain/droidwire/releases/tag/v1.5.0-alpha.1). The downloads up to 1.4.1 are the earlier Electron version, which gets no more updates. Its source is kept in [electron-old/](electron-old/README.md), and the files-only Rust version in [desktop-rust/](desktop-rust/STATUS.md). Status: [desktop-suite/STATUS.md](desktop-suite/STATUS.md).
>
> **Status: beta.** Release builds are self-contained (nothing to install first) but **not yet signed or notarized**, and behaviour has been verified on only a few phones (see [Verified devices](#verified-devices)). Keep backups of anything irreplaceable before large transfers or deletes.
>
> **Free:** Droidwire is free to use, with no paid tier, no ads, no sign-up and no data collected. Terms of use are on the [project site](https://droidwire.pages.dev/legal#terms).
>
> **License:** [MIT](LICENSE). Release binaries also contain third-party components under their own licenses; see [docs/LICENSING.md](docs/LICENSING.md) and the in-app notices.

## Connection modes

| Mode | How it connects | Good for | Trade-offs |
|---|---|---|---|
| **USB (ADB)** | `adb` over the USB cable | Everything. Fastest, most complete | Needs Developer options and **USB debugging** on, and the on-phone RSA prompt accepted once |
| **Wi-Fi (wireless ADB)** | `adb pair` / `adb connect` over the local network (Android 11+) | Cable-free use; pairing by 6-digit code or QR code | Same network required; slower than USB; needs **Wireless debugging** on |
| **MTP** | libmtp, the protocol used by "File Transfer" USB mode | Nothing yet | Not included. The code exists only in the old Electron version: cancelling a transfer could leave a phone unresponsive until replugged, and the MTP addon's licence is unresolved (see [electron-old/](electron-old/README.md)) |

## Features

Implemented in the code today (see [CHANGELOG.md](CHANGELOG.md)):

- **Browsing:** sidebar bookmarks, breadcrumbs, multiple tabs, list and grid views, sorting, type filters, in-folder filter and recursive search, folder sizes (ADB)
- **Downloads:** queue with up to three concurrent transfers, per-file progress and speed, pause/resume, reorder, cancel, history, completion notification, configurable download folder (default `~/Downloads/Droidwire/`), conflict dialog (replace / keep both / cancel)
- **Folder download as a .zip:** downloaded and zipped on the Mac
- **Checksum verification:** single files are compared by SHA-256 after the copy where the phone has a checksum tool (on by default)
- **Uploads:** drag files from Finder onto the window or the menu bar panel, or use the file picker; copy or move; conflict dialog
- **File management:** rename (also many at once), new folder, copy, cut/paste and drag to move between folders. Delete moves to a trash on the phone, from where files can be put back; where there is no trash (SD cards) it asks first and deletes for good
- **Preview:** images (HEIC/HEIF/TIFF converted with macOS `sips`), PDF first-page thumbnail (Quick Look), audio, the start of text files, and video poster frames (macOS AVFoundation: H.264/HEVC in MP4/MOV/3GP; WebM/MKV/AVI get a generic icon unless you happen to have `ffmpeg` installed)
- **Open and edit:** open a file in its Mac app; saves are pushed back to the phone automatically
- **Drag-out:** drag files, not folders, from Droidwire into Finder or another app
- **Device tools (ADB):** battery, device and storage details, installed-app list with APK export, folder-level storage analyzer, APK install from the file browser
- **Photos:** by month and album, which ones are not on the Mac yet, import by hand or whenever the phone connects (off at first)
- **Storage:** see what takes space, preview it, and free up space by removing only files with an identical copy on the Mac; a trash on the phone
- **Desktop:** the phone's apps in free windows on a display of their own, with a taskbar, launcher and snapping, while the phone stays usable. Uses parts of Android that are not public and has been tried on Android 13 only
- **App windows:** single phone apps in Mac windows of their own, and layouts that reopen a set of them
- **Notifications, clipboard and calls:** read notifications, share copied text both ways, call the phone's contacts and answer or hang up. Notifications and clipboard sync are off at first
- **Screen mirroring:** see and control the phone in its own window with [scrcpy](https://github.com/Genymobile/scrcpy), with Back, Home and Recents buttons, optional sound, clipboard sharing and recording
- **Multiple phones:** device switcher and per-device eject; every queued operation stays bound to the phone it was started for
- **Menu bar mode:** a small drop target for quick uploads to the phone's `Download` folder

## Platforms and verified devices

- **Mac:** Apple Silicon (arm64) with **macOS 12 (Monterey) or later**. Every executable and library in the app is compiled for macOS 12.0 and checked at packaging time. **Intel Macs are not supported**: no Intel build is produced and none has been tested.
- **Android:** 8.0 or later. Wi-Fi needs Android 11, the desktop and app windows Android 10.
- **Windows, Linux, iOS:** not supported and not planned.

### Verified devices

**Droidwire Suite** has been tried on a **Motorola Edge 20 Fusion, Android 13**, only. The checks below are those of the last release, 1.4.1 (Electron).

Hardware testing is manual and limited. **Verified on 1.4.1:** USB ADB and wireless ADB (QR pairing, Wi-Fi-only transfers, reconnect after a Wi-Fi drop) on a **Google Pixel 4a, Android 13**, with a Mac running macOS 26 on Apple Silicon; see [docs/HARDWARE-CHECKLIST.md](docs/HARDWARE-CHECKLIST.md) for exactly what was and was not covered. Nothing else has been verified (no other phone, no Intel Mac, no macOS older than 26). Please report what works and what does not ([CONTRIBUTING.md](CONTRIBUTING.md#hardware-testing-and-bug-reports)).

## Installing a release build

Everything Droidwire needs is inside the app: **adb (with its libusb) and the video-thumbnail helper are bundled.** You do not need Homebrew, the Android SDK or any other download, and there is nothing to install on the phone. (Until the app is signed, macOS also asks for one extra step the first time - see Signing status below.)

1. Download the `.dmg` of Droidwire Suite from the [GitHub Releases page](https://github.com/ajithonmain/droidwire/releases), open it, and drag **Droidwire Suite** onto **Applications**.
2. Open Droidwire Suite. Choose how to connect (USB or Wi-Fi); the app tells you the phone-side steps.

**Signing status: not signed or notarized** (that needs an Apple Developer ID). macOS Gatekeeper therefore blocks a downloaded copy on first launch, as it does with any unsigned app. Close the message, open **System Settings > Privacy & Security** and choose **Open Anyway**. If that choice does not appear, or macOS says the app is damaged, clear the quarantine flag yourself, once:

```bash
xattr -dr com.apple.quarantine "/Applications/Droidwire Suite.app"
```

(Do not choose "Move to Trash" on the alert. Droidwire never removes this flag for you.) Prefer not to run an unsigned app? Build from source below and read the code first.

### On the phone (Android requires these; no desktop app can skip them)

- **USB (ADB):** enable Developer options (tap Build number 7 times), turn on **USB debugging**, plug in the cable and tap **Allow** on the "Allow USB debugging?" prompt (tick "Always allow from this computer"). Droidwire shows which step is outstanding, including a phone that is connected but not yet authorized.
- **Wi-Fi (wireless ADB, Android 11+):** turn on **Wireless debugging** and pair once, with a QR code or a 6-digit code, from Droidwire's pairing dialog.
- **MTP:** not available.

## Building from source

Prerequisites (macOS, Apple Silicon): Rust (stable), Node.js **22.18 or newer** and npm, the Xcode command line tools (`xcode-select --install`), and `cmake`, `ninja` and `pkg-config` (for example `brew install cmake ninja pkgconf`).

```bash
git clone https://github.com/ajithonmain/droidwire.git
cd droidwire
bash native/build.sh     # adb (from AOSP source), libusb, thumbnail helper: ~20 min, cached
cd desktop-suite
npm ci
npm run stage            # puts the three tools into resources/
npm run dev              # run the app with hot reload
npm run build            # src-tauri/target/release/bundle/macos/Droidwire Suite.app
```

| Command (in `desktop-suite/`) | What it does |
|---|---|
| `npm run verify` | Type check, page build, screen tests and Rust tests; no phone needed |
| `npm run harness:build`, `npm run harness` | Test build, then checks in the real window with a phone attached; see [STATUS.md](desktop-suite/STATUS.md) |

**Why adb is built from source:** Google's prebuilt platform-tools are distributed under the Android SDK License, which forbids redistribution. Droidwire builds adb from AOSP's Apache-2.0 source and ships the notices. Details and provenance: [docs/LICENSING.md](docs/LICENSING.md), [native/README.md](native/README.md).

## Architecture

```
desktop-suite/           The app
  src/renderer/          React screens
  src/shared/            Types, including the contract of window.droidwire
  src/bridge.ts          window.droidwire on top of the Rust commands
  src-tauri/src/         Rust: every adb call and all file access
  phone-helper/          Small Java program that runs on the phone through adb; nothing is installed
  harness/               Checks that drive the real window, most with a phone
native/                  Pinned-source build of adb, libusb and the thumbnail helper
desktop-rust/            The files-only Rust version, kept as it was
electron-old/            The earlier Electron version, kept for reference
site/                    Landing page
```

Key design rules:

- **The screens never touch adb or the file system.** They only see the typed bridge in `desktop-suite/src/shared/api.ts`.
- **Operations carry their device.** Work that acts on a phone names the phone it was started for, so switching phones cannot redirect it.
- **Remote paths are hostile input.** Anything placed in an `adb shell` command is quoted; local file names are reduced to one safe component.

## Network use and privacy

- **File data** only moves between your Mac and your phone, over USB or your local network. There is no server, cloud or relay.
- **No accounts, registration, analytics, telemetry or crash reporting.** The app never asks for personal information.
- **Update check (the only outbound request the app makes by itself):** on launch Droidwire sends one unauthenticated `GET https://api.github.com/repos/ajithonmain/droidwire/releases?per_page=30`, to compare the highest release version (prereleases included, drafts and non-semver tags ignored) with its own version. GitHub sees your IP address, as with any web request. Nothing is downloaded or installed; if a newer version exists the Download button opens that release's page on GitHub. Turn this off with **Droidwire menu > Check for Updates Automatically**; you can still check by hand via **Check for Updates…**. The repository queried is set in `desktop-suite/src-tauri/src/updates.rs`.
- **Local network:** wireless ADB talks to the phone's IP address; for video stills the app listens on `127.0.0.1` only, with a token per video.
- **Notifications, contacts, calls and clipboard text** are read from the phone for the window only and are not written to disk or logs.
- **Opening links:** only `https://github.com/...` links are ever opened in your browser.

### Data stored on your Mac

| Location | Contents |
|---|---|
| `~/Library/Application Support/com.droidwire.suite/settings.json` | Download folder, update check, checksum and photo import settings |
| `.../jobs/` | Unfinished and recent transfers (file names and paths) |
| `.../bookmarks.json`, `transfer-history.json`, `dismissedMessages.json` | Bookmarks, the last 100 transfers (file names and paths), dismissed update notices |
| `.../auto-import.json`, `layouts.json`, `desk-pins.json` | Which photos were imported already, saved window layouts, apps pinned to the desktop's taskbar |
| `~/Library/Application Support/com.droidwire.desktop/`, `.../@droidwire/desktop/` | Files of earlier versions. Settings, bookmarks and history are copied from one of them at the first launch; the folders are then left alone |
| `~/Library/WebKit/com.droidwire.suite/` | Light or dark, and whether notifications and clipboard sync are on |
| `~/Downloads/Droidwire/` (or your chosen folder) | Files you download |
| Temp folders `droidwire-*` under the system temp dir | Previews, drag-out copies and edit-in-place copies; stale ones are removed at start |
| `.../@droidwire/desktop/beta-signup.json` | **Legacy.** Early beta builds stored the email address entered at sign-up here. Current builds neither read nor write it and do not delete it; remove it yourself if present |

On the phone, Droidwire keeps deleted files in `.droidwire-trash` in the shared storage until the trash is emptied, and puts a small helper program into `/data/local/tmp` while it is needed.

Earlier beta builds (up to 1.2.1) asked for an email address and sent it, with the app version, to a Firestore database operated by the maintainer. That feature has been removed from the code. Records already collected are a separate matter for the project owner; see [CHANGELOG.md](CHANGELOG.md).

## Known limitations

- **Not signed or notarized:** first launch of a downloaded copy needs an extra step. Apple Silicon only; Intel Macs unsupported.
- **Droidwire Suite is tested on one phone and one Mac only** (Motorola Edge 20 Fusion, Android 13; Apple Silicon). Other phones and Android versions are untested. No real call, contact list or WhatsApp folder was available, so those parts are tested with made-up data only.
- **The desktop** uses parts of Android that are not public. Other Android versions may show windows without titles or not at all. Android 10 or later is needed.
- **MTP is not included.** Use USB or Wi-Fi debugging.
- Wireless ADB needs Android 11+ and a network that allows device-to-device traffic. The bundled adb has no mDNS, so Droidwire discovers the phone with macOS's `dns-sd` (macOS may ask for Local Network permission). After an app restart reconnect with the Connect field; within a session a dropped phone is reconnected automatically, but only the same phone (matched by hardware serial). Android sometimes switches Wireless debugging off by itself when Wi-Fi drops (once in testing); turn it back on and Droidwire reconnects.
- If another adb server is already running on the Mac (for example from Android Studio) and speaks a different adb protocol version, the first client to connect restarts it. The bundled adb uses the current protocol (version 41), the same as current Google platform-tools.
- Video thumbnails come from macOS AVFoundation (H.264/HEVC in MP4/MOV/3GP). WebM, MKV and AVI show a generic icon unless an `ffmpeg` is installed (optional; not bundled).
- Text previews show only the start of a file; images and audio above 25 MB are not previewed.
- Pause/resume restarts a download from the beginning (adb cannot resume); uploads can be cancelled but not paused once running.
- A folder download needs temporary disk space on the Mac for the folder and its zip together.
- Real USB and wireless ADB behaviour cannot be exercised in CI; see [desktop-suite/STATUS.md](desktop-suite/STATUS.md) for what was tried on a phone and for all known gaps.

## Roadmap

Realistic next steps, in rough priority order. None are promises.

1. Try Droidwire Suite on more phones and Android versions, and move from the test version to a beta.
2. Signed and notarized builds (needs an Apple Developer ID), then in-app update installation.
3. Resumable downloads where the transport allows it; richer queue controls.
4. A tested Intel build.
5. MTP, if its licence question can be answered and cancelling a download made to recover reliably.
6. More automated tests of the screens.

## Contributing, security, license

- [CONTRIBUTING.md](CONTRIBUTING.md) - setup, verification, conventions, hardware bug reports
- [SECURITY.md](SECURITY.md) - reporting vulnerabilities privately
- [CHANGELOG.md](CHANGELOG.md)
- [LICENSE](LICENSE) (MIT), [docs/LICENSING.md](docs/LICENSING.md) and [THIRD-PARTY-NOTICES.md](desktop-suite/THIRD-PARTY-NOTICES.md) - what the app contains and under which terms

"Android" is a trademark of Google LLC. The Android robot is reproduced or modified from work created and shared by Google and used according to terms described in the Creative Commons 3.0 Attribution License. Droidwire is an independent project and is not affiliated with or endorsed by Google.
