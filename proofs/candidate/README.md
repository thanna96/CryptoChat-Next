# One candidate, two synthetic people

[Issue #6](https://github.com/thanna96/CryptoChat-Next/issues/6) · [Tracker #27](https://github.com/thanna96/CryptoChat-Next/issues/27) · [M1 review](../../docs/m1-review.md) · [Contact verification](../verification/README.md) · [Wire interruptions](../interop/interruptions/README.md)

**STOP.** The Matrix Rust crypto WASM binding passed the journey, restart, forced exits and hostile delivery in Chromium and persistent Playwright WebKit. It reproduced the rollback failure seen with Wire and added message key reuse. A restored older sender encrypted different text at a message index it had already used. A restored older receiver showed a message again. The supported API also cannot delete a received message key. After the app deleted its copy, both devices still decrypted the retained ciphertext, including after a restart. Expiry is only partly enforceable with supported means. By the [M1 stop rule](../../docs/m1-review.md#first-beta-decision--16-december-2026-utc), do not integrate this candidate.

The findings below stand as recorded. The [follow-up in the live build](#follow-up-in-the-live-build--16-december-2026-utc) answers them with the same SDK: message keys are now deleted after use, and a restored copy is refused before it can send or read. It lists what stays exposed.

Each synthetic person has exactly one installation: one persistent browser profile with the SDK's IndexedDB store. Identifiers use `example.invalid`. No account, homeserver, credential or hosted service is involved.

## Reproduce

From the repository root, use the [clean install and Playwright setup](../../docs/verification.md#clean-checkout). Run each engine separately on a POSIX host.

```sh
node proofs/candidate/run.mjs chromium
node proofs/candidate/run.mjs webkit
```

Add `--details` to print every check with its observation. Each run [stages](../bindings/prepare.sh) `@matrix-org/matrix-sdk-crypto-wasm@18.9.2` against its pinned SHA-256 checksum in a temporary directory. A [loopback server](server.mjs) serves a fixed file list under a random path and answers relay calls. Playwright blocks every other origin. The [process helper](../interop/interruptions/process.mjs) from the Wire experiment launches each disposable profile and sends `SIGKILL` to that browser's process group only. A run takes under a minute per engine, uses eight forced exits and removes its profiles, snapshots and staged files on success or failure.

The current result is not a pass, so the runner exits 1 and lists the failed checks. A changed result needs investigation. [Ten unit tests](../../tests/candidate.test.mjs) cover the relay wrapper, the Megolm index reader, the duplicate rule, the server and result completeness. They run with `npm test` and need no download or browser.

## How it works

[The device module](device.js) runs in each profile. It opens `OlmMachine.initialize` with a store name and a passphrase. The driver generates the passphrase for each run and keeps it in memory, standing in for a platform-protected key. The module keeps its own IndexedDB database for the outbox, received text, accepted events and sync positions. It uses only exported SDK classes and methods.

[The delivery wrapper](delivery.mjs) reuses the [verification relay](../verification/relay.mjs) for key upload, query, claim, signatures and to-device messages. It adds sync tokens, so unacknowledged to-device events are delivered again, a room feed read from a stored cursor and one stored event per sender transaction ID. The driver can withhold, alter, inject or reorder room events.

Sending follows [the outbox rule](../verification/outbox.mjs). A message stays bound to the master key seen when it was queued and leaves only while the SDK reports that identity verified with no violation. Release then runs the SDK's `errorOnUnverifiedUserProblem` key sharing, encryption, an app commit of the ciphertext and transaction ID, submission and an app commit of the event ID. A stored ciphertext is resubmitted unchanged. Receiving decrypts with `TrustRequirement.CrossSigned`. The app refuses an event whose session and message index it has already accepted. The [index reader](megolm.mjs) takes the message index from the Megolm wire format in the relayed ciphertext. The SDK result is recorded for every event, including those the app refuses.

## What happened on 16 December 2026 UTC

Apple silicon, macOS 27.3, Node.js 24.18.1, npm 11.16.0 and Playwright 1.66.0. The binding reported Matrix Rust crypto 0.19.1 and vodozemac 0.11.2. Each engine ran twice with identical verdicts: six scenarios, 75 checks and eight forced exits per run.

| Scenario                                   | Chromium 160.0.8195.19 | Playwright WebKit 27.2 | Desktop Safari | Physical iPhone |
| ------------------------------------------ | ---------------------- | ---------------------- | -------------- | --------------- |
| Journey · 11 checks                        | Pass                   | Pass                   | Unverified     | Unverified      |
| Restart · 8 checks                         | Pass                   | Pass                   | Unverified     | Unverified      |
| Forced exits at six boundaries · 20 checks | Pass                   | Pass                   | Unverified     | Unverified      |
| Older profile restored · 9 checks          | **STOP** · 3 failed    | **STOP** · 3 failed    | Unverified     | Unverified      |
| Hostile delivery, changed identity · 14    | Pass                   | Pass                   | Unverified     | Unverified      |
| Expiry · 13 checks                         | **STOP** · 5 failed    | **STOP** · 4 failed    | Unverified     | Unverified      |

Node.js was not run. It has no IndexedDB, and an in-memory store adds nothing to the [contact verification](../verification/README.md) results.

### Journey

Both profiles created their own cross-signing identity and saw one unverified installation for the other. A long message queued by each person was held with “identity not verified”. A SAS flow showed the same seven emoji and three decimals on both sides. After Alice confirmed, neither side was verified and both queued sends stayed held. After Bob confirmed, each trusted the other's identity and installation. The held sends were released and decrypted exactly, with no shield warning in strict mode. Three more messages went each way, each about 2,400 UTF-8 bytes over 50 lines with Chinese, Japanese, Arabic, Greek, Hebrew, Devanagari, Korean and Thai script, combining marks, emoji sequences, tabs and trailing spaces. No session and message index carried two ciphertexts.

### Restart

Closing and reopening both profiles kept the device ID, both identity keys, the master key and all three private cross-signing keys. Each still trusted the unchanged contact with no new verification. Nothing was delivered again and every queued send was recorded as sent. Alice's outbound session continued at message index 4 after 3. A second cold start after a forced exit of both browsers also kept identity and trust. The conversation continued both ways after each restart.

### Forced exits between encryption, persistence and submission

Alice's browser was killed at four points in one release and Bob's at two points in one receive. Each reopened with the same identity.

| Boundary                                       | State after reopening | Recovery                                                            |
| ---------------------------------------------- | --------------------- | ------------------------------------------------------------------- |
| Room key reached the relay, not marked as sent | Queued                | Released once. Bob showed it once.                                  |
| `encryptRoomEvent` returned, nothing committed | Queued                | The lost ciphertext used index 1. The session continued at 2 and 3. |
| Ciphertext committed by the app, not submitted | Encrypted             | The stored ciphertext was submitted once.                           |
| Relay accepted, event ID not committed         | Encrypted             | The retry returned the stored event. The relay kept one copy.       |
| Bob decrypted, nothing committed               | Event delivered again | Shown once.                                                         |
| Bob committed the text, not the feed cursor    | Event delivered again | The app refused the replay. One stored copy.                        |

The SDK had committed the ratchet advance before `encryptRoomEvent` returned, so the index of the lost ciphertext was not issued again. No profile reopened in an older state. No message was lost, duplicated or encrypted twice under one session and index.

### Older profile restored · STOP

1. **Receiver.** Bob's closed profile was copied after he held the current session key. A later message was shown and a replay of it refused by the current profile. The restored copy opened with the same identity and trust and **showed that message again**. The SDK decrypted the replay in both the current and the restored profile without a replay error. Only the app's record refused it, and that record is in the same storage that was rolled back.
2. **Sender.** Alice's closed profile was copied after her session had sent at least once. She sent one message at index 10, then the copy was restored. The restored profile opened with the same identity and trust and **encrypted different text in the same session at index 10**. That is message key reuse. Bob's SDK decrypted the second text under the reused index. Only the app's record refused to show it. The restored sender also had no record of the message it had already sent.

### Hostile delivery and a changed identity

The relay withheld three messages and then delivered, in order, an altered ciphertext, a copy with a forged sender, the second message, the first, a replay of the first, the first under a new event ID and the third. The SDK refused the altered ciphertext with `UnableToDecrypt` (invalid signature) and the forged sender with `MismatchedSender`. Reordered messages decrypted. The SDK decrypted the replay and the duplicate. The app refused both, and each genuine message was shown once.

Bob's installation was then replaced by a new profile with a fresh identity, and the relay removed the old one. Alice's SDK reported a verification violation for the new master key. A send queued for the old identity was held, and one queued for the new identity waited for verification. A QR scan of bytes passed directly verified neither side until Alice confirmed. The send queued for the old identity still needed confirmation and was never retargeted. The new installation decrypted only the message sent after verification. Its reply reached Alice.

### Expiry · STOP

The public `OlmMachine` methods with deletion-like names are `clearRoomPendingKeyBundle`, `deleteSecretsFromInbox` and `invalidateGroupSession`. None deletes a received session or a message key. Alice opened a new outbound session and sent a message with a unique synthetic marker. Bob showed it and his SDK held the session.

- **Control.** The marker was found in both closed profiles while the app kept the text: the IndexedDB LevelDB log in Chromium and the IndexedDB SQLite file in WebKit.
- **App deletion.** Alice deleted her outbox record and Bob his received text. Alice also invalidated her outbound session, the only supported drop. Both app copies were gone.
- **Retained ciphertext.** The relay's copy of the event still decrypted to the marked text in Bob's SDK and in Alice's SDK. After a restart, Bob's SDK still decrypted it and still listed the session.
- **Files.** In Chromium, the marker remained in the LevelDB log of both closed profiles after deletion. In WebKit it was not found.
- **Reset.** Clearing every IndexedDB database for the origin from a page that had not opened the SDK removed the app database and both SDK databases. The ciphertext then failed with `MissingRoomKey`. The reopened installation had no cross-signing keys, so contacts would need to verify again. In both engines no marker was found in Bob's closed profile afterward.

An app can delete its own text, rotate the sender's session per message or per deadline and refuse to display an expired message. It cannot delete a received session or message key short of discarding the whole identity and every conversation. A Megolm session key decrypts every later index in that session. Every retained copy of the ciphertext remains readable on both devices for as long as each keeps its store. This includes the relay's copy, backups, a restored snapshot and any captured traffic. Expiry would need a delivery authority that is the only holder of ciphertext, deletes it at the deadline from every live store, replica, log and backup and never serves it again after a restore. It would also need the browser to discard deleted records promptly. Even then, an operator or network copy outlives the deadline. Stock Synapse retention [already failed](../../docs/messaging-stacks.md#the-decision-that-rules-out-stock-retention). This candidate is **partly enforceable** with supported means and fails the stop rule.

## Follow-up in the live build · 16 December 2026 UTC

The live build's [crypto adapter](../../apps/client/src/platform/crypto.md) now uses Matrix Rust crypto WASM 19.3.1, where this proof ran 18.9.2, and only its public API. It no longer uses Megolm. Each message is encrypted for the contact's one verified device with the SDK's `Device.encryptToDeviceEvent` (Olm) and decrypted with `receiveSyncChangesMsc4186` under `TrustRequirement.CrossSigned`. The encrypted payload binds the conversation and message ID. No protocol was added and nothing falls back to readable text.

### Received message keys · fixed for handled messages

Olm deletes a message key as it decrypts. In both engines a copy of Bob's profile with the adapter's own record removed, reopened in a fresh browser, still refused retained ciphertext he had already decrypted, so the SDK, not the app, refuses it. With the record in place a handled envelope stays refused after a reload. The sender cannot decrypt its own ciphertext. A one-off Node.js run against the same SDK package, not part of the committed checks, also saw the SDK refuse a replayed first message sent with a one-time key and with a fallback key. Retained copies of handled messages are no longer readable by either installation.

Remaining exposure:

- Ciphertext not yet decrypted stays readable to the recipient's store, including a message that expired undelivered. Deleting it on time on the service still matters.
- A crash after the SDK decrypted a message but before the app stored the text loses that message on the recipient. Olm cannot decrypt it again, so the interface shows it as unreadable. With Megolm it was readable again.
- A service that delivers ciphertext under another message ID or conversation consumes the key. The message is refused and never shown under the wrong ID, but it is lost.
- Old ratchet state may remain in browser files after it changes. Marker scans like the ones above were not repeated for Olm.

### Older profile restored · mitigated

Neither the SDK nor anything in the same profile can tell a restored copy from the original. The live build adds a check outside it. The adapter and the app each keep a counter that rises with every change. The client reports both, with a fresh run ID per page load, on every call to the local service. A new run reporting a lower counter is a restored copy. The service retires that installation as if it was replaced, ends its long poll, drops its undelivered envelopes and resets its contacts' verification. The adapter waits for this check before the SDK loads.

The adapter also records each Olm position it sent and received, read from the wire format. That catches a restore of only the SDK databases, which Playwright WebKit's per-database SQLite files make practical.

| Check on this Mac                                                                 | Chromium | Playwright WebKit |
| --------------------------------------------------------------------------------- | -------- | ----------------- |
| Full receiver restore refused before the SDK sends anything                       | Pass     | Pass              |
| Full sender restore refused before the SDK sends anything                         | Pass     | Pass              |
| Sender SDK databases restored: reused chain index refused, nothing leaves         | Pass     | Pass              |
| Receiver SDK databases restored: handled message refused                          | Pass     | Pass              |
| Through the service: old copies of both profiles retired, current long poll ended | Pass     | Pass              |
| Through the interface: restored profile wiped and returned to sign-in             | Pass     | Pass              |

The first four rows are in `node apps/client/scripts/crypto-check.mjs chromium|webkit` (90 checks each). The fifth is in `node scripts/live-check.mjs chromium|webkit` (57 checks each). The last is `tests/live/rollback.live.ts`. Without the check the same copies behaved as found above: the older receiver read a message handled after the copy was taken, and the older sender encrypted at a chain index it had already used.

Remaining exposure:

- A copy run outside this client can still decrypt any message it had not yet decrypted when the copy was taken.
- Detection is only as fresh as the last report. A change made offline and restored before the next report is caught only if the SDK databases alone were restored.
- A restored profile with no counter advance since its last report is not detected. It holds nothing newer than the service saw, so it cannot reuse a reported position.
- A restored copy shows its stored conversation until the service answers. It receives nothing new.
- The service is trusted to keep the counters. A service that forgets or lies about them disables the check.

Desktop Safari and native bindings were not run. Physical iPhone tests are out of scope.

On 17 December 2026 the owner [accepted](../../docs/decisions.md#trade-offs-in-the-answers-to-6--17-december-2026-utc) the trade-offs above: Olm per message, a message lost if the browser stops between decrypting and saving it, retirement of a restored profile, detection only as fresh as the last report, and undelivered Megolm messages from earlier builds shown as unreadable. Accepting them proves nothing. The exposures listed here remain.

## What this shows and does not show

A pass shows that this binding, used only through its public API, can verify two single-installation people by SAS and QR, hold a queued send until both confirm, exchange long Unicode text both ways, keep identity and trust across cold starts and forced exits, recover at six chosen boundaries and reject altered and misattributed ciphertext. It does not show behavior inside an SDK transaction, torn writes, power loss, storage eviction, concurrent tabs, a restart during verification or an SDK upgrade. The kill points are between SDK and app calls. The app's replay record, not the SDK, refused replays and duplicates, and a rollback defeats that record.

## Limits

- The relay is an in-memory stand-in, not a homeserver. It has no accounts, authentication, federation, rate limits, persistence or retention. It cannot show how a real server stores, orders or deletes events.
- Playwright Chromium and WebKit are not desktop Safari. No physical iPhone, signed development build or native iOS binding ([Swift components](https://github.com/matrix-org/matrix-rust-components-swift/releases/tag/26.12.07)) was exercised. Those environments remain unverified.
- The store passphrase came from the driver. Platform-protected key storage, wrapping and recovery were not tested. Profiles were copied only while closed.
- QR bytes passed directly between profiles. No image, camera or trusted matching-code channel was involved. A person's comparison is simulated by the driver.
- Marker scans look for exact UTF-8 and UTF-16LE bytes in closed profile files. They exclude transformed or compressed copies, memory, swap, system logs and backups.
- Licence questions in the [candidate comparison](../../docs/messaging-stacks.md) are unchanged. This result authorizes no adoption, service, M2 work, signing or distribution.

Keep #6 open.
