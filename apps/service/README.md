# Local service

The service behind the functioning local build. By default it runs on one machine only, against a private PostgreSQL cluster, with a development mail sink and invented test people. A hosted mode (`CRYPTOCHAT_DEPLOYMENT=hosted`) runs a test deployment that anyone with an email address can join: the [hosting guide](../../docs/hosting.md) covers its configuration, mail, deployment, backups and costs. Its security properties stay unproven until the [M1 review](../../docs/m1-review.md) says otherwise.

## Run

From the repository root:

```sh
npm run live          # create or start .local/postgres, migrate, build the live export if missing, serve
npm run live -- --build  # rebuild the live web export first
npm run live:reset    # stop everything and delete .local/
npm run test:service  # API tests against a disposable cluster on an ephemeral port
```

`npm run live` prints the app URL (`http://127.0.0.1:4400/`) and the mail page (`/dev/mail`). Sign-in codes appear on the mail page. Nothing is sent. Ctrl+C stops the service and the cluster.

PostgreSQL 16 server binaries are needed. The script looks in `CRYPTOCHAT_PG_BIN`, then `pg_config --bindir` on `PATH`, then `/opt/homebrew/opt/postgresql@16/bin`. It never uses the default Homebrew cluster or `brew services`.

## Configuration

| Name                          | Meaning                                                                                 |
| ----------------------------- | --------------------------------------------------------------------------------------- |
| `CRYPTOCHAT_PORT`             | Port on 127.0.0.1. Default 4400.                                                        |
| `CRYPTOCHAT_PG_BIN`           | Directory of the PostgreSQL 16 binaries.                                                |
| `CRYPTOCHAT_MAIL`             | `sink` enables `/dev/mail` and `/dev/mail.json`. The live script sets it.               |
| `CRYPTOCHAT_CLOCK`            | `adjustable` enables `POST /dev/clock` with `{ "advance": seconds }`.                   |
| `CRYPTOCHAT_CLOCK_OFFSET`     | Seconds added to the service clock at start.                                            |
| `CRYPTOCHAT_DB_HOST`          | Socket directory, when starting `src/main.ts` directly. The script sets it.             |
| `CRYPTOCHAT_DB_NAME`          | Database name. Default `cryptochat`.                                                    |
| `CRYPTOCHAT_DB_USER`          | Database role. Default `cryptochat`.                                                    |
| `CRYPTOCHAT_WEB_ROOT`         | Directory of the web export. Default `apps/client/dist/live`.                           |
| `CRYPTOCHAT_RATE_LIMITS`      | Tests only: `relaxed`, or JSON such as `{"code":{"count":50,"seconds":60}}`.            |
| `CRYPTOCHAT_LOCAL_DIR`        | Data directory of `npm run live`. Default `.local` in the checkout.                     |
| `CRYPTOCHAT_EXIT_WITH_PARENT` | `1` stops the service when its stdin closes. The live script sets it.                   |
| `CRYPTOCHAT_DEPLOYMENT`       | `local` (default). `hosted` is described in the [hosting guide](../../docs/hosting.md). |

The `/dev/*` pages answer only loopback clients. The local service listens on 127.0.0.1 only and refuses the hosted settings, such as a public origin or SMTP. Development CORS allows `http://localhost:8081` and `http://127.0.0.1:8081` for the Expo dev server, on `/api` only.

## Data

- `.local/postgres`: the cluster, owner-only. Its Unix socket lives in a new short directory under `/tmp` while it runs, with no TCP listener.
- `.local/postgres.log` and `.local/service.pid`.
- Migrations are in `migrations/NNN_name.sql`. They are applied in order and recorded in `schema_migrations` with a checksum.

## Migrations

`migrate` in `src/db.ts` runs at every start, from the service and from `npm run live`. It applies every unrecorded file in name order inside one transaction under an advisory lock. A second service starting at once waits, then finds nothing to do. If the process or the database stops part way, nothing is applied or recorded and the next start begins again. The service refuses to start when an applied file changed or is missing from the checkout, when a `.sql` file is misnamed and when two files share a number.

Rules for authors:

