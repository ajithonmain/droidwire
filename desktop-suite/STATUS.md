# Droidwire Suite: status and handoff

This is the main app since 2026-12-30: all new work, the README and the build workflows are about this folder. It is the all-in-one version, started on 2026-12-29 as a copy of `../desktop-rust`, which stays as it was. It is a separate app
("Droidwire Suite", `com.droidwire.suite`), so both can be installed and run side by side. The design is `../docs/ui-rework/mockup.html`.
Everything below "Goal" was written for `desktop-rust` and still holds for the shared parts.

## What is new here

| Piece | Where | State |
|---|---|---|
| Sidebar pages: Overview, Files, Photos, Apps, Mirror, Desktop, Storage, Calls | `src/renderer/pages`, `App.tsx` | Clicked through on a real phone by `harness/suite.js` |
| Photos: months, albums, thumbnails, "not on this Mac", import | `pages/Photos.tsx`, `lib/thumbs.ts` | Works with test pictures; not tried with a large real library |
| Free Up Space: preview, find on phone or Mac, remove what has an identical copy | `pages/Storage.tsx`, `suite.rs` `remove_copied` | Works; both copies are compared by SHA-256 right before the delete |
| Trash on the phone (`.droidwire-trash`), put back, empty | `suite.rs` | Works; Delete in Files now moves there |
| Preview (Space), rename many, Find or Run (Cmd+K), settings sheet | `QuickLook.tsx`, `SuiteSheets.tsx` | Works |
| Notifications (read only, off until switched on) | `HeaderMenus.tsx`, `suite.rs` `notices` | Works; titles and texts go to the window only |
| Clipboard menu: phone's text, Copy to Mac, Send to Phone, sync | `HeaderMenus.tsx`, `clip.rs`, `phone-helper/PhoneClip.java` | Works without a mirror, both ways and by sync (about 0.6 s). Text only; texts marked as secret are not synced |
| Real app icons and names | `lib/appFaces.ts`, `icons.rs`, `phone-helper/AppIcons.java` | All 362 apps of the test phone in 6 s; the installed ones in under a second |
| One design for the pages: `Page` (name, one line of state, main actions beside it), `Group`, `Row`, `SwitchRow`, `Notice`, `KeyButton`, `Segments` | `src/renderer/lib/ui.tsx`, `suite.css` | Every page looked at in light and dark with `harness/look.js`. New pages should use these parts; only Files, Photos and Apps have a toolbar, with a grid below |
| Calls from the phone's contacts, with search | `pages/Phone.tsx`, `suite.rs` `contacts` | The test phone has no contacts: the list was tested with made-up people (`harness/people.js`), the reading only with unit tests |
| Record button at the mirror window and on the Mirror page | `mirror.rs` `record`, `bar.rs` | Works. A recording is a second scrcpy without a window, so it starts and stops while mirroring. Sound only when the mirror plays it |
| Now playing, answer, hang up, incoming call banner | `suite.rs` | Reading works. No real call or music was tried |
| Desktop: the phone's apps in free windows, with our taskbar, launcher, second windows of an app and halves | `desk.rs`, `DeskBar.tsx`, `DeskMenu.tsx`, `phone-helper/DeskShell.java` | Works on the test phone (Android 13). See below |
| A phone app in a Mac window of its own, up to 6 | `windows.rs`, `pages/Apps.tsx` | Works, also with the phone's own screen off |
| Layouts: open a set of these windows again at the same places | `pages/Desktop.tsx` | Works. Windows inside the desktop are not part of a layout |
| Downloads keep the date of the file on the phone | `queue.rs` | Works. Not set for folders, which come as a zip |
| Import new photos when the phone connects, off at first | `import_new.rs` | Works: only photos taken since it was switched on, each once, into `Phone Photos/YYYY-MM` |
| WhatsApp in Photos: media, documents, audio | `ChatFiles.tsx`, `suite.rs` `chat_files` | Tested with made-up files; WhatsApp is not on the test phone |
| Music controls in the menu bar panel | `MenubarApp.tsx` | Shows "Nothing playing"; no real music was tried |

Left out: Inbox. It was drawn for things received by Quick Share or a guest link, and neither exists yet.

### The desktop

scrcpy makes a new display on the phone and shows it. Android puts apps into free windows there, but on such a display it offers no taskbar
and no way to list or arrange windows. `DeskShell.java` runs on the phone as the adb shell user while the desktop is open and does that through
Android's own window service. It also draws what makes it look like a desktop:

