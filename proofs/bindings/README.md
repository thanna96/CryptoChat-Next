# Check the released browser and iOS bindings

Use a disposable profile or simulator. Only local synthetic state is created. These tests open fresh stores with random, short-lived keys. They cannot establish safe reopening, recovery, contact verification or message interoperability. Run separately from the demo and discard all test profiles and scratch directories afterward.

[The staging script](prepare.sh) verifies the four published archives with SHA-256 before extraction. It uses `npm pack --ignore-scripts` for the browser packages and downloads the two official XCFrameworks for iOS. It stages each run outside the workspace. No vendor source, frameworks or binaries belong in this repository.

## Browser

Install the [root test dependencies](../../docs/verification.md#clean-checkout). From the repository root, start a static loopback server in a dedicated terminal.

```sh
work=$(sh proofs/bindings/prepare.sh browser) &&
  python3.13 -m http.server 4174 --bind 127.0.0.1 --directory "$work/web"
```

In a second terminal, run `node proofs/bindings/browsers.mjs`. The check runs Chromium and two WebKit sessions. It exits nonzero if any store fails. With Playwright 1.66.0 on this Mac, CoreCrypto failed to initialize its origin private file system (OPFS) pool in the ephemeral WebKit session. Preserve that failure in the result. Never switch to unprotected storage to get a passing result.

For a manual check, open `http://127.0.0.1:4174/` in a fresh test profile in Safari or in the iOS simulator. Allow the two checks to finish. Record only the platform, version and two status lines. Stop the server with Ctrl+C. Discard the profile to remove IndexedDB and OPFS data.

- [Matrix](check.js) opens a keyed IndexedDB store and starts a Rust crypto machine through WebAssembly. The page reports the versions embedded in the binary. It does not run a full Matrix client.
- Wire starts its dedicated worker, opens a keyed OPFS database, checks the credential list is empty and verifies the SDK version. A failed initialization blocks that path.

## Native iOS simulator

Run `sh proofs/bindings/prepare.sh simulator` on an Apple silicon Mac. In the temporary directory it prints, use Xcode to create an iOS SwiftUI app with no team, no tests or persistence and a minimum deployment target of iOS 17. Remove the generated app entry point and content view. Add [StoreCheck.swift](StoreCheck.swift) to the app target along with both downloaded XCFrameworks. Embed both frameworks. Select an iPhone simulator and run the app.

The success message reads “Opened CoreCrypto 12.0.0 with an empty database”. A standalone command-line process did not provide the app entitlements the SDK needs on first open. Use a regular simulator app. The source rejects a physical build. No developer identity or provisioning changes are needed.

This exercise uses [the Swift release](https://github.com/wireapp/core-crypto/releases/tag/v12.0.0) directly. The result does not establish support inside Expo Go or a signed build. [The evaluation](../../docs/messaging-stacks.md) tracks the full test matrix.
