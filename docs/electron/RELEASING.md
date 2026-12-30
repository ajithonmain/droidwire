# Releasing Droidwire

> This describes the old Electron version (up to 1.4.1), now in `electron-old/`. For Droidwire Suite see [../RELEASING.md](../RELEASING.md).

## Build a release candidate

```bash
npm ci                               # no MTP addon, no libmtp, nothing native compiled
npm run native:build                 # once, then cached: adb from AOSP, libusb, thumbnail helper (no libmtp unless DROIDWIRE_BUILD_LIBMTP=1)
npm run verify                       # typecheck, unit tests, production build
npm --prefix desktop run dist        # stage + package + package checks + archive checks (RELEASE configuration: no MTP)
node desktop/driver.mjs --app desktop/release/mac-arm64/Droidwire.app    # packaged-app smoke test
```

**The release configuration ships no MTP** (USB/ADB and Wi-Fi only): no `luck-node-mtp` addon, no libmtp, no MTP worker script; the app finds `Resources/MTP-NOT-INCLUDED.txt` and shows MTP as deferred. `dist` states this (`MTP: not included`), and `check-package.mjs` and `check-archives.mjs` (which also inspect the finished `.dmg` and `.zip`) fail the build if any MTP component, or any notice for one, is present. `npm --prefix desktop run dist:with-mtp` (`DROIDWIRE_BUNDLE_MTP=1`; needs `node scripts/bootstrap.mjs --with-mtp` and `DROIDWIRE_BUILD_LIBMTP=1 npm run native:build` first) builds the variant that includes MTP; that is **not** a release configuration, and its package check demands the matching licence notices (see `docs/LICENSING.md` before ever shipping it).

`dist` prints which signing mode it is using. Without credentials it produces an **unsigned** build (ad-hoc sealed so macOS will run it, but Gatekeeper still blocks a downloaded copy until the user clears the quarantine flag). `scripts/check-package.mjs` runs automatically and fails the build if a required component is missing or would not run on another Mac.

The same steps run in GitHub Actions: `.github/workflows/release-build.yml` (manual dispatch only). It uploads the artifacts and never creates a tag or a release.

## Signing and notarization (owner action)

Gatekeeper only lets a downloaded app open without friction if it is signed with a **Developer ID Application** certificate and **notarized** by Apple (Apple: "Notarizing macOS software before distribution", https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution - hardened runtime, secure timestamp, `notarytool` submission, stapled ticket). This needs a paid Apple Developer Program membership; nothing in the repository contains or requires your credentials.

1. In your Apple Developer account create a **Developer ID Application** certificate, export it with its private key as a `.p12`.
2. Create an **App Store Connect API key** (Users and Access > Integrations > Team Keys) for notarization, or use an app-specific password.
3. Provide credentials to the build through environment variables only (locally, or as GitHub repository secrets for the workflow):

   | Purpose | Variables |
   |---|---|
   | Signing | `CSC_LINK` (path or base64 of the .p12), `CSC_KEY_PASSWORD` - or install the certificate in your login keychain |
   | Notarization, API key | `APPLE_API_KEY` (path to the .p8), `APPLE_API_KEY_ID`, `APPLE_API_ISSUER` |
   | Notarization, Apple ID | `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` |

4. Build with `npm --prefix desktop run dist -- --require-signed`. It refuses to produce anything unless signing and notarization are possible, signs every Mach-O (the bundled adb, libusb and thumbnail helper are signed with the same identity as the app, so macOS library validation stays on), uses the entitlements in `desktop/build/entitlements.mac.plist`, notarizes, staples, and then `check-package.mjs --require-signed` verifies the Developer ID signature, hardened runtime and stapled ticket.

The signing and notarization steps have been written against electron-builder 25's documented options but **could not be executed** here: no Developer ID identity or Apple credentials were available. Expect to iterate on the first real run (the most likely issues are certificate import and notarization credentials, not the app).

## Publishing (owner action)

Nothing in this repository publishes automatically, and no workflow reacts to a tag.

1. Run **Release build** (Actions > Release build > Run workflow) on the commit to ship. Wait for it to pass.
2. Download that run's artifact (`droidwire-macos-arm64`), check its `SHA256SUMS` (`shasum -a 256 -c SHA256SUMS`) and confirm the artifact digest GitHub records for the run matches the zip you downloaded. Publish **those files**, not a local build: the builds are not reproducible, so a rebuild has different hashes.
3. Put the build commit and the file hashes in the release notes (`docs/release-prep/RELEASE-NOTES-X.Y.Z.md`), update `CHANGELOG.md`, commit, and push. The tag goes on a commit whose source matches the build commit apart from documentation and workflow files (check with `git diff <build-commit>..<tag-commit> --stat`); say so in the notes.
4. Create the release and the tag together, as a prerelease for a beta:

```bash
gh release create vX.Y.Z Droidwire-X.Y.Z-arm64.dmg Droidwire-X.Y.Z-arm64-mac.zip SHA256SUMS \
  --repo ajithonmain/droidwire --target <tag-commit> --prerelease --title "Droidwire X.Y.Z" --notes-file <notes>
```

5. Download the published assets and check them against `SHA256SUMS`.

Run the hardware checklist and check that the README's claims (supported Macs, signing status, verified devices) match what you are shipping before step 1.
