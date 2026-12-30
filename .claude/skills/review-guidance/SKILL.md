---
name: review-guidance
description:
  "What to weigh when reviewing a change or pull request in this repository: generated files, tests,
  error messages, types and config. Use when reviewing code or a PR here."
---

# Review guidance

What to weigh when reviewing a change in this repository. Ordered by how often each bites.

- **Generated files.** dx writes `AGENTS.md`, `CLAUDE.md`, `.claude/`,
  `.github/actions/refresh-pr/`, `.github/actions/report-scan-failure/`,
  `src/__tests__/wire/README.md`, `src/__tests__/wire/api-url.json`,
  `src/__tests__/wire/broker.json`, `src/__tests__/wire/capabilities.json`,
  `src/__tests__/wire/claim.json`, `src/__tests__/wire/command.json`,
  `src/__tests__/wire/credential.json`, `src/__tests__/wire/enroll.json`,
  `src/__tests__/wire/renew.json`, and the workflows `audit.yaml`, `ci.yaml`, `pr-citations.yaml`,
  `refresh-pr.yaml`, `release.yaml`, `sync-branches.yaml` and `tag-on-release.yaml`: change the
  template in `qualithm/dx` and sync, never the copy here. `.claude/rules/code.md` is this repo's
  own, so edit it here. Reject a hand edit to one: the next sync or generate reverts it.
- **Tests with behavior.** Any behavior change should carry a test change. A feature PR with no test
  diff needs a reason.
- **Error messages.** Code and API errors are lowercase with no trailing punctuation; UI copy
  follows the content guide. Either is still accurate after the change. An error that names a
  condition the code no longer checks is a bug.
- **Types and config.** When a data shape changes, the type definitions, env vars, and docs that
  mention it change in the same PR or the PR is incomplete.
- **Unused dependencies.** Removing code should prompt a dependency check — a dep nothing imports
  anymore comes out in the same PR.
- **No stale documentation.** A comment that narrates what code does ages into a lie; prefer its
  removal. JSDoc on exported APIs is the exception.
