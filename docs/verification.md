# Verifying the foundation

Use only fictional data. Record the exact revision, tool versions, commands and results in the PR. When a check cannot run, give the reason and keep it open. Screen recordings, logs and build output can expose local paths or inputs. Share only reviewed synthetic examples.

## Clean checkout

Use a clean clone of the branch under review. Check `git status --short` and `git rev-parse HEAD` before starting. Select the [pinned runtime](../.nvmrc) and confirm that npm matches the root [package manager](../package.json).

```sh
node --version
npm --version
npm ci --ignore-scripts --engine-strict --no-audit --no-fund
npm exec --no -- playwright install chromium webkit
npm run verify
npm run export:ios
npm ls --all
npm audit --audit-level=high
CI=1 npm exec --no --workspace @cryptochat/client -- expo install --check
npm run dev
```

On Linux, install the browser libraries with Playwright's `--with-deps` option if needed. Stop Expo with Ctrl+C after testing. A local development server may use a live reload connection. The browser tests use the static export to allow only local static assets and reject new requests or sockets throughout each interaction, including startup and reload.

The source job runs [Expo version validation](https://docs.expo.dev/more/expo-cli/#version-validation) after the frozen install. `CI=1` makes an incompatible version fail the check without prompting for changes. For a dependency PR, run the same command on its branch and review any differences against the installed SDK. An export can succeed with a React or React Native version outside those recommendations. Review Node types and packages outside Expo's compatibility list separately. Dependabot is told not to propose other versions of `react`, `react-dom` and `react-native`, which move with an Expo SDK upgrade, or a new major of the Node types, which follow the [pinned runtime](../.nvmrc). The audit in the source job still fails on a high-severity advisory in any of them.

The root pins the same fingerprint package as the client to keep npm’s dependency tree consistent. The dependency override limits the `minimatch` update to the Expo fingerprint tool. Recheck its upstream dependency, audit, both exports and the clean install before changing or removing the override. Track [the glob pattern advisory](https://github.com/advisories/GHSA-g3hv-75wg-m249) and [the escaping advisory](https://github.com/advisories/GHSA-c859-jr93-m5j4).

The root also pins `simple-plist`, which Expo's configuration tools use, so that an override can move its `plist` to 5.0.1 for [the binary parser advisory](https://github.com/advisories/GHSA-rwwr-mcmf-whxp). An override does not reach a package that only a workspace depends on. `plist` 5 is an ES module, which the pinned Node.js can load from CommonJS. Remove both once `simple-plist` accepts a patched `plist`.

## Isolated database proofs

The source job also runs the [PostgreSQL experiments](../proofs/postgres/README.md). With PostgreSQL 16 server binaries on the path and a non-root account, repeat them locally from the repository root.

```sh
node --test --test-concurrency=1 proofs/postgres/*.test.mjs
```

Each test uses its own disposable cluster with a private Unix socket. Leave any existing database untouched. The demo and its regular test commands do not require PostgreSQL.

## Test matrix

| Environment                              | Checks                                                                                                                                                                   | Evidence and limits                                                                                                                       |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Node.js                                  | Reducer, samples, workflow structure and execution of the actual gate program                                                                                            | Exercise missing, skipped, cancelled and failed jobs as well as a complete success.                                                       |
| Chromium and Playwright WebKit           | Wide and narrow layouts, keyboard navigation, draft isolation, retries, cancellation, local traffic automated accessibility checks and simulated screen reader traversal | Test the exported site. Record real Safari and VoiceOver separately.                                                                      |
| Desktop browser and assistive technology | Zoom to 200%, use keyboard only and repeat with a screen reader                                                                                                          | Confirm focus, names, announcements and readable controls in the list, conversation and dialogs. Automated scans cover only part of this. |
| iOS export                               | Bundle the JavaScript and assets on a clean install                                                                                                                      | This step runs without Xcode, signing or a simulator.                                                                                     |
| iOS Simulator                            | Launch the demo with a compatible runtime and Expo Go                                                                                                                    | Check layout, keyboard, safe areas, large text, rotation and VoiceOver. Record the runtime and the result.                                |
| Physical iPhone and Safari               | Repeat the journey with a real device and browser                                                                                                                        | The later security proof needs an authorized development build, actual device testing and an independent Safari result.                   |

## Walk through the demo

1. Confirm the local demo notice stays visible. Find a person by name, open the conversation, then go back. The keyboard should return to the previous row or to search if the row left the list.
2. Try a multiline Unicode draft, switch contacts and return. Send locally and confirm a single bubble. Reload to check that local changes disappear.
3. Cancel Kai's simulated verification. Confirm that composing stays unavailable until a simulated match. No real identity check takes place.
4. Try Theo's failed message while simulating offline behavior. Reconnect and confirm a single copy. Hide read labels and inspect the expiry explanation. Sample messages have no running deletion timer.
5. Walk through settings and confirmation dialogs with a screen reader. Check that sender, message, status, controls and the demo warning are understandable without relying on color. Repeat at large text sizes.

## Isolated verification proof

The [SDK verification proof](../proofs/verification/README.md) downloads checksum-verified releases into a temporary directory and runs synthetic QR and matching-code scenarios. It is a separate local check. From the repository root, run it in Node and each browser engine.

```sh
node proofs/verification/run.mjs node
node proofs/verification/run.mjs chromium
node proofs/verification/run.mjs webkit
```

Its unit tests run with `npm test` without the download. Report simulator Safari, desktop Safari and physical iPhone results separately.

## Reproducing the M1 decision

The [interim review](m1-review.md) gives the decision and retest owners. Run the following additional experiments separately from the demo on a disposable test host. Use the pinned runtime, Playwright browsers and PostgreSQL 16 setup above. The SDK fixtures stage checksum-pinned packages in temporary directories. Read each proof's cleanup and platform notes before starting.

| Experiment                                                                                      | Additional local check                                                                                                                                                                                                |
| ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Linked history](../proofs/linked/README.md)                                                    | Run `node proofs/linked/run.mjs chromium` and repeat with `webkit`.                                                                                                                                                   |
| [Companion approval](../proofs/verification/same-account.md)                                    | Add `--same-account` to each contact verification command above.                                                                                                                                                      |
| [Interrupted writes](../proofs/interop/interruptions/README.md)                                 | Run `node proofs/interop/interruptions/run.mjs chromium` and repeat with `webkit` on a supported POSIX host. The fixture forcibly exits its own test browsers. Successful reproduction includes two **STOP** results. |
| [Browser expiry](../proofs/client-expiry/README.md)                                             | Run `node proofs/client-expiry/run.mjs chromium`, repeat with `webkit`, then run `node proofs/client-expiry/tab.mjs` for Chromium tab switches.                                                                       |
| [Browser and service](../proofs/client-expiry/postgres.md)                                      | Run `node --test --test-concurrency=1 proofs/client-expiry/postgres.test.mjs` with both browsers and the local database binaries.                                                                                     |
| [Database recovery](../proofs/postgres/recovery.md)                                             | The database test glob above includes physical backup and recovery. It needs `pg_basebackup` and `pg_verifybackup` alongside the other PostgreSQL binaries.                                                           |
| [Single-installation replacement](../proofs/postgres/replacement.md)                            | The database test glob above includes it.                                                                                                                                                                             |
| [Recovery point](../proofs/postgres/outage.md) and [retention](../proofs/postgres/retention.md) | The database test glob above includes both. They need `pg_receivewal` and `pg_waldump`.                                                                                                                               |
| [Single candidate](../proofs/candidate/README.md)                                               | Run `node proofs/candidate/run.mjs chromium` and repeat with `webkit`. The fixture forcibly exits its own test browsers. The current result includes two **STOP** scenarios and exits 1.                              |

For [expiry in a preserved document](../proofs/client-expiry/README.md#a-preserved-document-in-ios-simulator-safari), run `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer node proofs/client-expiry/safari.mjs` on an Apple silicon Mac with Xcode and an iPhone 17 simulator runtime. The test creates and removes its own simulator. It checks Safari returning from the background, independently of the Swift app's suspension test.

The [Swift exchange](../proofs/interop/README.md), [simulator Safari](../proofs/verification/README.md) and [native suspension checks](../proofs/client-expiry/README.md) require the documented simulator environments. Keep evidence for desktop Safari, the simulator and signed physical iPhones separate. No product account, cloud service or release build is needed for these local checks.

## Local build

The [local build](architecture.md#local-build) has its own checks. They need the PostgreSQL 16 binaries and both Playwright browsers. Use invented people and `example.invalid` addresses.

```sh
npm run test:service
node apps/client/scripts/crypto-check.mjs chromium
node apps/client/scripts/crypto-check.mjs webkit --export
node scripts/live-check.mjs chromium
node scripts/live-check.mjs webkit --export
npm run test:live
npm run live
```

The service tests start a disposable cluster and the real HTTP service on a free port, with the clock held still so a deadline cannot pass mid-test. The hosted gate runs them after the database proofs. They also rehearse the database lifecycle: a clean install, a repeat run, two services starting at once, an upgrade from the 004 schema with data present, a migration arriving out of order, and a migration interrupted by a killed process or an unclean database stop. Recovery tests stop the cluster without a checkpoint and check that retirements, deletions, blocks, holds and verification survive, that a stale `postmaster.pid` naming another process is never signalled, that `npm run live` and `npm run live:reset` leave no processes or files behind, and that two environments refuse each other's sessions, grants and codes. Abuse tests cover code floods, guessing, username scraping, repeat requests after a decline or block, foreign `Host` headers, cross-site plain-text bodies and bounded memory. Hosted mail tests send through a local SMTP server with TLS and check that an address the mail library would read as another mailbox, or as several, is refused before a code is issued, that no character outside ASCII is accepted, and that invented addresses which pass the check are, letter for letter, what the library puts in the envelope and the header. Impersonation tests cover spellings that only look like a taken username, a look-alike account asking a verified contact, and events or keys sent under another account's identifiers. The [service notes](../apps/service/README.md#migrations) record the migration rules and limits. The adapter check runs two persistent browser profiles against an in-memory relay. With `--export` it uses a real web export. The live check runs the same adapter through the real service and scans the database for the readable marker text.

`npm run test:live` drives the interface itself in Chromium and Playwright WebKit. Each worker gets its own disposable cluster and service, with relaxed sign-in limits and an adjustable clock. It rebuilds the live export when the client or contract source is newer. It covers sign-in, contact consent, emoji verification, messages and read status, reload, replacement, expiry, blocking, sign-out and a second tab. The browser checks run locally and are not part of the hosted gate. `tests/live/privacy.live.ts` adds account deletion with a cancel, sign-out with the tab closed mid-wipe, block and unblock, and a report with its preview, and reads every IndexedDB database, `localStorage`, `sessionStorage` and cache of each profile afterwards. `apps/service/test/privacy.test.ts` inventories the database after deletion and sign-out and scans error bodies, the service log and the PostgreSQL log for a unique phrase. The [privacy controls](privacy.md) record the results. `tests/live/failure.live.ts` injects faults: an Olm session setup, an outbox write, the ciphertext write, a submission and an acknowledgement each fail once, the browser goes offline, a long-poll drops, the page reloads with a queued message, the service restarts mid-conversation, deliveries arrive duplicated, reversed and replayed, a queued message outlives 24 hours, a contact blocks while a message waits, read indicators are off and a second tab takes over the outbox. Each case checks one visible copy per person, the same order in both transcripts and the status each person sees. The fixture's `live.restart()` restarts the service on the same port, database and clock. `tests/live/rollback.live.ts` restores a copy of a profile's IndexedDB taken earlier in the conversation and checks that the service retires it and the interface wipes it. `tests/live/typing.live.ts` makes the app render between the browser changing a text field and the app hearing about it, on every input, and checks that the contacts dialog, the message draft and the search keep what was typed.

`npm run live` serves the app on `http://127.0.0.1:4400/` for a two-profile walk through the [journey](../README.md#run-the-local-build). Record which browsers ran it. Desktop Safari and a physical iPhone stay unverified until someone runs them.

## iOS preflight

On a Mac with Xcode installed, inspect the selected developer tools and available runtimes.

```sh
xcode-select --print-path
xcrun simctl list runtimes
xcrun simctl list devices available
```

If the selected directory points to standalone command line tools, prefix a command with `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer` for a standard installation. A missing license agreement, runtime or compatible simulator app must be resolved by the machine owner before claiming a simulator result. Once the environment is configured, run `npm run ios`. Keep device names, signing identities and account identifiers out of public logs. No paid developer membership, signing change or distribution is part of the foundation.

## Review and enforcement

[Foundation CI](../.github/workflows/ci.yml) runs on pull requests and pushes to main. It uses standard Linux runners. The source job also validates workflows with a checksum-pinned actionlint release. The web and iOS export jobs run independently. The final `ci-gate` requires all three jobs to succeed. Each PR run supersedes older runs for the same PR. No artifacts, credentials, privileged caches or signing jobs are required.

During bootstrap, introduce a deliberate failing test on an unmerged revision. Confirm both the source job and gate fail while the other jobs run. Remove the rehearsal, repeat the tests and record both run links. Only require the gate after it has passed on the current revision.

The target main rules require a pull request, resolved conversations and the current `ci-gate` from GitHub Actions. They prohibit force pushes and branch deletion. The solo owner needs zero mandatory human approvals. Check the [live rules](https://github.com/thanna96/CryptoChat-Next/rules) and the PR for actual enforcement. Apply any unavailable controls during manual review. Recheck protection, visibility and runner costs when returning the repository to private. Hosted macOS jobs, signing and distribution remain separate decisions.
