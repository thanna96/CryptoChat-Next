# Architecture

## M0 boundary

**The planned M0 demo uses synthetic data. It provides no private messaging.** The web server may deliver the application bundle and its assets. Opening a thread, typing, retrying a send or completing a simulated verification must never transmit conversation data. Use invented text even when testing locally.

| Location                   | Responsibility                                                                                                        |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `apps/client`              | Provisional Expo Router and TypeScript client for web and iPhone. Keep the demo label visible throughout the journey. |
| `packages/contracts`       | Shared data shapes for presenting conversations. A displayed state carries no proof of identity or delivery.          |
| `packages/fixtures`        | Invented people, messages and scenarios. Keep these isolated from any future live account.                            |
| `apps/client/src/platform` | Platform-specific behavior. Keep browser and native APIs out of shared contracts and fixtures.                        |

M0 has no messaging backend, live account, encryption protocol or production keys. Keep the original Android app, Firebase data and identities separate. The [beta tracker](https://github.com/thanna96/CryptoChat-Next/issues/27) records the current scope. The remaining sections specify future requirements.

## Trust and consent

1. **Sign in.** Anyone can register with a private email address and a one-time code. A unique public username enables exact lookup. Keep email out of discovery. Requests carry no personal text.
2. **Verify a contact.** After acceptance, both people confirm each other's identity through an in-person QR scan or a matching code compared over an independently trusted channel. Hold messages until both confirm. A changed identity requires fresh verification.
3. **Link an installation.** One iPhone and one browser profile can operate concurrently. Either can be first. The existing trusted installation must approve the second. Tabs in one profile share one installation. Replacing an occupied slot requires confirmation and revocation of the previous installation.
4. **Recover.** A surviving trusted installation can authorize its replacement companion. After losing both, the owner can recover the account name with a fresh identity. Old messages stay lost and contacts must verify again.

## Message lifetime and delivery

The beta client must handle encryption and decryption automatically. Use one durable delivery service. Treat live events as prompts to check authorized state. Each eligible installation, including the sender's companion, should see one copy per stable message ID.

| Event                                                 | Required behavior                                                                                                                                                           |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Send attempted                                        | Queue locally in protected storage. After 24 hours from the original attempt, stop automatic retries and request confirmation. Check for prior acceptance before resending. |
| Service durably accepts                               | Mark sent and start the seven-day unread window once.                                                                                                                       |
| Recipient installation acknowledges                   | Mark delivered only on an authenticated receipt tied to that message and an eligible recipient installation.                                                                |
| Recipient first sees the message in the active thread | Start a shared 24-hour deadline from that read, replacing the unread cutoff even on day seven. Background delivery, previews and history import never count.                |
| Reconnect or link                                     | Reconcile the earliest valid read across devices. Preserve deadlines during protected transfer of unexpired history. Never restore deleted copies.                          |

If Bob first reads offline at day six, hour 23, his phone gets a full 24 hours. Other copies can expire at day seven before his phone reconnects. A late read cannot bring them back. Read indicators default to on. The account-wide switch hides the indicator while expiry still synchronizes.

## M1 decision

Compare maintenance, licensing, audits, platform support, storage, forward secrecy, verification, metadata and operating cost in [#5](https://github.com/thanna96/CryptoChat-Next/issues/5). Neither approach is selected.

- **Complete messaging stack.** Evaluate the [Matrix web SDK](https://github.com/matrix-org/matrix-js-sdk#end-to-end-encryption-support) and [native Swift bindings](https://github.com/matrix-org/matrix-rust-sdk#bindings) with native sync. Prove safe access from two tabs. [Synapse's retention policy](https://element-hq.github.io/synapse/latest/message_retention_policies) alone leaves the last message in a room stored indefinitely.
- **Maintained SDK and one relay.** [Wire CoreCrypto](https://github.com/wireapp/core-crypto#bindings) documents iOS and WebAssembly builds. Check licensing, supported integration and actual interoperability before adoption. If evaluating Supabase, test database access and [cached Realtime permissions](https://supabase.com/docs/guides/realtime/authorization#updating-rls-policies) separately on a live connection.

Require three independent proofs with synthetic accounts before the [architecture decision](https://github.com/thanna96/CryptoChat-Next/issues/7).

1. [Verified chat](https://github.com/thanna96/CryptoChat-Next/issues/6) between Safari and a physical iPhone in both directions, including interruptions, tampering and identity changes.
2. [Linked installations](https://github.com/thanna96/CryptoChat-Next/issues/18) for two people on four clients, competing approvals, history transfer and revocation during delivery.
3. [Expiry and deletion](https://github.com/thanna96/CryptoChat-Next/issues/19) across offline reads, suspended clients, durable storage and restores.

Record versions, test conditions, failures and sanitized evidence per environment. Simulator results cannot establish physical iPhone support. If a critical proof fails or remains unverified, stop dependent work. Never invent a protocol or fall back to plaintext. Repeat these proofs after integration.