- `TitleBars.java`: icon, name and buttons over the strip where the phone would show round buttons of its own; the rounded frame in the app's
  own colour, the shadow, the choice of places while the pointer rests on the maximise button, and the preview while a window is dragged to
  an edge. One layer above all windows that lets touches through, plus invisible windows over the titles that take them. If drawing ends
  the helper, the next one starts with `plain` and the phone's own buttons stay.
- `Backdrop.java`: the phone's wallpaper. The display is made with `--no-vd-system-decorations`, so it has no home screen and no phone icons.
  With them comes the phone's gesture navigation, which measures the screen's edge by the phone's own small screen: every drag to the side
  from about 1060 pixels on counted as "back" and closed the app, inside apps too.

New windows have the size of a phone (420 by 760 dp), because that is what apps are drawn for. An app that claims the whole screen by itself
is made a window after 0.7 s; any sooner and the Play Store never draws anything.

The taskbar and its menu are two panels of ours on the Mac, over the desktop window: the bar never takes the keyboard, the menu does, for the
search. The helper keeps windows out of the strip that the bar covers.

- Without a home screen nothing hides a minimised window, so the helper hides it. It comes back when chosen or when another app calls it.
- Android lists windows by their last use. What lies on top comes from `getAllRootTaskInfosOnDisplay`.
- Animations of whole windows put a plain colour over the desktop. Starting without one and hiding before closing avoid it; a window that
  another app opens still flashes.
- The phone stays usable on its own screen, also with that screen off. An app has one place: opened on the desktop it leaves the phone's screen,
  and it closes with the desktop.
- An app and its frame are moved by two parts of Android that never keep quite together. So while a window is dragged, one picture of both follows the pointer (`carry` in `TitleBars.java`) and the real window waits below the display; it returns under the picture when the button is released. A video in a window therefore stands still while the window is dragged.
  Android's own way to show both in one picture does not work here: the phone's window decoration moves the app by itself.
- Bringing a window to the front changes Android's list, but often not what is drawn. Adding any window makes it sort them again, so
  `TitleBars.restack()` adds an invisible one for a moment. `dumpsys SurfaceFlinger` ("Output Layer") tells the order that is really drawn.
- The desktop and app windows have their own Dock picture and name. macOS takes the name from the program file, so `Mirror::face` makes a
  second name for the same file. `scripts/dock-icons.swift` draws the pictures in `icons/dock`.
- Motorola's camera closes itself on any display but the phone's own. The taskbar then says so.

- An app decides itself whether it can have a second window (15 of the 38 on the test phone cannot); "New Window" is missing for those.
- A phone without freeform support opens every app on full screen. The Desktop page then names the switch in Developer options.
- Only one phone's desktop at a time. Tried only on one phone; the hidden Android calls differ between versions, so expect surprises on others.
- scrcpy refuses `--window-width` together with `--flex-display`: app windows get their size through `--new-display`.
- Two scrcpy that start at once share one file on the phone, so windows start one after another.

`node harness/run.mjs --script suite.js --dir <folder with photo.jpg, clip.mp4, big.bin over 20 MB>` tests the pages in about a minute.
`HARNESS_SHOTS=<folder>` saves pictures of them. `mirror.js` was adapted to the Mirror page but not run since; it needs an unlocked phone.
Do not run it or `suite.js` next to `cargo test`: the mirror unit tests are timing sensitive and can fail under load.

Read this first if you are picking the work up. Updated after each working piece; newest entry at the top of the log.

`phone-helper/helper.jar` is built by `phone-helper/build.sh` from the Java files and embedded in the app. It is copied to the phone's
`/data/local/tmp`, deletes itself when it starts and ends with the command. It is not an app and nothing is installed.
`suite.js --clipboard` also tests the clipboards. It replaces what is on both, so save the Mac's first.
- Opening, minimising, restoring, closing and resizing are animated by `TitleBars.java` (`Ghost`): the window's last picture (`takeTaskSnapshot`), or the app's icon while it starts, moves in our layer while the real window changes underneath. Android's own animations stay off, because they cover the whole desktop with a plain colour.
- Some apps (Calendar, Google TV, Play Store) replace their first window with one as large as the desktop. It may only be resized once it is visible, or it can stay blank. Meanwhile the desktop's own picture (`DeskShell.desktop`, by `mirrorDisplay`) covers everything. That was tried on Android 13 only; where it fails, the large window shows for a moment.
- Android paints a plain colour behind all windows whenever an app changes its screen. So our layer draws the wallpaper on top of everything that is not a window which is ready.
- The picture with the app's icon stays until the app is in its place. An app that changes its screen while it starts (FM Radio) is held longer, because Android slides that change in from the side for almost half a second after it reports the window as visible. Google TV can still show one grey frame: that one comes from the app.

