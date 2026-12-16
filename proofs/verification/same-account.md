# Same-account installation verification

[Issue #53](https://github.com/thanna96/CryptoChat-Next/issues/53) · [Issue #18](https://github.com/thanna96/CryptoChat-Next/issues/18) · [Contact verification proof](README.md)

**Isolated pass with two stops.** The released Matrix Rust crypto bindings let one invented person approve a new installation from an existing one by short authentication string, without a camera. Either installation can start, and either can confirm first. Both show the same seven emoji and decimals. Nothing is trusted until both confirm. Two results need an owner decision before anyone builds on them. The approved companion automatically receives all of the account's private cross-signing keys. A second installation that asks while another request is open causes both requests to be cancelled.

This is the SDK's result in memory. It does not choose a delivery service, a database slot, native storage, history transfer or the stack. The [Synapse retention finding](../../docs/messaging-stacks.md#the-decision-that-rules-out-stock-retention) still stands. [#18](https://github.com/thanna96/CryptoChat-Next/issues/18) and [#7](https://github.com/thanna96/CryptoChat-Next/issues/7) stay open.

## Run locally

Install the [root test dependencies](../../docs/verification.md#clean-checkout). From the repository root, add `--same-account` to the [contact proof](README.md#run-locally) command.

```sh
node proofs/verification/run.mjs node --same-account
node proofs/verification/run.mjs chromium --same-account
node proofs/verification/run.mjs webkit --same-account
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer node proofs/verification/run.mjs simulator-safari --same-account
```

Add `--details` to print every check with the trust each participant's SDK reported. Without `--same-account`, the runner uses the contact scenarios unchanged. Staging, the loopback server and the network block are the same as in the contact proof. Browsers run headless.

## How it works

[The scenarios](same-account.mjs) reuse the contact proof's [world and relay](scenarios.mjs). Alice's existing installation and Bob verify each other first. Alice then signs in on a companion with no cross-signing keys. A scenario may add a third, waiting installation. `ALICEPHONE` and `ALICEWEB` are only labels. No platform code runs, so the second scenario simply makes the browser label the existing one.

At each step the scenario records what the SDK reports:

- how the existing installation, the companion and Bob rate each Alice device: cross-signed, local only or untrusted
- whether each Alice installation trusts her identity and Bob's, and which private cross-signing keys it holds
- which Alice devices Bob's SDK gives a key for a fresh sample under its `onlyTrustedDevices` strategy, which get a withheld notice, and which can decrypt the sample

Requests use `Device.requestVerification` or `OwnUserIdentity.requestVerification`, then `startSas`, `accept`, `confirm` and `cancel`. The SDK produces the sharing requests, signatures and withheld notices. For each denied sample the test requires both an `m.unverified` notice and the pinned SDK’s explicit decryption refusal. Unexpected errors or changed sample text fail the scenario. The proof adds no protocol of its own.

## What the scenarios check

| Scenario                                                                | Result                                                                                                                                                                                                                                                                                                    |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Phone trusted, started and first confirmed by the phone                 | Same seven emoji and decimals on both sides. Nothing changes after one confirmation. After both, each installation reports cross-signing trust in the other and Bob trusts the companion.                                                                                                                 |
| Browser trusted, started and first confirmed by the new phone           | The same, with roles and confirmation order reversed.                                                                                                                                                                                                                                                     |
| Request declined by the existing installation                           | Both sides record `m.user`. No SAS can start. Nothing is trusted.                                                                                                                                                                                                                                         |
| Confirmed by the existing installation, then cancelled by the companion | Both sides record `m.user`. A late confirmation sends nothing. Nothing is trusted.                                                                                                                                                                                                                        |
| Second installation waiting                                             | The companion's request through Alice's identity is addressed only to the existing installation. When the waiting installation also asks, the existing installation's SDK cancels both. A fresh retry by the companion succeeds. The waiting installation stays untrusted and cannot read a fresh sample. |

### Trust at each step

| Step                                                   | Existing sees companion | Companion sees existing | Companion's own identity and keys            | Bob sees existing, companion | Fresh sample read by                                  |
| ------------------------------------------------------ | ----------------------- | ----------------------- | -------------------------------------------- | ---------------------------- | ----------------------------------------------------- |
| Sign-in alone                                          | Untrusted               | Untrusted               | Not verified, no private keys                | Cross-signed, untrusted      | Existing only. Companion gets `m.unverified` withheld |
| Declined, one confirmation, or confirmation and cancel | Untrusted               | Untrusted               | Not verified, no private keys                | Cross-signed, untrusted      | Existing only                                         |
| Both confirmed                                         | Cross-signed            | Cross-signed            | Verified, master, self-signing, user-signing | Cross-signed, cross-signed   | Both                                                  |
| Companion approved, third installation waiting         | Third untrusted         | Third untrusted         | Verified, all three keys                     | Third untrusted              | Existing and companion. Third gets `m.unverified`     |

In every state, Bob continues to trust Alice's identity and her existing installation. He did not verify again. His trust in the companion comes only from Alice's cross-signing.

## Stops

**Private key sharing.** After approval, the companion's SDK sent `m.secret.request` automatically. Its status then reported that the master, self-signing and user-signing private keys were available locally. The proof checks these status flags without printing key material. It did not test subsequent approvals or contact verification by the companion. The owner needs to decide whether every approved installation may hold these keys. The proof does not try to limit this sharing.

**Concurrent requests.** If a second installation asks while another request is open, the existing installation's SDK cancels both. Both requesters see `m.user`, and nothing becomes trusted. The proof did not invent a queue. A product flow would have to approve one installation at a time and say so. Whether this meets the single browser profile rule in [#18](https://github.com/thanna96/CryptoChat-Next/issues/18) is a separate decision.

A request sent through `OwnUserIdentity.requestVerification` went only to the existing cross-signed installation. The waiting, unverified installation never received it. The experiment records the addressee separately from the two adoption decisions.

## Results

Tested 16 December 2026 UTC on an Apple silicon Mac with macOS 27.3, Node.js 24.18.1, npm 11.16.0 and Playwright 1.66.0. The bindings were `@matrix-org/matrix-sdk-crypto-wasm` 18.9.2, reporting Matrix Rust crypto 0.19.1 and vodozemac 0.11.2.

| Environment                                            | Same account: 5 scenarios, 58 checks | Contact proof: 15 scenarios, 123 checks    |
| ------------------------------------------------------ | ------------------------------------ | ------------------------------------------ |
| Node.js 24.18.1                                        | Passed                               | Passed, unchanged                          |
| Chromium 160.0.8195.19, Playwright                     | Passed                               | Passed, unchanged                          |
| WebKit 27.2, Playwright                                | Passed                               | Passed, unchanged                          |
| Safari on an iPhone 17 simulator, iOS 27.2, Xcode 27.2 | Passed                               | See the [contact proof](README.md#results) |
| Desktop Safari and physical iPhone                     | Unverified                           | Unverified                                 |

Safari on a fresh simulator completed the five scenarios on the pinned host runtime. A separate host-runtime cross-check passed after a single readiness restart. Only the loopback readiness page was retried. No scenario was retried. The simulator ran the browser bindings, with no native Swift integration.

## Limits

- All installations run in one process or page with in-memory stores. Persistence, restart, lost local data, concurrent tabs and removal are not covered.
- Only SAS over to-device messages was tested. QR self-verification, in-room requests and timeouts were not.
- A person's comparison is simulated by the test choosing to confirm, decline or cancel. No camera, screen reader, audio or prompt was used.
- The fresh sample is new. History transfer, expiry and earlier messages are outside this proof.
- The relay is not a homeserver. It has no accounts, authentication or slot limits and cannot show server behavior.
- The Swift components and physical devices were not exercised. Keep [#18](https://github.com/thanna96/CryptoChat-Next/issues/18) open for authenticated enrollment, the slot rule, durable storage, history transfer and real hardware, and [#6](https://github.com/thanna96/CryptoChat-Next/issues/6) open for its device checks.
