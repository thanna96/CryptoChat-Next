# Local service

The service behind the functioning local build. It runs on one machine only, against a private PostgreSQL cluster, with a development mail sink and invented test people. It is not a hosted service. Its security properties stay unproven until the [M1 review](../../docs/m1-review.md) says otherwise.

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

| Name                      | Meaning                                                                      |
| ------------------------- | ---------------------------------------------------------------------------- |
| `CRYPTOCHAT_PORT`         | Port on 127.0.0.1. Default 4400.                                             |
| `CRYPTOCHAT_PG_BIN`       | Directory of the PostgreSQL 16 binaries.                                     |
| `CRYPTOCHAT_MAIL`         | `sink` enables `/dev/mail` and `/dev/mail.json`. The live script sets it.    |
| `CRYPTOCHAT_CLOCK`        | `adjustable` enables `POST /dev/clock` with `{ "advance": seconds }`.        |
| `CRYPTOCHAT_CLOCK_OFFSET` | Seconds added to the service clock at start.                                 |
| `CRYPTOCHAT_DB_HOST`      | Socket directory, when starting `src/main.ts` directly. The script sets it.  |
| `CRYPTOCHAT_DB_NAME`      | Database name. Default `cryptochat`.                                         |
| `CRYPTOCHAT_DB_USER`      | Database role. Default `cryptochat`.                                         |
| `CRYPTOCHAT_WEB_ROOT`     | Directory of the web export. Default `apps/client/dist/live`.                |
| `CRYPTOCHAT_RATE_LIMITS`  | Tests only: `relaxed`, or JSON such as `{"code":{"count":50,"seconds":60}}`. |

The `/dev/*` pages answer only loopback clients. The service listens on 127.0.0.1 only. Development CORS allows `http://localhost:8081` and `http://127.0.0.1:8081` for the Expo dev server.

## Data

- `.local/postgres`: the cluster, owner-only. Its Unix socket lives in a new short directory under `/tmp` while it runs, with no TCP listener.
- `.local/postgres.log` and `.local/service.pid`.
- Migrations are in `migrations/NNN_name.sql`. They are applied in order and recorded in `schema_migrations`.

## What the service can and cannot see

It can see:

- Each account's normalized email address. It is stored on the account row only and is never returned by any API or written to the log. Codes and grants are keyed by an HMAC of the address.
- Usernames, contact relationships, block flags, verification flags and generations, and reports (the reported account and the reason only).
- When each side last blocked the other, and when each side last reported the other. A report row never names the reporter.
- Installation kind, generation and enrollment time. Hashes of sessions, grants and sign-in codes.
- Message metadata: sender, recipient, conversation, acceptance, fetch, delivery and read times, deadline, and whether the read indicator showed.
- Public device, one-time, fallback and cross-signing keys and signatures, as the crypto SDK uploads them. It also queues to-device events, whose content is opaque.

It cannot see:

- Message text. `ciphertext` and every `/crypto` body are opaque to the service. It stores them, forwards them and drops message payloads at their deadline.
- Private keys, verification results inside the SDK, or anything held only on a device.

Copies already delivered to a device are outside its control. Retirement deletes or clears only what the service still holds.

## Behavior notes

- One active installation per account is enforced by a partial unique index. A replacement retires the old installation first, inside one transaction under a lock on the account row. It is idempotent on `requestId`.
- `GET /sync` always returns the full contact list. To-device events and envelopes repeat until a later cursor passes them. Without `since` it returns every undelivered envelope and an update for every message the caller sent or fetched.
- Expiry follows `proofs/postgres/expiry.md` with the seven-day read rule. The first read sets the deadline to `readAt + limits.readSeconds`. An earlier read moves it earlier. Every access path clears what is due, and a sweep runs every 30 seconds. Records are deleted at `acceptedAt + unreadSeconds + readSeconds`.
- A block clears every undelivered envelope in the conversation and records the block time. Messages attempted before either side's latest block are refused with `expired`, so an unblock never brings them back. Reports are deleted 30 days after they were made. One report per person and contact counts within that period.
- Account deletion removes every row about the account, including sessions, sign-in codes, its sync log and reports about it. Sign-out drops every payload addressed to the installation. The [privacy controls](../../docs/privacy.md) list what stays.
- Request bodies containing a `\u0000` escape are refused, because PostgreSQL would log the JSON text before it.
- Rate limits are kept in memory per process. Tests raise them through `startService({ rateLimits })` or `CRYPTOCHAT_RATE_LIMITS`.