## Goal

Droidwire is Rust only (Tauri 2 backend, the existing React screens). The owner decided on 2026-12-29 that the Electron app
gets no more work: no fixes, features or releases. It is kept as the old version in `../electron-old`, not deleted. Nothing here
depends on it.

## State

| Piece | State |
|---|---|
| React screens (`src/renderer`), first copied from the Electron app | Works in WebKit |
| Builds without the Electron version | Yes: a copy of only this folder and `../native` built the packaged app |
| Settings, bookmarks and transfer list of the Electron versions | Copied at the first launch (`import.rs`); the old folder is never changed |
| Mirroring: see and control the phone in its own window, with sound, clipboard, screen off and recording | Works on the phone over USB, with unmodified scrcpy 5.0.1. Stop, cancel, lost phone, crash and quit leave nothing running; a recording is finished before quitting. Not tried: Wi-Fi, typing, dropping files on the mirror |
| Back, Home and Recents bar at the mirror window | Works on the phone. Follows moves, sizes, minimising, full screen and the order of windows (stand-in window). Real mouse events in the test, never clicked by hand; one screen only |
| App icon | Redrawn with transparent corners and Apple's margin; also the mirror's Dock icon |
| Menu bar icon | The Droidwire robot, coloured by macOS like the other icons and as tall as they are |
| Phone detection, browsing, storage, battery | Works on a Motorola Edge 20 Fusion over USB |
| Downloads: progress, cancel, pause, no accidental overwrite | Progress and cancel work on the phone; pause and overwrite rules tested with a fake adb only |
| Drag files out to Finder | Works with a real mouse: 1 MB as an ordinary file, 60 MB as a promise that copies after the drop with progress, two at once; copies match by SHA-256. A file that vanished meanwhile is reported and leaves nothing |
| Drag the window by its title bar | Works |
| Menu bar panel | Opens under its icon and does not bring Droidwire to the front (checked with a real click while Finder was in front) |
| Transfers survive a crash or quit; restart only when the user asks | Works on the phone: killed during a download and an upload that replaces a file, relaunched, "Restart all" clicked, both match by SHA-256 |
| Checksum verification, on by default: Droidwire menu, "Verify Transfers with Checksum" | Works on the phone both ways, with an empty file and awkward names; killed while reading back a published download ("Check again" finishes it) and upload (restart finishes it); no original lost. A 300 MB upload spent about 1 s of 14 s on it. Mismatch and missing tool: stand-in phone only |
| Folder downloads as a zip | Work on the phone: contents identical to the source folder, cancel and crash leave nothing (those two with a stand-in phone) |
| Previews: PNG, HEIC, TIFF, PDF, text, sound | Work on the phone; each is really drawn or played by the window |
| Video stills | Work on the phone: 27 MB MP4 in 1.4 s, reading only parts of it; WebM through an installed ffmpeg |
| Open a file in its Mac app, saves go back | Works on the phone; a file changed there meanwhile is not overwritten; a save made while unplugged waits in the unfinished list (stand-in phone) |
| Wi-Fi: QR and code pairing, connect, find a lost phone again, disconnect | Work on the phone: QR pairing, browsing, a file both ways (SHA-256 match), reconnect after `adb disconnect`, staying disconnected on purpose. Code pairing and a changed port: stand-in phone only |
| App menu, About, Licenses, New Window (Cmd+N) | Work in the packaged app; a menu item acts only on the window in front |
| Settings: download folder, automatic update check | Work in the packaged app: chooser, saving, and a download into another folder |
| Update check | Works against the real GitHub list ("up to date"). The "new version" message and its button are covered by unit tests only |
| Device Tools: details, battery, storage, apps, open an app, export its APK, remote keys | Work on the phone; every tab checked in the packaged app. |
| Install an APK from the phone | Works, also as an update; tested with a throwaway app (`harness/make-apk.sh`) |
| Notifications | Built, never seen on screen: macOS first asks the user for permission |
| Quit during a download or an upload | adb stopped, no partial file left on either side |
| Uploads: progress, cancel, replace only the approved file | Work on the phone; round trip matches by SHA-256 |
| Drop a file from Finder onto the window, copy or move | Works with a real mouse; move deletes the Mac file only after the upload is checked |
| Delete, rename, move, copy, new folder, search, permissions, folder sizes | Work on the phone |

Measured against the packaged 1.4.1 on the same Mac and phone:

