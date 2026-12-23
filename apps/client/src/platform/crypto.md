# Web crypto adapter

`crypto.web.ts` implements [`CryptoPort`](../live/crypto-port.ts) with `@matrix-org/matrix-sdk-crypto-wasm@19.3.1`. It uses only the SDK's public API, and the SDK makes every trust and decryption decision. Outside the live build (`EXPO_PUBLIC_CRYPTOCHAT_MODE=live`) it rejects with `CryptoUnavailable` and never fetches the SDK. Its security properties stay unproven until the [M1 review](../../../../docs/m1-review.md) says otherwise.

## Loading

Metro does not bundle the SDK's `.wasm` or its `import.meta.url` lookup, so the SDK is not bundled at all.

1. `node scripts/vendor-crypto.mjs` (from `apps/client`) copies the SDK's browser entry, JS glue, `.wasm` and licence unchanged into `public/vendor/dist/matrix-sdk-crypto-wasm/`. It also writes a small `loader.mjs`. The folder is generated and git-ignored. It sits under `dist` so the existing lint and format ignores skip it. Run the script before `web:live` and `export:live`:

   ```sh
   node scripts/vendor-crypto.mjs && EXPO_PUBLIC_CRYPTOCHAT_MODE=live expo start --web --localhost
   node scripts/vendor-crypto.mjs && EXPO_PUBLIC_CRYPTOCHAT_MODE=live expo export --platform web --output-dir dist/live
   ```

2. Expo serves `public/` at the site root in development and copies it into the export.
3. On the first `open()` the adapter adds `<script type="module" src="/vendor/dist/matrix-sdk-crypto-wasm/loader.mjs">` and calls `initAsync` with the `.wasm` URL. It needs no `eval`. It works under `script-src 'self' 'wasm-unsafe-eval'`. The server must send `.wasm` as `application/wasm`.

The local service sends `script-src 'self' 'wasm-unsafe-eval'` with the live app, so the SDK loads exactly this way and no inline script runs. `vendor-crypto.mjs` checks every copied file against SHA-256 hashes pinned for this SDK version, and `export:live` checks the exported copy again, so a changed file stops the build. A version change needs new hashes in the script.

The site must be served from its root. Pass `createCryptoPort({ vendorUrl })` if that changes.

## Rules for callers

