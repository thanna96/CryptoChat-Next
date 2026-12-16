# Browser interruptions and offline delivery

[Issue #6](https://github.com/thanna96/CryptoChat-Next/issues/6) · [M1 tracker](https://github.com/thanna96/CryptoChat-Next/issues/27) · [Separate Swift simulator exchange](../README.md)

**STOP.** Both engines accepted a replay after a protected profile rollback. Both also reopened with the old membership after the loopback fixture had accepted a change. Keep the messenger synthetic. Neither a successful reopen nor a matching public credential proves that this is the latest session.

## Reproduce

From the root, use the [clean install and Playwright setup](../../../docs/verification.md#clean-checkout). Run each engine separately on a POSIX host.

```sh
node --test tests/interop.test.mjs
node proofs/interop/interruptions/run.mjs chromium
node proofs/interop/interruptions/run.mjs webkit
```

The [six fixture tests](../../../tests/interop.test.mjs) run in the standard suite. The two browser commands [stage the checksum-pinned release](../../bindings/prepare.sh) outside the repository. Each creates disposable persistent profiles, a snapshot of a closed test profile and an in-memory [loopback fixture](delivery.mjs). Only invented data enters the exchange. The driver removes the temporary tree during cleanup. Do not publish the profiles, snapshots or raw logs.

Expect nine forced browser exits per engine and **two STOP observations**. Exit zero means the observations below were reproduced, including the failures. A changed result requires investigation. The [process driver](process.mjs) matches one detached Playwright child by its unique test profile path. It sends `SIGKILL` to that group and checks the exit signal and context closure before relaunching. It never selects a running user browser.

## Observed on 16 December 2026 UTC

Apple silicon, macOS 27.3 (26C62), Node 24.18.1, npm 11.16.0 and Playwright 1.66.0. Both endpoints use the [CoreCrypto 12.0.0 browser worker](../browser/exchange.js), MLS Basic credentials, X25519, AES-128-GCM, SHA-256 and Ed25519. The [storage adapter](../browser/store.js) uses SQLCipher in OPFS with the database key wrapped under a non-extractable AES-KW key in IndexedDB.

| Environment                                    | Offline retry and current profile replay checks | Interrupted Add | Older profile |
| ---------------------------------------------- | ----------------------------------------------- | --------------- | ------------- |
| Chromium 160.0.8195.19                         | Passed                                          | STOP            | STOP          |
| Persistent Playwright WebKit 27.2              | Passed                                          | STOP            | STOP          |
| Desktop Safari, iOS Safari and physical iPhone | Unverified                                      | Unverified      | Unverified    |

On this Mac two WebKit user data directories had separate IndexedDB records but could see the same OPFS marker at one origin. The [launcher](../profile.mjs) sets `CFFIXED_USER_HOME` for each disposable WebKit process. The probe requires an empty OPFS at enrollment and checks the original credential on reopen. This is a test setup observation. It establishes no Safari profile isolation guarantee.

## What survived

- **Before the local commit.** [Kill separate writers](run.mjs#L76-L92) after `encryptMessage` and after `setData` inside the same transaction. Both reopened at epoch one with the expected two members, an empty checkpoint and zero submissions. The driver did not retry either send. It reopened the second profile later to check a different credential.
- **Offline outbox and tabs.** [Kill after transaction return](run.mjs#L94-L118) with Playwright offline. The [SDK checkpoint](../browser/interruptions.js#L104-L131) held one ciphertext. Its SHA-256 digest matched after restart and three tab takeovers. Each competing tab failed to acquire the Web Lock while the owner was active. WebKit could still report a busy writer after the owner closed, so the successor waits for the lock before reopening. A second send could not replace the packet. An offline POST failed with no arrival at the fixture.
- **Lost acknowledgement.** [Reconnect and kill the sender](run.mjs#L119-L150) once the fixture stores the packet. The connection closed without response headers. Kill again after a successful retry receives HTTP 204 but before clearing the checkpoint. Two byte-identical retries left one stored packet. Kill after committing the clearance. The next restart had nothing to resubmit.
- **Receive and replay.** [Check both directions](run.mjs#L152-L174) using multiline Unicode messages of 13,355 and 13,356 UTF-8 bytes. Reject an altered packet. Commit the second packet first, then kill after decrypting the first inside its transaction. Only the uncommitted packet could be processed again. Kill after its commit and require the SDK's duplicate error. Check sender, event type, exact bytes, reply and replay on current profiles.
- **Storage controls.** [Try a different protected profile](run.mjs#L195-L202) with a single credential under the same client ID and suite. The driver held it using the SDK public key hash retained outside the profile. Flipping one bit in the wrapped database key caused an unwrap error on reopen. No new credential was created. An [exact marker search](run.mjs#L17-L29) found no run-specific plaintext marker in UTF-8 or UTF-16LE in the submitted messages, the closed writer profile after queuing or the closed reader profile after decryption. This excludes neither transformed copies nor exposure in memory, system logs or backups.

## Why integration stops

1. **Membership diverged.** The [Add callback](../browser/interruptions.js#L56-L72) saw two members at epoch one after the fixture acknowledged the SDK commit. [Killing the sender before transaction return](run.mjs#L176-L193) left the fixture with the commit and the sender at epoch zero with one member. The Welcome never left the sender. The fixture grants no access and has no authority to validate, order or reconcile membership.
2. **Old state admitted a replay.** [Restore the reader snapshot taken before delivery](run.mjs#L204-L213). The same credential, group, epoch and member checks passed. The SDK decrypted the packet that the current profile had rejected as a duplicate. The test discarded the result without display or acknowledgement. A public key hash held in the test driver provides no protection against this rollback or proof of a person's identity.

Require supported reconciliation before any grant, retry or display after uncertain state. The one-packet checkpoint cannot demonstrate a general queue or atomicity with a service. The tests target observable callback boundaries. They cannot rule out torn writes, sender state rollback or message material reuse. Repeat with physical disconnection, power loss, verified contacts and the intended service on actual Safari and a physical development build before reconsidering [#7](https://github.com/thanna96/CryptoChat-Next/issues/7).
