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

The source job runs [Expo version validation](https://docs.expo.dev/more/expo-cli/#version-validation) after the frozen install. `CI=1` makes an incompatible version fail the check without prompting for changes. For a dependency PR, run the same command on its branch and review any differences against the installed SDK. An export can succeed with a React or React Native version outside those recommendations. Review Node types and packages outside Expo's compatibility list separately.

The root pins the same fingerprint package as the client to keep npm’s dependency tree consistent. The dependency override limits the `minimatch` update to the Expo fingerprint tool. Recheck its upstream dependency, audit, both exports and the clean install before changing or removing the override. Track [the glob pattern advisory](https://github.com/advisories/GHSA-g3hv-75wg-m249) and [the escaping advisory](https://github.com/advisories/GHSA-c859-jr93-m5j4).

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