- Add a new file with the next free number. Never edit, rename or delete a merged migration.
- A file may arrive after a higher number was applied, when branches merge in a different order. It then runs after that file on existing databases and before it on new ones. Depend only on migrations with lower numbers, and keep each file correct in both orders.
- Keep each file runnable in a transaction: no `begin`, `commit` or `create index concurrently`.
- Keep a migration additive while older data exists. The upgrade test loads data in the 004 schema and checks it through the current API.

## Ownership, isolation and limits

The person running `npm run live` owns the environment: its data directory, its cluster and its service. Nothing is shared between checkouts. Each environment has its own cluster files, a new owner-only socket directory per start, no TCP listener, its own HMAC key and its own mail page. A session, grant or code from one environment is refused by another. Tests prove this. Two environments cannot share a port, so give the second one another `CRYPTOCHAT_PORT`. Every process runs as the same operating system user, so isolation rests on separate paths rather than on permissions.

| Resource            | Limit                                                                                            |
| ------------------- | ------------------------------------------------------------------------------------------------ |
| Request body        | 256 KiB. A larger declared length is refused before reading and the connection is closed.        |
| Request bodies      | `application/json` only, so another site cannot post plain text without a preflight.             |
| Host header         | `127.0.0.1:<port>` or `localhost:<port>`. Other names get 421, which stops DNS rebinding.        |
| Page policy         | The app: scripts from this origin only, plus WebAssembly; inline styles. Other pages: no script. |
| Slow clients        | Headers within 10 s, the whole request within 30 s. Long polls are responses and unaffected.     |
| Connections         | 256 open sockets per service.                                                                    |
| Long polls          | 2 waiting per installation. A third answers the oldest at once with an ordinary sync.            |
| Database pool       | 10 connections per service of the cluster's 40. A request waiting over 10 s fails.               |
| Statements          | 30 s per statement and 60 s idle in a transaction, set in the cluster.                           |
| Mail page           | The newest 100 messages, in memory.                                                              |
| Rate-limit counters | Local: at most 50,000 in memory, expired ones first, then the oldest. Hosted: `rate_windows`.    |
| To-device queue     | 100 waiting events per sender and 500 in all per installation. A send past either gets 429.      |
| To-device IDs       | A repeated transaction ID is ignored for 7 days, then forgotten (`010_to_device_limits`).        |

