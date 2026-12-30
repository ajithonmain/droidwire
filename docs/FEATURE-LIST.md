# Droidwire: new features and Rust parity

Written 2026-12-29. This is a list of work, not a release promise.

Decided 2026-12-30: Droidwire Suite (`desktop-suite/`) is the main app; its state is in `desktop-suite/STATUS.md`. What follows is the earlier list.

Decided 2026-12-29: all work now targets the Rust version (`desktop-rust/`). The Electron app (`desktop/`) is the reference; new features are built in Rust, and the Electron column below only records what already exists there.

Status values: `no` = not built, `partial` = some of it exists, `yes` = exists. Rust status was read from the registered commands and `desktop-rust/src/bridge.ts` while the Rust code was still being written; it was not built or run for this list.

## 1. New features (from the Sidekick comparison)

| ID | Feature | What it needs | Electron | Rust |
|---|---|---|---|---|
| N1 | Fast photo thumbnails | Read the first 128 KB and use the embedded EXIF thumbnail; fall back to full pull plus `sips`; disk cache keyed by serial, path, size, modified time | no | no |
| N2 | Photo gallery | Media listing over DCIM, Pictures, Download; albums; month groups; only visible rows rendered | no | no |
| N3 | Gallery actions | Large preview, arrow keys, multi-select, Save to Mac through the transfer queue, video posters | no | no |
| N4 | Call controls | Dial, answer, hang up via `am start` and key events; ringing state from `dumpsys telephony.registry`. Audio stays on the phone. Caller number may be hidden | no | no |
| N5 | Notifications, read only | `dumpsys notification --noredact`; opt-in because content is private. No replies | no | no |
| N6 | Media controls in menu bar, with track name | Existing key events plus `dumpsys media_session` | partial | no |
| N7 | Clipboard both ways | Through scrcpy mirroring; plain `adb shell` cannot do it | no | no |
| N8 | Limits section on the site | State plainly what the app cannot do, next to "no account, no cloud" | no (site) | not applicable |
| N9 | Keep original photo dates | Pull with `adb pull -a` so downloads keep the phone's modified time. Both apps omit `-a` today (from reading the code, not tested on a phone) | no | no |
| N10 | Auto-import on plug-in | New photos copy into dated folders when the phone connects. Builds on F2 | no | no |
| N11 | Free up space | Largest files and old downloads in one list; removal only after a verified copy. Builds on F3 | no | no |
| N12 | WhatsApp media view | Photos, videos and documents in one place, after the gallery. The sidebar only opens the folder today | no | no |

N4 to N7 are untested on a phone.

Decided 2026-12-29: N4 (call controls) and N5 (read-only notifications) stay on the list. This overrides the "Not planned" entry in [FEATURE-RESEARCH.md](FEATURE-RESEARCH.md) for those two only; notification replies and the phone remote/trackpad remain not planned. That file also says no Rust rewrite is required for its plan.

Build order: N9 (small fix), N1, N2, N3, then N4. N10 and N11 wait for F2 and F3. N12 follows the gallery.

## 2. Already planned (FEATURE-RESEARCH.md)

Listed so the Rust version accounts for them. Electron status for these was not re-checked against the code; see FEATURE-RESEARCH.md for scope and release gates.

| Stage | Features |
|---|---|
| 1 | F7 persistent jobs, F9 verification, F12 batch rename, W3 command palette |
| 2 | F2 incremental import, M1 mirror launcher, F1 trash, F3 verified offload |
| 3 | S1 Quick Share receive, S2 Quick Share send, S3 browser sharing, S6 inbox |
| 4 | W1 workspace, M6 app launcher, W2 saved layouts, M2 recording, M9 clipboard (same as N7), M7 app windows |
| 5 | W11 independent Android desktop (experimental) |

## 3. Rust parity: exists in Electron, missing in Rust

Names are `DroidwireAPI` methods from `shared/api.ts`.

| ID | Area | Missing |
|---|---|---|
| P1 | Upload | `queueUpload`, `pushFile`, `showOpenDialog`, `deleteLocalFile` |
| P2 | File management | `deleteFile`, `renameFile`, `moveFile`, `mkdir`, `copyFile`, `findFiles`, `statFile` (stub) |
| P3 | Preview and edit | `previewFile` (stub), `videoThumb` (stub), `editOpen` |
| P4 | Persistent jobs | `jobsList` (stub), `jobsStatus` (memory only), `jobsRestart`, `jobsDismiss`, `jobsRecheck` |
| P5 | Direct transfers | Folder downloads (refused), `pullFile`, `zipAndPull`, `cancelTransfer` (check which are still needed beside the queue) |
| P6 | Device tools | `batteryDetail`, `deviceDetail`, `storageDetail`, `listApps`, `duChildren`, `installApk`, `phoneAction`, `launchApp`, `capabilities` |
| P7 | Mirroring | `mirrorStart`, `mirrorStop`, `mirrorNav`, `mirrorStatus` (stub) |
| P8 | Wi-Fi | `adbPair`, `adbConnect`, `qrPairStart`, `qrPairStop`, wireless events |
| P9 | App shell | `pickDownloadDir`, `setDownloadDir`, `checkUpdateSilent` (stub), `openReleasePage`, `notify` (stub), `showAbout`, `getLicenses`, menu actions |

## 4. Order for Rust

1. P1 and P2: without them the app cannot upload or manage files.
2. P3: N1 to N3 depend on previews.
3. P4, then P8.
4. P6, P7, P9.
5. New features N1 onward.
