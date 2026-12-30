# Droidwire Suite 1.5.0-alpha.1 - your whole phone on your Mac (test version, unsigned)

Droidwire used to be for files. **Droidwire Suite** is a new app for the whole phone: files, photos, storage, apps, notifications, clipboard, calls, the phone's screen, and a desktop with the phone's apps in windows.

It is free, open source (MIT), and needs no account. Nothing is installed on the phone, and nothing else is needed on the Mac.

> **This is an early test version.** It has been tried on one phone (Motorola Edge 20 Fusion, Android 13) and one Mac. Keep a backup of anything you can't replace. It is for **Apple Silicon Macs only** and is **not signed by Apple**, so opening it the first time takes an extra step (below).

## What you can do with it

- **Desktop:** use the phone's apps in free windows with a taskbar and a launcher, while the phone itself stays usable.
- **App windows:** open a single phone app in its own Mac window, and save a set of windows as a layout.
- **Mirror:** see and control the phone's screen, with sound if you want it, and record it.
- **Photos:** browse by month or album, see which ones are not on your Mac yet, and import them, by hand or whenever the phone connects.
- **Storage:** see what takes up space, look at it, and free up space by removing only files that have an identical copy on your Mac.
- **Trash:** files you delete from the phone's main storage can be put back until you empty the trash. SD cards have no trash; Droidwire asks before deleting there.
- **Notifications and clipboard:** read the phone's notifications and share copied text both ways. Both are off until you switch them on.
- **Calls and music:** call your phone's contacts, answer or hang up, and control what is playing.
- **Files:** everything from before: tabs, search, previews, drag and drop, folder downloads as a zip, opening and editing files in Mac apps. Copies of single files are now checked against the original.

## Install

1. Download `Droidwire-Suite-1.5.0-alpha.1-arm64.dmg` below and open it.
2. Drag **Droidwire Suite** onto Applications.
3. Open it. macOS will block it, because it is not signed by Apple. Close the message without moving the app to the Trash.
4. Open **System Settings > Privacy & Security**, scroll down to the message about Droidwire Suite and choose **Open Anyway**.

If that choice does not appear, or macOS says the app is damaged, run this once in Terminal:

```bash
xattr -dr com.apple.quarantine "/Applications/Droidwire Suite.app"
```

Both ways tell macOS that you trust this copy. If you would rather not, you can read the code and [build it yourself](https://github.com/ajithonmain/droidwire/blob/v1.5.0-alpha.1/README.md#building-from-source).

## Connect your phone

- **USB:** on the phone, open Settings > About phone and tap *Build number* 7 times. Then switch on **USB debugging** in Developer options, plug in the cable and tap **Allow** on the phone.
- **Wi-Fi (Android 11 or later):** put both on the same network, switch on **Wireless debugging** in Developer options, and scan the QR code that Droidwire shows. If macOS asks about your local network, allow it.

You need Android 8 or later. The desktop and app windows need Android 10 or later.

## Coming from an earlier Droidwire

Droidwire Suite is a **separate app**. It does not replace the old one, and you can keep both. At its first start it copies your settings, bookmarks and transfer history, and leaves the old app's files alone. The old app gets no more updates.

## What has not been tested

- **Other phones.** The desktop uses parts of Android that are not public. On other phones or Android versions, windows may look wrong or not open at all. Files, photos and mirroring depend on this much less.
- **Real calls, contacts, music and WhatsApp folders.** The test phone had none, so these were only checked with made-up data or not at all.
- macOS versions before the current one (it is built for macOS 12 or later), a Mac that never had Droidwire, and two phones at once.
- Pulling out the cable during a copy, on a real phone.

## Good to know

- Exporting an app usually saves only its main part when it came from the Play Store, so it can't always be installed again.
- After restarting Droidwire you have to connect a Wi-Fi phone again.
- Folders can be downloaded, but not uploaded or dragged out to Finder.
- One mirror can run at a time.
- MTP ("File Transfer" mode) is not included.
- Intel Macs are not supported.

## Privacy

Your files and data go only between your phone and your Mac. There are no accounts, statistics or crash reports. The app itself makes one request to the internet: at start it asks GitHub whether there is a newer version. You can switch that off in the settings.

## Tell me how it goes

The most useful thing you can report is **whether the desktop works on your phone**. [Open an issue](https://github.com/ajithonmain/droidwire/issues/new/choose) with the phone's model and Android version. **Help > Copy Diagnostics** copies the versions of the app, macOS and adb for you to paste. Issues are public, so leave out anything private.

## Technical details

The `.dmg` is the unchanged result of the [release build of commit `61947c8`](https://github.com/ajithonmain/droidwire/actions/runs/52760765482) and was added a few hours after the release. The `.zip` holds the same version of the app from an earlier build and is kept so that existing links work. It is the unchanged result of the [release build on GitHub](https://github.com/ajithonmain/droidwire/actions/runs/52703264321), made from commit `87e284601912407d5e96ea3f95989164d2a8cc64`. The code of the app did not change between the two builds. In both, 92 screen tests and 113 Rust tests passed, and each app was then opened on an Apple Silicon Mac: it connected to the phone over USB and opened and closed the desktop. Mirroring, photos, storage and app windows were tested on the phone with a local build of the same code. Wi-Fi was tested with an earlier build and not repeated.

| File | Size | SHA-256 |
|---|---|---|
| `Droidwire-Suite-1.5.0-alpha.1-arm64.dmg` | 12,341,991 bytes | `4c6ab7c3831aff50ab384d37b47cf3ec7bab0b057d62b7a8212f487f23cdea01` |
| `Droidwire-Suite-1.5.0-alpha.1-arm64.zip` | 10,624,709 bytes | `89378d9f97a19a9844157fa5934d47ab866ecc144da209f0e775b934f7286688` |

To check your download, put `SHA256SUMS` in the same folder and run `shasum -a 256 --ignore-missing -c SHA256SUMS`. The app contains adb (built from the Android source), scrcpy 5.0.1 and other open source parts; their licences are in the app under **Droidwire Suite > Licenses**.
