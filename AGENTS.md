# Nemu

pnpm + Turborepo monorepo: TypeScript apps in `apps/`, TypeScript packages in `packages/`, the Rust platform in `platform/`.

Before you call a change done, run for each package you touched:

- `pnpm --filter <package> test`
- `pnpm --filter <package> check-types`
- `pnpm exec biome check <changed files>`
- Rust crates: `cargo test -p <crate>` and `pnpm clippy`
- `pnpm agent:check` if you touched `AGENTS.md`, `CLAUDE.md`, skills or `docs/agents/`

Rules that a check can catch live in `scripts/agent-guardrails.mjs`, Biome, or a test, not here. Add new ones there.

## Design

Before you add or change UI or its copy in `apps/web`, `apps/dashboard`, `apps/mobile` or `packages/ui`, read [DESIGN.md](DESIGN.md). It wins over any design skill.

## Branches

Branch from `origin/canary` and open PRs against `canary`; CI rejects other PRs into `master`. Work that spans several tickets lands on one integration branch, cut from `origin/canary` and named with the spec's `gitBranchName`: each ticket gets a local branch off it, merged back locally and never pushed, and only the integration branch gets a PR.

## Tracking

Issues live in Linear (Nemu team). `docs/agents/issue-tracker.md` has the status workflow and where follow-up tickets go. Linear initiatives are plans, not facts about the code: when one disagrees with the code, trust the code and say so.
