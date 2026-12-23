# Security and privacy

**Use invented messages, contacts and credentials only.** The M0 demo is for synthetic data. A hosted test service is open to anyone with an email address. No independent assessment has confirmed its encryption or any other security property. None [is planned](docs/decisions.md#go-decision-and-no-outside-assessment--23-december-2026-utc).

## Report a suspected vulnerability privately

Use [GitHub’s private vulnerability report](https://github.com/thanna96/CryptoChat-Next/security/advisories/new) or email the maintainer at [thanna96@gmail.com](mailto:thanna96@gmail.com) with the subject “CryptoChat Next security report”. Do not open a public issue, PR or discussion with sensitive details.

Include the affected revision, platform, impact and the smallest reproduction using fictional accounts and messages. Omit personal identifiers, real content, signing materials and credentials. If the details require a more secure channel, send a brief description first and arrange one with the maintainer.

Use the [issue tracker](https://github.com/thanna96/CryptoChat-Next/issues) for ordinary setup questions or bugs that can be described safely. A future in-app abuse report is a separate process. Its scope is limited to a reported account and a selected reason.

## Maintenance

Review each report privately. Reproduce it with synthetic fixtures, determine affected versions, and agree on disclosure timing before publishing details. Test the correction on the affected paths and review the exact release candidate. The [threat model](docs/threat-model.md) describes boundaries and open proof requirements.
