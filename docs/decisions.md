# Product decisions

[Tracker #27](https://github.com/thanna96/CryptoChat-Next/issues/27) records the current scope. These decisions guide the beta. M0 demonstrates the interaction with fictional data only.

## Automatic one-to-one chat

People type and read inside the app. The client will handle encryption and decryption. External ciphertext sharing would move copies outside the expiry rules, so the beta excludes encrypted email, manual copy-and-paste, legacy identity migration, group chats, media, calls, backups and Android.

## Consent and identity are separate

A private email code establishes account access. A unique public username lets someone request contact without personal text. Acceptance allows verification by a QR scan or a matching code over a trusted channel. Both people confirm before the first message. QR contact invitations are deferred.

## Two installations with an explicit handoff

One account can use an iPhone and one browser profile concurrently. Tabs share the browser installation. The first installation confirms the second, which receives only unexpired history with its existing deadlines. Losing both installations means starting with a fresh identity, losing history and verifying again. The convenience of a browser companion adds device approval, protected transfer and revocation to the initial proof.

## A shared clock for each message

A queued send retries automatically for up to 24 hours, then requires confirmation. Service acceptance starts a seven-day unread window. The earliest valid read in the recipient’s active conversation gives everyone 24 hours from that read. Delayed offline reads reconcile on reconnect. If a late read happens just before the unread cutoff, the reading device keeps the remainder of its 24 hours even if another copy expired. No deleted copy comes back.

Read indicators start on. An account-wide switch hides them without changing the lifetime. Someone observing expiry may still infer approximate reading time.

## Blocking and reporting

Blocking clears the blocker’s history and prevents new and queued contact. An offline companion must apply missed deletions even if the block was lifted. Unblocking restores an unchanged verified contact without old messages. Identity changes require fresh verification. The other person’s copies still follow their own known deadlines. Reporting requires consent to disclose only the account and a selected reason.

## Architecture remains provisional

Expo Router and strict TypeScript let the team test one interface on two platforms. Platform support, privacy and reliability determine the final stack. [M1](architecture.md#m1-decision) must establish verified chat, linking and expiry before committing to a service or protocol. Keep the app synthetic if any proof fails or is incomplete.
