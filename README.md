# CryptoChat Next

A one-to-one messenger for the web. Text is encrypted in your browser. A message lasts seven days unread and seven days after it is first read.

**[Open CryptoChat → cryptochat-next.onrender.com](https://cryptochat-next.onrender.com/)**

[Use the site](#use-the-site) · [Run the demo](#run-the-demo) · [Run the local build](#run-the-local-build) · [Beta roadmap](https://github.com/thanna96/CryptoChat-Next/issues/27) · [Security](SECURITY.md)

> [!IMPORTANT]
> **This is a test build. Use invented names and text.** Nobody outside the project has assessed its security, and it is not ready for real conversations. The [review](docs/m1-review.md#decision) lists the known limits.

## Use the site

Anyone with an email address can sign up.

1. Choose **Sign up** and enter the code sent to your email. Check the spam folder if it does not arrive.
2. Choose a username and a passphrase for this browser. Nobody can reset the passphrase.
3. Add someone by exact username. They accept your request before either of you can write.
4. Compare the emoji and numbers with them, confirm on both sides and chat.

An account works in one browser at a time. There are no notifications, so a new message shows only while the app is open. The site runs on free plans and sleeps when unused, so the first visit can take about a minute. The [hosting guide](docs/hosting.md#what-free-means-here) explains what else that means.

## Run the demo

The default build is a demo with fictional people, messages and verification codes. It has no accounts, encryption or message delivery, and reloading clears your changes.

Start in the repository root with **Node.js 24.18.1** and **npm 11.16.0**. If you use nvm, run `nvm install` and `nvm use` to select the [pinned version](.nvmrc).

```sh
npm ci --ignore-scripts
npm run dev
```

Open the local URL printed by Expo. You can start exploring immediately without an account, API key or environment file. [Optional CLI settings](apps/client/.env.example) are available for development.

## Run the local build

The local build is the messenger behind the site, running on one machine with a local mail page in place of real email. It needs PostgreSQL 16 server binaries, for example from `brew install postgresql@16`. No database service has to be running.

```sh
npm ci --ignore-scripts
npm run live
```

Open `http://127.0.0.1:4400/` in two separate browser profiles, such as two browsers or a normal and a private window. Tabs in one profile share one installation, so a second tab only says the app is open elsewhere. Sign-in codes appear on the local mail page at `http://127.0.0.1:4400/dev/mail`. Nothing is emailed.

1. Enter an invented address, read the code from the mail page, choose a username and set a passphrase for this browser.
2. Add the other person by exact username. Accept the request in the other profile.
3. Start verification, compare the emoji and numbers, and confirm on both sides.
4. Chat. Text is encrypted in the browser before it leaves. A message lasts seven days unread and seven days after it is first read.

Signing in from a third profile offers to replace the installation. Replacing retires the old profile, keeps no history and makes contacts verify again. `npm run live:reset` deletes the local data in `.local/`. The [service notes](apps/service/README.md) list the configuration and what the service can see.

**Limits.** Web only. An iPhone build needs a native SDK binding and signing. The [single-candidate proof](proofs/candidate/README.md) found that a restored older browser profile can replay a message and reuse a message key, and that received message keys could not be deleted. The [follow-up](proofs/candidate/README.md#follow-up-in-the-live-build--16-december-2026-utc) carries text over Olm, which deletes each key once used, and retires a restored profile when it next reaches the service. Undelivered ciphertext stays readable to the recipient's store, so expiry still depends on the service deleting it on time. A crash between decrypting and storing loses that message. A restored copy run outside the client, or restored after changes it never reported, is not caught. Messages and keys in the browser profile are [encrypted under a passphrase](docs/privacy.md#stored-data), which protects a copied or stolen profile only as well as the passphrase resists guessing.

## Where the project stands

On 23 December 2026 the owner decided to go ahead on the web, with invented content only. The [M1 review](docs/m1-review.md#decision) has the terms and the limits. There will be no outside security assessment. An iPhone app stays in scope for later. The [candidate comparison](docs/messaging-stacks.md) covers the assessed SDKs and services.

The remaining work covers accounts, conversations, privacy, accessibility and beta readiness. The [issue tracker](https://github.com/thanna96/CryptoChat-Next/issues/27) lists the six milestones, dependencies and acceptance criteria. The [decision record](docs/decisions.md) explains changes to the [original plan](CryptoChat-Next-Plan.html) and [brief](CryptoChat-Next.prompt.txt).

## Verify a change

```sh
npm exec --no -- playwright install chromium webkit
npm run verify
npm run export:ios
npm audit --audit-level=high
```

| Command                | What it checks                                                                       |
| ---------------------- | ------------------------------------------------------------------------------------ |
| `npm run check`        | Formatting, lint, strict TypeScript, demo behavior and CI workflow tests             |
| `npm run verify`       | Everything above, the web export and browser tests in Chromium and Playwright WebKit |
| `npm run export:ios`   | iOS JavaScript and assets only                                                       |
| `npm run test:service` | Local service API, migration, recovery and abuse tests on disposable clusters        |
| `npm run test:live`    | The local build through its real interface and service, in two browser engines       |
| `npm run ios`          | Starts Expo for a configured iOS Simulator on a Mac                                  |

Browser tests use a temporary loopback server on port 4173. Set `DEMO_PORT` to change it. For Linux browser dependencies, simulator setup, real Safari and iPhone testing, see the [verification guide](docs/verification.md).

## Inside the repository

The [Expo Router client](apps/client) uses [shared types](packages/contracts) and [fictional conversations](packages/fixtures). Browser and native integrations live in [platform adapters](apps/client/src/platform). The local build adds a [service](apps/service) with PostgreSQL as the single authority, a [wire contract](packages/contracts/src/live.ts) and a [crypto adapter](apps/client/src/platform/crypto.md) around the SDK. See the [architecture](docs/architecture.md) and [threat model](docs/threat-model.md) for the privacy boundaries and unresolved decisions. The [privacy controls](docs/privacy.md) list every copy the local build keeps and what sign-out, deletion, blocking and reporting remove.

Read [Contributing](CONTRIBUTING.md) for setup help and review expectations. Please [report security concerns privately](SECURITY.md). A distribution license has not been selected.