| | Rust version | Electron 1.4.1 |
|---|---|---|
| Installed size | 11 MB, now 22 MB with scrcpy | 301 MB |
| Zip download | 5.4 MB | 119 MB |
| Memory, 15 s after launch, all processes | 129 MB | 164 MB |

It has fewer features, so its size will grow. Memory is one sample each and the Rust figure includes the hidden
panel's web page (20 to 57 MB per page). Transfer speed was not compared: both run the same adb.

## Verdict

The risky parts work, so a move to Tauri is feasible. The gain is size (about 27 times smaller installed) and some
memory, not transfer speed. The cost is porting the rest of the backend and its tests.

## Known gaps

- The mirror keeps running when Droidwire's window is closed to the menu bar, because its own window is still visible. Quitting ends it.
- The bar polls the window list (8 times a second at rest, 60 while something moves), because macOS reports nothing about
  other programs' windows. It trails a dragged window slightly.
- The mirror's program file shows a generic icon in Finder. scrcpy sets the Dock icon itself once it runs.
- One mirror at a time. The PGP signature of the scrcpy release was not checked, only its SHA-256.

- Files that take longer than 0.4 s to fetch are dragged as promises. Finder, Mail and most Mac apps accept those; some apps
  take only ordinary files, so large files may have to be downloaded first. Only Finder was tried.
- Folders cannot be dragged out, as in the Electron app.
- Unfinished downloads are tidied before the window opens. If macOS asks about the Downloads folder at that moment, the
  window waits for the answer. Without unfinished downloads the check runs in the background.
- Dropping files onto the menu bar panel uses the same code as the window but has not been tried with a real mouse.
- Dropping onto a sidebar folder or tab only moves phone files, not Mac files. That is how the shared screens work.
- Pause and resume were tested with a fake adb only. Folder uploads are refused.
- If the app dies while an existing file on the phone is being replaced, the original can wait there as
  `.droidwire-replaced-<id>-<n>`. The unfinished transfer names it, and restarting puts it back first. Tested with a
  stand-in phone, not on a real one.
- The checksum setting covers single files. Folder zips are never checked: there is no single original to compare with.
- A checksum proves that both systems read back the same bytes just after the copy. It may read them from memory, so it does
  not prove the storage chip will still have them later.
- The setting uses `best-effort`: a copy that differs fails, but a phone without a checksum tool still copies, compares sizes
  and says "Checksum unavailable". On such a phone every finished file stays in the transfers list until dismissed; no such phone
  has been tried. `required` works in the backend, but nothing in the app selects it.
- If the last check of a replaced file finds a mismatch, or cannot read it, both files are kept and restarting is refused
  until the user removes or restores the original it names. Deliberate, but not comfortable.
- The import runs once. What an old version saves afterwards stays in the old version.
- The light or dark choice of the Electron app is not taken over: Chromium kept it in its own storage. The app starts dark.
- Installed old copies have the same bundle identifier, so opening Droidwire by identifier may start either one.
- A folder download needs free space for the folder and its zip together. The Electron app zips on the phone when the phone
  has a `zip` program; few do, so that path was left out.
- Opening a large file with "Open" shows no progress while it is copied, as in the Electron app.
- Files opened for editing stay in the Mac's temporary folder after quitting, because their app may still have them open.
  Saves made after Droidwire quits are not sent. Same as the Electron app.
- `droidwire-thumb` is the Swift helper from `../native/thumb`. It could be replaced with AVFoundation calls from Rust.
- Move and copy replace an existing file at the destination once the screens have asked; the backend does not re-check.
- Tested on one Mac and one phone. Not tested on hardware: macOS 12, two phones,
  unplugging the cable during a transfer (tested with a fake adb), turning Wi-Fi or Wireless debugging off and on again.
- The local network permission prompt of the packaged app has not been seen yet: the harness build ran from a terminal.
- Wi-Fi phones are remembered until the app quits, as in the Electron app. After a relaunch the user connects again.
- A phone that gets a new IP address is not reconnected on its own: address and serial must both match.
- Replugging the cable does not bring back an ejected phone (the Electron app watches USB attach). "Scan" does.
- If the app is killed (not quit) during a Wi-Fi search, one idle `dns-sd` process can stay behind. Same as Electron.
- Exporting an app that Android stores in several parts (most Play Store apps) saves only its main part, which usually cannot
  be installed on its own. Same as the Electron app.
