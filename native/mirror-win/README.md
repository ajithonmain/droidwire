# mirror-win (dwwin)

A small Swift helper that reports the bounds of the single normal window owned by one process, as strict one-line JSON, so a companion window (Back/Home/Recents bar) can be placed under the scrcpy mirror window. System frameworks only (AppKit, CoreGraphics, Foundation).

```bash
bash native/mirror-win/build.sh      # output: native/.out/mirror-win/dwwin (not committed), prints its SHA-256
```

## Privacy surface

It reads `CGWindowListCopyWindowInfo` metadata for the given pid (layer, bounds, on-screen flag), the active displays' bounds (fullscreen test) and the frontmost application's pid. It never reads window titles, never captures pixels, never uses Accessibility, and needs no Screen Recording permission (verified from this binary). The only process interaction is `kill(pid, 0)`, a liveness probe.

## Protocol

`dwwin --pid <n> [--interval-ms 50..5000 (default 250)] [--max-samples <n>]`. Exit 2 with no stdout on bad arguments. Exits 0 on stdin EOF (the lifeline), after a `gone` line, or after `--max-samples`.

```
{"v":1,"k":"hello"}                                                   first line
{"v":1,"k":"win","x":N,"y":N,"w":N,"h":N,"on":B,"fs":B,"front":N|null}  exactly one window; points, top-left origin
{"v":1,"k":"none"}                                                    no qualifying window
{"v":1,"k":"ambiguous","n":N}                                         more than one qualifying window; no bounds given
{"v":1,"k":"gone"}                                                    pid no longer exists; last line
```

A qualifying window is layer 0 and at least 32x32 points. The parser (`electron-old/desktop/src/main/lib/mirror-win-protocol.ts`) accepts only these exact lines and fails closed. The process lifecycle (`mirror-win-helper.ts`) signals only its own child.

## Reproducibility

`build.sh` passes a pinned deployment target, `-debug-prefix-map` and a fixed codesign identifier. Building twice into different output directories produced the same SHA-256 (wave 53 report). The hash depends on the Swift toolchain version (recorded in the report); it is a record, not yet a pin in the app.

MIT licensed, part of Droidwire.
