# Contributing to Droidwire

Thanks for helping. Droidwire is a macOS app in Rust (Tauri) with React screens that manages Android files over USB ADB and wireless ADB. It lives in `desktop-suite/`; `desktop-rust/` (the files-only Rust version) and `electron-old/` (the Electron version) are kept as they were and get no more changes. Read the [README](README.md) architecture section and [desktop-suite/STATUS.md](desktop-suite/STATUS.md) first.

Setup and commands are under [Building from source](README.md#building-from-source).

## Verifying a change

Run `npm run verify` in `desktop-suite/` before opening a pull request. CI runs the same and **has no phone attached**, so anything that touches transfers, moving, zips or previews should also be tried on hardware with the scripts in `harness/`. Say in the pull request which phone and connection you used, or that you could not.

## Conventions

- TypeScript strict, no `any`. No `cargo clippy` warnings. Match the surrounding code's naming, comment density and idiom.
- Screens reach the phone and the Mac only through `window.droidwire`: add the method to `src/shared/api.ts`, `src/bridge.ts` and a Rust command.
- **Command arguments are untrusted**: validate them in Rust.
- **Remote paths and names are hostile input.** Quote anything placed in an `adb shell` command.
- **Carry the device.** Queued or long work keeps the phone it was requested for; never read "the active device" half way.
- Add a unit test for each bug you fix and each new pure helper.
- No emojis in code or comments. Icons are inline SVG.
- Commit messages: Conventional Commits style (`fix: ...`).

## Hardware testing and bug reports

A useful hardware bug report includes:

1. Droidwire version (Droidwire menu > About) and macOS version/chip.
2. **Connection mode** (USB or Wi-Fi) and the phone model and Android version.
3. Exact steps, including file or folder names with spaces, quotes or non-Latin characters if relevant.
4. What you expected and what happened.
5. The output of **Help > Copy Diagnostics**. It can contain the name of your phone - redact anything private.

The manual verification checklist for ADB, wireless ADB and MTP (disconnects, switching devices, conflicts, cancellation, awkward file names) is in [docs/HARDWARE-CHECKLIST.md](docs/HARDWARE-CHECKLIST.md). Reports saying "worked on X" are as valuable as failures; they feed the verified-device list.

## Scope

Out of scope by design: Windows/Linux clients, cloud sync, iOS, an Android-side app, and any account or registration system.

## Licensing of contributions

Droidwire is licensed under the [MIT License](LICENSE). By submitting a contribution you agree that it is licensed under the same terms, and that you have the right to submit it. Do not contribute code you do not have the right to relicense under MIT.
