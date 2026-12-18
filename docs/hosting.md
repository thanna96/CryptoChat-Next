# Hosting the live build

How to run the live build as one hosted service with real sign-in mail. Nothing here is deployed. Choosing a provider, paying, creating accounts and credentials, the DNS changes and the deployment itself each need the owner's approval ([decisions](decisions.md)). The hosted build is a test build. Its security has not been independently reviewed, and the [M1 review](m1-review.md) still lists open findings, so the first deployment is for the owner alone and uses invented names and text.

The local build is unchanged: `npm run live` still runs on one machine with the development mail page. Everything below applies only when `CRYPTOCHAT_DEPLOYMENT=hosted`.

## What the owner provides

1. **A host** for one small container and a managed PostgreSQL 16 database with TLS and point-in-time recovery. See [costs](#costs) for the recommendation.
2. **A domain name** for the app, such as `chat.example.invalid`, with DNS the owner controls. The platform issues its TLS certificate.
3. **A mail provider** that accepts SMTP with TLS, plus a sending domain or subdomain and the [DNS records](#dns-for-mail) it asks for.
4. **Credentials**, entered only in the platform's secret settings, never in the repository: the database URL with its password, the database CA certificate if the provider has one, and the SMTP user name and password.
5. **The allowlist**: the address or addresses that may receive a sign-in code. At first that is the owner's own address.
6. **Approval** of the first deployment, and later of any decision to open registration.

## Shape

```
browser ──HTTPS──▶ platform proxy (ends TLS, redirects HTTP) ──HTTP──▶ container :8080
                                                                        │  └─ SMTP with TLS ─▶ mail provider
                                                                        └─ PostgreSQL with verified TLS ─▶ managed database
```

- **One instance.** Run exactly one container. Long polls are woken inside the process, so a second instance would delay delivery by up to 25 seconds per poll. Rate limits live in PostgreSQL and hold across restarts. A short overlap during a deploy is harmless.
- **One origin.** The service serves the hosted web export and the API from the same origin. It answers no cross-origin request, so no CORS setting is needed.
- **The image.** `Dockerfile` builds the hosted export with `npm run export:hosted` and runs `apps/service/src/main.ts` on Node.js 24.18.1 as the unprivileged `node` user. The image holds no configuration or secret.

## Configuration

Hosted mode refuses to start when anything below is missing or wrong, and it names the setting in one line. It also refuses every development setting.

| Name                                                                                                   | Hosted                           | Meaning                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------ | -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CRYPTOCHAT_DEPLOYMENT`                                                                                | `hosted` (the image sets it)     | `local` (default) or `hosted`.                                                                                                                                                                                  |
| `CRYPTOCHAT_PUBLIC_ORIGIN`                                                                             | Required                         | The one origin people use, such as `https://chat.example.invalid`. HTTPS, a domain name, nothing after it. Every other `Host` gets 421, which stops DNS rebinding.                                              |
| `CRYPTOCHAT_PROXY_HOPS`                                                                                | Required                         | Proxies in front that append to `X-Forwarded-For`. `1` for a platform proxy. `0` trusts no forwarded header and counts every client as the proxy's address.                                                     |
| `CRYPTOCHAT_CLIENT_IP_HEADER`                                                                          | Optional                         | A header in which the proxy puts the client address, used instead of `X-Forwarded-For`. Trusted only with hops above 0. See [client addresses](#client-addresses).                                              |
| `CRYPTOCHAT_LISTEN_HOST`                                                                               | `0.0.0.0` (the image sets it)    | The address to listen on. Local mode allows loopback only.                                                                                                                                                      |
| `CRYPTOCHAT_PORT`                                                                                      | `8080` (the image sets it)       | Set it to the platform's port if it differs.                                                                                                                                                                    |
| `CRYPTOCHAT_DATABASE_URL` or `CRYPTOCHAT_DATABASE_URL_FILE`                                            | Required (secret)                | `postgres://user:password@host:port/database`. Always TLS with a verified certificate. `sslmode` and other TLS parameters in the URL are ignored, so a provider's `sslmode=require` cannot weaken verification. |
| `CRYPTOCHAT_DATABASE_CA` or `CRYPTOCHAT_DATABASE_CA_FILE`                                              | When the provider has its own CA | The provider's CA certificate as PEM text, or a path to it. Without it the system trust store is used.                                                                                                          |
| `CRYPTOCHAT_MAIL`                                                                                      | `smtp` or unset                  | Hosted mode sends by SMTP only. `sink` is refused.                                                                                                                                                              |
| `CRYPTOCHAT_SMTP_HOST`                                                                                 | Required                         | The provider's SMTP host name.                                                                                                                                                                                  |
| `CRYPTOCHAT_SMTP_PORT`                                                                                 | Default `465`                    | `465` for implicit TLS, `587` for STARTTLS.                                                                                                                                                                     |
| `CRYPTOCHAT_SMTP_TLS`                                                                                  | Default from the port            | `implicit` or `starttls`. Both require TLS 1.2 or later with a verified certificate. A server that does not offer STARTTLS is sent nothing, not even the password.                                              |
| `CRYPTOCHAT_SMTP_USER`, `CRYPTOCHAT_SMTP_PASSWORD`                                                     | Both or neither (secret)         | SMTP credentials. `CRYPTOCHAT_SMTP_PASSWORD_FILE` reads the password from a file.                                                                                                                               |
| `CRYPTOCHAT_SMTP_CA` or `CRYPTOCHAT_SMTP_CA_FILE`                                                      | Rarely                           | A private CA for a relay. Public providers need none.                                                                                                                                                           |
| `CRYPTOCHAT_MAIL_FROM`                                                                                 | Required                         | The sender, such as `CryptoChat <sign-in@mail.example.invalid>`, on a domain the provider has verified.                                                                                                         |
| `CRYPTOCHAT_REGISTRATION`                                                                              | Default `allowlist`              | `allowlist` or `open`. Opening registration needs the owner's decision.                                                                                                                                         |
| `CRYPTOCHAT_SIGN_IN_ALLOWLIST`                                                                         | Empty: nobody can sign in        | Comma-separated addresses that may receive a code. Matching ignores case and surrounding spaces. Empty logs `Sign-in is closed` at start.                                                                       |
| `CRYPTOCHAT_WEB_ROOT`                                                                                  | `/app/web` (the image sets it)   | Directory of the hosted export.                                                                                                                                                                                 |
| `CRYPTOCHAT_DB_HOST`, `CRYPTOCHAT_DB_NAME`, `CRYPTOCHAT_DB_USER`                                       | Not with a URL                   | A PostgreSQL socket directory, as the local build uses. A hosted service normally uses the URL.                                                                                                                 |
| `CRYPTOCHAT_CLOCK`, `CRYPTOCHAT_CLOCK_OFFSET`, `CRYPTOCHAT_RATE_LIMITS`, `CRYPTOCHAT_EXIT_WITH_PARENT` | Refused                          | Development settings. `CRYPTOCHAT_MAIL=sink`, `/dev/mail`, `/dev/mail.json`, `/dev/clock` and the Expo development CORS origins do not exist in hosted mode.                                                    |

Local mode refuses `CRYPTOCHAT_PUBLIC_ORIGIN`, the proxy settings and every SMTP setting, so a half-hosted local service cannot start. The [service notes](../apps/service/README.md#configuration) list the local names.

## Scheme, TLS and headers

TLS ends at the platform proxy. The service listens for plain HTTP inside the platform network and never builds a URL from request data: the configured origin is its only scheme. Every platform considered redirects HTTP to HTTPS itself (Fly.io needs `force_https = true`). If a proxy still forwards a request it reports as `X-Forwarded-Proto: http`, the service redirects it to the HTTPS origin. A missing header is served, so a platform that omits it cannot cause a redirect loop.

Every answer carries `Strict-Transport-Security: max-age=31536000` (subdomains are left to the owner), `Referrer-Policy: no-referrer` and `X-Content-Type-Options: nosniff`. The page policy is the same as locally: scripts from the origin only, plus WebAssembly for the crypto SDK, and no framing.

`GET /api/health` answers `{"ok":true,"apiVersion":1}` after a database query, or 503. It accepts any `Host` and plain HTTP so the platform's health check works, and it reveals nothing else.

## Client addresses

Rate limits per client use the address the proxy reports, never one the client wrote. With `CRYPTOCHAT_PROXY_HOPS=N`, the client is the entry N places from the end of `X-Forwarded-For`, which the nearest proxies added. With `CRYPTOCHAT_CLIENT_IP_HEADER`, it is that header's last value. A malformed or short header falls back to the proxy's address. IPv6 clients count by their /64.

| Platform                  | Setting                                                                   | Source                                                                                                                                                                                |
| ------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DigitalOcean App Platform | `CRYPTOCHAT_PROXY_HOPS=1`, `CRYPTOCHAT_CLIENT_IP_HEADER=do-connecting-ip` | [DigitalOcean support](https://docs.digitalocean.com/support/where-can-i-find-the-client-ip-address-of-a-request-connecting-to-my-app/): `X-Forwarded-For` holds the ingress address. |
| Fly.io                    | `CRYPTOCHAT_PROXY_HOPS=1`, `CRYPTOCHAT_CLIENT_IP_HEADER=fly-client-ip`    | [Fly.io request headers](https://docs.fly.io/networking/request-headers/)                                                                                                             |
| Render                    | Not documented. Check before relying on per-client limits.                | Render's own articles describe Cloudflare in front of its load balancer and suggest `cf-connecting-ip`.                                                                               |

Check this on the first deployment, because a wrong setting either merges every client into one address or lets a client choose its own. The per-address code limits (5 per 10 minutes, 20 per day) do not depend on it.

## Database

- **TLS.** The service always verifies the server certificate and its host name. A provider that offers only unencrypted private networking, or TLS that cannot be verified, is refused. Render's internal connections are an example, so use its external URL or another provider.
- **Connect directly.** Each session sets `statement_timeout`, `idle_in_transaction_session_timeout` and `log_parameter_max_length_on_error=0` at startup. Some poolers reject startup parameters, so connect to the database itself. The service opens at most 13 connections: 10 for requests and 3 for rate limits.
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

Delivery happens after the answer, two at a time, with at most 100 waiting. A slow or failing server changes neither the answer nor its timing, and the caller never learns whether the address is listed or exists. A failure logs an error code only, such as `Sign-in mail failed: EENVELOPE 550`, because SMTP replies can quote the recipient. Keep the provider's open and click tracking off. Each provider in the cost table has it off by default.

An address is one mailbox spelled one way, in plain ASCII. The local part is letters, digits and the usual punctuation in parts joined by single dots. The domain is labels of letters, digits and hyphens, and its last label starts with a letter. A quoted part, a comment, a list, an address literal, a number-like host and any character outside ASCII are refused, because the mail library would deliver each to a mailbox other than the one the service counted. A domain outside ASCII is entered in its `xn--` form. The limits on codes count each spelling. Spellings a mail provider treats as one mailbox, such as a `+tag`, are separate accounts with separate limits, and the limit on each client address still applies to them.

### DNS for mail

Use a sending subdomain such as `mail.example.invalid` so the app's own domain stays separate. The provider gives the exact values. The shape is:

| Record       | Name                                           | Value (example)                                                     | Purpose                                                                                    |
| ------------ | ---------------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| TXT          | `mail.example.invalid`                         | `v=spf1 include:<provider SPF domain> -all`                         | SPF: which servers may send for the domain.                                                |
| CNAME or TXT | `<selector>._domainkey.mail.example.invalid`   | The provider's DKIM key or CNAME targets                            | DKIM: signs each message.                                                                  |
| MX and TXT   | The provider's bounce or `MAIL FROM` subdomain | The provider's feedback host and SPF include                        | A custom return path, so SPF aligns with the From domain under DMARC.                      |
| TXT          | `_dmarc.mail.example.invalid`                  | `v=DMARC1; p=quarantine; adkim=s; aspf=s; rua=mailto:<owner inbox>` | DMARC: tells receivers to quarantine mail that fails alignment, and where to send reports. |

Start DMARC at `p=quarantine` once SPF and DKIM pass, then move to `p=reject`. Send a test code to the owner's address and check that the headers show `spf=pass`, `dkim=pass` and `dmarc=pass`.

## Sign-in allowlist

Hosted mode starts closed. Only addresses in `CRYPTOCHAT_SIGN_IN_ALLOWLIST` receive a code. Any other address gets the same 202 answer with the same headers, goes through the same rate limits and database writes with a code nobody holds, and is sent nothing. The answer is the same in content, and mail is sent after the answer, so a mail server's delay cannot show who is listed. The screen says a code is on its way if the address may sign in. A code stops working if its address is removed from the list before it is used. Removing an address does not end an existing session: delete that account to do so.

Opening registration means `CRYPTOCHAT_REGISTRATION=open` and an empty allowlist. It is a separate owner decision, after the M1 findings are answered.

## Deploy and roll back

**Build.** From a clean checkout of a merged commit, run `docker build -t cryptochat-hosted:<commit> .` or let the platform build the `Dockerfile`. Record the commit and the image digest.

**Deploy.**

1. Confirm the database has a recent backup or point-in-time recovery window.
2. Set or change configuration in the platform's settings. Secrets go only there.
3. Deploy the image. The platform sends SIGTERM to the old container. The service stops taking connections, gives replies in flight a second, cuts open long polls (clients reconnect), sends queued mail for up to 5 seconds and closes the database.
4. The new container applies any new migrations, then listens. The platform's health check on `/api/health` turns green.
5. Open the origin, request a code for the owner's address, sign in and send a message between two invented accounts.

**Roll back.** Redeploy the previous image or use the platform's rollback. This works when no migration was added since that image. If one was, the older image refuses to start because the database has a migration it does not know. That is deliberate: older code must not run against a newer schema. Roll forward with a fix instead. Never roll back the database to undo a deploy (see below).

**Stop conditions.** Stop and keep the service down if the service refuses its configuration, a migration fails, the health check stays red, mail fails authentication, or a restored database cannot be shown to include the latest commits.

## Backups and the deletion rules

Every decision the service makes is a committed row: expiry deadlines, cleared messages, retired installations, blocks, deleted accounts. An unclean stop keeps them ([recovery tests](../apps/service/README.md#recovery-and-teardown)). A restored backup is different. It holds the state at an earlier moment, and the [physical recovery experiment](../proofs/postgres/recovery.md) showed what that does:

- A message whose deadline had passed comes back with its ciphertext until a sweep clears it. Expiry runs on every read path and every 30 seconds, so a message whose stored deadline has passed is cleared before anyone fetches it.
- A message whose deadline a later read moved earlier comes back with the older, later deadline. A payload cleared by a block, a sign-out or a replacement comes back. So does a deleted account with its address, a retired installation and a lifted hold.

Therefore:

1. **Restore only to the latest point.** Use point-in-time recovery to the moment just before the failure, never an older daily backup, and only when the provider shows the restore reached that point.
2. **Never restore to undo a deploy or a mistake.** Fix forward.
3. **If only an older copy exists, do not reopen.** Treat it as data loss. Before any traffic, clear every payload with `update messages set ciphertext = null, cleared = true where not cleared` so nothing deleted can be fetched again. Then tell the owner which accounts, deletions and blocks may have reverted. People must sign in again and verify their contacts again.
4. **Backups keep deleted data for their retention period.** Managed backups and their write-ahead log keep ciphertext, metadata, addresses of deleted accounts and username hashes for as long as the provider retains them (7 days on the recommended plan). The service cannot shorten that, and the [privacy controls](privacy.md) say so.

## Logs

The service logs one line at start, failures as an error's kind and code only (never a message, which can quote input), lost database connections and mail failures as codes. It never logs an address, a code, a username, message content or ciphertext. `apps/service/test/hosted-process.test.ts` runs `main.ts` in hosted mode through a full journey with hostile input and scans everything it printed. Keep the platform's request logging off, or limited to status and timing: a request path can contain a username lookup.

## Costs

Prices were read from the providers' public pages on 16 December 2026, for one small always-on container and the smallest managed PostgreSQL 16 plan with point-in-time recovery. Taxes and egress beyond the allowance are extra.

| Option                                              | Container                                                                                      | Managed PostgreSQL                                                                               | Backups                                                                                                                                             | Database TLS                                                                                                                                  | Monthly          |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| **DigitalOcean** App Platform and Managed Databases | 1 vCPU, 512 MiB $5 or 1 GiB $10 ([pricing](https://www.digitalocean.com/pricing/app-platform)) | 1 vCPU, 1 GiB, 10 GiB $15.15 ([pricing](https://www.digitalocean.com/pricing/managed-databases)) | Daily plus write-ahead log, point-in-time within 7 days ([features](https://docs.digitalocean.com/products/databases/postgresql/details/features/)) | Downloadable CA for full verification ([connect](https://docs.digitalocean.com/products/databases/postgresql/how-to/connect/))                | About $20–25     |
| **Render** web service and Render Postgres          | 0.5 CPU, 512 MB $7 ([pricing](https://render.com/pricing))                                     | 1 GB $19 ([pricing](https://render.com/pricing))                                                 | Point-in-time 3 days on Hobby, 7 days on Pro at $25 a month more ([backups](https://render.com/docs/postgresql-backups))                            | External URL uses TLS. Internal TLS is optional and cannot be verified ([connecting](https://render.com/docs/postgresql-creating-connecting)) | About $26 or $51 |
| **Fly.io** Machines and Managed Postgres            | shared-cpu-1x, 1 GB $6.70 ([pricing](https://docs.fly.io/about/pricing))                       | Basic $38 plus storage ([Managed Postgres](https://fly.io/mpg/))                                 | 10 days with point-in-time restore ([Managed Postgres](https://fly.io/mpg/))                                                                        | Private network. Verifiable TLS is described only on the community forum                                                                      | About $45+       |

| Mail provider                                                   | Price at up to 3,000 codes a month | SMTP                                                                                                               | Tracking by default                                                                                                         | Message retention                                                              |
| --------------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| **Amazon SES** ([pricing](https://aws.amazon.com/ses/pricing/)) | $0.10 per 1,000, so about $0.30    | TLS required: 465 implicit, 587 STARTTLS ([SMTP](https://docs.aws.amazon.com/ses/latest/dg/smtp-credentials.html)) | Off unless a configuration set adds it ([events](https://docs.aws.amazon.com/ses/latest/dg/event-destinations-manage.html)) | No copy kept unless archiving is turned on (not confirmed on a reference page) |
| **Resend** ([pricing](https://resend.com/pricing))              | Free: 3,000 a month, 100 a day     | 465 implicit, 587 STARTTLS ([SMTP](https://resend.com/docs/send-with-smtp))                                        | Off for every domain ([tracking](https://resend.com/docs/dashboard/domains/tracking))                                       | 30 days                                                                        |
| **Postmark** ([pricing](https://postmarkapp.com/pricing))       | $15                                | 587 STARTTLS; 465 not documented ([SMTP](https://postmarkapp.com/developer/user-guide/send-email-with-smtp))       | Off ([links](https://postmarkapp.com/developer/user-guide/tracking-links))                                                  | 45 days of content                                                             |

**Recommended host: DigitalOcean App Platform with a Managed PostgreSQL 16 database, about $20–25 a month.** It is the only option of the three that documents a CA for fully verified database TLS, which this service requires. It includes 7 days of point-in-time recovery at the lowest price, rolls back to any of the last 10 deployments ([deployments](https://docs.digitalocean.com/products/app-platform/how-to/manage-deployments/)) and redirects HTTP to HTTPS. Set `CRYPTOCHAT_CLIENT_IP_HEADER=do-connecting-ip`. Requests pass through Cloudflare, so test that a 25-second long poll is not cut.

**Recommended mail: Amazon SES in the same region as the database, under $1 a month.** It requires TLS, keeps tracking off unless configured and, as far as its documentation shows, keeps no copy of the message, which matters most for mail that carries sign-in codes. It needs an AWS account, SMTP credentials and a request to leave the sandbox. Resend is the simpler runner-up: free at this volume with tracking off, but it keeps messages for 30 days.

## Not yet verified

- The container image was not built or run: no container runtime was available. The runtime stage's file set and `npm ci` command were replayed in a temporary directory and served the hosted export against a TLS database and a fake SMTP server.
- Each platform's proxy headers, long-poll timeouts and health check behaviour need checking on the first deployment.
- No real mail has been sent. SMTP was tested against a fake server with TLS inside the tests.
