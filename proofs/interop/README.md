# Browser and Swift interoperability

[Issue #6](https://github.com/thanna96/CryptoChat-Next/issues/6) · [Candidate evaluation](../../docs/messaging-stacks.md) · [Storage check](../bindings/README.md)

**Partial result. Keep the messenger synthetic.** This exercise uses the released Wire CoreCrypto 12.0.0 browser and Swift bindings and two invented devices. Its Basic credentials have [no external identity attestation](https://github.com/wireapp/core-crypto/blob/v12.0.0/cc-book/src/concepts/mls.md#credentials-and-key-packages). A passing exchange says nothing about who controls the other device. There is no link to a user account, contact list or running demo.

## Run locally

Use an Apple silicon Mac with Xcode, an iPhone 17 simulator runtime, the [pinned Node and npm versions](../../README.md#run-locally) and the [root test dependencies](../../docs/verification.md#clean-checkout). The source and Xcode target allow simulator builds only. Choose each browser separately.

```sh
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
node proofs/interop/run.mjs webkit
node proofs/interop/run.mjs chromium
node proofs/interop/run.mjs simulator-safari
```

Each command stages [checksum-verified releases](../bindings/prepare.sh) outside the checkout, builds an isolated SwiftUI app and creates a new simulator. The first two commands also create fresh browser profiles. The last opens Safari in that same disposable simulator. A normal run cleans up its own simulator, profile, build and artifacts. If the process is forcibly stopped, inspect the temporary resources for that run before removing them. Do not upload raw logs or test directories.

The [driver](run.mjs) moves a public key package, an MLS Welcome and encrypted application messages through a [loopback fixture](handoff.mjs). Its address changes on every run. There are no external service calls during the message exchange. Never give the fixture real user data. [Three unit tests](../../tests/interop.test.mjs) run with `npm test` on Linux and cover the handoff logic. The native exchange is a separate local check.

## What the test checks

1. Swift creates a Basic credential and key package in a fresh keyed store. The app exits. The browser starts the group with the package and uses the SDK to add the other member. The fixture captures the generated Welcome only after the transaction returns.
2. Abort a browser transaction after encryption and before submission. Withhold the abandoned output. Commit two new messages. Ignore the first acknowledgement and resubmit the exact first packet. The fixture checks equality, persists one copy and refuses a different replacement. Playwright also opens a competing tab and checks that only one tab holds the [writer lock](https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API).
3. Reopen the Swift store. Process the Welcome, check both synthetic member identifiers and reject a modified packet. Decrypt the second message first and check every byte of both messages and the expected sender. Return two encrypted replies.
4. Reopen the browser store and repeat the altered-packet, order, sender and content checks. Each original message is 13,318 bytes of UTF-8, including combining characters, emoji, Arabic, Japanese and line breaks. Both endpoints must reject a replay after another restart. The altered-packet check requires an MLS error followed by successful decryption of the undamaged originals.
5. Check a database without its key and a key without the expected database. Require a stop in each case. Uninstall and reinstall the simulator app. Record whether the Keychain entry survived and refuse automatic access in either case.

## Storage boundaries

[The Swift adapter](ios/Probe.swift) stores the database key in the simulator Keychain with [when-unlocked, device-only accessibility](https://developer.apple.com/documentation/security/ksecattraccessiblewhenunlockedthisdeviceonly). It checks file and key presence before reopening. The missing-key control uses an empty test slot so the original entry is available for the reinstall check. The database control temporarily moves the file with the app stopped.

[The browser adapter](browser/store.js) persists a non-extractable wrapping key and wrapped database key in IndexedDB using [Web Crypto key wrapping](https://developer.mozilla.org/en-US/docs/Web/API/SubtleCrypto/wrapKey). The raw database key is briefly available to the application for the SDK call. Same-origin code can request unwrapping. This does not establish hardware-backed protection. The test exercises an empty store with the original key, then clears the wrapping record before reopening. Reopening requires exactly one matching credential for the device ID and suite. A single substituted credential under the same identifiers remains untested.

## Results and stop conditions

Tested 15 December 2026 UTC on macOS with Xcode 27.2 (27B52), Swift 6.4.2, iPhone 17 simulator and iOS 27.2 (24B8117). Both sides use the [12.0.0 SDK](https://github.com/wireapp/core-crypto/releases/tag/v12.0.0), SQLCipher and its supported browser OPFS and native file stores.

| Browser paired with native simulator app           | Transport and restart | Concurrent writers | Reinstall          |
| -------------------------------------------------- | --------------------- | ------------------ | ------------------ |
| Chromium 160.0.8195.19, Playwright 1.66.0          | Passed                | Second tab held    | Surviving key held |
| WebKit 27.2, Playwright 1.66.0, persistent profile | Passed                | Second tab held    | Surviving key held |
| Safari on the iOS 27.2 simulator                   | Passed                | Unverified         | Surviving key held |
| Desktop Safari 27.0.1 and physical iPhone          | Unverified            | Unverified         | Unverified         |

The [earlier ephemeral WebKit failure](../../docs/messaging-stacks.md#results-on-this-mac) still applies. Safari WebDriver automation was disabled on this Mac. The owner will connect a physical iPhone and configure development signing separately. No signed device result is inferred.

Before choosing a stack, require supported QR and trusted-code verification with bilateral confirmation. Hold queued sends across mismatches, cancellation, lost endorsements or device changes. Repeat with desktop Safari and a physical development build. Test a real disconnection, a durable outbox, abrupt process loss between encryption and persistence, and a membership change accepted by a service just before the local transaction fails. An aborted callback demonstrates withheld output. It cannot establish crash consistency or rule out key reuse. The acknowledgement loss is simulated and restarts are orderly. It has no network delivery or membership authority. Keep [#6](https://github.com/thanna96/CryptoChat-Next/issues/6) and [#7](https://github.com/thanna96/CryptoChat-Next/issues/7) open.
