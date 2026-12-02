# Agent notes (Nemu)

## Documentation

Graphify is the source of truth for the code: what exists, where it lives, and what a change affects. See "Use Graphify before grep" below.

Planning and architecture direction live in the repo (`docs/`, `docs/adr/`, `CONTEXT.md`) and in **Linear initiatives** (Nemu team, via Linear MCP). Read the matching initiative before designing or changing product behavior. Initiatives are plans, not facts about the code: never describe them as built, and when one disagrees with the code, trust the code and flag the drift.

Public deployment docs remain in git:

- `docs/deployment/install.md`
- `docs/deployment/subdomain-cutover.md`
- `docs/deployment/github-release-protections.md`

## Branches

`master` is the default and Stable branch; `canary` is the development branch. Cut feature branches from `origin/canary` and open PRs with base `canary`, never `master`. Promote to `master` only through a `canary` → `master` PR after the change is verified on Canary. See `docs/deployment/github-release-protections.md`.

Work that spans more than one ticket (`/implement-spec`, or several tickets in one session) lands on one **integration branch**, cut from `origin/canary` and named with the spec or parent ticket's `gitBranchName`. Each ticket gets its own local worktree and branch off the integration branch; merge finished ticket branches into the integration branch locally, then delete the worktree and branch. Push only the integration branch, and open exactly one PR from it to `canary`. Ticket branches stay local: they are never pushed and never get their own PR.

## Privacy (non-negotiable)

These are hard rules. A design or fix that needs to break one is the wrong design.

1. The Controller is authoritative for Memberships, Access Clients, Device inventory, Rooms, state, Automations, History, Audit records, and operations. PostgreSQL holds the canonical durable model; adapters retain protocol stores. Readable Home inventory, state, telemetry, Automations, History, and voice data stay on the Controller.
2. Convex may persist only identity references, signed Membership routing projections, Controller public identity, invitations, and an Owner-enabled opaque encrypted Home backup. It may also hold short-lived Local link setup offers, and an unclaimed Controller's public IP only while its Claim window is open. It has no durable readable Home model or History.
3. Relay holds only short-lived end-to-end encrypted envelopes and short-lived traffic metadata.
4. Controller, Access Client, TLS, and backup private keys stay outside Convex. Cloud logs exclude Relay contents, Device identifiers, Commands, and Device state.
5. Close a gap on the Controller, never by moving a private key into Convex. The Controller signs challenges and its Local link answers with its own identity key (NEM-134, ADR-0044), and is the only Membership and Invitation authority (NEM-135).

## Agent skills

Skills live in `.agents/skills/`; `.claude/skills/` holds symlinks to them. Upstream skills are pinned in `skills-lock.json`; update them with `npx skills update -p -y`, and restore them on a fresh clone with `npx skills experimental_install -a claude-code`. Don't hand-edit upstream skills, since an update overwrites them. Repo-specific behavior goes in `AGENTS.md`, `docs/agents/`, or a repo-owned skill. Repo-owned skills aren't in the lock: `architect`, `blast-radius`, `full-send`, `full-stop`, `graphify`, `no-comments`, `opus-loop`. A fork names its upstream commit; re-sync it by hand.

### Workflow

Plan with `grill-with-docs`, then write the spec with `to-spec`; both stay interactive. Hand the spec over with "implement NEM-XX full send" (`full-send`: take it to a merged PR on `canary`) or "implement NEM-XX full stop" (`full-stop`: stop when the PR is ready for a human merge).

### Coding standards

Before writing or reviewing code, read [`CODING_STANDARDS.md`](CODING_STANDARDS.md) and every principle skill it lists that applies to the change.

### Issue tracker

Issues live in Linear (Nemu team), via Linear MCP. See `docs/agents/issue-tracker.md`.

File every **follow-up** ticket (work found during `/implement`, `/implement-spec`, a code review, or any implementation that falls outside the ticket in hand) as a sub-issue of a **`{identifier} follow-ups`** parent issue for the ticket or spec that surfaced it (for example `NEM-140 follow-ups`), not under one shared umbrella. See "Follow-up tickets" in `docs/agents/issue-tracker.md`.

### Triage labels

Default role names: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `CONTEXT.md` and `docs/adr/` at the repo root, created lazily. See `docs/agents/domain.md`.

<!-- graphify-rules-start (managed by `graphify init`) -->
## Use Graphify before grep

This repository is indexed by Graphify (`Zed-Softworks-Official/nemu`): a code graph over its call, dependency, and test structure, exposed through a connected Graphify MCP server. Before reaching for grep or reading files, use the Graphify tools your MCP client lists (their exact names and descriptions are in the server's tool list) for what the graph knows and a text search does not:

- find where a symbol, function, or class is defined (instead of grepping for it)
- understand how something works, or where a behavior is handled
- find who calls a function, or what it calls
- see what a change affects (its blast radius) and which tests cover it
- map a file's dependencies and dependents

Fall back to grep or file reads only for what the graph does not model: literal string or comment matches, non-indexed files, or reading a file you have already located. If no Graphify tools are listed, check the MCP server connection. This rule applies inside every skill's explore step and to every sub-agent you spawn: tell sub-agents to use Graphify first. The **`graphify`** skill has the tool table and when to trust a result's `commitSha`.
<!-- graphify-rules-end -->
