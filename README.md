# CryptoChat Next

A one-to-one messenger in development for the web and iPhone. Try the inbox, pick up a draft where you left it, or see what happens when a message fails to send.

[Run locally](#run-locally) · [Try the demo](#try-the-demo) · [Beta roadmap](https://github.com/thanna96/CryptoChat-Next/issues/27) · [Security](SECURITY.md)

> [!IMPORTANT]
> **Local demo only. Use invented text.** There are no real accounts, encryption, message delivery or secure storage. The people, portraits, verification codes and receipts are fictional. Reloading or resetting the demo clears your changes.

![Desktop browser showing eight sample chats alongside Maya's conversation about a morning photo walk. The demo notice and message lifetime are visible above the thread.](docs/images/web.png)

## Run locally

Start in the repository root with **Node.js 24.18.1** and **npm 11.16.0**. If you use nvm, run `nvm install` and `nvm use` to select the [pinned version](.nvmrc).

```sh
npm ci --ignore-scripts
npm run dev
```

Open the local URL printed by Expo. You can start exploring immediately without an account, API key or environment file. [Optional CLI settings](apps/client/.env.example) are available for development.

## Try the demo

These are screenshots of the running web client at a phone-sized viewport. Select any image for a closer look.

|                                                          Find a chat                                                          |                                                      Pick up a conversation                                                      |                                                                 Check a contact                                                                  |
| :---------------------------------------------------------------------------------------------------------------------------: | :------------------------------------------------------------------------------------------------------------------------------: | :----------------------------------------------------------------------------------------------------------------------------------------------: |
| [![Narrow inbox with search, unread and favorite filters, and one failed send](docs/images/inbox.png)](docs/images/inbox.png) | [![Maya's sample conversation with read labels, timer and composer](docs/images/conversation.png)](docs/images/conversation.png) | [![Kai's sample verification dialog with a comparison code and an option to cancel](docs/images/verification.png)](docs/images/verification.png) |

- **Maya Chen** · Type a reply and switch chats. Return to find your draft. Open the timer to see how the proposed 24-hour window works.
- **Kai Park** · Cancel the sample verification. The composer stays locked. Try again and select **Simulate a match** to open the thread.
- **Theo Walker** · In Settings, enable **Simulate offline**. Retry the failed message, then select **Reconnect**. Watch the original bubble change from queued to delivered.
- **Settings** · Turn off **Read indicators** to hide read labels. Choose **Reset demo** to start over.

On the web, use <kbd>⌘</kbd> or <kbd>Ctrl</kbd> + <kbd>K</kbd> to search chats, <kbd>Enter</kbd> to send locally and <kbd>Shift</kbd> + <kbd>Enter</kbd> for a new line.

## What the beta must prove

The goal is private chat with automatic encryption. Two people will find each other by exact username, accept a contact request and verify each other before messaging. One iPhone and one browser profile can then work together, with approval from the first installation.

The [messaging stack evaluation](docs/messaging-stacks.md) records what works locally and where the candidates fall short. The current milestone tests [verified delivery between Safari and iPhone](https://github.com/thanna96/CryptoChat-Next/issues/6), [device linking and revocation](https://github.com/thanna96/CryptoChat-Next/issues/18) and [message expiry](https://github.com/thanna96/CryptoChat-Next/issues/19). The proposed rule gives an unread message seven days. A first read in that window starts a full 24 hours for both people. The demo illustrates the rule without deleting messages on a timer.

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
