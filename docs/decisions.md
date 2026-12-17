# Product decisions

[Tracker #27](https://github.com/thanna96/CryptoChat-Next/issues/27) records the current scope. These decisions guide the beta. M0 demonstrates the interaction with fictional data only.

## Automatic one-to-one chat

People type and read inside the app. The client will handle encryption and decryption. External ciphertext sharing would move copies outside the expiry rules, so the beta excludes encrypted email, manual copy-and-paste, legacy identity migration, group chats, media, calls, backups and Android.

## Consent and identity are separate

A private email code establishes account access. A unique public username lets someone request contact without personal text. Acceptance allows verification by a QR scan or a matching code over a trusted channel. Both people confirm before the first message. QR contact invitations are deferred.

## One active installation per account

For the first beta, choose one iPhone or one browser profile. Two people can chat across platforms. Tabs in the same profile share one installation. Concurrent companion access and selective history transfer are deferred to [#24](https://github.com/thanna96/CryptoChat-Next/issues/24).

A sign-in elsewhere must never silently displace the current installation. For the first proof, treat switching as a reset. Explain the loss of history and trust before confirmation. Cancel leaves the original installation unchanged. A successful replacement retires the old installation, starts a fresh identity without history and requires both contacts to verify again. Losing the installation allows recovery of the account name under the same reset rules. The service cannot erase copies already held offline.

## A shared clock for each message

A queued send retries automatically for up to 24 hours, then requires confirmation. Service acceptance starts a seven-day unread window. The earliest valid read in the recipient’s active conversation gives everyone seven days from that read. No message outlives 14 days after acceptance. Delayed offline reads reconcile on reconnect. If a late read happens just before the unread cutoff, the reading device keeps the remainder of its seven days even if another copy expired. No deleted copy comes back.

Read indicators start on. An account-wide switch hides them without changing the lifetime. Someone observing expiry may still infer approximate reading time.

The service accepts a queued message until 24 hours 5 minutes after its original attempt. A retry inside the 24 hours is then never refused for arriving late, at up to five minutes of clock skew either way. The owner chose this on 16 December 2026 UTC over stopping client retries ten minutes early. The [comparison](../proofs/postgres/expiry.md) has the measurements.

On 17 December 2026 UTC the owner confirmed two rules for retried messages. Both people order a conversation by when the sender wrote each message, so a message that waited in the queue appears where it was written and the two transcripts match. A retry the person confirms after the service window has closed goes out as a new message with its own 24 hours of automatic retries. It never moves a deadline of the original.

## Blocking and reporting

Blocking clears the blocker’s history and prevents new and queued contact. A suspended tab must apply missed deletions even after an unblock. Unblocking restores an unchanged verified contact without old messages. Identity changes require fresh verification. The other person’s copies still follow their own known deadlines. Reporting requires consent to disclose only the account and a selected reason.

**17 December 2026 UTC.** The owner decided that a report is kept 30 days, with one report per person and contact. Deleting an account also removes the conversation from the contact's device on its next sync. A deleted account's username is held for 30 days for everyone, the same address included. Sign-in codes are capped at 20 per address per day.

## A functioning local build · 16 December 2026 UTC

The owner asked for a working app before the remaining M1 proofs finish. Build sign-in, contacts, verification, automatic encryption, delivery and expiry against one local service with PostgreSQL as the single authority. Start with the web client. The crypto SDK stays behind a client adapter and the service stores only what the SDK produces.

This is a development build for one machine. Sign-in codes go to a local mail sink. The [M1 findings](m1-review.md) stay open, so use invented people and text. Hosting, real mail, signing, distribution and outreach still need separate approval. The default build remains the synthetic demo.

## No physical iPhone tests · 16 December 2026 UTC

The owner dropped tests on a physical iPhone. No criterion waits on a connected phone, development signing or a hardware result. Treat issue and review text that asks for one as waived, and never claim one. Web is the working target, checked in Chromium and Playwright WebKit. Desktop Safari stays unverified until someone runs it. The iOS JavaScript export stays in the gate. A native iPhone build needs an SDK binding and remains a separate owner decision.

## Architecture remains provisional

Expo Router and strict TypeScript let the team test one interface on two platforms. Platform support, privacy and reliability determine the final stack. [M1](architecture.md#m1-decision) must establish verified chat, safe replacement and expiry before committing to a service or protocol. Keep the app synthetic if any proof fails or is incomplete.
