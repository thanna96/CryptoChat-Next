# Verifying the repository foundation

Use a clean checkout of the issue branch. Check `git status --short` and `git rev-parse HEAD`. Select the [pinned runtime](../.nvmrc) and confirm npm matches the root [package manager](../package.json).

```sh
node --version
npm --version
npm ci --ignore-scripts --engine-strict --no-audit --no-fund
npm run check
npm ls --all
npm audit --audit-level=high
```

The tests check local documentation links, matching runtime pins, issue forms and dependency update configuration. Workflow tests execute the actual gate program against passing, failed, skipped, cancelled and missing results. Retest from the latest revision after every correction.

## Pull requests

[Foundation CI](../.github/workflows/ci.yml) runs on pull requests and pushes to main. The source job installs the lockfile, validates the workflow with a checksum-pinned actionlint release, runs the tests and checks dependencies. The final `ci-gate` job has no repository permissions and requires every mandatory job to succeed. Standard Linux runners use no privileged caches, signing or artifact uploads. Superseded runs of the same PR are cancelled.

The [client foundation](https://github.com/thanna96/CryptoChat-Next/issues/4) will add browser and iOS bundle checks. On an unmerged PR, introduce a deliberate test error. Verify that the source job and gate fail. Remove the rehearsal, rerun all checks and record both links and the exact revision. Require the gate only after it has passed on the reviewed revision.

## Protection and handoff

The target main rules require a pull request, resolved conversations and the current `ci-gate` from GitHub Actions. They prohibit force pushes and branch deletion. The solo owner needs zero mandatory human approvals. Check the [live rules](https://github.com/thanna96/CryptoChat-Next/rules) for actual enforcement. Apply any unavailable controls during manual review.

Use synthetic examples throughout. Record which tests ran and which remain unverified. Keep native testing evidence separate from web exports. Recheck GitHub feature availability and runner costs when returning the repository to private. Hosted macOS jobs, deployment and signing remain separate decisions.
