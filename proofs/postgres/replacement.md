# Single-installation replacement in a temporary PostgreSQL cluster

[Issue #18](https://github.com/thanna96/CryptoChat-Next/issues/18) asks whether each account can keep exactly one active installation, either an iPhone or one browser profile, and replace it safely. **The database model passed every replacement check on PostgreSQL 16.16.** One account kept at most one active installation in every committed state. A sign-in alone changed nothing, one of two racing confirmations won, a lost reply did not replace twice and the old identity lost access before the new one could act. This is a database result only. No client, real key, real verification or physical device took part, so it does not establish safe replacement in a product.

The earlier [companion experiments](README.md) modelled two installations per account, sponsors and history transfer. They are historical and do not test this rule. This fixture is separate. Its schema is in [replacement.sql](replacement.sql) and its checks are in [replacement.test.mjs](replacement.test.mjs).

## Reproduce

Use the [disposable cluster setup](README.md#reproduce) with PostgreSQL 16 server and client binaries on the path. From the repository root, run:

```sh
node --test --test-concurrency=1 proofs/postgres/replacement.test.mjs
```

Each of the eight tests starts its own cluster with an owner-only Unix socket and no TCP listener, then removes it. The full glob `proofs/postgres/*.test.mjs` includes this file.

## Model

Two fictional accounts, `a` and `b`, share one verified conversation. At the start `a_phone` is a's installation and `b_web` is b's. Each is at generation 1 and has verified the other.

- **Operator.** It stands in for an authenticated service. It sets a logical clock, supplies the outcome of an email-code sign-in (`sign_in`) and the outcome of an identity comparison (`verify`). Clients cannot read tables or call these functions.
- **Installations.** Each installation is a login role. Role names stand in for the authenticated identity and the device type. An installation acts only through client functions under its own role and session. Two connections with the same role are two tabs in one browser profile.
- **Envelopes.** Message IDs stand in for envelopes encrypted for one recipient identity. No text, key or ciphertext exists.
- **Ordering.** One locked service row orders every sign-in, confirmation, cancellation, send, fetch, subscription and receipt. Client calls must use short read-committed statements, as in the earlier fixtures.

The schema enforces the rule itself. A partial unique index allows one `active` installation per account. It is not deferrable, so even the operator cannot enable a new identity before retiring the old one. A second unique index allows one winning request per account and prior generation. Triggers make installation, request and envelope transitions one-way. A retired or cancelled installation or a finished request cannot change again, and an envelope can never be re-addressed or moved from `held` to delivery.

A replacement follows these steps.

1. **Sign-in.** The operator records a successful email code on a new installation. This only creates a pending installation and a request that names the exact current installation and generation. The request expires 15 ticks later. The current installation keeps every capability and sees the request in `notices()`.
2. **Confirmation.** The candidate calls `confirm(request, current installation, generation, reset acknowledged)`. Within one transaction the service retires the old installation, holds undelivered envelopes to and from it, removes its subscription and trust records, enables the candidate at the next generation and supersedes every other pending request for the account.
3. **Reconciliation.** The new installation has no access until it calls `outcome(request)` in a later call and reads the committed result. A client that lost the reply learns the outcome the same way.
4. **Verification.** Both contacts verify the new identity. A send queued for the old identity stays held. The sender must confirm a fresh send to the new identity with a new message ID.

The candidate or the current installation can cancel a pending request. The current installation can also remove itself, after which the account has no installation and a later sign-in names none.

## Observed on PostgreSQL 16.16 and Node.js 24.18.1

Run on macOS on Apple silicon with Homebrew PostgreSQL 16.16. All eight replacement tests passed in about eight seconds. The full database glob passed 37 tests, including the 29 earlier tests. Before the first commit, the replacement tests caught each of 15 single changes to temporary copies of the schema. These removed the one-active index, the one-winner index, the confirmation lock, the hold on retirement, the reconciliation gate, the reset acknowledgement, the generation check, expiry, idempotent retry, the mutual verification check, the fresh-send confirmation, each of the three transition guards and superseding on a win.

| Scenario                    | Observation                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One record per installation | Two `b_web` tabs on separate connections shared one record, one subscription and one inbox. After replacement both tabs, on their original backend processes, were denied every grant, send, resend, fetch, subscription, live update, receipt, outbox, notice and removal. Both reported `retired 1`.                                                                                                                                                                          |
| Schema rule                 | As operator, enabling a pending installation while another was active and inserting a second active installation each failed with `23505`. A second winning request for the same prior generation failed with `23505`. Reviving a retired installation, enabling a cancelled one, reopening a superseded request, deleting an installation and re-addressing an envelope each failed with `P0001`.                                                                              |
| Sign-in only                | After an email-code sign-in for `a_web`, `a_phone` stayed at `active 1` and sent, fetched, received live updates and recorded receipts. Its grants, subscription, generation and both trust records were unchanged. The pending candidate was denied every operation.                                                                                                                                                                                                           |
| Explicit reset and cancel   | A confirmation with a false or null reset acknowledgement returned `unacknowledged` and changed nothing. A cancellation by the candidate, and one by the current installation, ended the request and cancelled the candidate. A later confirmation returned `cancelled` and the device could not sign in again. Account b could not cancel a's request. A cancellation that committed first beat a confirmation waiting behind it.                                              |
| Racing confirmations        | Two candidates confirmed against `a_phone@1` on separate connections. The second was observed waiting on the first transaction and returned `superseded` after it committed. Exactly one request was `replaced` and the generation became 2. The loser stayed `superseded` and received no access, envelopes or trust after naming the new state, after the winner was replaced at generation 3 and after that installation removed itself. Its device could not sign in again. |
| Stale and substituted       | Another candidate, the current installation and an installation of b presenting the request, as well as naming b's installation or none, returned `substituted`. Naming generation 0 for a generation 1 request returned `stale`. After a move to `a_web@2`, naming `a_web@1` returned `stale` and naming the retired `a_phone@1` returned `substituted`.                                                                                                                       |
| Replayed and expired        | After completion, naming the new state or dropping the acknowledgement returned `replayed`. At tick 25, 15 ticks after its sign-in at 10, a correct confirmation returned `expired`. Its candidate was cancelled and `a_web` stayed `active 2`.                                                                                                                                                                                                                                 |
| Lost reply, client restart  | A confirmation committed and its reply was discarded. The old phone was denied at once. The restarted candidate reported `active 2 unreconciled` and was denied every operation. Two identical retries and a cancellation returned `replaced 2` without a second change. After `outcome` it could fetch. The generation stayed 2.                                                                                                                                               |
| Lost reply, service restart | The same lost reply for b, followed by an immediate PostgreSQL stop and restart. Both b sessions were denied. Two retries returned `replaced 2`, `outcome` opened access and b's generation stayed 2. The trace held one confirmation per account.                                                                                                                                                                                                                              |
| Interrupted replacement     | A fault raised after retiring `a_phone` and before enabling `a_web`, an immediate stop with the confirmation uncommitted and an explicit rollback each left installations, generations, requests, envelopes, trust and subscriptions exactly as before. During the rollback case the old phone's fetch was observed waiting, then returned its queued envelope. The competing request still won afterwards and the first then returned `superseded`.                            |
| Retire before enable        | While a confirmation was open, other sessions saw the previous committed state. Three in-flight calls waited behind it: a fetch from a second `a_phone` tab, a send from `a_phone` and a send from `b_web` to `a_phone`. After commit they returned `denied`, `denied` and `unverified`. The old phone then had no subscription and stayed on its original backend process.                                                                                                     |
| Held queues                 | `b2` from `b_web` to `a_phone` and `a2` from `a_phone` to `b_web` were undelivered when `a_web` replaced the phone. Both became `held` with their original recipients. `b_web` fetched only the earlier `a1`, and `a_web` never received `b2`.                                                                                                                                                                                                                                  |
| Fresh mutual verification   | Before verification, sends in both directions and a resend returned `unverified` and grants were empty. Verification by the retired phone was refused. One-sided verification did not release anything. After both sides verified, `b2` stayed held. A resend without confirmation returned `unconfirmed`. A confirmed fresh send `b2-fresh` was delivered to `a_web` and `b2` became `resent`. `a_web` could not resend the old phone's `a2`.                                  |
| Empty start                 | Every new installation fetched nothing at first and had no grants until both sides verified it. `a_web` also had an empty outbox, notices and live updates, and its receipt for an earlier message was denied. Trust in `a_web` did not carry over to `a_phone2`. b needed both verifications again before `b6` was accepted.                                                                                                                                                   |
| Phone to browser to phone   | `a_phone@1`, then `a_web@2`, then `a_phone2@3`. The retired phone could not sign in again. `b5`, queued for `a_web` during the second request, was held at the next replacement. Every envelope to `a_phone2` was sent after its verification.                                                                                                                                                                                                                                  |
| Browser to phone, reinstall | b moved from `b_web@1` to `b_phone@2`, then reinstalled on the same platform as `b_phone2@3`. Each time a's undelivered envelope was held and the new installation started empty. Sends needed fresh mutual verification each time, and the held `a2` needed a confirmed fresh send.                                                                                                                                                                                            |
| Total loss                  | With a's only phone lost, a new browser confirmed against `a_phone@1` under the same rules, including the acknowledgement. The returning phone session was denied. After `a_web` removed itself, the account had no installation. A recovery request named none at generation 2. Naming `a_web@2` returned `substituted` and generation 1 returned `stale`. The recovery became `a_phone2@3`, started empty and needed verification again.                                      |

## Lifecycle trace

The phone to browser to phone test prints this trace for the two synthetic accounts. Each line shows the logical time, the account whose state the event changed, that account's generation after the event and the event. A retirement records its held envelopes before the confirmation line, in the same transaction. Account b stays at generation 1 throughout.

```text
t=0 A g1 a_phone@1 active, verified with b_web@1
t=0 B g1 b_web@1 active, verified with a_phone@1
t=1 A g1 send a1: a_phone to b_web
t=1 B g1 b_web fetched a1
t=1 B g1 b_web read a1
t=1 B g1 send b1: b_web to a_phone
t=1 A g1 a_phone fetched b1
t=1 A g1 a_phone read b1
t=2 A g1 sign-in r-web: web a_web pending; current a_phone@1 unchanged
t=3 B g1 send b2: b_web to a_phone
t=3 A g1 send a2: a_phone to b_web
t=4 A g1 held a2 b2: undelivered to or from a_phone
t=4 A g2 confirm r-web: retire a_phone@1, enable a_web@2; history and trust reset
t=4 A g2 a_web learned outcome of r-web; access opens
t=5 B g1 b_web verified a_web
t=5 A g2 a_web verified b_web
t=5 B g1 confirmed fresh send b2-fresh to a_web for held b2
t=5 A g2 a_web fetched b2-fresh
t=5 A g2 a_web read b2-fresh
t=5 A g2 send w1: a_web to b_web
t=5 B g1 b_web fetched w1
t=6 A g2 sign-in r-phone2: phone a_phone2 pending; current a_web@2 unchanged
t=6 B g1 send b5: b_web to a_web
t=7 A g2 held b5: undelivered to or from a_web
t=7 A g3 confirm r-phone2: retire a_web@2, enable a_phone2@3; history and trust reset
t=7 A g3 a_phone2 learned outcome of r-phone2; access opens
t=7 B g1 b_web verified a_phone2
t=8 A g3 a_phone2 verified b_web
t=8 B g1 send b6: b_web to a_phone2
t=8 A g3 a_phone2 fetched b6
```

Denied and rejected calls change nothing, so they leave no trace line. The test asserts each one directly. The reinstall and total loss test prints a second trace in the same format.

## Limits

- **Trusted operator and clock.** The operator supplies time, the email-code result and every comparison result. A compromised service could invent an installation, confirm a replacement, record a false verification, hide a pending request or misstate time. Client-side verification of signed identity changes must catch this. That remains untested.
- **Stand-in identity.** Role names stand in for authenticated installation identity and device type. No session token, device attestation, browser storage or iOS Keychain participates. A reinstall that keeps old keys in the Keychain, or a browser that loses only part of its storage, was not exercised. The schema only shows that a new role starts empty.
- **No real keys or verification.** Message IDs stand in for ciphertext and grants list role names. A held envelope is never delivered, and a fresh send uses a new ID. This models but does not prove that no client re-encrypts or forwards old plaintext.
- **Delivered copies.** The service cannot erase copies already delivered to the old installation. A lost or stolen device keeps what it fetched before retirement. The database only denies further access.
- **Live connections.** Subscriptions and live updates are rows and function calls. No push provider, WebSocket or network disconnect was tested. A result already returned to an old session before the commit can survive.
- **Platforms.** Only the database ran. No browser, simulator, desktop Safari or physical iPhone took part. Desktop Safari and a physical iPhone remain unverified.
- **Scope.** Expiry is tested separately in [expiry.md](expiry.md). This fixture does not combine expiry, blocking or retry limits with replacement. Nothing here authorizes M2.

Keep #18 open.
