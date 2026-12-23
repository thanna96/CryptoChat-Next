# Architecture

## M0 boundary

**The default M0 demo uses synthetic data. It provides no private messaging.** The web server may deliver the application bundle and its assets. Opening a thread, typing, retrying a send or completing a simulated verification must never transmit conversation data. Use invented text even when testing locally.

| Location                   | Responsibility                                                                                                                |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `apps/client`              | Provisional Expo Router and TypeScript client for web and iPhone. Colors come from `src/platform/palette.ts` only.            |
| `packages/contracts`       | Shared data shapes for presenting conversations. A displayed state carries no proof of identity or delivery.                  |
| `packages/fixtures`        | Invented people, messages and scenarios. Keep these isolated from any future live account.                                    |
| `apps/client/src/platform` | Platform-specific behavior. Keep browser and native APIs out of shared contracts and fixtures.                                |
| `apps/client/src/live`     | Session, sync, local store and screens of the [local build](#local-build). Used only when `EXPO_PUBLIC_CRYPTOCHAT_MODE=live`. |
| `apps/service`             | Local service for that build. It stores only ciphertext and what the SDK uploads.                                             |

The default build has no messaging backend, live account, encryption protocol or production keys. Keep the original Android app, Firebase data and identities separate. The [beta tracker](https://github.com/thanna96/CryptoChat-Next/issues/27) records the current scope. The remaining sections specify future requirements.

## Trust and consent

1. **Sign in.** Anyone can register with a private email address and a one-time code. A unique public username enables exact lookup. Keep email out of discovery. Requests carry no personal text.
2. **Verify a contact.** After acceptance, both people confirm each other's identity through an in-person QR scan or a matching code compared over an independently trusted channel. Hold messages until both confirm. A changed identity requires fresh verification.
3. **Choose an installation.** Use one iPhone or one browser profile per account. Tabs share the profile. A second sign-in cannot silently replace it. Serialize competing replacements so only one succeeds.
4. **Replace or recover.** Warn before resetting. Preserve the original on cancellation. Retire old access before enabling the new identity. Recover only the account name, transfer no history and require fresh contact verification. If the outcome is uncertain, reconcile before granting access or retrying.

## Message lifetime and delivery

The beta client must handle encryption and decryption automatically. Use one durable delivery service. Treat live events as prompts to check authorized state. Each participant should see one copy per stable message ID.

| Event                                                 | Required behavior                                                                                                                                                           |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Send attempted                                        | Queue locally in protected storage. After 24 hours from the original attempt, stop automatic retries and request confirmation. Check for prior acceptance before resending. |
| Service durably accepts                               | Mark sent and start the seven-day unread window once.                                                                                                                       |
| Recipient installation acknowledges                   | Mark delivered only on an authenticated receipt tied to that message and an eligible recipient installation.                                                                |
| Recipient first sees the message in the active thread | Start a shared seven-day deadline from that read, replacing the unread cutoff even on day seven. Background delivery, previews and synchronization never count.             |
| Reconnect                                             | Reconcile the earliest valid read across tabs and the service. Never restore deleted copies or release a queued message after replacement.                                  |

If Bob first reads offline at day six, hour 23, his phone gets a full seven days. Other copies can expire at day seven before his phone reconnects. A late read cannot bring them back. Read indicators default to on. The account-wide switch hides the indicator while expiry still synchronizes.

## M1 decision

**The proofs are incomplete and a local build is under way.** The owner asked for a [functioning local build](decisions.md#a-functioning-local-build--16-december-2026-utc) on 16 December 2026. The [interim review](m1-review.md) records the failed interruption, rollback and restore checks, missing physical results and remaining decisions. Keep accounts and live delivery out of the default demo build. Hosting, real mail, signing and distribution stay blocked.

The [candidate evaluation](messaging-stacks.md) records the releases, local storage tests, potential hosts and remaining risks for [#5](https://github.com/thanna96/CryptoChat-Next/issues/5). Synapse's built-in retention failed the quiet-room test. Wire CoreCrypto remains an isolated experiment. The local build uses the Matrix crypto SDK behind an adapter with its own delivery service. No stack is approved for release.

Require three independent proofs with synthetic accounts before the [architecture decision](https://github.com/thanna96/CryptoChat-Next/issues/7).

1. [Verified chat](https://github.com/thanna96/CryptoChat-Next/issues/6) between Safari and a physical iPhone in both directions, including interruptions, tampering and identity changes.
2. [Installation replacement](https://github.com/thanna96/CryptoChat-Next/issues/18) in both directions, including competing requests, lost replies, recovery and live revocation.
3. [Expiry and deletion](https://github.com/thanna96/CryptoChat-Next/issues/19) across offline reads, suspended clients, durable storage and restores.

Record versions, test conditions, failures and sanitized evidence per environment. Simulator results cannot establish physical iPhone support. If a critical proof fails or remains unverified, stop dependent work. Never invent a protocol or fall back to plaintext. Repeat these proofs after integration.

## Local build

`npm run live` starts one service on `127.0.0.1` with a private PostgreSQL 16 cluster in `.local/` and serves the web client built with `EXPO_PUBLIC_CRYPTOCHAT_MODE=live`. The [wire contract](../packages/contracts/src/live.ts) is the only interface between them.

| Part                                                    | Responsibility                                                                                                                                                                                          |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Service](../apps/service/README.md)                    | Single authority for sign-in codes, usernames, the one active installation, contacts, verification flags, delivery, receipts and deadlines. It relays SDK key and to-device traffic without reading it. |
| [Crypto adapter](../apps/client/src/platform/crypto.md) | Wraps the Matrix Rust crypto WASM binding behind a port. It refuses an unverified, changed or relisted identity and never returns readable text on failure.                                             |
| Client session in `apps/client/src/live`                | One long-poll sync loop, an IndexedDB store for messages, the outbox and pending reads, deadline enforcement before rendering, and one active tab per profile.                                          |

Sign-in codes go to a loopback mail page. A sign-in alone never changes the active installation. Replacement needs an explicit confirmation naming the current installation, retires it first and starts a fresh identity. The service refuses a message until the contact is accepted and both people recorded a verification of the current identities.

The build inherits the open [M1 findings](m1-review.md). A restored browser profile is retired when it next reaches the service, but a copy run outside the client still reads what it had not decrypted. The SDK deletes a received message key once used, although Chromium's files can keep old state longer. Undelivered ciphertext stays readable to the recipient's store. Text and keys in the browser are [encrypted under a passphrase](privacy.md#stored-data), which has had no independent review. Only Chromium and Playwright WebKit on one Mac have run it.
