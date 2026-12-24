# Product decisions

[Tracker #27](https://github.com/thanna96/CryptoChat-Next/issues/27) records the current scope. These decisions guide the beta. M0 demonstrates the interaction with fictional data only.

## Automatic one-to-one chat

People type and read inside the app. The client will handle encryption and decryption. External ciphertext sharing would move copies outside the expiry rules, so the beta excludes encrypted email, manual copy-and-paste, legacy identity migration, group chats, media, calls, backups and Android.

## Consent and identity are separate

A private email code establishes account access. A unique public username lets someone request contact without personal text. Acceptance allows verification by a QR scan or a matching code over a trusted channel. Both people confirm before the first message. QR contact invitations are deferred.

**17 December 2026 UTC.** The owner decided that a username cannot be changed in the beta. Someone who wants another name deletes the account and registers again. The old name then stays held for 30 days like any deleted name.

## One active installation per account

For the first beta, choose one iPhone or one browser profile. Two people can chat across platforms. Tabs in the same profile share one installation. Concurrent companion access and selective history transfer are deferred to [#24](https://github.com/thanna96/CryptoChat-Next/issues/24).

A sign-in elsewhere must never silently displace the current installation. For the first proof, treat switching as a reset. Explain the loss of history and trust before confirmation. Cancel leaves the original installation unchanged. A successful replacement retires the old installation, starts a fresh identity without history and requires both contacts to verify again. Losing the installation allows recovery of the account name under the same reset rules. The service cannot erase copies already held offline.

**17 December 2026 UTC.** A message still unread when its recipient switches installations cannot be read by the new one, so the service drops it. The owner decided that the sender is told when this happens. The local build shows the sender's copy as not delivered, with the reason, until its usual deadline. It is never sent again by itself.

## A shared clock for each message

A queued send retries automatically for up to 24 hours, then requires confirmation. Service acceptance starts a seven-day unread window. The earliest valid read in the recipient’s active conversation gives everyone seven days from that read. No message outlives 14 days after acceptance. Delayed offline reads reconcile on reconnect. If a late read happens just before the unread cutoff, the reading device keeps the remainder of its seven days even if another copy expired. No deleted copy comes back.

Read indicators start on. An account-wide switch hides them without changing the lifetime. The other person's app still receives the new deadline, which gives away the exact time of the first read.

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

## No notifications in the first beta · 17 December 2026 UTC

The owner decided that the first beta sends no notifications. Web push would need an outside push service. A new message shows only while the app is open. [#26](https://github.com/thanna96/CryptoChat-Next/issues/26) keeps the privacy rules for the day they are added.

The owner also left two questions until the [#6](https://github.com/thanna96/CryptoChat-Next/issues/6) findings are answered: whether a native iPhone app stays in scope, and how stored messages and keys are protected at rest.

## Hosting and real mail · 17 December 2026 UTC

The owner asked for a hosted build with real mail soon. Preparing the service to run hosted is now in scope: its configuration, a mail transport, limits that survive a restart and a deployment guide with costs. Choosing a provider, spending, credentials, the deployment itself and who may reach it each still need the owner's approval. Until a deployment is approved, the live build keeps running on one machine with the mail sink and invented people.

## Free hosting · 21 December 2026 UTC

The owner asked for a free hosted setup and to go ahead with it. The [hosting guide](hosting.md) uses the free plans of Render, Neon and Resend. The owner creates the accounts and enters the credentials, and sign-in stays limited to the owner's own address. Any spending, a domain, a second person and open registration still need separate approval. The free plan sleeps when unused, so an expired message can stay stored as ciphertext, never served, until the next visit.

On 22 December the owner supplied the credentials and approved the [first deployment](hosting.md#first-deployment). It admits the owner's address only. One invented person signed in for a test at the owner's request, and that address was then removed.

The owner also settled the two questions left open on 17 December. A native iPhone app stays in scope for later and is not a priority. Stored messages and keys get the protection that puts security first: a passphrase for each browser, never stored and never recoverable, that is asked for on every start and after 15 minutes without use ([stored data](privacy.md#stored-data)). A forgotten passphrase costs the messages in that browser and a fresh verification.

## Landing page and sign-up mail · 22 December 2026 UTC

The owner asked for a landing page with **Sign in** and **Sign up** ([#107](https://github.com/thanna96/CryptoChat-Next/issues/107)), a catchier description and a separate email for signing up. The page describes what the build does and lists its limits. It makes no claim about how safe the build is. Both buttons lead into one emailed-code flow, so neither shows whether an address has an account.

## Open sign-up and Brevo mail · 23 December 2026 UTC

The owner asked for anyone with an email address to be able to sign up to the hosted build, without buying a domain. Resend's shared sender reaches only its account holder, so mail moved to Brevo, which confirms a single sender address. The [M1 findings](m1-review.md) stay open and the build still has no independent review. The landing page keeps saying so and asks for invented names and text. Codes from a free mail address can land in spam. A domain and any spending still need separate approval.

## Persimmon look, dark mode and no build notices · 23 December 2026 UTC

The owner chose the persimmon palette and approved the layout from three mockups ([#110](https://github.com/thanna96/CryptoChat-Next/issues/110)). It applies to every screen of the live build and to the demo. Everyone starts in light mode, whatever the system setting, and dark mode is a switch remembered in that browser. The [palette](../apps/client/src/platform/palette.ts) is the only place a color is written.

The owner also asked for all demo warnings to go. The notice bars, the dialog footers and the demo disclaimers are removed from both builds. The landing page keeps its **Before you start** list, which was part of the approved layout and states that the security has not been independently reviewed. The demo still names its profile, settings and verification as samples. Nothing about the security of either build changed.

## Go decision and no outside assessment · 23 December 2026 UTC

The owner decided [#7](https://github.com/thanna96/CryptoChat-Next/issues/7): go, on the web only and with invented content only, with sign-up open to everyone. The reviewers support the build for the owner and one or two people they know and advise against strangers. The [decision](m1-review.md#decision) lists the two limits the owner accepts and the ones they wanted fixed.

The owner also decided that the outside assessment in [#65](https://github.com/thanna96/CryptoChat-Next/issues/65) will never be done. No assessor was contacted. No text may claim or suggest that the security was independently assessed.

The owner then had the line "This is a test build. Its security has not been independently reviewed." removed from the hosted landing page. This replaces the statements above that the page keeps saying so. The other limits stay on the page, and the sign-in mail and the README still say it.

The hosted build got the corrections up to [#123](https://github.com/thanna96/CryptoChat-Next/pull/123) the same day, with the owner's approval. A later deployment needs a new one.

## Trade-offs in the answers to #6 · 17 December 2026 UTC

The answers to the two [#6](https://github.com/thanna96/CryptoChat-Next/issues/6) findings, a restored browser profile and received message keys that could not be deleted, came with five trade-offs. The owner accepted all five:

1. Each message is encrypted on its own with Olm for the contact's one verified installation, in place of the shared Megolm session the M1 review assessed. The SDK then deletes each message key once the message is read.
2. If the browser stops after a message is decrypted but before its text is saved, that message is lost on the recipient's side. It shows as unreadable and cannot be read again.
3. A browser profile restored from an older copy is retired as if it was replaced. The person signs in again with a fresh identity and no history, and their contacts verify them again.
4. A restored copy is caught only once it reports to the service. Changes made offline and never reported cannot be checked.
5. Messages that an earlier build encrypted with Megolm and that were not yet delivered show as unreadable after the upgrade.

**Correction, 23 December 2026 UTC.** Point 1 is true inside the SDK. A later test found that Chromium keeps deleted records and older key state in its database files until it compacts them ([stored data](privacy.md#stored-data)). The owner accepted point 1 without knowing this. Asked again the same day, they did not accept it. The client now [moves its databases](privacy.md#stored-data) so that old records and key state leave the files on each page load, and deleted messages within about a minute.

These are accepted limits, not security proofs. The [M1 review](m1-review.md) and its remaining exposures still apply.

## Architecture remains provisional

Expo Router and strict TypeScript let the team test one interface on two platforms. Platform support, privacy and reliability determine the final stack. [M1](architecture.md#m1-decision) must establish verified chat, safe replacement and expiry before committing to a service or protocol. Keep the app synthetic if any proof fails or is incomplete.