The local build has no running cost: it uses the machine it runs on and sends nothing. The [hosting guide](../../docs/hosting.md#costs) describes a hosted service with real mail on free plans.

## Recovery and teardown

Every decision is a committed row, so an unclean stop of PostgreSQL keeps it. The recovery test stops the cluster without a checkpoint and checks that retired installations stay retired, cleared and expired messages stay gone without payloads, deleted accounts stay deleted, and blocks, holds and verification flags hold.

A crash can leave `postmaster.pid` and a socket directory behind. The next start stops a cluster still running from this data directory, removes a `postmaster.pid` whose process is gone or is not PostgreSQL without signalling it, and deletes the old socket directory. It refuses to touch a running PostgreSQL that uses another directory. `npm run live` records its own process and the service's, signals them only if their command lines still match, and refuses a second copy for the same directory. The service exits when the script is killed. A killed script leaves the cluster running until the next `npm run live` or `npm run live:reset`. Ctrl+C leaves only `postgres/` and `postgres.log`. `npm run live:reset` stops the script, service and cluster and deletes the directory.

## Public entry points

Sign-in, username checks and contact requests are open to anyone who can reach the port. These limits apply. Tests override them with `startService({ rateLimits })` or `CRYPTOCHAT_RATE_LIMITS`.

| Rule            | Default        | Key and store               | Purpose                                                                |
| --------------- | -------------- | --------------------------- | ---------------------------------------------------------------------- |
| `code`          | 5 per 10 min   | Address, in the database    | Mail to one address                                                    |
| `codeDay`       | 20 per day     | Address, in the database    | Mail and code guessing: at most 100 guesses a day between two sign-ins |
| `codeClient`    | 30 per 10 min  | Client address, in memory   | Codes for many addresses from one client                               |
| `codeClientDay` | 60 per day     | Client address, in memory   | One client using up the mail everyone shares                           |
| `verifyClient`  | 100 per 10 min | Client address, in memory   | Guessing across addresses                                              |
| `lookup`        | 30 per 10 min  | Account, in memory          | Username scraping by lookup, request or taken name                     |
| `request`       | 30 per hour    | Account, in memory          | Request spam                                                           |
| `requestPair`   | 3 per day      | Pair of accounts, in memory | Request and withdraw cycles to one person                              |
| `claimPair`     | 10 per day     | Pair of accounts, in memory | Draining a contact's one-time keys                                     |
| `toDevice`      | 300 per hour   | Account, in memory          | Flooding contacts with to-device events                                |

A to-device send that would pass the queue limits is refused whole with 429 and nothing of it is kept, so the sender's crypto client sends it again under the same transaction ID once the recipient has synced. The recipient loses nothing that was queued, and events from other senders still arrive until the installation's total is reached. Events to a person who blocked the sender are dropped before the count, so the limits never show a block.

A session with a contact needs one key claim per new installation of that contact, so `claimPair` only stops a contact from using up another's one-time keys. It answers 429 the same way whether or not the claimer is blocked.

In hosted mode every rule marked "in memory" is kept in PostgreSQL instead (`rate_windows`, migration 012), under a keyed hash of the rule and what it counts, so no client address or account ID is stored. A hosted service restarts on every deploy and on a crash, and an attacker who could force a restart must not gain a fresh allowance, so the hosted counters survive both. They use their own three connections, because some limits are checked inside a write that already holds a request connection. The periodic sweep deletes ended windows. The local build keeps them in memory: only the person running it can restart it, and the existing tests inspect those counters.

Each code allows five guesses and a new code ends the previous one. Code counts and attempts are kept with the codes, which are deleted a day after issue, so those limits survive a restart in both modes.

Anyone who knows an address can ask for its codes and guess them. That must not keep its owner out, so there is a backup code. The mail that uses up either address limit has one, and so does every mail in the day after a code was guessed out. It has 20 random digits, works once within 24 hours and is stored only as a keyed hash. No request or wrong guess ends it, so there is always a valid one while an address has no codes left. Signing in deletes every code of the address and starts its counts again. Guesses are therefore limited for each client and each six-digit code, not for each address. An address that may not sign in gets a stored code nobody holds.

The local memory counters reset when the service restarts. On the local build every client is 127.0.0.1, so the client rules are shared by everyone on the machine. In hosted mode the client is the address the proxy reports ([client addresses](../../docs/hosting.md#client-addresses)).

A declined request stops the same person asking again for 30 days. Withdrawing a request that the other person blocked leaves the request and the block in place. Declining a request one has blocked turns the block into a hold without end. Both are rows in `request_holds`, refused with the same `forbidden` answer, and deleted with either account. The person who declined or blocked can still send a request, which lifts the hold. A crossing request does not accept one the other person blocked.

Deleting an account holds its username for `usernameHoldSeconds` (30 days, in `src/context.ts`) for everyone, the same address included. `username_holds` keeps only a keyed hash of the name and the end of the hold. Registering a held name answers exactly as a taken one and counts against `lookup`. Lookups and contact requests answer as for a name nobody has. Reads ignore an ended hold and the periodic sweep removes it. Sign-out and replacement create no hold.

Code requests answer the same for every address and never look up the account. In hosted mode, sign-in is limited to `CRYPTOCHAT_SIGN_IN_ALLOWLIST` by default. An unlisted address gets the same answer after the same work, with a code nobody holds, and is sent nothing. A wrong code, a used code and an address without a code give the same answer. Lookups need a session and return the username only. A contact request carries only a username and ignores other fields. A taken username is no more informative than a lookup and counts as one.

## What the service can and cannot see

It can see:

- Each account's normalized email address. It is stored on the account row only and is never returned by any API or written to the log. Codes and grants are keyed by an HMAC of the address.
- Usernames, contact relationships, block flags, verification flags and generations, and reports (the reported account and the reason only).
- When each side last blocked the other, and when each side last reported the other. A report row never names the reporter.
- Installation kind, generation and enrollment time. Hashes of sessions, grants, sign-in codes and backup codes.
- The highest storage counters each installation reported and the run IDs of its last 32 page loads. A counter is a number of changes, not content.
- Message metadata: sender, recipient, conversation, acceptance, fetch, delivery and read times, deadline, whether the read indicator showed, and whether the message was dropped by a replacement or sign-out.
- Public device, one-time, fallback and cross-signing keys and signatures, as the crypto SDK uploads them. It also queues to-device events, whose content is opaque.

It cannot see:

- Message text. `ciphertext` and every `/crypto` body are opaque to the service. It stores them, forwards them and drops message payloads at their deadline.
- Private keys, verification results inside the SDK, or anything held only on a device.

Copies already delivered to a device are outside its control. Retirement deletes or clears only what the service still holds.

## Behavior notes

- One active installation per account is enforced by a partial unique index. A replacement retires the old installation first, inside one transaction under a lock on the account row. It is idempotent on `requestId`. A grant enrolls one installation. Its own retry still works, and every other unused grant for the account ends with an enrollment, a sign-out or a rollback retirement.
- Every write checks under the writer lock that its installation is still the active one (`writeAs`). A call that was already on its way when the installation was replaced, signed out or deleted is refused and changes nothing.
- A replacement or sign-out drops every message still undelivered to the retired installation and reports it to its sender as `dropped`, with the deadline it already had, in the same sync that resets verification (`020_dropped_messages`). A message a block already stopped is reported the same way, so the report never shows the block. Delivered messages keep their status, so a read hidden by the reader stays hidden. Account deletion reports nothing: the conversation goes.
- `GET /sync` always returns the full contact list. To-device events and envelopes repeat until a later cursor passes them. Without `since` it returns every undelivered envelope and an update for every message the caller fetched, or sent since this installation was set up.
- Expiry follows `proofs/postgres/expiry.md` with the seven-day read rule. It uses the host's clock and does not carry over the proof's guard against a clock that steps back. The first read sets the deadline to `readAt + limits.readSeconds`. An earlier read moves it earlier. Every access path clears what is due, and a sweep runs every 30 seconds. Records are deleted at `acceptedAt + unreadSeconds + readSeconds`, together with the sync log rows that name them. The record keeps its message ID from being used again, so PostgreSQL's clock has to agree before a record goes, and before an ID counts as new. In hosted mode it runs on another machine, so a wrong clock on one of the two frees no ID. On the local build both read the same clock. PostgreSQL leaves deleted rows in its table files, so a sweep after a purge rewrites `messages`, `changes` and `accounts`, at most once every ten minutes. It waits one second for its locks and then leaves it to the next sweep. While an older database session can still see the deleted rows, PostgreSQL keeps them, so it repeats the rewrite. The write-ahead log and any backup keep the old bytes for their own period.
- A new message ID is accepted from five minutes before its attempt time until 24 hours 5 minutes after it, option (b) in `proofs/postgres/expiry.md`. A repeat of an ID the service holds, with the same bytes, returns the original acceptance at any time before the record is cleared. Every acceptance is also reported to the sender's own sync, so a lost reply is reconciled without a resubmission.
- Rate limits are described under [Public entry points](#public-entry-points).
- A block clears every undelivered envelope in the conversation and records the block time. Messages attempted before either side's latest block are refused with `expired`, so an unblock never brings them back. Reports are deleted 30 days after they were made. One report per person and contact counts within that period.
- Account deletion removes every row about the account, including sessions, sign-in codes, its sync log and reports about it. Sign-out drops every payload addressed to the installation. The [privacy controls](../../docs/privacy.md) list what stays.
- Every authenticated call may carry `x-cryptochat-state: <run>:<crypto>:<app>`. The service keeps the highest counters per installation and the last 32 runs. A run it has not seen that reports a lower counter is a restored browser profile: the installation is retired as in a replacement, its envelopes dropped and its contacts' verification reset, and the call gets 401 `state_rolled_back`. A lower counter from a known run is a late request and is ignored. A missing header is not checked. See [migration 009](migrations/009_state_marks.sql).
- Request bodies containing a `\u0000` escape are refused, because PostgreSQL would log the JSON text before it.
