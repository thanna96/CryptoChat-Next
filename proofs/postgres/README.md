# Installation access in a temporary PostgreSQL cluster

[Issue #18](https://github.com/thanna96/CryptoChat-Next/issues/18) asks whether two people can each keep an iPhone and one browser profile in sync. This experiment isolates the database decisions. It uses six fictional login roles, including two prospective replacements, in one already verified conversation. No client, production schema, network service or cryptographic material participates. The [expiry experiment](expiry.md) for [#19](https://github.com/thanna96/CryptoChat-Next/issues/19) uses the same harness.

The companion tables below model the earlier two-installation design and are historical. The [single-installation replacement proof](replacement.md) tests the current rule of one active installation per account. The [outage](outage.md) and [retention](retention.md) proofs extend the recovery check and also need `pg_receivewal` and `pg_waldump`.

The [browser handoff](../client-expiry/postgres.md) checks offline read reports and retries against the same expiry schema with actual IndexedDB stores. It runs separately from the database-only tests.

## Reproduce

From the root, use the pinned Node version and a non-root account with PostgreSQL 16 server and client binaries. Check that `pg_config --bindir` points to a directory containing `initdb`, `pg_ctl`, `postgres`, `psql` and `pg_dump`. The [physical recovery check](recovery.md) also needs `pg_basebackup`, `pg_verifybackup`, `pg_waldump` and `pg_isready`.

```sh
node --test --test-concurrency=1 proofs/postgres/*.test.mjs
```

Each test starts a separate temporary cluster with an owner-only Unix socket and no TCP listener. The test operator can assume any fictional role. The harness passes the socket directory explicitly, disables psql startup files and omits connection settings from the child environment. Teardown stops the cluster and removes the directory. Use only these disposable clusters.

## Expected results

The installation tests use PostgreSQL 16.16 locally. The database operator supplies logical time, previously authenticated installations and the outcome of any identity comparison. Each device accesses fixture data only through the client functions. One locked conversation row orders roster changes and submissions. Each roster change increments the version required by the next submission.

| Scenario                | Observation                                                                                                                                                                                                             |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Approval                | A phone sponsors a browser and a browser sponsors a phone. The wrong actor, a changed target, an expired ticket and a repeated confirmation fail.                                                                       |
| Competing approvals     | Two live sessions wait on the same roster. The second request is observed waiting on the first. After commit it gets no access or queued IDs. Removing the winner cannot revive the losing ticket.                      |
| Interrupted approval    | An uncommitted link cannot read the roster. Rolling back preserves both the original roster version and the competing request.                                                                                          |
| Receipt during removal  | If removal commits first, a waiting receipt fails. The surviving device can still acknowledge the queued message.                                                                                                       |
| Recovery                | A simulated account reset retires both previous installations. Sends stay on hold until the operator supplies a fresh verification outcome. The new device only sees new messages.                                      |
| Catch-up                | The sender's companion and one recipient connect after the first send. One retry produces one copy per active role. A sender-side acknowledgement cannot start delivery. The earliest recipient acknowledgement sticks. |
| Replacement and removal | A fresh request must name the occupied slot's current device. The replaced session keeps its connection but loses access. A stale roster cannot send. Two tabs share one record and lose access together when removed.  |

Each column below is a database session. Each cell counts rows for a distinct message after all four sends. The first send is retried before the two companions connect.

| Sender  | A phone | A web | B phone | B web |
| ------- | ------: | ----: | ------: | ----: |
| A phone |       1 |     1 |       1 |     1 |
| B web   |       1 |     1 |       1 |     1 |
| A web   |       1 |     1 |       1 |     1 |
| B phone |       1 |     1 |       1 |     1 |

## Limits

- A subscription here is a row and an authorized fetch. It does not exercise a push provider, a network disconnect or a live relay. A grant lists eligible role names only. Message IDs stand in for encrypted envelopes. No key, history or actual text crosses a device boundary.
- This exercise requires short read-committed operations. A fetch that starts after revocation sees the new roster. An in-flight result or a copy already received can survive. The test cannot erase data from someone else's device.
- The operator is trusted. A compromised service could invent an installation, grant access or misstate time. Tests for signed device membership, a camera-free comparison, real session binding, recovery after local loss and actual verification after identity changes remain open.
- The replacement starts empty. Protected transfer must validate the recipient and deadlines again on import. The [interoperability experiment](../interop/README.md) is separate. This run covers neither physical clients nor a combined protocol.

Keep #18 open. The result supports further evaluation of database ordering only.
