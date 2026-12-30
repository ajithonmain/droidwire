# Droidwire device evidence matrix

Updated 2026-12-30. Recorded evidence, not a promise of universal compatibility.

**Droidwire Suite** was tried on a Motorola Edge 20 Fusion (first row). The rest is about the Electron version.

**Hardware in hand then:** one phone, a Pixel 4a on Android 13, and one Mac, Apple Silicon on macOS 26.6.2. Everything marked as evidence below comes from that pair. Other phones, other Android versions and other macOS versions are untested; older macOS (the app's floor is macOS 12) stays "not tested" until a suitable Mac or VM is available.

| App/build | Phone / Android | Mac | Capability | Result / date | Evidence and limits |
|---|---|---|---|---|---|
| Droidwire Suite 1.5.0-alpha.1, built on this Mac | Motorola Edge 20 Fusion / Android 13 | Apple Silicon | USB: desktop, app windows, mirror, photos, storage, apps | Pass, 2026-12-30 | `desktop-suite/harness`: desk 17, windows 19, desk-open 23, mirror 35, suite 30, people 4, bar 11, grid 4 checks. Calls, contacts and WhatsApp with made-up data only |
| Published 1.4.1 DMG | Pixel 4a / Android 13 | Apple Silicon / macOS 26.6.2 | USB ADB | Pass, 2026-10-09 | IPC 50/50; full UI 48/48; storage-root K 1/1 from fresh launch |
| Published 1.4.1 DMG | Pixel 4a / Android 13 | Apple Silicon / macOS 26.6.2 | Wireless ADB + QR pairing | Pass, 2026-10-09 recorded run | Wi-Fi 16/16; USB removed; transfer hashes, cancellation and Wi-Fi-drop reconnect. Final follow-up reused recorded Wi-Fi evidence. |
| Published 1.4.1 | Pixel 4a / Android 13 | Apple Silicon / macOS 26 | Six-digit pairing | Not tested | UI exists; needs hardware verification |
| Published 1.4.1 | Pixel 4a / Android 13 | Apple Silicon / macOS 26 | Reconnect after app restart | Not implemented automatically | Manual Connect field required |
| Published 1.4.1 | Other phones / Android versions | Other supported macOS versions | USB / wireless | Not tested | Do not extrapolate Pixel results |
| Published 1.4.1 | Any | Intel Mac | App runtime | Unsupported build | No Intel release produced |
| Development MTP path | Pixel 4a / Android 13 | Apple Silicon Mac | MTP cancellation | Failed historical validation | MTP is excluded from release; phone required replugging |
| Local build `bbe1e25` + 38 uncommitted changes, unsigned arm64 .app (asar `b091cf2f...`) | none (no phone) | Apple Silicon / macOS 26.6.2 | `node:sqlite` store, startup recovery, floating transfers UI | Pass, 2026-10-11 | `driver-jobs.mjs --app` 7/7; `driver.mjs --app` smoke passes; `check-package` passes. SQLite 3.53.0, schema 2. Seeded profile; not a transfer run. |
| Local build `bbe1e25` + 38 uncommitted changes, unsigned arm64 .app (asar `b091cf2f...`) | Pixel 4a / Android 13 (TQ3A.230805.001.S2), USB ADB, existing authorization, fresh app profile | Apple Silicon / macOS 26.6.2 | F7 upload and download of the 300 MB and 2 GB fixtures | Pass 1/1, 2026-10-11 | SHA-256 equal to the manifest on the phone (`sha256sum`) and on the Mac. 31-32 MB/s up, 40-41 MB/s down. `evidence/f7-hardware-2026-10-11-final-build.json` |
| same | same | same | F7 names (11 usable), long path, 200 small files, both directions | Pass 212/212 | All hashes match. Four fixture names use characters Android refuses (`"` `*` `?` `<` `>` `|` and a tab) and could not be uploaded: a phone limit, recorded. |
| same | same | same | F7 cancel (upload, download), 5 reps each | Pass 5/5 + 5/5 | Stops in 0.2 s (upload); no final file, no temp file, record `cancelled`. |
| same | same | same | F7 crash (SIGKILL) during upload, download; 5-queued batch | Pass 5/5, 5/5, 1/1 | Relaunch shows `interrupted`; partial data removed; restart completes; hashes match; no leftovers. Batch: 3 interrupted mid-transfer + 2 never started, all 5 restarted and verified. |
| same | same | same | F7 normal quit during upload, 5 reps | Pass 5/5 | `interrupted by quit`; restart completes; hash matches. |
| same | same | same | F7 adb server dying mid-transfer (upload, download), 5 reps each | Pass 5/5 + 5/5 | Classified `interrupted / device-disconnected`; retry as the same job completes; hashes match. Download case regression-tested with the exact output observed (`[ 12%] /sdcard/...` only). Not a physical unplug. |
| same | same | same | F7 source changes mid-download, 5 reps | Pass 5/5 | Nothing published; retry needs confirmation; confirmed restart completes. |
| same | same | same | F7 destination races (appears, approved replace, edit) uploads; appears, downloads | Pass 15/15 + 5/5 | Real `mv -n` on the Pixel: nothing overwritten, edits and racers preserved, no parked or temp files left. |
| same | same | same | F7 Mac disk full before copying (5) and during a copy (2) | Pass 5/5 + 2/2 | Throwaway 900 MB disk image. Refused with no data written, restart after freeing space; mid-copy: failed `no-space`, partial removed, existing file untouched. |
| same | same | same | F7 ZIP: completion, conflicts, cancellation, crash | Pass 1/1, 3/3, 3/3, 3/3 | `unzip -t` valid; 200/200 and both 300 MB members match the manifest; job says `verify none`. Killed app leaves 1 zip scratch folder in TMPDIR until the next launch cleans stale ones. |
| same | same | same | F7 physical cable unplug and replug during a 2 GB upload | **Blocked** | Needs the person at the phone; deferred by the user. Driver step exists (`--only unplug`) and notifies via ntfy. |
| same | same | same | F7 wireless ADB restart by identity across a reconnect; upload to a nearly full phone | Not tested | Wi-Fi not exercised in this task; filling the phone is unsafe. |
| No prototype yet | Needs an additional OEM phone | Apple Silicon / macOS 26.6.2 | M1 scrcpy launcher | Blocked: pending additional hardware | The gate needs the Pixel baseline plus one other OEM. Not started; no compatibility claims. |
| No prototype yet | Needs three phones incl. Samsung and a Google-based implementation | Apple Silicon / macOS 26.6.2 | S1 Quick Share receive | Blocked: pending additional hardware | Fewer than three phones leaves the prototype blocked, not passed. |
| No prototype yet | Not tested | Not tested | S3 browser sharing | Not started | Gate needs three phone/browser combinations. |
| Any build | Any | macOS older than 26 (floor is 12) | App runtime | Not tested | No older Mac or VM available. The binary's minimum-OS field is checked statically by `check-package`; that is not a run. |

Source: [HARDWARE-CHECKLIST.md](HARDWARE-CHECKLIST.md), especially Published-file runs. Its final published-file results supersede earlier intermediate failures; retain the history there.

## F7 evidence index

The run files themselves are not part of the repository.

| File | What it is |
|---|---|
| `f7-hardware-2026-10-11-final-build.json` | **Complete pass on the final build: 80/80.** Commit `bbe1e25` + uncommitted, asar `b091cf2f...`. |
| `f7-hardware-2026-10-11-run-a.json` | Earlier build: 28 passed, 1 failed, 41 blocked. Found shared-temp-name and misclassification bugs; the phone dropped off adb. Kept as history. |
| `f7-hardware-2026-10-11-run-b.json` | Earlier build: remaining groups; upload drop passed, download drop failed (unrecognised error text). |
| `f7-hardware-2026-10-11-run-c-download-drop.json` | After the classification fix: download drop 5/5. |
| `f7-hardware-2026-10-11-run-d-zip.json` | ZIP group 10/10 on the post-fix build. |
| `f7-hardware-2026-10-10-run-1-aborted-by-hang.json` | A run stopped by hand after a test-driver hang; its results are not valid evidence. |

Reproduce with `desktop/driver-hw-jobs.mjs` (fixtures from `npm run fixtures`); every run records commit, working-tree state, adb and Electron versions, phone and Mac, pairing state and counts. Runs that changed application code were repeated on the final build rather than mixed.

## What every future run must record

| Field | Example |
|---|---|
| Date | 2026-10-10 |
| Exact app commit (and whether the tree was clean) | `bbe1e25`, clean; or `bbe1e25` + uncommitted changes (say so) |
| Published or locally built, packaged or dev bundle | locally built unsigned arm64 `.app` |
| Helper versions | adb `1.0.41` (bundled), thumbnail helper, scrcpy/other helper release if any; Electron `42.5.0` |
| Phone model / OEM | Pixel 4a / Google |
| Android version and build | 13 / build id from `getprop ro.build.id` |
| Mac architecture and macOS version | Apple Silicon / macOS 26.6.2 |
| Transport, network, browser where relevant | USB ADB; Wi-Fi network name class (home/office), browser name and version for S3 |
| Fresh or existing pairing / profile | fresh (new `--user-data-dir`, adb keys removed) or existing |
| Attempted / passed counts | 5 / 5 |
| Hashes where applicable | fixture manifest from `scripts/gen-fixtures.mjs`, `--verify` output |
| Failure or blocked reason | e.g. blocked: second OEM phone unavailable |
| Evidence location | log, screenshot or manifest path |

Add unsuccessful and blocked runs too. Never replace “not tested” with a pass based solely on source inspection.
