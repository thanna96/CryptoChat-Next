# SDK identity verification

[Issue #38](https://github.com/thanna96/CryptoChat-Next/issues/38) · [Issue #6](https://github.com/thanna96/CryptoChat-Next/issues/6) · [Candidate evaluation](../../docs/messaging-stacks.md) · [Storage check](../bindings/README.md) · [Approving another installation](same-account.md)

**Matrix: isolated pass. Wire: stop.** The released Matrix Rust crypto bindings completed QR and emoji or decimal comparison between two invented people. Both people had to confirm before a queued message was released. Cancellation, mismatches, substituted keys, a forged device endorsement and a replaced identity all kept the message held. Wire CoreCrypto 12.0.0 offers no QR or comparison flow, so this proof does not invent one.

This shows what one SDK can do with its identities. It does not reverse the [Synapse retention finding](../../docs/messaging-stacks.md#the-decision-that-rules-out-stock-retention), choose a delivery service or connect the messenger. The physical iPhone, desktop Safari and integrated client checks in [#6](https://github.com/thanna96/CryptoChat-Next/issues/6) remain open.

## Run locally

Install the [root test dependencies](../../docs/verification.md#clean-checkout). From the repository root, choose an environment.

```sh
node proofs/verification/run.mjs node
node proofs/verification/run.mjs chromium
node proofs/verification/run.mjs webkit
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer \
  node proofs/verification/run.mjs simulator-safari
```

Add `--details` to print every check with its observed reason or cancel code. Each run uses [the staging script](../bindings/prepare.sh) to download and verify `@matrix-org/matrix-sdk-crypto-wasm@18.9.2` and `@wireapp/core-crypto@12.0.0` against pinned SHA-256 checksums in a temporary directory. It then serves the staged files and this folder from a [loopback server](server.mjs) with a random path, a fixed file list and a strict content policy. Playwright blocks every other origin. The simulator option creates, boots and deletes its own iPhone 17 simulator and needs no app build or signing. Each simulator command and the wait for a result have separate three-minute limits. A normal run removes its temporary files and simulator. Cleanup errors fail the run while preserving the original result. If you stop a run forcibly, inspect what remains before deleting it.

[Eight unit tests](../../tests/verification.test.mjs) for the relay, the outbox rule, the QR parser, the server, expected refusals and result completeness run with `npm test` and need no SDK download.

## How it works

[The scenarios](scenarios.mjs) create one crypto machine per synthetic device. Each machine has its own in-memory store. Cross-signing identities belong to synthetic users and can cover multiple devices. Identifiers use `example.invalid`. Messages carry long multiline Unicode text.

[The relay](relay.mjs) stands in for the key upload, query and claim, signature upload and to-device endpoints of the [Matrix client-server API](https://spec.matrix.org/latest/client-server-api/#end-to-end-encryption). It stores and forwards what the SDK produces. It never signs or decides trust. Scenarios can make it dishonest by rewriting to-device events or query responses.

The proof uses the SDK’s verification state, cancel codes, `isVerified`, `hasVerificationViolation` and key-sharing strategies. [The outbox](outbox.mjs) adds one product rule. A queued message is bound to the master key seen when it was queued. It leaves only while the SDK reports that identity as verified with no violation. If the identity changes, the message needs a fresh confirmation and is never sent to the new key automatically. The outbox checks for identity replacement before asking the SDK to share keys. For a verified contact with an unsigned device, the SDK’s `errorOnUnverifiedUserProblem` strategy refuses key sharing. For the bilateral checks before verification, the proof also checks that the SDK’s `onlyTrustedDevices` strategy would give neither device a key.

## What the scenarios check

| Scenario                                  | Expected result                                                                                                                                                                                                 |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SAS with both confirmations               | Both sides show the same seven emoji and decimals. After one confirmation, neither side is verified and both queued sends are held. After both, each trusts the other and decrypts the original queued message. |
| One confirmation, then cancellation       | Both sides record `m.user`. Nothing is verified. Sends are held.                                                                                                                                                |
| Request declined                          | Both requests are cancelled and no SAS can start.                                                                                                                                                               |
| Mismatch reported by a person             | Both sides record `m.mismatched_sas`. A later confirmation sends nothing.                                                                                                                                       |
| SAS key substituted, both confirm anyway  | The relay replaces Alice’s ephemeral key. The emoji differ. When both people confirm regardless, the SDK cancels with `m.mismatched_sas`.                                                                       |
| SAS commitment broken                     | The relay replaces Bob’s ephemeral key. Alice’s SDK cancels with `m.key_mismatch` before any code is shown.                                                                                                     |
| SAS MAC forged                            | The relay alters Alice’s MAC. Bob’s SDK cancels with `m.mismatched_sas`.                                                                                                                                        |
| QR in both directions                     | The code uses mode 0. After a scan, the display waits for its person to confirm and nothing is trusted. After confirmation, both sides trust each other and both queued messages are released and decrypted.    |
| QR scanned, then cancelled by the display | Both flows are cancelled. Sends are held.                                                                                                                                                                       |
| QR with substituted keys                  | Replacing the display’s master key or the expected scanner key with another identity makes Bob’s SDK reject the scan with a key mismatch.                                                                       |
| QR with an altered secret                 | Alice’s SDK sends `m.key_mismatch` and never shows a scan. A late confirmation by Alice still verifies nothing.                                                                                                 |
| Forged endorsement and substituted keys   | The relay relabels a new device’s own signature as Bob’s self-signing signature and swaps the signing key of Bob’s known device. The SDK rejects the endorsement and keeps the original key.                    |
| Identity replaced while queued            | Bob resets cross-signing. Alice’s SDK reports the violation. The old message stays held. After fresh verification, only a newly queued message is released.                                                     |

Substituted QR keys must produce the pinned SDK’s key-mismatch error during scanning. Unsigned devices must produce the corresponding refusal during key sharing. An unrelated exception fails the scenario. A pass requires every named scenario to report at least one check and every check to succeed.

The endorsement scenario includes a control. Once the forged device is removed, the held message is released to Bob’s verified device. A second device that Bob actually signs is trusted and receives the key.

## Results

Tested 16 December 2026 UTC on an Apple silicon Mac with macOS 27.3, Node.js 24.18.1, npm 11.16.0 and Playwright 1.66.0. The bindings reported Matrix Rust crypto 0.19.1 and vodozemac 0.11.2.

| Environment                                                      | Matrix: 15 scenarios, 123 checks |
| ---------------------------------------------------------------- | -------------------------------- |
| Node.js 24.18.1                                                  | Passed                           |
| Chromium 160.0.8195.19, Playwright                               | Passed                           |
| WebKit 27.2, Playwright                                          | Passed                           |
| Safari on an iPhone 17 simulator, iOS 27.2 (24B8117), Xcode 27.2 | Initial 3/4, revised 2/2         |
| Desktop Safari                                                   | Unverified                       |
| Physical iPhone                                                  | Unverified                       |

The initial simulator run failed without a retained cause. The next three passed. Three additional runs during review timed out. In the two with diagnostics, Safari requested the initial HTML but no verification script. Those attempts provide no SDK result.

The revised runner first checks that Safari requests a script from a separate local readiness page. It allows a single restart of that disposable Safari instance if the readiness check stalls. It opens the verification URL once and never retries a failed scenario. Both revised runs with the pinned Node host passed all 123 observations on fresh simulators. The second run, with exact SDK cancellation checks enabled, needed the single readiness restart. A separate host-runtime cross-check also passed after a readiness restart and is excluded from the pinned counts. The cause of the earlier cold-start stalls remains unconfirmed. Retest on upgrades and keep actual Safari and physical iPhone testing separate.

Wire CoreCrypto 12.0.0 was inspected without starting its WebAssembly module. Its exports include no SAS, QR or verification flow. Identity attestation is available through [X.509 credential acquisition](https://github.com/wireapp/core-crypto/blob/v12.0.0/cc-book/src/concepts/mls.md#credentials-and-key-packages), which needs an ACME service, an identity provider and trust anchors. The release also exposes `getDeviceIdentities`, `getUserIdentities` and Proteus fingerprints. Comparing those values by hand would be a new verification protocol. **Stop Wire for contact verification** unless a supported QR or matching-code flow appears or the owner approves certificate infrastructure separately.

## Limits

- Both machines run in one process or page with in-memory stores. Restart, persistence, concurrent tabs and real network loss are outside this proof.
- Verification uses to-device messages between two single-device accounts. The specification also defines in-room requests, which were not tested.
- The QR payload goes directly from one SDK to the other. No image was rendered, photographed or decoded, and no camera permission was used. A person’s comparison is simulated by the test choosing to confirm, cancel or report a mismatch.
- On the QR display, `cancelledbyUs()` reported false although the relay recorded Alice as the sender of the cancellation. The check uses the relay record.
- The relay is not a homeserver and has no accounts, federation, rate limits or persistence. It cannot show how a real server would behave.
- These are the WebAssembly bindings. The [Swift components](https://github.com/matrix-org/matrix-rust-components-swift/releases/tag/26.12.07) for a native iPhone build were not exercised.
- No UI, demo code, signing, accounts or external service is involved. Keep [#6](https://github.com/thanna96/CryptoChat-Next/issues/6) open for desktop Safari, a physical development build and integrated tests, and [#7](https://github.com/thanna96/CryptoChat-Next/issues/7) blocked until all proofs have evidence.
