# F7 persistent jobs: design

Status: implemented 2026-10-10; second pass closed the release-blocking gaps (enqueue-time persistence, one queue, overwrite races, proof-based recovery, ZIP guarantees). See "Implementation status" at the end for exactly what is and is not proven. Part of the plan in [FEATURE-RESEARCH.md](FEATURE-RESEARCH.md). Hardware evidence is tracked in [DEVICE-MATRIX.md](DEVICE-MATRIX.md); nothing here claims a hardware result.

## Goals and non-goals

Goals: a transfer that was running when the app crashed, quit, lost its phone or ran out of disk is still known after relaunch, is labelled truthfully, and can be restarted without writing to the wrong phone or overwriting a file that changed.

Non-goals for this slice:

- **No byte-level resume.** `adb pull` and `adb push` cannot continue a partial file. A recovered job is *restarted from the beginning*, and the UI says so ("Restart from the beginning").
- No content hashing. A finished job is "copied, size matched", never "verified". Hash verification is F9 and attaches to this model.
- MTP is not shipped in 1.4.1; the job code is transport-agnostic but only ADB is exercised.

## Job schema

One SQLite table, one row per job. Columns are stable names; anything feature-specific later goes in `meta` (JSON) or in a new migration.

| Column | Meaning |
|---|---|
| `id` | Text primary key. For jobs started from the UI this is the renderer's transfer id (`dl-...`, `ul-...`), so progress events, cancel and the job are one identity. |
| `kind` | `pull` (phone file to Mac), `push` (Mac file to phone), `zip-pull` (phone folder as a zip). |
| `origin` | `ui` today. Reserved: `import`, `inbox`, `cli`. |
| `batch_id` | Null today. Groups the items of one import or offload run. |
| `state` | See state machine. |
| `device_transport` | `adb` or `mtp`. |
| `device_conn` | The connection serial used for the current attempt (USB serial, or `ip:port` for Wi-Fi). Transient: informational and for logs only, never used to find the phone again. |
| `device_id` | Stable device identity (below). Null when none could be established. |
| `device_label` | Model name at creation, for display only. |
| `source_path` | Absolute path on the source side (remote POSIX for pull and zip-pull, local for push). |
| `source_size`, `source_mtime` | Source fingerprint recorded on the first attempt. Null for `zip-pull` (a folder has no single fingerprint). |
| `dest_path` | Absolute path on the destination side. |
| `dest_existed`, `dest_size`, `dest_mtime` | Destination fingerprint at the moment the conflict decision was made. |
| `conflict` | `none` (nothing was at the destination) or `replace` (something was, and the user's choice in the existing conflict dialog was Replace). "Keep both" never reaches the job layer: the renderer has already picked a unique name. |
| `temp_path` | Where the in-flight copy lives. Recorded before the transfer starts. |
| `publish_proof` | `dev:ino:size:mtimeNs` of the finished local temp file, written (with the `finalizing` state) before publishing. Hard links and renames keep all four, so a destination that still matches is demonstrably the file this job wrote. |
| `backup_path` | While a replace is in flight, where the user-approved original is parked. Cleared when the replace finishes or the original is put back. |
| `bytes_total`, `bytes_done` | Last known progress. Informational. |
| `attempts` | Count of attempts started. |
| `failure_code`, `failure_message` | Why the job is not completed. Null while queued, running and completed. |
| `verify` | `none` or `size`. `size` means the finished destination size equals the source fingerprint. Not a checksum. |
| `created_at`, `updated_at`, `finished_at` | Epoch ms. |
| `meta` | JSON, reserved. |

A second table, `job_attempts(job_id, n, started_at, ended_at, outcome, failure_code, device_conn, temp_path)`, keeps the per-attempt history. A third, `meta(key, value)`, is not used; the schema version lives in `PRAGMA user_version`.

## State machine

```
            +--------+  begin attempt   +---------+  data complete,   +------------+  rename done,    +-----------+
 create --> | queued | ---------------> | running | --size matched--> | finalizing | --size matched-> | completed |
            +--------+                  +---------+                   +------------+                  +-----------+
                ^  ^                      | | |                          | |
                |  | restart              | | +--- error -----> failed <-+ |
                |  +----------------------+ |                      ^      |
                |                           +--- user cancel ---> cancelled
                |                           +--- disconnect / quit / crash ---> interrupted
                +-- restart (explicit user action) from failed, cancelled, interrupted
```

Valid transitions (anything else throws):

| From | To |
|---|---|
| queued | running, cancelled, failed |
| running | finalizing, failed, cancelled, interrupted |
| finalizing | completed, failed, interrupted |
| interrupted | queued (restart), cancelled (discard) |
| failed | queued (restart) |
| cancelled | queued (restart) |
| completed | none (terminal) |

`queued` is persisted when the transfer is queued, not when it starts. `interrupted` means the *work stopped without the user or the data deciding it*: crash, quit, disconnect, or a queued transfer that never got to start (`not-started`). `failed` means a reason that will recur until something changes (disk full, source changed, destination changed, size mismatch). Both are restartable, but `failed` shows the reason first and may need a confirmation (below).

Rules that make `completed` trustworthy:

1. `completed` is written only after the final rename succeeded and the destination was re-statted with a size equal to the source fingerprint. Never from "adb exited 0" alone.
2. `finalizing` is written *before* the rename, so a crash in between is distinguishable from a crash mid-copy.
3. Terminal rows are never rewritten to a better state by the UI. The only way out of `failed`/`cancelled`/`interrupted` is an explicit restart that opens a new attempt.

## Identity

### Stable device identity

The ADB serial is not stable: Wi-Fi serials are `ip:port` and change; a re-used port can belong to another phone. The job stores `device_id = adb:hw:<ro.serialno>` when the phone reports a serial that can plausibly be unique. A value is **not trusted** (and the job gets no identity) when it is empty, under 6 characters, one repeated character, or a known placeholder (`unknown`, `0123456789ABCDEF`, ...): cheap devices ship the same serial in every unit and would otherwise let a job follow the wrong phone. A job without an identity transfers normally but is never restarted.

Rules, each covered by a test:

- At the start of **every attempt**, the identity of the connection being used must equal `job.device_id`, or the attempt fails `device-mismatch` before touching any file.
- At **restart**, connected phones are listed and matched by identity. Zero matches: refused ("not connected"). **More than one match: refused** ("cannot be told apart"), never first-wins. A listing failure: refused. A connected phone with no usable identity never matches a job that has one.
- The renderer cannot supply a serial for a recovered job, so it cannot redirect it.
- Switching the active device in the UI has no effect: queued and running jobs carry the context captured when they were queued.
- Not covered: two physically different phones that report the same *trusted* serial. The adb layer de-duplicates by hardware serial, so such phones would collapse into one; this is assumed not to occur for real hardware and is not testable here.

### Source and destination identity

Source: path plus `(size, mtime)` fingerprint taken on the first attempt (remote `stat -c '%s %Y'`, or local `fs.stat`). Destination: path plus the fingerprint of whatever was there when the conflict decision was made (or "nothing").

### Conflict decisions

The existing UI asks Replace / Keep both / Cancel before queuing. The decision and the fingerprint of whatever was at the destination are recorded **at queue time** and enforced at publish:

- Destination absent at queue time, conflict `none`: it must still be absent. Local publish is a hard link (`link()` fails with `EEXIST` if anything appeared, atomically). Remote publish is `mv -n`; the result is read from whether the source still exists. Anything that appeared: `failed` / `dest-appeared`, temp removed, nothing overwritten.
- Destination present at queue time, conflict `replace`: the file the user agreed to replace is moved **aside** (atomic `rename`, recorded in `backup_path` first), its fingerprint is compared with the recorded one, and only then is the new file linked in. If the parked file is not the approved one it is put back untouched (`dest-changed`). If something new took the destination while the original was parked, both are kept and the message names the parked path (`dest-appeared`). No path loses data; the parked original is deleted only after the new file is in place.
- A check-then-rename would leave a window; this protocol has none in which a file the user did not approve can be replaced. The only moments the destination is briefly absent are inside the park/restore, never visible as a changed file.
- **A connection that cannot enforce this does not overwrite.** Before an upload starts, the transport is asked whether it has a no-clobber move (ADB: read from the phone's `mv` usage text; MTP: never). If not, the job stops as `failed` / `conflict-unenforceable` before any bytes are sent. There is deliberately **no confirmation that overrides it**: the way forward is a different name.
- Restart after a changed destination (`dest-changed`, `dest-appeared`) needs "Replace the changed file", which re-fingerprints and records a new decision. A restart of an upload interrupted while the original was parked first puts the original back (or stops with the saved path if both exist).

### Source changes

If the source fingerprint differs from the recorded one at the start of a later attempt, or from the one read just before finalize, the attempt fails `source-changed`, temp is removed, and nothing is published. Restarting requires the explicit "Use the current file" confirmation, which records the new fingerprint. A vanished source fails `source-missing` and is not restartable until the file exists again (the check simply re-runs).

### Temporary files

- Local (download and zip): `<destination folder>/.droidwire-<jobId>-a<attempt>.part`, in the same folder as the destination (so link/rename is atomic and stays on one filesystem). Recorded in the row before the transfer starts. For zip-pull the archive builder writes to this name (its own scratch folder and part file are removed on every in-process outcome) and the runner publishes it under the same rules as any other download.
- Remote (upload): `<destination folder>/.droidwire-<jobId>-a<attempt>.part` on the phone, then a no-clobber move to the final name. Earlier versions wrote the final name directly and could leave a half file there.
- A parked original during a replace: `.droidwire-replaced-<jobId>-<attempt>` in the destination folder, on the Mac or the phone.
- **The name never contains the real file name.** A first version appended a suffix to the real name; the real phone showed that a name near the 255-byte limit then overflowed (`Input/output error`). Fixed-length temp names are covered by a test with a 255-byte name in both directions.
- **One name per attempt.** After a crash the orphaned `adb push/pull` child may still be aborted later, and adbd then deletes its partial file *by path*. Real-phone runs showed that this destroyed the restarted attempt's file when both used the same name (`remote write failed: No such file or directory`). A restart now uses a new name and removes the previous attempt's leftover.
- Temp files are removed on failure, cancel and at restart. Orphans left by a crash are removed by recovery (known from `temp_path`) and by a startup sweep of `.droidwire-<dl|ul>-*.part` (and the older `*.part-<id>`) files older than 7 days that no row references.

### Attempts and failure reasons

Each attempt writes a row at start and is closed with an outcome. Failure codes (stable strings, shown through friendly text in the UI): `cancelled`, `app-quit`, `crash`, `device-disconnected`, `device-mismatch`, `device-unidentified`, `no-space`, `source-changed`, `source-missing`, `dest-appeared`, `dest-changed`, `verify-failed`, `io-error`, `unknown`.

## Recovery

At startup, before the renderer asks for anything, rows in `queued`, `running` or `finalizing` are owned by a dead process. **A job is completed after a crash only on proof that the destination is the file this job wrote. File size, even with no temp file left, is never proof.**

| Found | Action | Result |
|---|---|---|
| `queued` | Never started; nothing to clean. | `interrupted` / `not-started` |
| `running` | Delete the temp file. (Remote temp is removed by the restart.) | `interrupted` / `crash` |
| `finalizing`, local, destination `dev:ino:size:mtimeNs` equals `publish_proof` | The publish had happened. Remove leftover temp and the parked original. | `completed` (attempt outcome `completed-after-crash`) |
| `finalizing`, local, anything else (no proof, mismatch, same size and even identical bytes written by someone else) | Ambiguous. If an original is parked and the destination is empty, put it back; if both exist, keep both and say where. Delete temp. | `interrupted` / `crash` |
| `finalizing` or `running`, push | The phone cannot be asked at startup. Remote state is reconciled by the restart (parked original first, then stale temp). | `interrupted` / `crash` |
| `completed`, `failed`, `cancelled`, `interrupted` | Left alone. | unchanged |

Per event:

- **Process crash / kill -9**: as above. `before-quit` never ran, so recovery does all the work.
- **Normal quit**: `before-quit` calls `shutdown()`, which marks running jobs `interrupted` / `app-quit` and queued jobs `interrupted` / `not-started`, and removes local temp, before the adb children are killed. Recovery is then a no-op for them.
- **Crash and orphaned adb children**: a hard kill leaves the `adb push/pull` child processes running until they finish. They write to the old temp inode; recovery or restart removes the name, so a restarted transfer never shares a file with the orphan.
- **Disconnect**: the attempt becomes `interrupted` / `device-disconnected`; replug and restart (by identity). A *different* phone on the same port does not match. How a lost transport is recognised (all three seen on a real Pixel 4a):
  - error text such as `device '...' not found`, `device offline`, `failed to read copy response: EOF`, `65544-byte write failed`;
  - **an adb client that exits non-zero having printed only progress lines** (`[ 12%] /sdcard/...`): real adb failures always include an `adb: error:` line, so a silent end means the connection to the phone was lost (`TransportLostError`);
  - genuine file or I/O errors (`Permission denied`, `Input/output error`, `No space left`) keep their text and stay `failed` or `no-space`.
  A missing phone is never reported as a missing file: `stat` on a disconnected phone says `device ... not found`, which an earlier version read as `source-missing`.
- **Disk full (Mac)**: pre-flight compares the source size with free space at the destination and fails `no-space` before copying; a mid-copy `ENOSPC` is classified the same. Temp is removed. The row stays restartable after space is freed. **Phone full** (push) is the same code with a device-specific message.
- **Source changed / destination changed / collision**: described above; never silently resolved.
- **Cancel**: user cancel is `cancelled`, temp removed; it can be restarted explicitly.

What recovery deliberately does not do: restart anything by itself. Nothing is re-run without a click.

## Future features reuse this model

- **F2 imports**: an import run is a `batch_id` with one `pull` job per file (`origin = import`). The import manifest (previously imported device_id + path + fingerprint -> destination) is a new table keyed by `device_id`, written when a job reaches `completed`. "Preview additions/changes" reads the manifest; execution is job submission. No second state machine.
- **F9 verification**: adds `verify_algo`, `verify_digest` and a `verified` state-adjacent column in a migration, and an extra step between `finalizing` and `completed` (`verifying`) for jobs that ask for it. Today's `verify = 'size'` is the weakest level and is labelled "size matched". "Verification unavailable" is a value of its own, never `passed`.
- **F3 offload**: a job kind that may only be created for a source whose latest completed, verified job fingerprint equals the source's current fingerprint. The recovery record (the job rows) is retained.
- **S6 inbox**: a filtered view of jobs with `origin = inbox`, plus a per-route capability set in `meta`. It reads the same table and uses the same restart rules.
- **A1 CLI/Shortcuts**: submit and query jobs through the same service API; no separate engine.

## One queue, persisted at enqueue

The transfer queue lives in the main process (`jobs/queue.ts`) and nowhere else. Ordering, concurrency (3), pause/resume, cancel, reorder and the entry for every transfer are owned there; each entry is backed by a job row created **when the transfer is queued**, before it can start. The renderer (`transferClient.ts`) sends intents and renders the snapshots the queue emits; it holds no queue state. One exception is shown honestly: an enqueue the main process refuses has no row, so it appears as a local error.

- Queued, never-started transfers survive a crash as `interrupted` / `not-started` and are restartable like any other job.
- Cancelling a queued transfer cancels its row, so it is not resurrected.
- Restarting a recovered job (`jobs:restart`) and retrying a failed one (`queue:retry`) both re-enter this queue as the same job, under the restart rules. A retry that needs a decision (changed source or destination) leaves the queue and is offered under "Unfinished transfers" with the confirmation.
- Acknowledging (dismissing) a failed or cancelled transfer discards its row, so it does not return after the next launch; completed rows stay as history.
- The legacy `adb:pull`, `adb:push` and `adb:zip-pull` IPCs are thin wrappers (enqueue, then wait) so scripts and hardware drivers use the same path.

## Storage choice

Candidates:

| | SQLite via `node:sqlite` | `better-sqlite3` | Atomic JSON (tmp + rename) |
|---|---|---|---|
| Native dependency | None. Built into Electron's Node. | Native addon: needs a rebuild against Electron's ABI, bundled outside the asar, hardened-runtime/signing considerations; `check-package` currently forbids native addons in the asar. | None |
| Crash safety | Transactions, WAL, `integrity_check` | Same | Whole-file atomic replace; no multi-record transaction |
| Write cost | Row update | Row update | Rewrite everything on every progress/state change |
| Corruption blast radius | One file, detectable, quarantinable | Same | One file; a half-valid JSON loses all jobs |
| Query/retention | SQL | SQL | Hand-written |
| Risk | `node:sqlite` is still flagged as an evolving Node API; Electron upgrades must be tested | Packaging complexity | Does not scale into F2 manifests |

**Decision: SQLite through `node:sqlite`.** It adds no dependency to package, and the one real risk (API stability) is contained by a narrow `JobStore` interface that only `store.ts` implements. Electron stays pinned and the store test suite plus the packaged-app check run on every Electron bump.

The decision is conditional on being proven in the *packaged* app, not just in `electron-vite dev`. Evidence (`desktop/driver-jobs.mjs --app <Droidwire.app>`): the packaged arm64 app opens the database, reports engine/SQLite version/schema version through `jobs:status`, and a job written by one launch is read by the next. If that had failed, the fallback was atomic JSON behind the same interface; it was not needed and is not built.

Settings: `journal_mode = WAL`, `synchronous = FULL` (jobs change a few times per transfer, not per byte; durability at state boundaries matters more than throughput), `foreign_keys = ON`, `busy_timeout`. Progress (`bytes_done`) is throttled to at most one write per second per job.

## Retention

- `completed`: 30 days, then deleted; at most 500 kept.
- `failed`, `cancelled`, `interrupted`: kept until the user dismisses them or 90 days pass. They are the recovery record; they are never pruned by the completed-job cap.
- Pruning runs at startup. Dismissing a job in the UI deletes its row, and its temp file if one still exists.
- `job_attempts` rows go with their job.

## Migrations and an unreadable store

- Schema version is `PRAGMA user_version`. `store.ts` holds an ordered array of migrations; each runs in a transaction together with the version bump. Version 1 was the original schema; version 2 added `publish_proof` and `backup_path` (tested by building a real v1 file and opening it).
- **Newer than this app** (`user_version` greater than known): the file is a valid store from a newer Droidwire. It is not touched. The app runs this session on an in-memory store and shows "Transfer history was created by a newer version and is not loaded". Jobs are not persisted that session. (Chosen over clobbering the newer data.)
- **Unreadable** (open fails, `quick_check` fails, or a migration throws): the file and its `-wal`/`-shm` are renamed to `jobs.corrupt-<timestamp>.sqlite*`, a fresh store is created, and the UI shows "Transfer history could not be read and was reset; the old file was kept". Partial files left by lost jobs are only cleaned by the 7-day orphan sweep, not guessed at.
- If even a fresh store cannot be created (read-only disk), jobs run on an in-memory store with the same warning. A transfer never fails because bookkeeping failed.

## Implementation status

The recorded runs are summarised in [DEVICE-MATRIX.md](DEVICE-MATRIX.md). Nothing here claims more than those runs executed.

**Build under test (final):** commit `bbe1e25` plus 38 uncommitted changes (the working tree is not clean; no commit exists for this code), unsigned arm64 `Droidwire.app` 1.4.1, `app.asar` sha256 `b091cf2f336d44d8...`, bundled adb 1.0.41 (platform-tools 37.0.0), Electron 42.5.0, SQLite 3.53.0 via `node:sqlite`, schema 2. Mac: Apple Silicon, macOS 26.6.2. Phone: Google Pixel 4a, Android 13 (build TQ3A.230805.001.S2), USB ADB, existing USB authorization with a fresh app profile.

**Automated:** typecheck clean; 254 tests pass (state machine; persistence at enqueue; queue concurrency, pause, resume, cancel, reorder, dismiss, retry, adopt; crash at every state boundary for pull, push and zip; proof-based recovery including same-size and identical-bytes impostors; replace and no-clobber races, local and remote; unenforceable-conflict stop; disk-full; source change; cancellation; normal quit; device identity mismatch, ambiguity, untrusted serials; transport-loss classification using the exact output observed on the phone; schema migration v1 to v2; corrupt and newer stores; retention; orphan sweep; 255-byte names). Two of the key rules were checked by mutation (breaking the rule made the right tests fail).

**Packaged app without a phone:** `driver-jobs.mjs --app` 7/7 (`node:sqlite`, recovery, floating transfers UI); `driver.mjs --app` smoke passes; `check-package` and archive checks pass.

**Real phone, final build, one complete pass: 80/80 repetitions** (`f7-hardware-2026-10-11-final-build.json`): 300 MB and 2 GB upload and download with matching SHA-256 on the phone and on the Mac (31 to 32 MB/s up, 40 to 41 MB/s down); 212 files (names, long path, 200 small) both ways; cancel up and down 5/5 each; crash (SIGKILL) up and down 5/5 each plus a 5-queued batch (3 interrupted, 2 never started, all 5 restarted and hash-verified); normal quit 5/5; adb dying during an upload 5/5 and during a download 5/5 (all `interrupted`); source change 5/5; destination races (appears, approved replace, edit) 15/15 uploads and 5/5 downloads; Mac disk full before copying 5/5 and mid-copy 2/2; ZIP completion 1/1, conflicts 3/3, cancellation 3/3, crash 3/3.

**History, kept for honesty.** Earlier runs on earlier builds found three real defects that the fake transport could not: shared temp names across attempts (adbd deletes by path), file names near 255 bytes overflowing the temp name, and a missing phone reported as a missing file; plus two unrecognised forms of transport loss. Each is fixed and has a regression test. Those runs are kept (`run-a` to `run-d`); the final pass above is the complete pass on one build.

**Blocked, not run:** the **physical cable unplug and replug** (user chose to defer; needs the person at the phone). Wireless/Wi-Fi ADB restart by identity across a reconnect. Uploading to a full phone (unsafe). Any phone other than the Pixel 4a; any Android other than 13; macOS older than 26.

Known limitations, deliberately not hidden:

- The size check is not a checksum: completed jobs say "size matched", zip jobs say nothing about contents. Hash verification is F9.
- A zip download has no source fingerprint: a restart re-zips the folder as it is then. Destination and recovery are protected like any download.
- The remote publish protocol depends on the phone's `mv -n`, read from its usage text. The Pixel supports it (exercised for real); the "unsupported" branch only against the fake transport. MTP has no no-clobber move and would stop as `conflict-unenforceable`.
- A local replace moves the approved file aside for an instant; if the process is killed in exactly that instant recovery restores it, but that was exercised only by injected crashes, not by killing a real process at that instant.
- Two different phones reporting one trusted serial cannot be told apart.
- A killed app leaves its zip scratch folder in the temp directory until the next launch removes ones older than a day.
- Android refuses some characters in file names (`"`, `*`, `?`, `<`, `>`, `|`, `:`, control characters); the four fixture names using them could not be uploaded to the phone (a phone limit, recorded rather than worked around).
- `adb reconnect` and killing the adb server can leave this phone `offline` or `unauthorized` until adb is restarted or the cable is replugged. The test driver recovers it; the app itself does not try to.
- Unsigned arm64 build only.
