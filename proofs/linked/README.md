# Four MLS installations and selective history

[Issue #40](https://github.com/thanna96/CryptoChat-Next/issues/40) · [Linking proof #18](https://github.com/thanna96/CryptoChat-Next/issues/18) · [PostgreSQL access tests](../postgres/README.md) · [Earlier browser and Swift exchange](../interop/README.md)

**Local result only. Keep #18 open.** Four persistent browser profiles represent two people with a phone and a browser each. A fifth has the same client ID as the first browser being linked, with a different credential. All five run the released Wire CoreCrypto SDK. There is no connection to the demo.

## Reproduce

Follow the [clean setup](../../docs/verification.md#clean-checkout). Use a non-root account with [PostgreSQL 16 binaries](../postgres/README.md#reproduce) on the path. Run from the repository root.

```sh
node --test tests/linked-history.test.mjs
node proofs/linked/run.mjs chromium
node proofs/linked/run.mjs webkit
```

The first command also runs under `npm test`. The other commands are local experiments. Each [run](run.mjs) starts its own disposable database with a private Unix socket. The [driver](profiles.mjs) stages [checksum-verified SDK assets](../bindings/prepare.sh) outside the checkout and serves only local files through Playwright request interception. It passes public key packages, commits, Welcome messages, encrypted packets and fixture metadata between profiles. Each [profile](device.js) uses its own keyed SQLCipher store and the existing [browser key adapter](../interop/browser/store.js). Never use real data or publish a profile.

## Observations

Both runs passed on macOS 27.3 with Node 24.18.1, npm 11.16.0, PostgreSQL 16.16, CoreCrypto 12.0.0 and Playwright 1.66.0. Chromium reported 160.0.8195.19 and WebKit reported 27.2. The suite was MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519.

1. A phone and B browser formed the first group. The phone sponsored A browser, then B browser sponsored B phone. The database denied a pending installation and a competing request. Substituting the fifth profile's key package failed the operator's exact package check. Forwarding the approved Welcome to it produced `OrphanWelcome` for both chat and history.
2. Each new member rejected the original expired packet with `MessageEpochTooOld`. Its sponsor used a fresh two-member MLS conversation to send selected copies as individual application messages. Another account could not join that transfer. Neither side exported the old chat keys or used a [history client](https://github.com/wireapp/core-crypto/blob/v12.0.0/cc-book/src/concepts/mls.md#historyobserver).
3. At hour 168, five of six original messages qualified for export. One millisecond later, only two qualified for import. The driver corrupted the three newly ineligible packets to catch any attempt to decrypt them. The receiving profile checked eligible metadata before decryption and checked the protected data again before import. A mismatched second packet aborted the entire SDK transaction and left zero imported copies. Retrying the correct batch succeeded. A later replay returned `DuplicateMessage`. Both participants then wiped the transfer conversation.
4. A browser and B phone closed their pages and went offline during the first new submission. Both reopened their original credentials and epoch 3 group. Each sender retried the same submission ID. Each recipient rejected the repeated ciphertext. Only a receipt from the other account could set the first delivery time.
5. With a delivery queued, B browser removed B phone. The same database connection lost fetch, subscription, send, receipt and grant access. The service rejected a stale queued send. The client held a new send until the database roster and the SDK membership agreed. The three remaining profiles advanced to epoch 4.
6. The driver deliberately bypassed routing to test the former recipient. B phone could still decrypt a previously copied epoch 3 packet. It returned `BufferedFutureMessage` for the new epoch 4 packet, then processed the removal with no buffered plaintext. The chat was absent and the SDK rejected the new packet again before and after reopening the profile.

| Original copy                  | Export at hour 168 | Import 1 ms later                                   |
| ------------------------------ | ------------------ | --------------------------------------------------- |
| Unread since hour 1            | Eligible           | Unread until hour 169                               |
| First read at hour 167         | Eligible           | Original read time preserved, expires at hour 191   |
| Accepted at 1 ms               | Eligible           | At its seven-day cutoff                             |
| Cleared during transfer        | Eligible           | Absent from current grants                          |
| Earlier read learned in flight | Eligible           | Hour 144 replaces hour 150, hold the changed record |
| Unread since hour 0            | Expired            | Never sent                                          |

The following counts include the sender's local copy. Each other cell requires SDK decryption, the expected sender and exact synthetic content. The database independently contained 16 authorized rows for the four messages.

| Sender    | A phone | A browser | B browser | B phone |
| --------- | ------: | --------: | --------: | ------: |
| A phone   |       1 |         1 |         1 |       1 |
| B browser |       1 |         1 |         1 |       1 |
| A browser |       1 |         1 |         1 |       1 |
| B phone   |       1 |         1 |         1 |       1 |

## Limits and required retests

- The operator supplies trusted database sessions, verification outcomes, the approved package and fresh message eligibility. The [Basic credential](https://github.com/wireapp/core-crypto/blob/v12.0.0/cc-book/src/concepts/mls.md#credentials-and-key-packages) alone cannot establish an account binding. Require authenticated enrollment, camera-free confirmation and independent tests of replacement, recovery and service substitution.
- The database holds IDs. The driver carries packets in memory. The SDK persists membership and key state. The fixture's application copies are volatile and disappear on page close. Require a durable outbox, authenticated live transport and interruption tests between database approval, [MLS commit](https://www.rfc-editor.org/rfc/rfc9420.html#section-12.4) and local persistence. These operations are separate.
- The [history filter](history.mjs) holds any changed timestamp for a fresh export. Real clients need trustworthy time, revocation and deletion reconciliation. Copy selection cannot erase information already received or prevent a dishonest participant from opening available ciphertext. The operator can withhold changes. See [expiry proof #19](https://github.com/thanna96/CryptoChat-Next/issues/19).
- A preliminary same-origin run with two persistent WebKit profiles failed to open the second keyed store. This test uses separate disposable origins and refuses an existing file store. Repeat same-origin isolation and cleanup on supported browsers. No desktop Safari, simulator or physical iPhone result follows from this experiment.

Stop before integration. Repeat with real platform adapters, verified contacts and physical hardware before the [M1 decision](https://github.com/thanna96/CryptoChat-Next/issues/7).