- Only volume up, volume down, wake and Home were pressed on the phone. The other remote keys differ only in their number.
- Installing keeps the fetched APK in the download folder, as in the Electron app.
- The app is ad-hoc signed, with the hardened runtime. It is not notarized, so other Macs will warn about it.
- "Show Logs in Finder" is missing from the Help menu: the Rust app writes no log file.
- "Copy Diagnostics" has not been clicked in a test, because it replaces the user's clipboard.
- The version is `1.5.0-alpha.1`, a placeholder above 1.4.1 so that the update check does not offer the Electron app.

## Next steps, in order

1. Done: go decision and proof.
2. Done: uploads and file management.
3. Done: saved transfers that survive a crash, quit or lost phone.
4. Done: folder zips, previews, video stills, open and edit.
5. Done: Wi-Fi pairing and reconnect.
6. Done: file promises for drag-out, visual gaps.
7. Done: app menu, notifications (see one appear), settings, update check, licence texts, ad-hoc signing.
8. Done: Device Tools and APK install.
9. Done: this folder stands alone, has the real name and takes over old data.
10. Done: the Electron app is stored in `../electron-old` with its own README. Do not delete it and do not work on it.
    Its licensing and release documents are in `../docs/electron`.
11. Done: checksum verification and "Check again". On by default, decided by the owner on 2026-12-29.
12. Done: mirroring with the bundled scrcpy, and the button bar. The old `native/mirror-*` helpers are not used.
13. Next, when the owner asks: first release: run `../docs/HARDWARE-CHECKLIST.md` on this build.
14. Blocked: Developer ID signing and notarization, until an Apple Developer account exists. See "Signing".

## Layout

- `src/renderer`, `src/shared`: the React screens and the types they share with the bridge. `test/`: their tests.
- `src-tauri/src/import.rs`: first-launch import of Electron data.
- `scripts/stage-native.sh`, `native-licences.mjs`: fill `resources/` (gitignored) from `../native/.out`.
- `icons/menubar.png`: 36 px, black with transparency, drawing 28 px high; larger looks too big next to other icons.

- `src/bridge.ts`: implements `window.droidwire` (contract: `src/shared/api.ts`) on Tauri commands. Replaces the Electron preload.
- `src-tauri/src/parse.rs`: pure helpers and their tests, ported from `../electron-old/desktop/src/main/lib`.
- `src-tauri/src/adb.rs`: every adb call.
- `src-tauri/src/store.rs`: saved jobs in SQLite: layout, state machine, failure texts, opening rules for damaged or newer files.
- `src-tauri/src/queue.rs`: transfer queue, safe publishing both ways, recovery at launch, restart, dismiss, quit. Tests use a stand-in phone that runs the real shell commands.
- `src-tauri/src/checksum.rs`: SHA-256 of Mac files and what a job's recorded checks add up to. The phone side is
  `Adb::sha256`; the steps (copy checked, published, read back, original released, re-check) are in `queue.rs`. `store.rs`
  refuses to complete a `required` job without two recorded checks that agree. Digests never reach the screens.
- `src-tauri/src/preview.rs`: previews, video stills, and the local range server the still tools read from.
- `src-tauri/src/edit.rs`: open and edit; sends saves through the queue.
- `src-tauri/src/drag.rs`: dragging files out, as ordinary files or as file promises.
- `src/webkit.css`: corrections for places where WebKit draws the shared screens differently.
- `src-tauri/src/wireless.rs`: pairing, connecting, Bonjour discovery through `/usr/bin/dns-sd`, finding a lost phone again.
- `src-tauri/Info.plist`: the local network permission text and Bonjour types macOS asks for.
- `src-tauri/src/tools.rs`: Device Tools and APK install, ported from `../electron-old/desktop/src/main/ipc/device-tools.ts` and `lib/phone-actions.ts`.
- `src-tauri/src/menu.rs`: the app menu, About, extra windows. `dialogs.rs`: folder chooser and messages.
- `src-tauri/src/settings.rs`, `updates.rs`, `notify.rs`: settings.json, the GitHub check through `/usr/bin/curl`, notifications.
- `licences.mjs`: writes `THIRD-PARTY-LICENSES.txt` (not committed) at every `vite build`, from the crates and npm packages
  really used. It fails when one has no licence text. `THIRD-PARTY-NOTICES.md` is the summary, written by hand.
