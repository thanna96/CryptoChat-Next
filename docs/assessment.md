# Independent security assessment

The scope and process for the outside assessment in [#65](https://github.com/thanna96/CryptoChat-Next/issues/65). **No assessor has been chosen, contacted or paid.** Each of those needs the owner's approval. The internal reviews in the [M1 review](m1-review.md) do not count as this assessment.

## What the assessor is asked

1. Can the service, or someone who controls it or its database, read messages or write as a contact after two people compared matching emoji?
2. Can a replaced, signed-out or copied browser still act, or be trusted again?
3. Can anyone read or keep a message past its deadline in a way the [privacy controls](privacy.md) do not already state?
4. Can someone without an invitation, or with only an email code, reach more than the documents say?
5. Are the claims in the [privacy controls](privacy.md), the [threat model](threat-model.md) and the [crypto adapter notes](../apps/client/src/platform/crypto.md) true?

## Scope

| Area                      | Look at                                                                                                                                                   | Size                                  |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| Verification and delivery | [`platform/crypto`](../apps/client/src/platform/crypto), [`pins.ts`](../apps/client/src/live/pins.ts): use of the SDK, the verified key, replay, rollback | about 1,500 lines                     |
| Storage in the browser    | [`vault.ts`](../apps/client/src/live/vault.ts), [`storage.ts`](../apps/client/src/platform/storage.ts): passphrase, key derivation, lock, wipe            | about 350 lines                       |
| Client session            | [`apps/client/src/live`](../apps/client/src/live): deadlines, outbox, retirement, page policy                                                             | about 3,000 lines without the screens |
| Service                   | [`apps/service/src`](../apps/service/src) and its [migrations](../apps/service/migrations): sign-in, recovery, replacement, contacts, expiry, limits      | about 4,600 lines                     |
| Operations                | [Hosting guide](hosting.md), Dockerfile, restore rules, logs, mail, dependency and build integrity                                                        | documents and configuration           |

**Out of scope:** the Matrix Rust SDK's own cryptography, except how this app uses it and which published advisories apply. The synthetic demo, the isolated proofs, a native iPhone build, load tests, social engineering, and the systems of Render, Neon, Resend and GitHub.

**Platforms:** current Chromium and WebKit, and desktop Safari, which the project has not run itself.

## Version

The assessor gets one commit on `main`, named in the engagement, with its lockfile. Today's pins are Node 24.18.1, npm 11.16.0, PostgreSQL 16 and `@matrix-org/matrix-sdk-crypto-wasm` 19.3.1. The commit is set only after the retests in the [M1 review](m1-review.md) have passed. Fixes are retested on a second named commit.

## Access and rules

- The code is public. `npm run live` runs the whole service on the assessor's own machine with a local mail page, so no account, credential or hosted access is needed.
- The hosted deployment is not a target. Testing it would need the owner's written approval and the hosts' own rules.
- Use invented people and text only.
- The assessor must not have written any of this code, and says so in the report.

## Private reporting

- Report through a [private vulnerability report](https://github.com/thanna96/CryptoChat-Next/security/advisories/new), which is enabled, or an encrypted channel agreed at the start. Never use an issue, pull request or discussion.
- Report a critical finding on the day it is confirmed. The rest can wait for the draft report.
- Each finding gets a severity, an owner, a fix and a retest result in the private advisory. The repository gets a sanitized status only.
- Publishing a report needs agreement from both sides, after the fixes are deployed.

| Severity | Meaning here                                                                         | Effect                                  |
| -------- | ------------------------------------------------------------------------------------ | --------------------------------------- |
| Critical | Reading or forging messages between verified people, or taking over accounts at will | Take the service down until fixed       |
| High     | The same with a realistic precondition, or a retired installation that still acts    | Blocks inviting anyone                  |
| Medium   | A documented guarantee fails in part, or metadata leaks beyond the documents         | Fix, or the owner accepts it in writing |
| Low      | Hardening, denial of service for one person, wrong wording                           | Fix or record                           |

An unresolved critical or high finding, or an area in the scope table that was not covered, blocks release.

## Deliverables

1. A report with findings, reproduction steps and the commit.
2. A statement of what was not covered.
3. An answer to each of the five questions above.
4. A retest of every fix on the corrected commit.

## Sanitized status

| Step                               | Status                              |
| ---------------------------------- | ----------------------------------- |
| Scope and process                  | Drafted here. Waiting for the owner |
| Assessor, budget and version       | Open. The owner decides             |
| Assessment                         | Not started                         |
| Remediation and independent retest | Not started                         |
