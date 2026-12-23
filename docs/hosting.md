# Hosting the live build

How to run the live build as one hosted service with real sign-in mail, for free, for one or two people. On 21 December 2026 the owner asked for a free setup and to go ahead with it ([decisions](decisions.md#free-hosting--21-december-2026-utc)). The [first deployment](#first-deployment) went live on 22 December 2026 UTC, for the owner's address only. On 23 December the owner [opened sign-up to any address](decisions.md#open-sign-up-and-brevo-mail--23-december-2026-utc). The owner creates the accounts and supplies the credentials. The hosted build is a test build. Its security has not been independently reviewed, and the [M1 review](m1-review.md) lists what it does not protect against, so everyone who uses it should stick to invented names and text.

The local build is unchanged: `npm run live` still runs on one machine with the development mail page. Everything below applies only when `CRYPTOCHAT_DEPLOYMENT=hosted`.

## Set it up for free

Three free accounts, no domain and no payment card: [Render](https://render.com) runs the app, [Neon](https://neon.com) holds the database and [Brevo](https://www.brevo.com) sends the sign-in code. Leave payment methods off all three. Render and Neon then stop at a limit instead of charging. If Render asks for a card before it accepts the blueprint, stop there and create a free web service by hand from the same repository with the values in `render.yaml`. [`render.yaml`](../render.yaml) holds every setting that is not secret.

1. **Neon.** Create a project with **PostgreSQL 16** in **AWS US East (N. Virginia)**, next to the app. Open **Connect**, turn **Connection pooling** off and copy the connection string. Its host must not contain `-pooler`.
2. **Brevo.** Create a free account. Under **Senders, domains, IPs**, add a sender with an address you control and confirm it. No domain is needed, but recipients may see the address. Under **SMTP & API**, note the login and generate an SMTP key, not an API key. A key expires on its set date and after 90 days without use. Brevo can block unknown addresses for SMTP keys. If it does, add the outbound ranges that Render lists under **Connect** to **Security → Authorized IPs**. Other Render services share those ranges, so the key still has to stay secret.
3. **Render.** Sign in and open [the blueprint](https://render.com/deploy?repo=https://github.com/thanna96/CryptoChat-Next). Enter the five values it asks for. Type them only there, never in the repository, an issue or a chat:

   | Name                       | Value                                      |
   | -------------------------- | ------------------------------------------ |
   | `CRYPTOCHAT_PUBLIC_ORIGIN` | `https://cryptochat-next.onrender.com`     |
   | `CRYPTOCHAT_DATABASE_URL`  | The Neon connection string                 |
   | `CRYPTOCHAT_SMTP_USER`     | The SMTP login Brevo shows                 |
   | `CRYPTOCHAT_SMTP_PASSWORD` | The Brevo SMTP key                         |
   | `CRYPTOCHAT_MAIL_FROM`     | `CryptoChat <the address Brevo confirmed>` |

4. **Check the address.** If the name was taken, Render adds a suffix. Copy the real address from the top of the service page into `CRYPTOCHAT_PUBLIC_ORIGIN` and save. Until they match, every page answers 421.
5. **Turn Auto Sync off** in the blueprint's settings, so a change to `render.yaml` waits for you.
6. **Try it.** Open the address, request a code, sign in, pick a username and set a passphrase for this browser. Nobody can reset the passphrase. Then work through [what is not yet verified](#not-yet-verified).

**Other people** can sign up with any address. To limit sign-up again, set `CRYPTOCHAT_REGISTRATION=allowlist` and list the addresses in `CRYPTOCHAT_SIGN_IN_ALLOWLIST` ([sign-up](#who-can-sign-up)).

**Codes can land in spam.** Brevo marks a sender on a free mail domain such as gmail.com as not recommended and replaces it with an address at `brevosend.com` that keeps the part before the `@`. A domain gives the mail its own sender. It is the one thing here that costs money, usually about $10–15 a year, and needs the owner's approval. Verify it with [these records](#dns-for-mail) and change `CRYPTOCHAT_MAIL_FROM`.

## What free means here

- **It sleeps.** After 15 minutes without a request Render stops the app. The next visit takes about a minute ([free services](https://render.com/docs/free)). An unlocked tab keeps it awake. The app locks after 15 minutes without use and then stops calling, so the service can sleep.
- **Lock it or close the tab when you are done.** Neon allows 100 compute hours a month for each project, which is about 400 hours awake at its smallest size ([plans](https://neon.com/docs/introduction/plans)). Being awake all month needs about 720, and the database would then stop until the next month.
- **Expired messages can stay stored while the app sleeps.** The sweep that clears them runs only while the app is awake. An expired message is never served, because every read checks its deadline first. Its ciphertext stays in the database until the next visit, so the seven-day limit holds for reading but not for storage.
- **Six hours of recovery.** Neon keeps up to six hours of history, and there is no other backup. After a longer unnoticed failure, treat the data as lost. That also means deleted data leaves the history sooner than on a paid plan.
- **Brevo keeps its own record of each message**, with the address and possibly the code. How long is not yet confirmed. A code is useless after ten minutes or one use, and a backup code after a day or the next sign-in.
- **Anyone can use up the day's mail.** Brevo's free plan sends 300 messages a day. The [limits](../apps/service/README.md#public-entry-points) count each address and each client, not the whole service. One client can ask for at most 60 codes a day, so it takes several networks together to reach the 300. Codes then stop for everyone until the next day.

## Shape

```
browser ──HTTPS──▶ platform proxy (ends TLS, redirects HTTP) ──HTTP──▶ container :8080
                                                                        │  └─ SMTP with TLS ─▶ mail provider
                                                                        └─ PostgreSQL with verified TLS ─▶ Neon database
```

- **One instance.** Run exactly one container. Long polls are woken inside the process, so a second instance would delay delivery by up to 25 seconds per poll. Rate limits live in PostgreSQL and hold across restarts. A short overlap during a deploy is harmless.
- **One origin.** The service serves the hosted web export and the API from the same origin. It answers no cross-origin request, so no CORS setting is needed.
- **The image.** `Dockerfile` builds the hosted export with `npm run export:hosted` and runs `apps/service/src/main.ts` on Node.js 24.18.1 as the unprivileged `node` user. The image holds no configuration or secret.

## Configuration

Hosted mode refuses to start when anything below is missing or wrong, and it names the setting in one line. It also refuses every development setting.

| Name                                                                                                   | Hosted                           | Meaning                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------ | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CRYPTOCHAT_DEPLOYMENT`                                                                                | `hosted` (the image sets it)     | `local` (default) or `hosted`.                                                                                                                                                                                                                                                                                                                          |
| `CRYPTOCHAT_PUBLIC_ORIGIN`                                                                             | Required                         | The one origin people use, such as `https://chat.example.invalid`. HTTPS, a domain name, nothing after it. Every other `Host` gets 421, which stops DNS rebinding.                                                                                                                                                                                      |
| `CRYPTOCHAT_PROXY_HOPS`                                                                                | Required                         | Proxies in front that append to `X-Forwarded-For`. `1` for a platform proxy. `0` trusts no forwarded header and counts every client as the proxy's address.                                                                                                                                                                                             |
| `CRYPTOCHAT_CLIENT_IP_HEADER`                                                                          | Optional                         | A header in which the proxy puts the client address, used instead of `X-Forwarded-For`. Trusted only with hops above 0. See [client addresses](#client-addresses).                                                                                                                                                                                      |
| `CRYPTOCHAT_LISTEN_HOST`                                                                               | `0.0.0.0` (the image sets it)    | The address to listen on. Local mode allows loopback only.                                                                                                                                                                                                                                                                                              |
| `CRYPTOCHAT_PORT`                                                                                      | `8080` (the image sets it)       | Set it to the platform's port if it differs.                                                                                                                                                                                                                                                                                                            |
| `CRYPTOCHAT_DATABASE_URL` or `CRYPTOCHAT_DATABASE_URL_FILE`                                            | Required (secret)                | `postgres://user:password@host:port/database`. Always TLS with a verified certificate. `sslmode` and other TLS parameters in the URL are ignored, so a provider's `sslmode=require` cannot weaken verification. A pooled Neon address is refused. When neither name is set, hosted mode reads `DATABASE_URL_UNPOOLED`, the name `neon env pull` writes. |
| `CRYPTOCHAT_DATABASE_CA` or `CRYPTOCHAT_DATABASE_CA_FILE`                                              | When the provider has its own CA | The provider's CA certificate as PEM text, or a path to it. Without it the system trust store is used.                                                                                                                                                                                                                                                  |
| `CRYPTOCHAT_MAIL`                                                                                      | `smtp` or unset                  | Hosted mode sends by SMTP only. `sink` is refused.                                                                                                                                                                                                                                                                                                      |
| `CRYPTOCHAT_SMTP_HOST`                                                                                 | Required                         | The provider's SMTP host name.                                                                                                                                                                                                                                                                                                                          |
| `CRYPTOCHAT_SMTP_PORT`                                                                                 | Default `465`                    | `465` for implicit TLS, `587` for STARTTLS. Render's free plan blocks both, so the free setup uses Brevo's `2525` with STARTTLS.                                                                                                                                                                                                                        |
| `CRYPTOCHAT_SMTP_TLS`                                                                                  | Default from the port            | `implicit` or `starttls`. The default is `implicit` on 465 only, so set it for 2465. Both require TLS 1.2 or later with a verified certificate. A server that does not offer STARTTLS is sent nothing, not even the password.                                                                                                                           |
| `CRYPTOCHAT_SMTP_USER`, `CRYPTOCHAT_SMTP_PASSWORD`                                                     | Both or neither (secret)         | SMTP credentials. `CRYPTOCHAT_SMTP_PASSWORD_FILE` reads the password from a file.                                                                                                                                                                                                                                                                       |
| `CRYPTOCHAT_SMTP_CA` or `CRYPTOCHAT_SMTP_CA_FILE`                                                      | Rarely                           | A private CA for a relay. Public providers need none.                                                                                                                                                                                                                                                                                                   |
| `CRYPTOCHAT_MAIL_FROM`                                                                                 | Required                         | The sender, such as `CryptoChat <sign-in@mail.example.invalid>`, on a domain the provider has verified.                                                                                                                                                                                                                                                 |
| `CRYPTOCHAT_REGISTRATION`                                                                              | Default `allowlist`              | `allowlist` or `open`. Opening registration needs the owner's decision.                                                                                                                                                                                                                                                                                 |
| `CRYPTOCHAT_SIGN_IN_ALLOWLIST`                                                                         | Empty: nobody can sign in        | Comma-separated addresses that may receive a code. Matching ignores case and surrounding spaces. Empty logs `Sign-in is closed` at start.                                                                                                                                                                                                               |
| `CRYPTOCHAT_WEB_ROOT`                                                                                  | `/app/web` (the image sets it)   | Directory of the hosted export.                                                                                                                                                                                                                                                                                                                         |
| `CRYPTOCHAT_DB_HOST`, `CRYPTOCHAT_DB_NAME`, `CRYPTOCHAT_DB_USER`                                       | Not with a URL                   | A PostgreSQL socket directory, as the local build uses. A hosted service normally uses the URL.                                                                                                                                                                                                                                                         |
| `CRYPTOCHAT_CLOCK`, `CRYPTOCHAT_CLOCK_OFFSET`, `CRYPTOCHAT_RATE_LIMITS`, `CRYPTOCHAT_EXIT_WITH_PARENT` | Refused                          | Development settings. `CRYPTOCHAT_MAIL=sink`, `/dev/mail`, `/dev/mail.json`, `/dev/clock` and the Expo development CORS origins do not exist in hosted mode.                                                                                                                                                                                            |

Local mode refuses `CRYPTOCHAT_PUBLIC_ORIGIN`, the proxy settings and every SMTP setting, so a half-hosted local service cannot start. The [service notes](../apps/service/README.md#configuration) list the local names.

## Scheme, TLS and headers

TLS ends at the platform proxy. The service listens for plain HTTP inside the platform network and never builds a URL from request data: the configured origin is its only scheme. Every platform considered redirects HTTP to HTTPS itself (Fly.io needs `force_https = true`). If a proxy still forwards a request it reports as `X-Forwarded-Proto: http`, the service redirects it to the HTTPS origin. A missing header is served, so a platform that omits it cannot cause a redirect loop.

Every answer carries `Strict-Transport-Security: max-age=31536000` (subdomains are left to the owner), `Referrer-Policy: no-referrer` and `X-Content-Type-Options: nosniff`. The page policy is the same as locally: scripts from the origin only, plus WebAssembly for the crypto SDK, and no framing.

`GET /api/health` answers `{"ok":true,"apiVersion":1}` after a database query, or 503. It accepts any `Host` and plain HTTP so the platform's health check works, and it reveals nothing else.

## Client addresses

Rate limits per client use the address the proxy reports, never one the client wrote. With `CRYPTOCHAT_PROXY_HOPS=N`, the client is the entry N places from the end of `X-Forwarded-For`, which the nearest proxies added. With `CRYPTOCHAT_CLIENT_IP_HEADER`, it is that header's last value. A malformed or short header falls back to the proxy's address. IPv6 clients count by their /64.

| Platform                  | Setting                                                                   | Source                                                                                                                                                                                                                                                                                      |
| ------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DigitalOcean App Platform | `CRYPTOCHAT_PROXY_HOPS=1`, `CRYPTOCHAT_CLIENT_IP_HEADER=do-connecting-ip` | [DigitalOcean support](https://docs.digitalocean.com/support/where-can-i-find-the-client-ip-address-of-a-request-connecting-to-my-app/): `X-Forwarded-For` holds the ingress address.                                                                                                       |
| Fly.io                    | `CRYPTOCHAT_PROXY_HOPS=1`, `CRYPTOCHAT_CLIENT_IP_HEADER=fly-client-ip`    | [Fly.io request headers](https://docs.fly.io/networking/request-headers/)                                                                                                                                                                                                                   |
| Render                    | `CRYPTOCHAT_PROXY_HOPS=1`, `CRYPTOCHAT_CLIENT_IP_HEADER=cf-connecting-ip` | Render does not document it. Community reports say `X-Forwarded-For` keeps entries the client wrote. Cloudflare [sets this header itself](https://developers.cloudflare.com/fundamentals/reference/http-headers/). On the [first deployment](#first-deployment) a forged value was refused. |

Check this on the first deployment, because a wrong setting either merges every client into one address or lets a client choose its own. The per-address code limits (5 per 10 minutes, 20 per day) do not depend on it. They cannot lock the owner of an address out, because the mail that reaches them has a [backup code](../apps/service/README.md#public-entry-points).

## Database

- **TLS.** The service always verifies the server certificate and its host name. A provider that offers only unencrypted private networking, or TLS that cannot be verified, is refused. Neon's certificate comes from a public authority, so it needs no `CRYPTOCHAT_DATABASE_CA` ([secure connections](https://neon.com/docs/connect/connect-securely)).
- **Connect directly.** Each session sets `statement_timeout`, `idle_in_transaction_session_timeout` and `log_parameter_max_length_on_error=0` at startup. Some poolers reject startup parameters, so connect to the database itself. On Neon that is the string without `-pooler`. The service opens at most 13 connections: 10 for requests and 3 for rate limits.
- **Logging on the provider.** Keep `log_statement` at `none` and turn off duration logging, as the local cluster does. Every query is parameterized, and failed statements are logged without parameters.
- **Migrations** run at every start through the checksummed runner in `src/db.ts`, in one transaction under a lock. The role needs to create tables in its database. A service refuses to start against a database with a migration it does not know, or with a changed one.

## Mail

The message carries the code and nothing else that identifies the reader's contacts or activity. It is plain 7-bit text with no link, image or tracking. The subject is fixed, so a lock screen preview never shows the code:

```
Subject: Your CryptoChat sign-in code

Your CryptoChat sign-in code is 123456

It works once, for 10 minutes.
If you did not ask for it, ignore this message.

CryptoChat is a test build.
Its security has not been independently reviewed.
```

**Sign up** sends its own message, with the subject `Finish signing up for CryptoChat`. It carries the code and says what comes next: a username and a passphrase. When an address has used up its codes, or one was guessed out, either message also has a backup code that works once within 24 hours. The person's choice words the mail and nothing else. The service does not look the address up, so the mail says that an existing account is signed in instead, and either code works either way.

Delivery happens after the answer, two at a time, with at most 100 waiting. A slow or failing server changes neither the answer nor its timing, and the caller never learns whether the address is listed or exists. A failure logs an error code only, such as `Sign-in mail failed: EENVELOPE 550`, because SMTP replies can quote the recipient. Keep the provider's open and click tracking off. Brevo recorded an opening of the first code sent through it, so open tracking was on there on 23 December 2026 and still has to be turned off.

An address is one mailbox spelled one way, in plain ASCII. The local part is letters, digits and the usual punctuation in parts joined by single dots. The domain is labels of letters, digits and hyphens, and its last label starts with a letter. A quoted part, a comment, a list, an address literal, a number-like host and any character outside ASCII are refused, because the mail library would deliver each to a mailbox other than the one the service counted. A domain outside ASCII is entered in its `xn--` form. The limits on codes count each spelling. Spellings a mail provider treats as one mailbox, such as a `+tag`, are separate accounts with separate limits, and the limit on each client address still applies to them.

### DNS for mail

The free setup for one person needs none of this. With a domain, use a sending subdomain such as `mail.example.invalid` so the app's own domain stays separate. The provider gives the exact values. The shape is:

| Record       | Name                                           | Value (example)                                                     | Purpose                                                                                    |
| ------------ | ---------------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| TXT          | `mail.example.invalid`                         | `v=spf1 include:<provider SPF domain> -all`                         | SPF: which servers may send for the domain.                                                |
| CNAME or TXT | `<selector>._domainkey.mail.example.invalid`   | The provider's DKIM key or CNAME targets                            | DKIM: signs each message.                                                                  |
| MX and TXT   | The provider's bounce or `MAIL FROM` subdomain | The provider's feedback host and SPF include                        | A custom return path, so SPF aligns with the From domain under DMARC.                      |
| TXT          | `_dmarc.mail.example.invalid`                  | `v=DMARC1; p=quarantine; adkim=s; aspf=s; rua=mailto:<owner inbox>` | DMARC: tells receivers to quarantine mail that fails alignment, and where to send reports. |

Start DMARC at `p=quarantine` once SPF and DKIM pass, then move to `p=reject`. Send a test code to the owner's address and check that the headers show `spf=pass`, `dkim=pass` and `dmarc=pass`.

## Who can sign up

The deployment is open: any address receives a code. `CRYPTOCHAT_REGISTRATION=open` sets this and needs an empty allowlist. The owner chose it on 23 December 2026 and kept it in the [go decision](m1-review.md#decision), against the reviewers' advice.

Without that setting hosted mode starts closed. Only addresses in `CRYPTOCHAT_SIGN_IN_ALLOWLIST` receive a code. Any other address gets the same 202 answer with the same headers, goes through the same rate limits and database writes with a code nobody holds, and is sent nothing. The answer is the same in content, and mail is sent after the answer, so a mail server's delay cannot show who is listed. The screen says a code is on its way if the address may sign in. A code stops working if its address is removed from the list before it is used. Removing an address does not end an existing session: delete that account to do so.

Closing sign-up again stops new codes. Accounts and sessions already open stay.

## Deploy and roll back

**Build.** Render builds the `Dockerfile` from `main`. Nothing deploys on a merge: choose **Manual Deploy** and the commit. Record the commit.

**Deploy.**

1. Confirm in Neon that the history window still covers the last few hours.
2. Set or change configuration in the platform's settings. Secrets go only there.
3. Deploy the image. The platform sends SIGTERM to the old container. The service stops taking connections, gives replies in flight a second, cuts open long polls (clients reconnect), sends queued mail for up to 5 seconds and closes the database.
4. The new container applies any new migrations, then listens. The platform's health check on `/api/health` turns green.
5. Open the origin, request a code for the owner's address, sign in and send a message between two invented accounts.

**Roll back.** Use Render's rollback to an earlier deploy. A free service keeps a build for 7 days ([rollbacks](https://render.com/docs/rollbacks)). This works when no migration was added since that image. If one was, the older image refuses to start because the database has a migration it does not know. That is deliberate: older code must not run against a newer schema. Roll forward with a fix instead. Never roll back the database to undo a deploy (see below).

**Stop conditions.** Stop and keep the service down if the service refuses its configuration, a migration fails, the health check stays red, mail fails authentication, or a restored database cannot be shown to include the latest commits.

## Backups and the deletion rules

Every decision the service makes is a committed row: expiry deadlines, cleared messages, retired installations, blocks, deleted accounts. An unclean stop keeps them ([recovery tests](../apps/service/README.md#recovery-and-teardown)). A restored backup is different. It holds the state at an earlier moment, and the [physical recovery experiment](../proofs/postgres/recovery.md) showed what that does:

- A message whose deadline had passed comes back with its ciphertext until a sweep clears it. Expiry runs on every read path and every 30 seconds, so a message whose stored deadline has passed is cleared before anyone fetches it.
- A message whose deadline a later read moved earlier comes back with the older, later deadline. A payload cleared by a block, a sign-out or a replacement comes back. So does a deleted account with its address, a retired installation and a lifted hold.

Therefore:

1. **Restore only to the latest point.** Use point-in-time recovery to the moment just before the failure, never an older daily backup, and only when the provider shows the restore reached that point.
2. **Never restore to undo a deploy or a mistake.** Fix forward.
3. **If only an older copy exists, do not reopen it as it is.** Treat it as data loss. A browser that was replaced, or reported stolen, may be the active one in that copy. Suspend the service before you restore, so it cannot serve that copy. Then, before you start it again, run `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/service/sql/reopen-older-copy.sql` over the direct connection. It clears every payload, retires every installation and removes unused sign-ins, keys and verifications. Then tell the owner which accounts, deletions and blocks may have reverted. People sign in again, set up a new installation and verify their contacts again.
4. **Backups keep deleted data for their retention period.** Managed backups and their write-ahead log keep ciphertext, metadata, addresses of deleted accounts and username hashes for as long as the provider retains them (up to 6 hours on Neon's free plan). The service cannot shorten that, and the [privacy controls](privacy.md) say so.
5. **A restore leaves another copy.** Neon keeps the state before a restore in a [backup branch](https://neon.com/docs/introduction/branch-restore) named `…_old_…`. Delete that branch once the restore is confirmed. A manual snapshot is one more copy. A [deleted project](https://neon.com/docs/manage/projects) can be recovered for seven days.

## Logs

The service logs one line at start, failures as an error's kind and code only (never a message, which can quote input), lost database connections and mail failures as codes. It never logs an address, a code, a username, message content or ciphertext. `apps/service/test/hosted-process.test.ts` runs `main.ts` in hosted mode through a full journey with hostile input and scans everything it printed. Render shows HTTP request logs only on its Pro plan and above ([logs](https://render.com/docs/logging)). On any other platform keep request logging off, or limited to status and timing: a request path can contain a username lookup.

## Costs

Read from the providers' documentation on 21 December 2026. **The free setup costs $0 a month.**

| Part          | Free allowance                                                                                                                                 | At the limit, with no payment method                 |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Render web    | 750 hours a month, enough for one service all month, plus included bandwidth and build minutes ([free services](https://render.com/docs/free)) | The service or new builds stop until the next month. |
| Neon database | 100 compute hours a month, 1 GB of storage, 5 GB of transfer ([plans](https://neon.com/docs/introduction/plans))                               | The database stops until the next month.             |
| Brevo mail    | 300 messages a day ([free plan](https://www.brevo.com/features/email-api/))                                                                    | Codes stop arriving until the quota resets.          |

**If free stops being enough**, a paid Render service at about $7 a month never sleeps, which also keeps the sweep on time. Neon would then pass its free hours, so it needs its paid plan too. DigitalOcean App Platform with its managed PostgreSQL costs about $20–25 a month and keeps 7 days of recovery. Those prices were read on 16 December 2026, and either change needs the owner's approval.

## Checked on Neon

On 22 December 2026 the hosted service ran on one Mac against a temporary branch of the project's Neon database, with invented people and a fake SMTP server. Neon runs PostgreSQL 16.16 and accepted the session settings. All 11 migrations applied. Two accounts signed in, became contacts and exchanged a message, and the rows were still there after a restart. `show log_statement` answered `none`. The branch was then deleted.

[`neon.ts`](../neon.ts) declares the Neon project's services: Postgres only. `neon config plan` shows what `neon deploy` would change. Both need `.neon` and a signed-in CLI. `neon deploy` also writes the production connection strings to `.env.local`. Git and the image build ignore that file, and neither the service nor `npm run live` loads it.

## First deployment

On 22 December 2026 UTC the owner approved the deployment and `82542d5` went live on Render's free plan in Virginia, with automatic deploys off. The service was created through Render's API with the values in `render.yaml`, so no blueprint is linked and Auto Sync does not apply. Checked from one Mac:

- Render built the image and the service started against the Neon database, which was empty before. `show log_statement` answered `none`.
- The page, its main script and `/api/health` answered 200. Plain HTTP redirected to HTTPS. `/dev/mail`, `/dev/mail.json` and `/dev/clock` answered 404, and a development origin got no CORS header.
- Real sign-in mail went out through Resend on port 2465 and its codes worked, for the owner and for one invented person at a Resend test address.
- The two connected by username, compared emoji and exchanged messages in both directions, shown as read. The invented person's address was then taken off the allowlist.
- A request with its own `cf-connecting-ip` was refused with 403 before it reached the service. One with its own `x-forwarded-for` counted against the same client in `rate_windows` as one without.

On 23 December 2026 UTC `1258af1` went live with open sign-up and Brevo. One sign-in code requested for the owner's address left Render on port 2525, and Brevo's log showed it delivered. Sign-up by a new address was not tested.

Later on 23 December `5a0d5e6` went live with the corrections up to #123. `/api/health` answered and the page served the new build. People who had verified each other before it have to compare emoji again.

These are checks of the deployments, not a security review.

## Not yet verified

- Two networks counting as two clients. Every request so far came from one address, so this would not show a header that merges everyone. Request codes from two networks and check that `rate_windows` gains a second client.
- A 25-second long poll through Render held to its full length, and the client's behaviour while the service wakes.
- A rollback on Render.
