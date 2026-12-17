# Web crypto adapter

`crypto.web.ts` implements [`CryptoPort`](../live/crypto-port.ts) with `@matrix-org/matrix-sdk-crypto-wasm@18.9.2`. It uses only the SDK's public API, and the SDK makes every trust and decryption decision. Outside the live build (`EXPO_PUBLIC_CRYPTOCHAT_MODE=live`) it rejects with `CryptoUnavailable` and never fetches the SDK. Its security properties stay unproven until the [M1 review](../../../../docs/m1-review.md) says otherwise.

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
- Call `receiveSync()` before decrypting the envelopes from the same sync response. If a room key has not arrived, `decrypt()` rejects with `missing_key`. Keep the envelope and retry after the next sync.
- `peer()` fetches the contact's keys from the service on every call.
- Verification is to-device SAS between two people with exactly one device each. Otherwise `requestVerification()` rejects with `device_count`. The requester starts SAS automatically once the request is accepted. The other side accepts it automatically. Comparing still needs each person's `confirmMatch()` or `reportMismatch()`. Incoming requests that arrived before `onVerification()` was registered are delivered to the first listener. `Verification` methods are bound, so you can pass them as callbacks.
- Errors are `CryptoRefused` with a `code`. Their messages never contain message text.
- The adapter trusts the user and room IDs it is given. The live client takes them from the service and pins them per conversation in `src/live/pins.ts`. A conversation is used only with the IDs and username it was first seen with, and only after a verification in this installation. If the service changes them, or names one person or room in two conversations, the client pauses those conversations. It then encrypts nothing for them and shows nothing from them until they leave the contact list.

## What is persisted in IndexedDB

- `<storeName>::matrix-sdk-crypto` and `<storeName>::matrix-sdk-crypto-meta` hold the SDK's account, device keys, private cross-signing keys, Olm and Megolm sessions, tracked users and trust. **They are not encrypted at rest.** There is no platform-protected key to wrap them, and a key stored next to them would add nothing.
- `<storeName>::cryptochat-replay` maps sender, session and message index to the message ID and a SHA-256 of the ciphertext content. It holds no text.
- `localStorage` key `cryptochat.crypto.pending-deletes` lists stores that are waiting to be deleted.

## Deleting a store

The SDK does not release its IndexedDB connection on `close()`, so a store opened in a page cannot be deleted from that page. For a store opened in the current page, `destroy(storeName)` records the store and rejects with `reload_required`. The next page load deletes it before any `open()`. For sign-out or replacement, call `close()`, then `destroy()`, then reload. If another tab holds the store, `destroy()` also rejects with `reload_required`. The deletion completes once that tab closes or reloads.

## What the adapter refuses

- `encrypt()` first fetches the contact's current keys from the service, so an identity change that no sync has announced yet is still seen. It refuses if the contact is unknown or unverified (`not_verified`) or their identity changed after verification (`changed`). The room key is shared only with `errorOnUnverifiedUserProblem`. The adapter then checks that every recipient device is a verified device of that contact (`unsigned_device`, otherwise). It never encrypts for a fallback or returns text.
- `decrypt()` requires `TrustRequirement.CrossSigned`, the claimed sender, an `m.text` message and a sender device that this installation verified. Otherwise it rejects with `undecryptable`.
- **Replays.** The SDK decrypts a replayed Megolm event without error. The adapter refuses any second ciphertext at an accepted sender, session and message index (`replayed`), including the same bytes under a new message ID. The same envelope again (same message ID and bytes) decrypts again. The client store should still keep one copy per message ID. Restoring an older copy of browser storage defeats this record, as the [candidate proof](https://github.com/thanna96/CryptoChat-Next/issues/6) showed.
- It sends no room messages, key backups or plaintext anywhere. It does not log.

## Checks

```sh
node apps/client/scripts/crypto-check.mjs chromium|webkit            # adapter source, types stripped
node apps/client/scripts/crypto-check.mjs chromium|webkit --export   # real expo export build
```

The runner opens two persistent browser profiles and relays through `proofs/verification/relay.mjs` over loopback. `--export` writes a temporary route, exports, removes the route and serves the export. Pure helpers are covered by `tests/live-crypto.test.ts`.
