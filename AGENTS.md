# Repository guidance

Read [README.md](README.md), [the decisions](docs/decisions.md) and [tracker #27](https://github.com/thanna96/CryptoChat-Next/issues/27) before changing behavior. The original planning files are historical. The owner’s latest instructions and confirmed issue criteria take precedence.

- Keep M0 local and synthetic. Preserve the visible demo notice and keep the client free of real accounts, secrets, messaging services and encryption claims.
- When adding the client, use shared workspace contracts and synthetic fixtures. Keep platform-specific integrations behind client adapters. Work from the root with the pinned runtime, npm and one lockfile.
- Run the [verification sequence](docs/verification.md) before handoff. Report what ran on actual hardware separately. Use synthetic content in every artifact.
- Use a separate branch, focused commits, push and PR for each implementation issue. Reference the issue, name the base branch and document merge order for dependent PRs. Confirm prerequisite milestones have merged before starting the next milestone. Keep commit messages about the change, without tool credits or automatic co-author trailers.
- Keep the repository public during development, then restore private visibility at full project completion as tracked in [#17](https://github.com/thanna96/CryptoChat-Next/issues/17). Do not expose private reports or real messages in public work.
- Preserve the owner’s approval boundaries for merges, billing, credentials, signing, distribution, deployment, external access and tester outreach.
