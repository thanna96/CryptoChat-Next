# Message expiry after physical recovery

[Issue #54](https://github.com/thanna96/CryptoChat-Next/issues/54) extends the [logical restore experiment](expiry.md) for [#19](https://github.com/thanna96/CryptoChat-Next/issues/19). **Stop if the restore cannot prove it includes the committed read and purge.** A stale copy served an expired envelope. Even removing every payload left a previously offline installation with a deadline 28 hours too late.

## Reproduce

Use the [disposable cluster setup](README.md#reproduce) with PostgreSQL 16. Run the [recovery test](recovery.test.mjs) from the repository root.

```sh
node --test --test-concurrency=1 proofs/postgres/recovery.test.mjs
```

Each recovery uses a fresh copy of the verified physical backup, a separate owner-only Unix socket, no TCP listener and no queries during WAL replay. Only the test operator and fictional device roles participate. The operator checks the replay position and stored rows before exercising the device functions. No demo, hosted service or real client participates.

## One idle message

All times are hours after acceptance on the [synthetic clock](expiry.sql). The recipient's phone fetched the only envelope at hour 1 and read it offline at hour 2. The recipient's browser read it online at hour 30, which set a shared deadline of 198. At hour 31 the sender's installations fetched it, and the sender's browser went offline knowing 198. At hour 50, `pg_basebackup` saved the cluster and the write-ahead log (WAL) needed to start that backup. The test copied two later completed WAL segments into a local archive.

- The first segment advanced the clock to hour 55, before the phone reported its read.
- The second included the phone's report at 60 of its earlier read, the shorter shared deadline of 170 and the purge committed at 175. The sender's phone learned 170 before the purge. The test recorded the flushed WAL position after commit and created the named restore point `after_expiry_purge`. A later clock change to 176 detects replay past the target.

## Observed on PostgreSQL 16.16 and Node.js 24.18.1

| Recovery                                                         | Database state                                                                                                                     | What the test learned                                                                                                                            |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Both segments, required target                                   | Replay reached the named point after the purge. The clock was 175, the deadline was 170 and there was no envelope or pending copy. | At 180 the browser fetched nothing. Sync identified the row as cleared with a read-based deadline of 170, so its local copy was already expired. |
| Second segment removed, same target                              | PostgreSQL failed startup because recovery ended before the required point.                                                        | `pg_verifybackup` still passed on the base backup. It cannot establish coverage of these later commits.                                          |
| Same incomplete archive, no target                               | The clock was 55, the deadline was 198 and four copies remained.                                                                   | After advancing to 180, the isolated browser role could still fetch the original marker. Serving this state would revive an expired message.     |
| Drop payloads with `reopen_after_restore` on that stale database | No envelope or pending copy remained. Sync marked the row as cleared but still returned the later read-based deadline of 198.      | A client taking the earlier of its local and synced deadlines kept 170 if already informed. The offline browser still had 198.                   |

The comparisons use the observed deadlines for a sender that has no local recipient read. Both the complete restore and the cleared stale restore report a cleared row. The flag alone cannot recover a missing read time. They do not test browser persistence or iPhone behavior. This run knew the required point independently of the backup. Finding the last required commit after a real failure, maintaining a complete archive and deciding when to reopen a service remain unproved. Keep #19 open.

## Where the marker survived

After the source purge, the raw synthetic marker appeared in the backup's message table file (`base/5/16446` in this run) and the second archived segment (`000000010000000000000004`). The test reports relative paths and checks the actual table and segment names each time. It removes that segment after the successful recovery to create the incomplete archive. The backup still contained the marker after both incomplete recovery attempts. The test then removes the backup and remaining archive and checks that their paths are gone. Each cluster's teardown checks server status, stops a running server and removes its temporary directory, including after failed startup.

This search covers contiguous marker bytes in ordinary files of the backup and the two copied segments. The purge changed the live rows. Removing files says nothing about recoverable bytes on storage media, filesystem snapshots, replicas or provider backups. No secure erasure or production retention policy follows from this experiment.