- `src-tauri/src/panel.rs`: menu bar icon and panel.
- `src-tauri/src/mirror.rs`: runs scrcpy on its own terminal: options, identity of the phone, stopping, recordings.
- `src-tauri/src/bar.rs`: the Back, Home and Recents bar that stays at the mirror window.
- `../native/scrcpy.sh`: fetches the pinned scrcpy release and checks it. `stage-native.sh` puts it into `resources/mirror/`.
- `scripts/make-icon.swift`: draws `icon.icns`, `icon.png` and `drag.png` from the artwork.
- `src-tauri/src/lib.rs`: commands, startup, quit.
- `harness/`: drives the real window (Playwright cannot attach to WebKit on macOS).

## Traps already hit

- scrcpy ignores SIGINT while the picture stands still. A normal macOS quit request (`terminate`) closes it in about 0.3 s.
- Behind the Recents screen Android still names the previous app as the one in front. Look for `RecentsAnimation` windows.
- Pressing Recents twice switches to the previous app, as on the phone.
- The bar's buttons accept the first mouse click explicitly; the mirror is the app in front, so macOS would swallow it.
- `run.mjs` acts on log lines in its own time. The page must wait after a line that makes it use the phone.
- Scripts may not move other programs' windows without Accessibility permission, so `bar.js` uses its own window.
- `target/` grows past 15 GB and filled the disk once. `cargo clean --profile dev` is safe.

- The phone hashes through stdin (`sha256sum < file`), because the tool escapes some names when it prints them.
- "Transport endpoint is not connected" from the phone means its shared storage went away, for example during a restart.

- `tauri-nspanel`'s `no_activate(true)` makes the whole app background-only while the panel is built, which hides the main window. Do not use it; the panel is created hidden instead.
- The bridge is a Proxy. It must return `undefined` for `then`, or awaiting `window.droidwire` hangs forever.
- The bundled adb loads `libusb-1.0.0.dylib` from its own folder. Bundle both files.
- `monitor_from_point` takes points, tray icon rects are pixels. See `place()` in `panel.rs`.
- `NSApp.isActive` is true while the panel has keyboard focus even though another app is in front. Check `NSWorkspace.frontmostApplication`.
- `/sdcard` is a symlink: `ls -la /sdcard` lists the link itself. Use `/storage/emulated/0`.
- Android shared storage ignores case: `mv a.txt A.txt` exits 0 and changes nothing. `rename` goes through a temporary name.
- `mv -n` exits 0 when it skips. The outcome is read from whether the source is still there.
- adb prints no push progress without a terminal, so upload progress is the size of the partial file on the phone, asked every 0.4 s.
- Drag-and-drop positions from Tauri are typed as physical pixels but are points on macOS. Do not divide by the pixel ratio.
- When testing drops with a simulated mouse, floating windows of other apps may cover the target without showing in screenshots.
- The screens remove finished transfers from the queue on their own. Tests must read outcomes from `jobsList`.
- A child process shares the history lock for an instant while it starts, so `lock()` retries for a second.
- "No such file" can come from the phone, the Mac or a missing program. `classify` and `run` tell them apart; getting it
  wrong made an edit retry forever.
- Quick Look hangs on damaged PDFs, so every helper program has a time limit.
- `zip` reads a name starting with "-" as an option, and puts its temporary file next to the output unless given `-b`.
- WebKit pauses timers in hidden windows, so the harness needs the window on screen.
- The bundled adb has no mDNS, so `adb mdns services` is empty. Discovery uses `dns-sd`, which never exits: always go
  through `Adb::read_until`, which ends it.
- `adb connect` exits 0 after "failed to connect", and says "already connected" for a dead connection it still lists.
- With a phone on the cable the app skips the start screen. The Wi-Fi dialog is then behind the plus button.
- USB speed varies with cable and port: 14 MB/s was measured on USB 2. `crash.js` allows 30 s per transfer, so use a
  100 MB file there.
- `NSFilePromiseProvider` does not keep its delegate alive; it is stored in `userInfo`. Writing runs on its own queue.
- Reading `~/Downloads` can block until the user answers a macOS prompt, and every ad-hoc signed build asks again. Never do
  it on the main thread: the window did not appear until the prompt was answered.
- WebKit paints a table row's border once per cell when borders collapse, and focuses the panel's first button each time
  the panel opens. See `webkit.css` and `panelOpensUnfocused` in `bridge.ts`.
- WebKit draws nothing in a window that is fully covered, so a background screenshot of it is blank. Bring it to the front.
- The page sees keys before the menu. `App.tsx` handles Cmd+N itself, so `newWindow` in the bridge must really open one.
  (In the Electron app `new-window` only reveals the main window, so Cmd+N probably does nothing there.)
