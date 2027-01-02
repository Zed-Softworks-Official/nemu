# Issue tracker: Linear

Issues and specs for this repo live in Linear, on the **Nemu** team. Use the **Linear MCP** for all operations. Do not use GitHub Issues, the `gh` issue commands, or a local `.scratch/` tracker.

Resolve the team with the MCP (`list_teams` / equivalent) by name **Nemu**; do not hard-code a team id. Infer the workspace from that team.

## Conventions

- **Create an issue**: MCP create/save on the Nemu team. Title, description, labels, and parent/relations as the calling skill specifies.
- **Read an issue**: fetch the full issue including comments, labels, status, parent, and blocking relations.
- **List issues**: MCP list/search, filtered by team, labels, status, and assignee as needed.
- **Comment on an issue**: MCP create comment on the issue.
- **Apply / remove labels**: MCP update the issue's labels.
- **Status / close**: MCP update status, following the status workflow below. "Close" means Done (or Canceled/Duplicate for work that won't ship), not a GitHub close.
- **Assign**: MCP set assignee. `@me` means the authenticated Linear user.

Ticket identifiers look like `NEM-123` (or whatever prefix the Nemu team uses). Always refer to an issue by **title wrapping a link**; do not leave a bare id as the only name.

## Ticket status workflow

**This tracker closes work through PRs.** Move every ticket through these statuses as the work moves. Don't leave a ticket in Backlog or Todo once someone has started it.

| Status | When | Who moves it |
| --- | --- | --- |
| **Backlog** / **Todo** | Not started. | — |
| **In Progress** | The first write of the session that starts the ticket: before any code, branch, or worktree. Also assign it. | The agent or person starting it, through the MCP. |
| **In Review** | A PR containing the ticket's work is open, or the ticket's branch has been merged into an integration branch that has an open PR. | The agent or person opening the PR, through the MCP. |
| **Done** | The PR containing the work merges into `canary`, or directly into `master`. | Linear's GitHub integration, from `Closes NEM-123` in the PR description. If the ticket hasn't moved within a few minutes of the merge, set it with the MCP. |

The Nemu team's Git automations match this table: a PR merged into `canary` or `master` moves the tickets it `Closes` to Done, and a PR merged into any other branch, such as an integration branch, moves them to In Review. Done says that the work is merged, not that a Home has it. Canary gets it with the next nightly Release, and Stable with the next promotion.

Rules:

- In a PR description, `Closes NEM-123` names a ticket the PR completes and `Refs NEM-123` one it touches but doesn't finish. Never close a parent that still has open sub-issues. A quick fix with no ticket carries `No ticket: <reason>` instead. CI fails a PR with none of these.
- Name branches with the Linear branch name from the ticket's `gitBranchName` (for example `kzoltany/nem-123-short-title`), so Linear links the branch and PR to the ticket. An integration branch for a spec uses the spec ticket's branch name. Per-ticket branches under an integration branch stay local (see "Branches" in `AGENTS.md`), so their tickets link to the integration PR through its `Closes` lines and their commits' `Refs` lines.
- Put `Refs NEM-123` in the body of each commit for a ticket.
- A `canary` → `master` promotion PR needs no ticket lines. Its tickets were closed when their work merged into `canary`.
- Never mark a ticket Done just because its branch merged into a feature or integration branch. That's In Review until the work reaches `canary`.
- If work is abandoned, move the ticket back to Todo, or to Canceled with a comment saying why.
- Comment on the ticket when moving it to In Review. Say what shipped, what wasn't verified, and any follow-up tickets.

## Follow-up tickets

A **follow-up** is work discovered while implementing a ticket that the ticket doesn't cover and that the product still needs. A finding earns a follow-up only when it is one of:

- a bug users will hit in the intended case, that this change neither caused nor can fix in scope;
- work the spec or ticket explicitly defers;
- a human-only step needed to ship or run the change: a credential, a dashboard change, hardware.

Everything else is **declined**, not filed: nits, refactors, extra tests or guards, rare edge cases, small performance costs, extra compatibility, and "decide whether…" questions with no observed problem. Name declined findings in one line each in the report or PR, and stop there. Merge related follow-ups into one ticket. Follow-ups are grouped under a parent issue per originating ticket, so each ticket's leftovers can be triaged together without piling every follow-up into one umbrella.

The **origin** is the ticket in hand. Under `/implement-spec`, or when several tickets share one integration branch, the origin is the spec or parent ticket, so a whole spec's follow-ups share one parent.

1. Find the parent: the open Nemu issue titled exactly **`{identifier} follow-ups`**, where `{identifier}` is the origin's identifier (for example `NEM-140 follow-ups`). If none exists, create it on the Nemu team with that title, a one-line description ("Follow-up work found while implementing {identifier}"), and a **related** relation to the origin, and leave it in Backlog. Close it once all its sub-issues are Done or Canceled.
2. Create the follow-up as a sub-issue of that parent, never of the origin itself, so the origin can reach Done while its follow-ups stay open.
3. Add a **related** relation from the follow-up to the ticket that surfaced it, and name that ticket in the description, so the origin is one click away.
4. Label the follow-up `ready-for-agent` by default. Use `needs-triage` only when the work needs more planning before anyone can start it: the right fix is unclear, there's a product or design decision to make, or the scope is big enough to need a spec. A follow-up with a clear problem, a known location, and an obvious fix is ready for an agent, even if it's small or low priority. Use `ready-for-human` instead when it needs a person, such as a credential, a dashboard change, or hardware.
5. List each follow-up, as a title wrapping a link, in the In Review comment on the originating ticket.

Implementer subagents report follow-ups to the orchestrating agent instead of filing them, and the orchestrator checks each against the bar above and files it once, so parallel workers don't create duplicates.

## Pull requests as a triage surface

**PRs as a request surface: no.** GitHub PRs are not triaged as issues. `/triage` covers Linear issues only.

## When a skill says "publish to the issue tracker"

Create a Linear issue on the Nemu team. Apply the `ready-for-agent` triage label unless instructed otherwise. Use Linear's native **blocked-by** relations for blocking edges, created in dependency order (blockers first) so each ticket can reference real identifiers.

## When a skill says "fetch the relevant ticket"

Fetch that Linear issue (id or URL) including comments.

## Wayfinding operations

Used by `/wayfinder`. The **map** is a single Linear issue with **child** issues as tickets.

- **Map**: one issue labelled `wayfinder:map`, body = Notes / Decisions-so-far / Fog. Create it on the Nemu team with that label.
- **Child ticket**: a Linear **sub-issue** of the map. Labels: `wayfinder:<type>` (`research` / `prototype` / `grilling` / `task`). Once claimed, assign it to the driving dev.
- **Blocking**: Linear's native **blocked-by** relation (the canonical, UI-visible gate). A ticket is unblocked when every blocker is in a done/canceled status. Do not fall back to a body convention unless the MCP cannot write relations.
- **Frontier query**: list the map's open sub-issues; drop any with an open blocker or an assignee; first in map order wins.
- **Claim**: assign the issue to the authenticated user, the session's first write.
- **Resolve**: comment the answer on the ticket, mark it done (research, prototype, and grilling tickets that ship no code go straight to Done; `task` tickets follow the status workflow above), then append a context pointer (gist + link) to the map's Decisions-so-far.
