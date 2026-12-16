# CryptoChat Next

A one-to-one messenger in development for the web and iPhone.

[Run locally](#run-locally) · [Beta roadmap](https://github.com/thanna96/CryptoChat-Next/issues/27) · [Security](SECURITY.md)

> [!IMPORTANT]
> **Local demo only. Use invented text.** There are no real accounts, encryption, message delivery or secure storage. The people, portraits, verification codes and receipts are fictional. Reloading or resetting the demo clears your changes.

## Run locally

Start in the repository root with **Node.js 24.18.1** and **npm 11.16.0**. If you use nvm, run `nvm install` and `nvm use` to select the [pinned version](.nvmrc).

```sh
npm ci --ignore-scripts
npm run dev
```

Open the local URL printed by Expo. You can start exploring immediately without an account, API key or environment file. [Optional CLI settings](apps/client/.env.example) are available for development.

## What the beta must prove

The goal is private chat with automatic encryption. Two people will find each other by exact username, accept a contact request and verify each other before messaging. Each account uses either one iPhone or one browser profile at a time. Switching requires explicit replacement and fresh verification. History stays behind.

**Live messaging is on hold.** The [M1 review](docs/m1-review.md) records the failed and incomplete checks, what needs retesting and the scope choices. The [candidate comparison](docs/messaging-stacks.md) covers the assessed SDKs and services.

The current milestone tests [verified delivery between Safari and iPhone](https://github.com/thanna96/CryptoChat-Next/issues/6), [installation replacement and revocation](https://github.com/thanna96/CryptoChat-Next/issues/18) and [message expiry](https://github.com/thanna96/CryptoChat-Next/issues/19). The proposed rule gives an unread message seven days. A first read in that window starts a full seven days for both people, so a read message lasts seven days after it was first seen. The demo illustrates the rule without deleting messages on a timer.

The [issue tracker](https://github.com/thanna96/CryptoChat-Next/issues/27) lists the six milestones, dependencies and acceptance criteria. The [decision record](docs/decisions.md) explains changes to the [original plan](CryptoChat-Next-Plan.html) and [brief](CryptoChat-Next.prompt.txt).

## Verify a change

```sh
npm exec --no -- playwright install chromium webkit
npm run verify
npm run export:ios
npm audit --audit-level=high
```

| Command              | What it checks                                                                       |
| -------------------- | ------------------------------------------------------------------------------------ |
| `npm run check`      | Formatting, lint, strict TypeScript, demo behavior and CI workflow tests             |
| `npm run verify`     | Everything above, the web export and browser tests in Chromium and Playwright WebKit |
| `npm run export:ios` | iOS JavaScript and assets only                                                       |
| `npm run ios`        | Starts Expo for a configured iOS Simulator on a Mac                                  |

Browser tests use a temporary loopback server on port 4173. Set `DEMO_PORT` to change it. For Linux browser dependencies, simulator setup, real Safari and iPhone testing, see the [verification guide](docs/verification.md).

## Inside the repository

The [Expo Router client](apps/client) uses [shared types](packages/contracts) and [fictional conversations](packages/fixtures). Browser and native integrations live in [platform adapters](apps/client/src/platform). See the [architecture](docs/architecture.md) and [threat model](docs/threat-model.md) for the privacy boundaries and unresolved decisions.

Read [Contributing](CONTRIBUTING.md) for setup help and review expectations. Please [report security concerns privately](SECURITY.md). A distribution license has not been selected.