- **One writer.** A store must be open in at most one tab. The adapter serializes every call within one session and refuses a second `open()` of the same store in one page (`store_busy`). The live client handles tab leadership across tabs.
- Do not await a session call inside the `send` callback. It runs while the session holds its lock.
- Call `receiveSync()` before decrypting the envelopes from the same sync response. If the sender's device keys are not known yet, `decrypt()` rejects with `missing_key`. Keep the envelope and retry after the next sync.
- Pass `checkState` to `open()`. The adapter calls it with its stored counter before the SDK loads, and does not open if it rejects. The live client reports the counter to the service there (see [Rollback](#rollback)). After every encrypt or decrypt, report `generation()` again.
- Decrypt a message once. Olm deletes the message key while decrypting, so a second `decrypt()` of the same envelope is refused (`replayed`). Commit the text before acknowledging the envelope. A crash between the two loses that message on this installation.
- `peer()` fetches the contact's keys from the service on every call.
- Verification is to-device SAS between two people with exactly one device each. Otherwise `requestVerification()` rejects with `device_count`. The requester starts SAS automatically once the request is accepted. The other side accepts it automatically. Comparing still needs each person's `confirmMatch()` or `reportMismatch()`. Incoming requests that arrived before `onVerification()` was registered are delivered to the first listener. `Verification` methods are bound, so you can pass them as callbacks.
- Errors are `CryptoRefused` with a `code`. Their messages never contain message text.
- The adapter trusts the user and room IDs it is given. The live client takes them from the service and pins them per conversation in `src/live/pins.ts`. A conversation is used only with the IDs and username it was first seen with, and only after a verification in this installation. If the service changes them, or names one person or room in two conversations, the client pauses those conversations. It then encrypts nothing for them and shows nothing from them until they leave the contact list.

## What is persisted in IndexedDB

- `<storeName>::matrix-sdk-crypto` and `<storeName>::matrix-sdk-crypto-meta` hold the SDK's account, device keys, private cross-signing keys, Olm sessions, tracked users and trust. The SDK encrypts them with the `storeKey` passed to `open()`, which the live client derives from the person's passphrase ([stored data](../../../../docs/privacy.md#stored-data)). A store opens only with the key it was created with.
- `<storeName>::cryptochat-guard` holds a counter that rises with every change and the Olm positions this installation sent and received. A sent position is the recipient key, the sender's ratchet key, the chain index and a SHA-256 of the ciphertext. A received position is the sender key, ratchet key and chain index with the message ID. For each contact it also holds a SHA-256 of the identity key this installation verified last. It holds no text and no key material. Positions are read from the Olm wire format, not computed. It lives as long as the installation.
- `localStorage` key `cryptochat.crypto.pending-deletes` lists stores that are waiting to be deleted. A legacy `<storeName>::cryptochat-replay` from earlier builds is deleted with the store.

## Deleting a store

The SDK does not release its IndexedDB connection on `close()`, so a store opened in a page cannot be deleted from that page. For a store opened in the current page, `destroy(storeName)` records the store and rejects with `reload_required`. The next page load deletes it before any `open()`. For sign-out or replacement, call `close()`, then `destroy()`, then reload. If another tab holds the store, `destroy()` also rejects with `reload_required`. The deletion completes once that tab closes or reloads.

## What the adapter refuses

- `encrypt()` first fetches the contact's current keys from the service, so an identity change that no sync has announced yet is still seen. It refuses if the contact is unknown or unverified (`not_verified`) or their identity changed after verification (`changed`). See [the verified key](#the-verified-key). The contact must have exactly one device and it must be verified (`device_count`, `unsigned_device`). Only then does it claim a key and set up an Olm session, so a device the identity never signed costs no claim. The text is encrypted for that device alone with the SDK's `Device.encryptToDeviceEvent` (`m.olm.v1.curve25519-aes-sha2`, event type `cryptochat.message`) under `errorOnUnverifiedUserProblem`. The encrypted payload binds the conversation and message ID. No Megolm room key is shared. It never encrypts for a fallback or returns text.
- `decrypt()` requires `TrustRequirement.CrossSigned`, the claimed sender, a device of that sender this installation verified, an `m.text` payload and the expected conversation and message ID. Otherwise it rejects with `undecryptable`. Megolm envelopes from earlier builds are refused the same way.
- **Replays and deleted keys.** Olm deletes each message key once it has decrypted with it. The SDK refuses the same ciphertext again, including after a restart, and including a first message sent with a one-time or fallback key. The guard refuses a second ciphertext at a position it already accepted (`replayed`) and a retained copy of a message it already showed (`undecryptable`).
- **Rollback.** See below. A refusal is `rolled_back`, and every later call on that session is refused too.
- It sends no room messages, key backups or plaintext anywhere. It does not log.

## The verified key

The SDK keeps trusting every identity this account ever signed. If the service lists a contact's replaced identity again, the SDK calls it verified, with no warning. The adapter therefore keeps its own record:

1. When this person has confirmed a comparison, the SDK has finished it and the SDK shows its signature on the contact's identity, the guard stores a digest of that one identity key. A comparison during which the key changed records nothing. The contact's client must also have vouched for that key in the comparison's closing `mac` event. The SDK ignores a listed identity that the event does not name, and its signature may be from an earlier comparison. An installation ID that equals the key does not count, because the service picks those IDs. If a batch of events cannot be gone through completely, no comparison open at that moment counts.
2. Confirming a comparison deletes the contact's earlier record and rules out every other comparison with them. Only the one just confirmed can make them trusted again. An event that merely ends the request is not a finished comparison.
3. `peer()`, `encrypt()` and `decrypt()` trust a contact only while the SDK does and the current key matches the record. A signed identity without a matching record counts as `changed`.
4. Every key query compares the contact's key with the record. A different key deletes it for good, so an older identity that comes back needs a fresh comparison, and so does the current one afterwards.
5. A master or self-signing key object must hold exactly one key under its own name.

A message from a contact without a record is refused with `not_verified` before the SDK sees it. The client keeps its ciphertext and reads it after a fresh comparison, unless it expires first.

A contact verified before this record existed has none, so both people verify again. That is intended: SDK 18.9.2, used until 22 December 2026, had published flaws in emoji verification ([GHSA-88h7-52fr-r3r8](https://github.com/matrix-org/matrix-rust-sdk/security/advisories/GHSA-88h7-52fr-r3r8), [GHSA-45gv-27rj-p9hg](https://github.com/matrix-org/matrix-rust-sdk/security/advisories/GHSA-45gv-27rj-p9hg)), and `npm audit` did not report them. Watch the SDK's own advisories.

## Rollback

The [candidate proof](../../../../proofs/candidate/README.md#older-profile-restored--stop) showed that a restored older profile shows a handled message again and that a restored older sender reuses a message index. Neither the SDK nor any store in the same profile can tell that it was restored. The adapter and the live client close this with a check outside the profile:

1. The guard counter and the live client's own counter (`generation` in `cryptochat-live`) each rise with every change and are written with strict durability.
2. The live client sends `x-cryptochat-state: <run>:<crypto>:<app>` on every authenticated call. `<run>` is new on every page load. The service keeps the highest pair it has seen for the installation and the last 32 runs.
3. A new run reporting a lower counter is a restored copy. The service retires the installation, as if it was replaced, and answers `state_rolled_back`. The client wipes the profile. The person signs in again with a fresh identity and their contacts verify them again. A lower counter from a run already seen is a late request and is ignored. Each page load also writes its run into the profile before its first call and names up to eight earlier ones it finds there, so the first request of a tab that closed passes when it arrives late. The service takes names only from a run that passed the check, and a restored copy starts a run nobody named. A [service test](../../../service/test/rollback.test.ts) covers both. The owner approved this on 21 December 2026.
4. `open()` runs that check before the SDK loads. A restored profile therefore never sends with the older ratchet state and never decrypts with it inside the client.
5. If only the SDK databases are restored, the guard still holds the newer positions. Encrypting again at a sent position with different bytes, or decrypting at a received position, is refused with `rolled_back` before anything leaves. The live client signs out and wipes.

The owner [accepted](../../../../docs/decisions.md#trade-offs-in-the-answers-to-6--17-december-2026-utc) the resulting trade-offs on 17 December 2026, including retirement of a restored profile and the loss of a message if the browser stops between decrypting and saving it. They are limits, not proofs.

What it does not cover:

- A copy run outside this client still holds the keys of every message it had not yet decrypted. The [check](#checks) reads a later message that way.
- Detection is only as fresh as the last report. A change made offline, then restored before the next report, is not detected by the service. The guard still covers it if only the SDK databases were restored.
- A profile restored with the guard and app store together but no counter advance since the last report is not detected.
- A restored or replaced copy shows nothing until the service answers. Offline, or without an answer for six seconds, it shows its stored conversation. It shows nothing new.
- A healthy page load can still be retired like a restored copy if the profile could not record its run ID, for example because storage was full, and its first request then arrives after a later page load advanced a counter. The service fails closed.
- Undelivered ciphertext that the service deletes on expiry stays decryptable to a copy of the recipient's store, because Olm keeps the keys it has not used yet.
- Old state of the SDK stays in the browser's database files after it changes, until the next page load. The SDK keeps its database open, so only then can [`databases.ts`](databases.ts) move it to a new copy and delete the old one, which makes the browser drop the old bytes. Until then someone with a copy of the files and the passphrase can read older Olm sessions. A wipe leaves nothing. The [stored data](../../../../docs/privacy.md#stored-data) notes give the timing for messages.

## Checks

## Checks

```sh
node apps/client/scripts/crypto-check.mjs chromium|webkit            # adapter source, types stripped
node apps/client/scripts/crypto-check.mjs chromium|webkit --export   # real expo export build
```

The runner opens two persistent browser profiles and relays through `proofs/verification/relay.mjs` over loopback. It also copies closed profiles and individual databases, restores them and replays retained ciphertext. `--export` writes a temporary route, exports, removes the route and serves the export. Pure helpers are covered by `tests/live-crypto.test.ts`.
