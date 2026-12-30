# Droidwire: feature decisions

Updated 2026-10-10. Proposed release scope; no implementation or release dates promised. Replaces the broad feature inventory. Original feature IDs are retained for traceability.

## Thesis

**Move files from Android to Mac with confidence: know what arrived, recover interrupted work, and undo mistakes.**

Lead with verified imports, recoverable deletes and honest recovery. Mirroring is a useful supporting feature; desktop mode and clipboard are already offered by competitors such as [AirSync](https://www.sameerasw.com/airsync). Signing stays deferred. No paid backend or Rust rewrite is required for this plan.

## Decisions

| Decision | Scope |
|---|---|
| Build F7 first | One durable job model for transfers, imports, verification and the future inbox. No independent state stores per feature. |
| Dependency order | F7 persistent jobs → F2 imports → integrated F9 verification → F3 reviewed offload. Standalone F9 verification can ship earlier on F7. |
| Ship useful changes independently | F12 batch rename and W3 command palette need not wait for prototypes. F1 trash is a follow-on candidate with restore/crash tests, not a trivial delete wrapper. |
| Prototype M1 before S1 | First prove scrcpy integration. Quick Share comes later because interoperability and discovery depend on external implementations. |
| Prototype S3 independently | Compare plain HTTP and HTTPS browser flows; neither blocks the foundation release. |
| Include interaction in the roadmap | M1 mirroring, S1/S2 Quick Share, W1/W2 desktop-style workspace and M7 individual app windows are planned stages. W11 independent Android desktop is a bounded experimental stage, subject to device capabilities. |
| No companion in stages 1–3 | Import uses ADB. Browser sharing and Quick Share remain companion-free paths. Reconsider once, only if those sharing routes fail the usability gates. |
| Limit any future companion | Initial scope would be Android share target, explicit pairing and file transfer. Notifications and remote-control suites are not included. |
| Narrow F15 | Future export action is labeled “Remove EXIF GPS data,” initially on tested JPEG files; preserve originals. No claim that all metadata is removed. |
| A1 after the job interface | CLI/Shortcuts are follow-ons that reuse job submission and status; do not create a separate transfer engine. |

## Roadmap stages

### 1. Dependable jobs and contained improvements

- **F7 persistent jobs — release blocker:** persist intent, stable device identity, source/destination, conflict decision, lifecycle state and failure reason. Recover interrupted jobs after relaunch without silently changing devices or overwriting files.
- **F12 batch rename — ship if ready:** preview names, detect invalid names/collisions and report partial completion.
- **W3 command palette — ship if ready:** expose existing navigation and actions first; no new app-launcher subsystem.
- **F9 standalone verification — ship if ready:** optional content verification attached to F7 jobs; distinguish copied, verified, failed and verification-unavailable.
- Run bounded M1 and S3 prototypes as independent workstreams. A failed prototype does not prevent this release.

### 2. Repeatable imports and an optional mirror

- **F2 incremental import:** use F7 for execution and a shared import manifest for previous results; preview additions/changes, skip previously imported content and handle changed files with the same name.
- Integrate **F9** with imports. A timestamp/size match is not a checksum result.
- Ship **M1 mirror launcher** only if its prototype passes. Start with a separate owned window and basic controls, not an embedded desktop environment.
- **F1 trash** can ship independently once restore, space accounting and interruption behavior pass. Start with explicit emptying; no automatic purge.
- **F3 verified offload** is a gated follow-on: verification must refer to the current source, destination must still exist, and removal requires user review. Preserve the recovery record. It does not block imports or mirroring.

### 3. Quick Share and one transfer inbox

- **S1 Quick Share receive:** prototype Android's built-in Share → Quick Share → Mac flow without ADB or a Droidwire phone app. Ship on evidenced device combinations after the gates pass.
- **S2 Quick Share send:** add Mac-to-Android sharing after receiving is stable; include explicit QR/manual discovery guidance where needed and test both directions independently.
- **S3 browser sharing:** may ship first if it passes sooner, as a guest/fallback route. It does not remove Quick Share from the roadmap. If S1 fails its gate, record why and defer it rather than advertising compatibility.
- **S6 inbox** is a view of F7 jobs, with route-specific capabilities and errors.
- Include a chosen destination folder (S7), explicit acceptance and session expiry (S5).
- Scope **W9 recovery** to identifying the same phone and offering safe retry/restart. Seamless byte-level switching between Wi-Fi and USB is not planned.

### 4. Desktop-style Phone Desk

- **W1 workspace:** combine Files, Screen, Apps and Inbox in an optional desktop-style layout; keep the existing file browser available.
- **M6 app launcher:** search and launch installed Android apps from the Mac, with the selected phone clearly identified.
- **W2 saved layouts:** save arrangements for file management, importing and presenting the phone. Restore layout without automatically restarting operations.
- **M2 recording and M9 clipboard:** add explicit recording and text handoff after the mirror is stable; detect unsupported capabilities and keep clipboard synchronization optional.
- **M7 individual app windows:** prototype one Android app in a resizable Mac window using a virtual display. Apps execute on the phone; test focus, resize, rotation, close behavior and protected content, with ordinary mirroring as fallback.

### 5. Independent Android desktop — experimental

- **W11 desktop session:** evaluate a DeX/Pixel-style independent Android workspace through a supported virtual display/launcher. Detect capabilities and publish device-specific support; do not promise a universal DeX replacement.
- Begin with one desktop session and test phone use during the session, input focus, app lifecycle and disconnect recovery. This is distinct from a desktop-looking Mac UI and from copying the phone screen.
- Multi-window behavior within that session depends on Android and its launcher. Multiple separately streamed app displays (M8) remain outside scope.
- This stage does not replace Android, install a new OS or make Android apps run natively on macOS. It cannot block stages 1–4.

No version number is assigned yet. A patch release is not required by the completed v1.4.1 validation.

## Required reliability work across the roadmap

All items below are required. They are acceptance criteria for the relevant stage, not optional polish. The target is safe failure, truthful status and recoverable work; “failproof” is not a zero-failure guarantee across arbitrary hardware.

| ID | Requirement | Steps and acceptance criteria | Stage |
|---|---|---|---|
| R1 | Durable storage and migrations | Record the selected engine and schema in F7-DESIGN; verify transactions, migration rollback, newer-schema handling, disk-full and corrupt-store handling in the packaged arm64 app. Preserve unreadable evidence. If persistence is unavailable, visibly disable durable workflows or require an explicit temporary-mode choice; never silently claim recovery is available. | 1, every schema upgrade |
| R2 | Phone identity and safe fallback | Separate stable identity from IP/port; validate identity before every attempt and reject ambiguous matches. Treat missing, placeholder or duplicated serials as unidentified. Hold recovered jobs for explicit resolution; model name, IP and the active UI selection are never enough to auto-rebind. Do not enable destructive recovery until identity is established. | 1, every new transport |
| R3 | Onboarding and diagnostics | Explain USB authorization, QR and six-digit Wi-Fi pairing, local-network permission and blocked discovery. Provide manual-connect fallback and actionable errors. Test fresh and existing pairing separately; offer user-reviewed local diagnostics with sensitive paths/tokens excluded or redacted. | 1 improvements, 2–5 feature setup |
| R4 | Space and resource preflight | Check the destination filesystem/phone volume, temporary staging, trash and batch requirements before work. Unknown free space is not a successful check. Recheck as jobs execute, handle mid-copy disk-full and clean only owned partial files. Account for simultaneous jobs; estimates cannot guarantee space against other applications. | 1 transfers, 2 import/trash/offload, 3 sharing |
| R5 | Performance and responsiveness | Measure startup, idle CPU, total process memory, 10,000-entry folder browsing, a 2 GB transfer and many-small-file batches. Stream file data; bound queue/concurrency and progress events. Establish numeric budgets from the baseline before each feature ships. Compare transfers with mirroring enabled; use bounded backpressure rather than growing memory indefinitely. | Baseline in 1; repeat for 2–5 |
| R6 | Per-device capability detection | Separate detected, tested, unavailable and unknown capabilities. Enable files, sharing, control, audio, recording, app windows and desktop features only when the required route/permissions support them. Recheck after reconnect or helper failure; provide a clear fallback. Unknown support must not be advertised as tested. | 1 architecture; UI in 2–5 |
| R7 | Compatibility and distribution evidence | Record exact commits/helper versions and fresh/existing pairing in DEVICE-MATRIX. Test Pixel, Samsung and another OEM when available; pending hardware is not passed. Test older macOS only on a suitable Mac/VM. Apple Silicon-only distribution is intentional for the current roadmap; Intel builds are outside scope. Verify bundled helpers on a minimal PATH and preserve license inventories. | Every release |
| R8 | Accessibility | Complete primary flows using keyboard only; verify focus order, modal focus/return, accessible names, VoiceOver announcements and readable scaling/contrast. Status cannot rely on color alone. Include progress, failures and recovery actions. | Every stage before release |
| R9 | Recovery boundaries and fault injection | Test interruption before/after store writes, transfer completion and final publication, plus source/destination races, cancellation, device switching and helper crashes. Persist waiting jobs at enqueue time. Ambiguous finalization stays interrupted unless there is reliable evidence of publication; equal size alone must not infer successful recovery. Give folder/ZIP jobs the same overwrite and recovery guarantees or explicitly restrict them. | 1 blocker; extended for new job kinds |
| R10 | Verification and destructive-action safety | Keep copied, size-matched and checksum-verified distinct. Verify the current source and destination before offload; if either changed, stop for review. Retain import/offload evidence independently of short-lived transfer history. Crash-test trash/restore and delete authorization boundaries. | F9 and stage 2 blocker for offload |

The current [F7 design](F7-DESIGN.md) describes a vertical slice, not completion of these requirements. In particular, waiting renderer jobs, folder/ZIP guarantees, identity ambiguity, persistence fallback and finalization inference must be reconciled against R1/R2/R9 before claiming the persistent-job foundation is release-ready. The existing SQLite decision uses `node:sqlite`; its reported packaging evidence must be linked and independently repeatable, rather than reopened merely to add a native module.

Release decisions use a checklist of implemented, passed, failed, blocked and not tested requirements. Ship only the features whose applicable gates pass. Preserve original files on failed copies, avoid silent overwrites, and explain what the user must do next. Automated fault tests come first, followed by real hardware and packaged-app checks; test fixtures stay in generated dedicated folders.

### Sharing and desktop-specific release gates

- **Quick Share receive and send:** keep separate result rows and gates. S2 must pass five send attempts per supported phone, with manual/QR discovery where required, collisions, rejection, interruption and hash comparison. S1 results never imply S2 passed.
- **Mirroring:** verify correct-device input, quit/disconnect cleanup, helper crashes, lock/unlock and continued transfer responsiveness. Detect unsupported control/audio instead of making a universal claim.
- **App windows and independent desktop:** record phone, Android build, launcher, helper and tested apps. Verify input focus, resize, close, reconnect and concurrent normal phone use. Protected or incompatible apps get an explicit unsupported result and mirror fallback; no attempt to bypass platform restrictions.

## Prototype status (2026-10-10)

Only a Pixel 4a on Android 13 is available, paired with one Apple Silicon Mac on macOS 26.6.2. No other phone or Mac has been tested.

| Prototype | Status |
|---|---|
| F7 persistent jobs | Design in [F7-DESIGN.md](F7-DESIGN.md). Implemented with enqueue-time persistence and one main-process queue. Final-build real-phone pass: 80/80 repetitions on a Pixel 4a (crash, normal quit, adb drop, cancel, source and destination changes, disk full, ZIP), with fake-transport tests and packaged-app checks. **Not yet complete: the physical cable-unplug test is blocked** (needs the person at the phone); Wi-Fi reconnect and other phones are untested. |
| M1 scrcpy launcher | Blocked: pending additional hardware (the gate needs a second OEM beside the Pixel). Not started. |
| S1 Quick Share receive | Blocked: pending additional hardware (three phones needed). Not started. |
| S3 browser sharing | Not started; the gate also needs three phone/browser combinations. |
| Older macOS | Not tested. Needs a suitable Mac or VM. |

Missing hardware is blocked, never a pass. Results go to [DEVICE-MATRIX.md](DEVICE-MATRIX.md) with the fields listed there (exact commit, helper versions, phone and Android version, Mac and OS, fresh versus existing pairing).

## Prototype budgets and stop rules

Each prototype gets at most five engineering days after its prerequisites are available. At expiry, record pass, fail or blocked with evidence. Missing hardware is blocked, never a pass. Stop implementation when a gate fails; reopening requires a revised hypothesis and a new bounded scope.

| Prototype | Proof required | Stop / do not ship if |
|---|---|---|
| M1 scrcpy launcher — first | Packaged app with no Homebrew dependency; use bundled ADB; correct phone selection; mirror/control, quit and disconnect cleanup; file transfers remain usable. Pixel baseline plus one additional OEM. | Cannot produce a reproducible package with dependency notices, leaves owned helpers running, redirects input, disrupts transfers, or works on only the baseline phone. |
| S3 browser sharing — independent | Upload/download via file picker on three available phone/browser combinations; record 300 MB and 2 GB transfer hashes, memory behavior, cancel, disk-full and session expiry. Compare HTTP and HTTPS onboarding. | Core flows require certificate-warning bypasses, cannot stream without whole-file memory growth, or fail on two of three combinations. No production release until the chosen transport's trust/confidentiality trade-off is explicitly decided. |
| S1 Quick Share receive — after M1 evaluation | Three phones, including Samsung and a Google-based implementation; five attempts each, multi-file transfer, rejection and interruption cleanup. | Fewer than two of three phones complete all five receive attempts correctly, or remaining compatibility gaps cannot be clearly bounded. If fewer phones are available, leave the prototype blocked. |
| M7 individual app window — after M1 ships | One app on a virtual display; resize, focus, rotation, close/disconnect behavior on two OEMs; record app-specific failures. | Wrong-phone input, lost app state during ordinary lifecycle actions, or no reliable fallback. Ship only evidenced combinations. |
| W11 independent desktop — after stage 4 | One independent desktop session on a compatible phone, with repeatable startup/cleanup and concurrent normal phone use; record Android and launcher requirements. | Requires unsafe global settings changes, disrupts normal phone use or cannot recover cleanly. Defer unsupported devices; no universal-support claim. |

### S3 transport decision

Basic file inputs and normal downloads can be evaluated over HTTP. A phone visiting the Mac's LAN address is not visiting its own localhost; secure-context exceptions do not automatically apply. Clipboard/camera and other browser capabilities have additional secure-context requirements. [Browser secure contexts](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Secure_Contexts)

The HTTP prototype uses a high-entropy single-use bootstrap token in the QR, expiring after 10 minutes. Redemption invalidates the bootstrap token and creates a session with a 10-minute absolute lifetime; no new transfers start after expiry, and active transfers stop and clean up owned partial files. Test expiry mid-transfer explicitly; longer sessions require a later reviewed policy. Include Mac-side acceptance, bounded destinations and a clear “unencrypted local transfer” label. Tokens must not appear in routine logs. A token prevents casual unauthenticated use; it does not protect against LAN interception or active modification. A Wi-Fi warning is disclosure, not encryption, and the app cannot reliably classify every network as trusted.

Test trusted HTTPS separately. Do not make self-signed certificate bypassing the normal onboarding path. A real-certificate design using a controlled domain and DNS-01 is a research option, not an assumed free/offline solution: define domain ownership, key isolation, DNS permissions, issuance/renewal, internet dependence and rate-limit handling. A Cloudflare Worker is one possible component, not a requirement. [Let's Encrypt DNS-01](https://letsencrypt.org/docs/challenge-types/)

### scrcpy redistribution check

Upstream scrcpy is Apache-2.0. Pin the chosen release; include its license and applicable notices, preserve required attribution and identify any modifications. Inspect the exact packaged dependency inventory separately: upstream build instructions require FFmpeg and SDL, whose chosen builds must also have appropriate redistribution materials. Continue using Droidwire's source-built ADB. This source-level check is not a completed binary-distribution audit. [scrcpy license](https://raw.githubusercontent.com/Genymobile/scrcpy/master/LICENSE), [build dependencies](https://raw.githubusercontent.com/Genymobile/scrcpy/master/doc/build.md)

## Onboarding and success measures

QR wireless ADB pairing already exists in `WirelessConnectModal.tsx` and is the default mode. Published v1.4.1 QR pairing was verified on the Pixel 4a. It avoids a cable but still needs Developer options, Wireless debugging and phone consent. Improve instructions and diagnosis; do not count existing QR pairing as a new feature.

There is no current beta email gate, registration or telemetry. Use local test reports and voluntary user reports; do not infer that legacy email records authorize outreach. Numerical thresholds below are proposed release gates, not observed performance.

| Stage | Measure and proposed gate |
|---|---|
| Baseline | Recruit five consenting friends or voluntary beta testers for observed setup sessions; the owner coordinates availability. Record time from fresh launch to first hash-verified transfer, setup steps and abandonment reason. If unavailable, report the user-study metric as pending and use scripted engineering measurements separately; never count developers repeating their own setup as five independent users. Establish the baseline before claiming improvement. |
| 1: F7 | Exercise process crash, normal quit, disconnect, disk-full and source-change recovery, five repetitions each: no false completion, wrong-device write or unintended overwrite. Record outcomes/counts rather than implying population reliability. |
| 1: F9 | All deliberately corrupted fixtures are detected; every verified result records algorithm and result; unavailable verification is never shown as passed. |
| 2: F2 | Ten repeated imports per supported test device: no duplicate unchanged imports, no skipped changed fixture and matching destination hashes. Report completed/attempted runs and failures. |
| 2: F1/F3 | Restore collision and interrupted-operation fixtures preserve recoverability. Offload is blocked for changed sources, missing destinations or unsuccessful verification. |
| 3: sharing | Five send/receive attempts per supported combination; exact hashes and cleanup pass. Record time to first transfer and failure reason; support only combinations with evidence. |

Update [DEVICE-MATRIX.md](DEVICE-MATRIX.md) after every prototype and hardware run, including failed and blocked results. Link raw evidence where available; historical summaries are not new executions.

## Not planned

- M8 multiple independent Android app windows; M12 camera/document capture or virtual webcam.
- W8 offline catalog; W10 multi-phone desktop workspace; universal Android desktop support across all phones.
- A6 phone remote/trackpad; A7 Android as a Mac display; S9 persistent trusted-device auto-accept.
- F6 two-way sync and W9 seamless transfer handoff.
- M10/M11 companion-based screen capture/control; A4 notifications/replies; A5 companion media/ring tools.
- A cloud transfer service or full Rust conversion.

Other earlier ideas—Finder mount, archive browsing, duplicates, advanced automation and MTP restoration—remain outside this roadmap. Reopen only for a demonstrated user need after the core gates pass. Phone Desk, app windows, recording and clipboard integration are explicitly included in stage 4; independent desktop evaluation is stage 5.

## Corrections retained from the research

- MTP source exists, but v1.4.1 does not ship it. Existing cancellation and licensing issues remain.
- NearDrop documents sending as well as receiving. **S2 Quick Share sending does not inherently require a Droidwire companion.** It is planned after S1 receiving, with its own compatibility checks. [NearDrop](https://github.com/grishka/NearDrop)
- Existing pause/resume restarts a download; reordering and completion notifications already exist.
- HEIC preview conversion exists; a user-facing export action would be new.
- The browser prototype is a Mac-hosted endpoint, distinct from the retired phone-server/tethering architecture. This decision document does not reintroduce a phone server.
