# Releasing Droidwire Suite

The first release of Droidwire Suite is 1.5.0-alpha.1 (2026-12-30), published as a prerelease before it was tried on a second phone or on a Mac that never had Droidwire. The steps for the Electron versions up to 1.4.1 are in [electron/RELEASING.md](electron/RELEASING.md).

## Before a release

1. Set the version in `desktop-suite/package.json` and in `desktop-suite/src-tauri/Cargo.toml`, and write its section in `CHANGELOG.md`.
2. Run `npm run verify` in `desktop-suite/`, then the scripts in `harness/` with a phone attached (see [STATUS.md](../desktop-suite/STATUS.md)). They run one after another, never two at once.
3. Try the desktop on more than one phone and Android version if possible, and record it in [DEVICE-MATRIX.md](DEVICE-MATRIX.md).

## Build

Run the **Release build** workflow by hand on GitHub, or the same steps on a Mac with Apple Silicon:

```bash
bash native/build.sh        # once, about 20 minutes
cd desktop-suite
npm ci
npm run stage
npm run verify
npm run build               # src-tauri/target/release/bundle/macos/Droidwire Suite.app
npm run dmg                 # release/Droidwire-Suite-<version>-arm64.dmg and SHA256SUMS
```

The workflow uploads the `.dmg` and `SHA256SUMS` as an artifact. It never creates a tag or a release. Test exactly that file on a phone, and on a Mac that never had Droidwire, before publishing it.

## Publish

Create the release by hand from the tested file, as a prerelease while it is a beta. The update check of the installed apps offers the highest version in the release list, prereleases included, so the Electron versions from 1.4.1 on will point their users to it. Say in the notes that it is a separate app, that it is not signed, and how to open it.

Upload the `.dmg` and `SHA256SUMS` to the tag `v<version>`. The website links to that file and its install command contains its checksum, so publish the release before the website, and update both together. A second build has another checksum.

## Signing and notarization

The app is signed ad hoc only. Developer ID signing and notarization need a paid Apple Developer account and have not been tried. What is needed is under "Signing" in [STATUS.md](../desktop-suite/STATUS.md).
