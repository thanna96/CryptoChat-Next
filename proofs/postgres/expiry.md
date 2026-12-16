# Message expiry in a temporary PostgreSQL cluster

[Issue #19](https://github.com/thanna96/CryptoChat-Next/issues/19) asks whether a service can enforce a seven-day unread limit and a shared 24-hour lifetime after the first read, across offline and linked clients, without keeping content indefinitely. This experiment isolates the service decisions. It uses three fictional people, six login roles and synthetic envelopes. No client app, production schema, encryption, network service or real message takes part.

## Reproduce

Use the [same environment](README.md#reproduce) as the installation tests. The backup test also needs `pg_dump` from the same server bin directory.

```sh
node --test --test-concurrency=1 proofs/postgres/expiry.test.mjs
```

Each test starts its own disposable cluster with a private Unix socket and the server time zone set to UTC. The operator sets a logical service clock in a table. Times below are hours after a fixed synthetic start. The schema is in [expiry.sql](expiry.sql).

## Rules under test

| Event                                    | Service rule                                                                                                                                                                                                          |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Acceptance                               | The ID is a version 7 UUID carrying the original attempt time. Acceptance is allowed from five minutes before that time until 23 hours 55 minutes after it. The deadline becomes acceptance plus 168 hours.           |
| Background delivery                      | An active installation in the conversation fetches its copy while the service time is before the deadline. The first fetch time is kept. Fetching never counts as reading.                                            |
| Read report                              | Only an active installation of the recipient account counts, with surface `thread`, after its own fetch and before the current deadline. The sender's installations, previews, notifications and imports are ignored. |
| Device clock                             | A read up to five minutes ahead of the service clock is clamped to service time. Further ahead is rejected. A recipient can report any time between its fetch and now.                                                |
| Earliest read                            | One locked row per message orders reports. An earlier read replaces a later one and sets the deadline to read time plus 24 hours, even if that is already past. A later read changes nothing.                         |
| Read indicator                           | The indicator is shown only if the reader's account had indicators on continuously from the read until the report. A hidden indicator stays hidden. The service ignores whatever setting an offline device last saw.  |
| Purge (operator)                         | At or after the deadline, delete pending copies and clear the sender, read time, indicator and envelope. At acceptance plus 192 hours, delete the remaining record. Access never depends on this job having run.      |
| Linking (operator)                       | A newly approved installation receives copies of unexpired messages only, with their existing deadlines, unfetched.                                                                                                   |
| Reopening a restored snapshot (operator) | Drop every payload and pending copy from the snapshot, keep only deadline records and purge as usual.                                                                                                                 |

Every client function runs as the session role. Clients cannot read tables or call the purge, link or restore functions. A session outside read committed isolation is refused, as in the installation tests.

A reference reconciliation rule in the test stands in for each client store. A client deletes any held ID the service no longer reports. Deadlines learned from the service can only shorten a local copy. One exception applies: if the installation itself displayed the message before the unread limit, it keeps 24 hours from its own read unless an earlier read elsewhere set a shorter shared deadline. Real suspended clients and platform storage are covered separately.

## Results

PostgreSQL 16.16 built from the verified upstream source, Node 24.18.1, macOS on Apple silicon. All 11 expiry tests and the 7 installation tests passed with `node --test --test-concurrency=1 proofs/postgres/*.test.mjs`. The Linux source job runs the same glob. In disposable copies of the schema, removing any of 15 individual checks made at least one test fail. A sixteenth change, letting a hidden indicator become visible, had no effect because the visibility rule already prevents it. This is a database result only. No browser, simulator or physical iPhone took part.

| Scenario                     | Observation                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Role and visibility gates    | An outsider in another conversation, a pending installation, an unknown ID and a repeatable read session were denied. A read before the installation fetched its copy was refused. Preview, notification, import and both sender installations were ignored. A retired installation lost access. After expiry the outsider was still denied. |
| Clock skew and forged times  | A read 5 minutes 1 second ahead was rejected. One 4 minutes ahead was clamped to service time. Replays and later reads were kept as no-ops.                                                                                                                                                                                                  |
| Boundaries without a purge   | For both the 24-hour and the 168-hour deadline, every copy was available one microsecond before, then unavailable at the deadline and one microsecond after. A report at or after a deadline returned `expired`. Expired payloads stayed in storage until a purge ten hours late.                                                            |
| Day six, hour 23, online     | A read at hour 167 moved every deadline, including the sender's, to hour 191.                                                                                                                                                                                                                                                                |
| Day six, hour 23, offline    | An offline read at hour 166 reported at 167.5 moved the deadline to 190. A read at hour 167 reported at 168.5, before the purge ran, returned `expired`. Reported at hour 170, after the purge, it also returned `expired` and nothing came back. That phone kept its own copy until hour 191.                                               |
| Concurrent and earliest read | With two live sessions, the second report was observed waiting on the first. The earliest time won in both commit orders. A later report of an earlier offline read shortened a deadline, once into the past. A browser restored with stale storage deleted the copy after syncing.                                                          |
| Restarts                     | After an immediate stop, a committed read kept its deadline and an uncommitted read was lost. After both an immediate and a fast restart, deadlines took effect without a purge.                                                                                                                                                             |
| Hidden indicators            | A read on a phone still holding the old setting synchronized expiry without showing the indicator. Turning indicators back on did not reveal earlier reads. Turning them off and on between a read and its report kept that read hidden. Later reads showed normally.                                                                        |
| Linking near expiry          | Linking ten minutes before the unread limit transferred two unexpired copies with deadlines 168 and 169 and nothing already expired. Importing did not count. The first read in the new installation's conversation counted. Linking at hour 168 transferred only the later message.                                                         |
| Retries and replays          | An identical retry from either sender installation was acknowledged without replacing the envelope. Another account, another conversation, a non-version 7 ID and IDs outside the acceptance window failed. Replays after the purge and after the record was deleted failed.                                                                 |
| Backup and restore           | A snapshot from before the read revived the purged message when served directly. Reopening it removed the payload and copies. Clients that knew the hour 84 deadline kept it. A client that missed the read kept its copy until the restored hour 168 deadline.                                                                              |

### Storage stages for an idle thread

The conversation held one message and no other traffic. The test searched every file in the cluster directory for the synthetic envelope bytes after each checkpoint.

| Stage                                   | Service access | Database row                 | Files containing the envelope                   |
| --------------------------------------- | -------------- | ---------------------------- | ----------------------------------------------- |
| Accepted and fetched                    | Yes            | Full                         | Table file and WAL                              |
| Deadline reached, no purge              | No             | Full                         | Table file and WAL                              |
| Purged                                  | No             | ID, conversation, times only | Table file (old row version) and WAL            |
| `VACUUM FULL` and checkpoint            | No             | ID, conversation, times only | WAL only                                        |
| WAL switches and checkpoints            | No             | ID, conversation, times only | A recycled WAL file under a new name, then none |
| Acceptance plus 192 hours, purged again | No             | None                         | None                                            |

In this run the envelope survived in recycled segment `…03` for two switches and was gone after the third. The server log never contained it. The test asserts only that the bytes disappear within six switches. The test does not establish that routine autovacuum clears freed space, nor anything about storage below the file system.

## What the service keeps

| Data                                        | Why                                                               | Removed                                                                                             |
| ------------------------------------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Message ID with attempt time                | Deduplicate retries, reject replays, answer client syncs          | Acceptance plus 192 hours                                                                           |
| Conversation and acceptance time            | Authorize syncs, compute the unread limit and the record lifetime | Acceptance plus 192 hours                                                                           |
| Deadline and whether a read set it          | Shared expiry and the reading device's own window                 | Acceptance plus 192 hours. A read-based deadline reveals the read time.                             |
| Sender account                              | Status for the sender's installations and retry checks            | Purge at the deadline                                                                               |
| Earliest read time and indicator visibility | Compare later reports and show the indicator                      | Purge at the deadline                                                                               |
| Envelope                                    | Delivery                                                          | Purge at the deadline. Bytes persist in files until a rewrite and WAL reuse. Backups until deleted. |
| Copy and first fetch time per installation  | Delivery and proof that a read followed receipt                   | Purge at the deadline, or retirement of the installation                                            |
| Account indicator setting and change time   | Hide indicators without a history of settings                     | With the account                                                                                    |

At hour 192 after acceptance no installation can legitimately hold a copy, because the latest possible local window ends 24 hours after the unread limit. A sync for an unknown ID then means delete. The acceptance window ends before any copy can be purged, because the earliest deadline is 24 hours after acceptance. That keeps replays out even if the records were deleted sooner.

## What remains possible

- **Disconnected installations.** A device keeps its local copies until it reconnects or its own deadline passes by its own clock. It may learn a shorter deadline late. A device that missed a read before a restored snapshot never learns that deadline. In the test it kept its copy for 84 extra hours. Recovering without this gap needs point-in-time recovery to the latest commit.
- **Compromised endpoints.** A participant can keep plaintext, screenshots or local stores indefinitely. A recipient can report any read time between its fetch and the present. This can shorten the lifetime for everyone or delay the start until just before the unread limit, which gives at most 168 + 24 hours from acceptance.
- **Compromised or careless service.** The operator supplies time and trusted installations. A dishonest service can ignore deadlines, keep backups, suppress reports or replay old snapshots. Envelopes are meant to be ciphertext, so stored bytes matter mainly if keys leak later.
- **Inference from expiry.** The sender's installations must know the shared deadline to delete their copies. A read-based deadline is the read time plus 24 hours, so hiding the indicator does not hide when the message was read. Even without the deadline, the disappearance time shows it. Coarsening deadlines would change the agreed lifetime and is a separate product decision.
- **Retry window.** Clients stop automatic retries after 24 hours. The service accepts an ID for 23 hours 55 minutes after its attempt time so that five minutes of clock skew cannot reopen a purged ID. A later send needs confirmation and a new ID.

## Candidates

The [stack evaluation](../../docs/messaging-stacks.md) records the earlier results. The retention policy here combines the agreed lifetimes in the [decisions](../../docs/decisions.md) with three storage conditions that still need the owner's confirmation. The service must end access at each deadline without relying on a job, purge the payload and pending copies at the deadline, and never serve a payload from a snapshot. Proposed limits for stored bytes: rewrite payload tables and let WAL roll over at least daily, and delete payload-bearing backups and WAL archives within 192 hours of creation. A backup taken at hour `s` contains only messages accepted by `s`, so every payload in it has expired by `s + 192`.

| Candidate                                                             | Recommendation                   | Reason                                                                                                                                                                                          |
| --------------------------------------------------------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Synapse with built-in retention, as tested in #5                      | Stop                             | Age counts from sending, the last event in a quiet room stays and there is no read-triggered deadline. Not retested here.                                                                       |
| Matrix stack with another deletion mechanism                          | Stop until a mechanism is tested | Nothing in this run applies to it. Reopen only if a supported mechanism passes these cases, including restore.                                                                                  |
| Self-managed PostgreSQL 16 as the delivery authority, as modeled here | Pass for further evaluation      | All 11 cases pass. Only the database rules are proven. It still needs the storage limits above, a scheduled purge, signed installation membership, real clients and the CoreCrypto integration. |
| Hosted Supabase Postgres                                              | Stop until verified              | Untested: realtime authorization caching, delete event limits, control over vacuum and WAL, backup and point-in-time retention and how a restore is reopened.                                   |
| Serving a restored snapshot directly                                  | Stop                             | It revived a purged message with its old unread deadline.                                                                                                                                       |
| Treating `DELETE` or `UPDATE` as erasure                              | Stop                             | The envelope remained in the table file and WAL after the purge.                                                                                                                                |

## Limits

- The service clock is a trusted single value set by the operator. Clock steps, multiple servers and replication lag are not tested. Local client deadlines depend on device clocks.
- Read reports are claims by an authenticated installation. The service cannot verify that the message was actually displayed in the active conversation.
- The reference client rule is a few lines of test code. Sleeping tabs, a suspended iPhone, cleared browser storage and stale clients on real platforms need separate evidence. No push provider, realtime channel or network interruption is exercised.
- Logical dumps and a restore into another database stand in for backups. Physical base backups, WAL archives, hosted backups and point-in-time recovery are untested.
- Storage checks cover files under the cluster directory on one file system. Deleted files, SSD remapping, swap, OS caches and provider replicas are out of scope.
- Installation approval, removal and history transfer are simplified here and tested in the [installation experiment](README.md). Blocking and account deletion are not covered.

Keep #19 open. The result supports further evaluation of database expiry only.
