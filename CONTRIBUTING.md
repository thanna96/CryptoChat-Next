# Contributing

Start with the [README](README.md) and [beta roadmap](https://github.com/thanna96/CryptoChat-Next/issues/27). Search existing issues before filing one. Use the [private reporting channel](SECURITY.md) for security concerns.

## Make a change

1. Use a separate branch, focused commits, push and PR for each implementation issue. Branch from current main or the named prerequisite branch. Link dependent PRs and explain their merge order.
2. Preserve the original plan and brief. Keep one root npm lockfile. Explain dependency changes, including the need, license, platform support and audit results.
3. Use invented accounts, texts and screenshots only. Never include credentials, private reports or personal test data in public work.
4. Add regression coverage for defects and run the [verification sequence](docs/verification.md). Run `npm run verify` and `npm run export:ios`. Use `npm run format` to fix formatting.
5. Write concise commits describing the change and its purpose. In the PR, link the issue and record test evidence, open risks and rollback steps.

Review the latest revision and confirm `ci-gate` succeeded after all required jobs ran. A skipped or cancelled required job blocks review. Verify the base branch and retest after integrating a prerequisite. No merge, publishing or distribution is automatic.

## Troubleshooting

- **Engine mismatch** — run `nvm use` from the root and check `node --version` and `npm --version` against [package.json](package.json). Reinstall with `npm ci --ignore-scripts`.
- **Missing file** — verify the working directory, selected issue branch and commit. Check that the target was committed and that its capitalization matches the link.
- **CI differs locally** — compare the PR revision, pinned tool versions and command output from a clean clone. Never copy tokens or personal paths into the issue.
- **Stale Metro output** — stop the development server and run `npm run web --workspace @cryptochat/client -- --clear`.
- **Missing browser executable** — run `npm exec --no -- playwright install chromium webkit` after a Playwright update. On supported Linux systems, add `--with-deps` to install system libraries.
- **Missing exported site** — run `npm run export:web` before `npm run test:web`. The full `npm run verify` sequence performs both.
- **Simulator unavailable** — follow the [platform checklist](docs/verification.md). Continue with the web and bundle checks and mark hardware results unverified.
