# CryptoChat Next

A one-to-one messenger in development for web and iPhone. The goal is to let two people verify each other once and chat without handling encrypted text themselves.

[Beta roadmap](https://github.com/thanna96/CryptoChat-Next/issues/27) · [Milestones](https://github.com/thanna96/CryptoChat-Next/milestones) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

> [!IMPORTANT]
> This branch establishes the repository, product decisions and checks. The [local demo](https://github.com/thanna96/CryptoChat-Next/issues/4) follows separately. There is no secure messaging service. Use invented examples only.

## What the beta must prove

- **Consent before chat** — Find a contact by exact username. After acceptance, both people verify before messaging.
- **Two trusted installations** — An iPhone and browser can work together after approval from the first installation. Only unexpired history can transfer.
- **Shared expiry** — An unread message has seven days. A first read in that window starts a full 24 hours for both people. Deleted copies stay deleted.

The [decision record](docs/decisions.md) explains changes to the [original plan](CryptoChat-Next-Plan.html) and [engineering brief](CryptoChat-Next.prompt.txt). See the [architecture](docs/architecture.md) and [threat model](docs/threat-model.md) for the evidence needed before choosing a protocol or backend.

## Run the foundation checks

Use **Node.js 24.18.1** and **npm 11.16.0**. With nvm installed, run `nvm install` and `nvm use` from the root.

```sh
npm ci --ignore-scripts --engine-strict --no-audit --no-fund
npm run check
npm ls --all
npm audit --audit-level=high
```

The checks cover formatting, documentation links, issue forms and the CI gate. No credentials or external services are needed to run the tests. See [verification](docs/verification.md) for the review process.

Please [report security concerns privately](SECURITY.md). A distribution license has not been selected.