- The notification centre throws when the program is not inside an .app. `notify.rs` checks first.
- macOS names the first menu after the bundle, whatever the code says.
- Run `npx vite build` before the first `cargo build`: the bundle lists the generated licence file.
- `dumpsys battery` also prints "Max charging voltage". The Electron app reads that line as the voltage and shows 5000 mV.
- Android can refuse `input` and `am start` with exit status 0, so `tools.rs` reads the text too.
- The app icon given to `generate_context!` must be an RGBA PNG.

## Rules to keep

- scrcpy stays unmodified. Its server file is checked against the pinned hash before every start.
- Do not capture the mirror window in tests: it shows a private screen.

- Tests may write to a phone only inside a new folder they created themselves (see `harness/files.js`), and must delete it.
- Never ask a real phone to delete a storage root, even to see it refused. `is_protected` is covered by unit tests.
- A folder download works inside its `.part` path, which is then a folder. All scratch data must stay there: that one saved
  path is what recovery removes.
- The range server must keep its checks: unguessable token per file, exact Host header, GET only, forgotten after use.
- Reconnect only phones the user connected to in this session and did not disconnect, recognised by address and by the
  hardware serial in the service name. After QR pairing, connect only to the phone that was paired.
- Edits never push straight over the phone's file. `EditTarget.expected` is what must still be there.
- Save a state before doing the step it describes. Recovery only trusts what was saved.
- A recovered download counts as completed only if the destination is the very file the job wrote (`publish_proof`).
- Every attempt has its own partial file name (`-a<n>`): an adb orphaned by a crash can still write to or delete the old one.
- A restart finds the phone by hardware serial, never by connection. No trusted serial means no restart.
- A row with `backup_path` is the only record of where a user's original is. Never delete it while that file exists.
- `MIGRATIONS` in `store.rs`: append only.
- An upload goes to `.droidwire-<id>-a<n>.part` first, is checked, then moved with `mv -nT`. Never push straight to the final name.
- "Move to phone" deletes a Mac file only if that exact file was uploaded in this session and has not changed (`delete_uploaded`).
- Anything not ported is refused by the bridge with a clear error, never faked.
- Do not kill the shared adb server on port 5037; other tools use it.
- Never put phone serials, file names or paths from a personal phone into committed files.

## Signing

`signingIdentity` is `-` in `tauri.conf.json`: signed on this Mac only. For a public release, set it to the Developer ID and
set `APPLE_ID`, `APPLE_PASSWORD` and `APPLE_TEAM_ID`; Tauri then notarizes. Before that, sign `adb`, `droidwire-thumb` and
`libusb-1.0.0.dylib` with the same identity, `--options runtime` and `--timestamp`: Tauri does not sign programs in Resources,
and Apple refuses the app otherwise. The Electron app's V8 entitlements are not needed. Not tried yet.

## Build and run

```bash
npm install                     # here only
bash ../native/build.sh         # once, about 20 minutes: adb, libusb, thumbnail helper
npm run stage                   # puts those into resources/; nothing compiles without them
npm run verify                  # TypeScript, page, screen tests, Rust tests
npm run build                   # src-tauri/target/release/bundle/macos/*.app
npm run dmg                     # packs that app into release/*.dmg, with SHA256SUMS
```

Window tests (needs an authorized phone):

```bash
npm run harness:build           # run main.js without --script, or it waits for the time limit
node harness/run.mjs --small <remote file> --big <remote file>                      # read-only
node harness/run.mjs --script files.js --small <Mac file> --big <Mac file, 200 MB+>  # creates and deletes its own folder
node harness/run.mjs --script quit-upload.js --big <Mac file, 200 MB+>               # afterwards rmdir Download/droidwire-rust-test-quit
node harness/run.mjs --script crash.js --small <Mac file> --big <Mac file, 100 MB>     # kills and relaunches the app, cleans up
node harness/run.mjs --script checksum.js --small <Mac file> --big <Mac file, 300 MB> --dir <Mac folder of odd files>  # two kills, cleans up
node harness/run.mjs --script settings.js --small <remote file>                        # settings, licences, windows; read-only
harness/make-apk.sh <app.apk> && node harness/run.mjs --script tools.js --small <app.apk>  # needs the Android SDK; installs and removes that app
node harness/run.mjs --script mirror.js                                                # phone unlocked; opens its Settings app, records and deletes
node harness/run.mjs --script desk.js                                                  # the desktop's taskbar and launcher; phone unlocked
node harness/run.mjs --script desk-open.js                                              # many apps open in a window; phone unlocked
node harness/run.mjs --script windows.js --dir <folder with photo.jpg>                 # app windows, layouts, import, WhatsApp files; turns the phone's screen off and on
HARNESS_SHOTS=<existing folder> node harness/run.mjs --script look.js                   # a picture of every page, light and dark; read-only
node harness/run.mjs --script hover.js                                                 # buttons stay readable under the pointer; read-only
node harness/run.mjs --script bar.js                                                   # the button bar with a stand-in window
node harness/run.mjs --script wifi.js                                                  # dialog only, nothing to scan
HARNESS_TIMEOUT=420000 node harness/run.mjs --script wifi.js --pair --small <Mac file>  # cable in, scan the code on screen
harness/make-media.sh <new folder> && node harness/run.mjs --script media.js --dir <that folder>   # opens TextEdit; needs ffmpeg
```

