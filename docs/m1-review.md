# M1 review of the private chat beta

**The proofs remain incomplete. A [local build](architecture.md#local-build) is proceeding at the owner's direction.** Keep the [synthetic demo](architecture.md#m0-boundary) isolated as the default build. No candidate has demonstrated verified chat, safe replacement and expiry together on desktop Safari and a physical iPhone. This interim review tracks [#7](https://github.com/thanna96/CryptoChat-Next/issues/7) and [tracker #27](https://github.com/thanna96/CryptoChat-Next/issues/27). Keep #6, #18, #19 and #7 open pending an independently reviewed retest. No production platform, service or distribution license has been selected.

## Evidence and accountable retests

### Verified chat · [#6](https://github.com/thanna96/CryptoChat-Next/issues/6)

[The exchange](../proofs/interop/README.md) moved synthetic Unicode text in both directions between a browser and Swift on a simulator. With Wire CoreCrypto 12.0.0, the [interruption experiment](../proofs/interop/interruptions/README.md) reproduced two reasons to stop in both Chromium and WebKit. After a delivery callback accepted a membership change, a forced exit left the sender at the previous epoch. Restoring an older closed reader profile accepted a duplicate that the current profile had rejected. Safe recovery and non-reuse of message material remain unverified.

The [contact experiment](../proofs/verification/README.md) required two confirmations and held queued messages on a trust change with Matrix Rust crypto WASM 18.9.2. QR payloads and matching codes worked in memory. Wire's tested release offered no supported equivalent. A successful comparison with Matrix provides no identity binding for the Wire exchange. [Stock Synapse retention](messaging-stacks.md#the-decision-that-rules-out-stock-retention) kept the only payload in an idle room.

**Web, iOS and protocol engineering** must repeat the entire journey on one supported path in desktop Safari and a signed physical iPhone build. Include actual QR capture and a trusted matching-code channel, changed identities, the queued send, two-way exchange, interruption at each persistence boundary, stale state, concurrent tabs, reinstall and missing keys. Require a supported recovery path that holds grants, retries and display until the client and service agree.

The [single-candidate proof](../proofs/candidate/README.md) ran Matrix Rust crypto WASM 18.9.2 with one persistent profile per person. Verification, held sends, two-way text, restarts and six forced-exit boundaries passed in Chromium and WebKit. Restoring an older profile reshowed a handled message and made the sender reuse a message index. No supported call deletes a received message key, so retained ciphertext stayed decryptable after deletion and restart. **Stop.** Expiry is only partly enforceable with this binding.

### Installation replacement · [#18](https://github.com/thanna96/CryptoChat-Next/issues/18)

The [database race](../proofs/postgres/README.md) admitted one winner. [Four profiles](../proofs/linked/README.md) held 16 copies across four sends, including each sender’s local copy. Both sponsors transferred two eligible messages from six, preserved their deadlines and recovered from a rejected batch. Removing one installation blocked future access in the test. A packet already copied to that installation stayed readable. Test roles supplied identity and consent. Application copies were held in memory.

In the separate [same-account comparison](../proofs/verification/same-account.md), a waiting installation stayed excluded, but two simultaneous requests cancelled both. After approval the companion reported all three private cross-signing keys available locally. The experiment did not exercise subsequent approvals by that companion.

**Protocol and platform engineering** must now prove one active installation per account. The earlier companion experiments above do not establish safe replacement. Test browser to phone, phone to browser, same-platform reinstall and total loss. Keep tabs in one profile under one identity. Cancel before confirmation without affecting the current client. Race two confirmed requests against the same prior state and require one winner. Lose the reply and restart each side before retrying. Any uncertain client must wait for reconciliation.

After replacement, deny the old client new grants, sends, fetches, live updates and receipts. Hold pending sends across the identity change. Require a fresh identity, no transferred history and mutual reverification. Record limitations for already delivered copies. Repeat with authenticated clients on desktop Safari and a physical iPhone.

The [single-installation database proof](../proofs/postgres/replacement.md) enforced one active installation per account in the schema. A sign-in only created a pending request. Of two racing confirmations, one won and the loser waited, then stayed superseded. Stale, substituted, replayed and expired requests failed. After a lost reply, a retry replaced once, and access opened only after the client read the outcome. Interrupted replacements left the prior state intact. Old access ended before the new identity could act. Undelivered envelopes were held, never re-addressed, and needed fresh mutual verification and a confirmed new send. The operator, identity and verification were simulated. No client or physical device took part.

### Expiry and deletion · [#19](https://github.com/thanna96/CryptoChat-Next/issues/19)

The [database](../proofs/postgres/expiry.md) and [client](../proofs/client-expiry/README.md) distinguish an unread deadline from a read deadline. A read at hour 167 reported in time moved the deadline to 335. After the service purged at 168, two offline readers reporting 166 and 167 converged to 334. A deleted copy must stay gone. Chromium showed trusted tab transitions and cache suspension. WebKit reloaded on navigation and passed a separate forced pause. The Swift simulator app showed OS suspension and same-process return. [Simulator Safari](../proofs/client-expiry/README.md#a-preserved-document-in-ios-simulator-safari) preserved a document through four short switches to another app. WebKit process suspension, tab switching within Safari, desktop Safari and physical devices remain unverified.

The [combined handoff](../proofs/client-expiry/postgres.md) lost a report on dispatch, displayed expired text with a slow clock and changed whole-second timestamps when converting fractional hours. After the fixes, both browser engines kept the original time through missing calls and responses, applied the service time before display and enforced the original deadline to the second. A local driver connected IndexedDB and PostgreSQL. The service still depends on truthful first-display reports and an operator-supplied clock.

The [recovery test](../proofs/postgres/recovery.md) restored a committed deadline of 84 and no payload when the required log was available. An incomplete archive failed to reach that target. An untargeted restart served the old envelope. Removing the payload from that stale snapshot still left an offline client with deadline 168. Logical deletion also left bytes in table files, logs or backups at different stages.

**Privacy, storage and QA** must prove how to identify the last required commit after an outage and prevent serving an incomplete restore. Test clock rollback, missed reads, background return and lost local data on both target platforms. Measure retention in live files, replicas, logs, archives and backups. Markers become eligible for removal 336 hours after acceptance. The database removes them on purge and each client on its next check. A proposed backup limit measured from backup creation is a separate, unapproved decision. Resolve the service retry cutoff of 23 h 55 min against the client's 24-hour window, including clock skew. A disconnected endpoint can retain stale content until it reconnects, and a recipient can keep a separate copy.

A synchronous WAL witness supplied the last required commit after an immediate stop, and a timeline-keyed fence kept an incomplete restore closed ([outage](../proofs/postgres/outage.md)). Acknowledgements without witness confirmation and plain reopening of an incomplete restore remain stops. Purged bytes stayed in live WAL for several switches, in archives written after the purge, and in logs of failed literal statements ([retention](../proofs/postgres/retention.md)).

Clock steps on the service can no longer reopen access or accept a purged ID again, but a step still shifts real deadlines ([service rules](../proofs/postgres/expiry.md)). A device clock behind its trusted high-water mark holds content until it receives a service time ([browser and service](../proofs/client-expiry/postgres.md)). The owner still has to choose between stopping client retries at 23 h 50 min and accepting until 24 h 5 min. Both close the 5 to 10 minute retry gap with no added retention.

## Trust and operating decisions

Keep the [product decisions](decisions.md) and [threat model](threat-model.md) as requirements. A future proposal needs one authority for acceptance, current installations, message delivery and deadlines. The provider and client adapters remain undecided. An email code grants account access. Signing in alone cannot replace an installation. Contacts verify a fresh identity after replacement. Loss of all trusted installations creates a fresh identity with no prior history.

| Boundary                  | What it could learn or control                                                                                             | What still needs review                                                                                                                                            |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Account and mail          | Private address, account identifier, code delivery and timing                                                              | Keep addresses out of username search and mail delivery separate from message transport.                                                                           |
| Directory and delivery    | Public username, relationship, device membership, routing, encrypted envelope sizes, acceptance and expiry times           | Validate every grant and removal. An exact read-based deadline discloses the recorded read time by subtracting seven days, even when a public indicator is hidden. |
| Website and endpoints     | The host observes visits and delivers executable code. Authorized clients hold plaintext, drafts and local identity state. | Browser origin integrity, platform storage, version rollback and supported recovery remain necessary. A service cannot force an endpoint to forget a copy.         |
| Network and notifications | Network peers see addresses, timing and volume. Push delivery could associate a routing token with a generic alert.        | Verify that notifications, previews and diagnostics disclose no message content or contact identity.                                                               |
| Support                   | A reported account and a fixed reason, after explicit consent                                                              | Check access controls and retention without collecting transcripts.                                                                                                |
| Storage and operations    | Envelopes, identifiers and times can persist in older files and recovery archives.                                         | Require measured retention and a recovery test before reopening. Keep content, credentials and private reports out of diagnostics.                                 |

The [candidate review](messaging-stacks.md) identifies the package versions and license questions. Before distribution, review the actual Matrix client dependencies, the server's licensing options and the Wire release's compatibility with the chosen distribution channel. No permission to ship is assumed. The experiments run locally. Any hosted path needs a separate budget for web delivery, mail, database compute, storage, transfer, recovery, monitoring, patching, signing, distribution and independent assessment. No paid service or hosted capacity is assumed.

## Historical two-installation estimates

These are provisional engineering days for one experienced developer using maintained components. The [original estimates](https://github.com/thanna96/CryptoChat-Next/blob/33c7c451fb99834a47f7d59496fae6021bd974df/CryptoChat-Next-Plan.html#L116-L126) assumed a smaller scope. The ranges below assume a supported candidate, available hardware and a reviewer. They exclude calendar waits, finding an alternative SDK, upstream repairs, an extra native bridge, legal or vendor review and external assessment.

| Work                             |      Days | Basis                                                                                          |
| -------------------------------- | --------: | ---------------------------------------------------------------------------------------------- |
| Another M1 assessment            |     17–34 | 5–10 for each of three proofs plus 2–4 for review, reproduction and the decision               |
| M2, conditional on a go decision |     10–20 | 5–10 for accounts and contacts plus 5–10 for enrollment and recovery                           |
| M3                               |     20–35 | 10–15 for delivery plus 5–10 each for selective transfer and offline expiry                    |
| M4                               |     10–20 | 5–10 for privacy and accessibility plus 5–10 for cross-installation erasure and missed changes |
| M5                               |      5–10 | Repeat clean installs, upgrades, independent regression checks and platform decisions          |
| **After a go decision**          | **45–85** | M2–M5 only, up from 25–45 in the original plan. Estimate again with measured integration work. |

## Independent review

The [installation tests](https://github.com/thanna96/CryptoChat-Next/pull/34) and [history recheck](https://github.com/thanna96/CryptoChat-Next/pull/44) covered approval races and a failed batch followed by a successful retry. The [contact](https://github.com/thanna96/CryptoChat-Next/pull/46), [companion](https://github.com/thanna96/CryptoChat-Next/pull/57) and [interruption](https://github.com/thanna96/CryptoChat-Next/pull/51) reviews checked specific outcomes and distinguished the two reproduced failures from recovery. The [service](https://github.com/thanna96/CryptoChat-Next/pull/50), [client](https://github.com/thanna96/CryptoChat-Next/pull/47), [restore](https://github.com/thanna96/CryptoChat-Next/pull/56) and [combined expiry](https://github.com/thanna96/CryptoChat-Next/pull/58) reviews identified and retested incorrect deadlines, missing reports and an imprecise timestamp conversion. These are local engineering reviews. An independent assessment of any integrated product is still required.

## First beta decision · 16 December 2026 UTC

The owner selected one active installation per account and continued local evaluation. Both platforms remain in scope. Defer simultaneous access and history transfer. The earlier estimates above describe the larger design. On 16 December 2026 the owner replaced the 24-hour post-read lifetime with seven days from the first read. The seven-day unread limit stays, so no copy outlives 14 days after acceptance.

For planning, keep 17–34 engineering days for another M1 assessment. Replacement still needs a complete lifecycle proof. Allow 10–20 for M2, 15–25 for M3 (delivery and offline expiry without transfer), 10–20 for M4 and 5–10 for M5. That gives **40–75 engineering days after a go decision** under the earlier assumptions. Re-estimate after the first integrated test. Hosted rollout, external assessment and upstream repairs are outside these ranges.

Removing companions does not resolve the verification gap, interrupted writes, stale state or unsafe restores. First check a single supported candidate for mutual verification, two-way text and restart on two synthetic identities. Stop if it needs a custom protocol or cannot enforce expiry. Keep M2 blocked pending independent review of all three proofs. No service, credentials, signing, deployment, distribution or outreach is authorized.

## Revised plan · 16 December 2026 UTC

The owner asked for a [functioning local build](decisions.md#a-functioning-local-build--16-december-2026-utc) in the current working session and for a shorter plan. The ranges above assumed one developer working through each milestone in turn and proving every criterion before the next. Several agents now build in parallel against one shared contract, so those ranges no longer describe the work.

| Work                                                                                   |           Revised | Basis                                                                                     |
| -------------------------------------------------------------------------------------- | ----------------: | ----------------------------------------------------------------------------------------- |
| First working local build on the web: sign-in, contacts, verification, chat and expiry |      This session | Service, crypto adapter and client built in parallel, then integrated with a browser test |
| Remaining required criteria in M2 to M4, with tests                                    | 5–10 working days | Parallel work on the integrated build. Provisional until the first build is measured      |
| M5 regressions and readiness                                                           |  2–4 working days | After the above                                                                           |

These replace the 40–75 day range for planning. A connected iPhone with signing, hosting and mail accounts, and an independent assessment depend on people and approvals, so they are outside the ranges. The M1 proofs continue alongside the build and their findings stay open.

## Local build · 16 December 2026 UTC

The first build ran the same day. In two persistent browser profiles on one Mac, in Chromium and Playwright WebKit, two invented people signed in with codes from the local mail page, chose usernames, connected by exact username, compared emoji and exchanged encrypted messages in both directions. The sender saw the message marked read, a reload restored the conversation and a second tab was refused. A third profile cancelled a replacement, then replaced: the old profile was retired and wiped and the contact had to verify again. The readable test text did not appear in the database files.

The [service tests](../apps/service/README.md) cover the access matrix, the replacement race and expiry boundaries with an injected clock. The [adapter check](../apps/client/src/platform/crypto.md#checks) covers verification, tampering, replay, reload and identity change. An [automated journey](verification.md#local-build) now repeats the walk through the real interface and service in both engines. It adds a read message disappearing for both people at its deadline, block and unblock, sign-out followed by a fresh sign-in and verification, and a second tab. It found that a replacement installation dropped a verification request from a contact whose keys it had not fetched yet. The adapter now fetches a sender's keys before reading their events. Account deletion, reporting and a long offline outbox have unit or service tests only.

Desktop Safari, a physical iPhone, a native binding, hosting and real mail are unverified. No independent review has assessed the build. Every finding above still applies to it.
