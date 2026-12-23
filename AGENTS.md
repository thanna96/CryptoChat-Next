# Repository guidance

Read [README.md](README.md), [the decisions](docs/decisions.md) and [tracker #27](https://github.com/thanna96/CryptoChat-Next/issues/27) before changing behavior. The original planning files are historical. The owner’s latest instructions and confirmed issue criteria take precedence.

- Keep the default M0 build local and synthetic. The owner removed the demo and build notices on 23 December 2026: do not add them back, and keep the limits on the landing page. Keep the demo build free of real accounts, secrets, messaging services and encryption claims.
- The owner asked for a functioning local build on 16 December 2026. The live build is separate from the demo and runs only against the local service on one machine, with a development mail sink and invented test people. It uses the SDK behind the client crypto adapter. Never invent a protocol or fall back to readable text. Its security properties stay unproven until the [M1 review](docs/m1-review.md) says otherwise.
- The owner dropped physical iPhone tests on 16 December 2026. Never wait for or claim a hardware result. Web is the working target.
- The owner asked for hosting and real mail soon on 17 December 2026. Prepare the hosted configuration in the open. Choose no provider, spend nothing, hold no credential and deploy nothing until the owner approves that step.
- When adding the client, use shared workspace contracts and synthetic fixtures. Keep platform-specific integrations behind client adapters. Work from the root with the pinned runtime, npm and one lockfile.
- Run the [verification sequence](docs/verification.md) before handoff. Report what ran on actual hardware separately. Use synthetic content in every artifact.
- Use a separate branch, focused commits, push and PR for each implementation issue. Reference the issue, name the base branch and document merge order for dependent PRs. Confirm prerequisite milestones have merged before starting the next milestone. Keep all public text focused on the work. Omit attribution and automatic trailers.
- Keep the repository public during development, then restore private visibility at full project completion as tracked in [#17](https://github.com/thanna96/CryptoChat-Next/issues/17). Do not expose private reports or real messages in public work.
- Preserve the owner’s approval boundaries for merges, billing, credentials, signing, distribution, deployment, external access and tester outreach.