The `harness` feature must never be enabled in a build that is given to users.

Bonjour test without a phone: `cd src-tauri && cargo test real_bonjour -- --ignored`

## Log

- 2026-12-29: Mirroring (step 12) with the bundled scrcpy, a button bar at its window, and new icons. 89 Rust and 77 screen tests
  pass; `mirror.js` and `bar.js` pass on the phone, `tools`, `settings`, `files` and `crash` were rerun. `media`, `checksum` and `wifi` were not.

- 2026-12-29: Checksum verification is on by default and no longer fails on a phone without a checksum tool. `checksum`, `main`,
  `files`, `crash`, `settings` and `media` pass on the phone with it on. In the packaged app a fresh start has it switched on.
- 2026-12-29: Checksum verification ported (step 11). 78 Rust and 75 screen tests pass; the new `checksum.js` passes on the phone,
  and `main`, `files` and `crash` were rerun with the setting off. `media`, `tools`, `settings` and `wifi` were not rerun. The
  switch and "Done, checksum verified" were seen in the packaged app. The phone restarted during one `crash` run
  (its own reason: `reboot,deviceowner`, a device-management app); the repeat passed.
- 2026-12-29: The Electron version moved to `../electron-old`; it still builds and passes its tests there.
- 2026-12-29: The folder stands alone (step 9): own screens, types, icons, dependencies and tool staging; named Droidwire with the
  identifier `com.droidwire.desktop`; first-launch import; tinted menu bar icon; CI and README point here. 69 Rust
  and 75 screen tests pass, and so do `main`, `settings`, `files`, `media`, `tools`, `crash` and `wifi` (without pairing).
- 2026-12-29: Device Tools and APK install ported (step 8). 68 Rust tests pass; the new `tools.js` passes on the phone, and the
  read-only and file management checks were rerun. Every tab looked at in the packaged app.
- 2026-12-29: app menu, settings, update check, notifications, licence texts, ad-hoc signing (step 7). 63 Rust tests and the new
  `settings.js` pass; file management, crash, quit and read-only phone checks rerun. Menu, About, Licenses, second window and
  folder chooser checked in the packaged app. Found on the way: Device Tools was missing from this plan.
- 2026-12-29: file promises for drag-out and the visual gaps (step 6). 59 Rust tests pass; drags to Finder and inside the
  window checked with a real mouse. Fixed on the way: launch could hang on the Downloads permission prompt.
- 2026-12-29: Wi-Fi pairing and reconnect ported (step 5). 56 Rust tests pass, plus one against real Bonjour; the dialog test
  and all earlier phone tests pass. `wifi.js --pair` passes on a real phone. Better than Electron: after pairing it
  matches the exact phone, retries an outdated port, replaces a dead connection, and does not reconnect a phone the user
  disconnected.
- 2026-12-29: folder zips, previews, video stills, open and edit ported (step 4). 46 Rust tests pass; the new phone test
  (`media.js`) and all earlier ones pass, and nothing was left on the phone. Release app 11 MB.
- 2026-12-29: saved transfers ported (step 3). 35 Rust tests plus the shared-history check pass. On the phone: crash test,
  file management, quit and read-only checks all pass, and nothing was left on it.
- 2026-12-29: uploads and file management ported (step 2). 20 Rust tests and 11 phone checks pass; quitting during an
  upload leaves nothing on the phone; a real Finder drop works. Fixed on the way: case-only rename, drop position.
- 2026-12-29: drag to Finder, title-bar drag and menu bar click pass with real mouse input. Proof complete.
- 2026-12-29: downloaded files match the phone by SHA-256; quit test passes; release app built and measured.
- 2026-12-29: window harness passes on a real phone (11 checks). Main window, panel and downloads work.
- 2026-12-29: 12 Rust tests pass; release binary builds (3.6 MB without adb).
