---
name: opus-loop
description: Use when the user says "opus loop" or "fable loop".
---

# opus-loop

Repo-owned fork of tstack `sol-loop` at
`t3dotgg/tstack@11e37a74d0a6868c121cd0910ab2b3bd9873b92a`.

This is a workflow for making your code changes more correct before (or
sometimes after) filing a pull request: a reviewer from another model family,
where one is available, checks your change in a loop.

Make the most minimal possible changes to appease the reviewer. Be careful
of scope creep and don't be scared to push back.

## Reviewer

Pick one reviewer before round 1, at high effort:

1. A model the user names wins. "fable loop" names the latest Fable.
2. Otherwise walk the **chain**, first available wins: the latest Neon, then
   the latest Sol, then the latest Opus.

A model is available when `orchestrator_capabilities` with `search: "<name>"`
lists it under a provider with `canRunChildTask: true`, and its first
`delegate_task` starts. If that start fails on the provider or model, move
to the next link once and log why. Resolve "latest" from the listed ids;
never hardcode one. Set high on whatever effort option the model exposes
(`effort`, `reasoningEffort`, `thought_level`).

Keep that reviewer for every round. If it becomes unavailable mid-loop, move
down the chain, note the switch in the ledger, and send the next round the
full round 1 brief.

## Budget

- Default: 3 rounds total. Round 1 is full. Later rounds check only
  changed code and open findings.
- Extend to 5 only for security, permissions, auth, data loss, or
  state/concurrency, while a blocker or should stays open with evidence. Or when
  the user asks.
- Stop early if a round returns only nits. Declined nits and comment,
  doc, or format-only fixes need no new round.
- One reviewer only. The reviewer must not start subagents or reviewers.
- Keep a ledger: id, severity, outcome, usage if returned. Never guess it.

## 1. Scope

Run `git status --short`. Do not stash, discard, or include unrelated
changes. Limit review to the change paths if they separate cleanly.
Otherwise stop and ask.

Find the base after `git fetch origin`; per "Branches" in `AGENTS.md` it is
`canary`, not the default branch:

- PR: `gh pr view <n> --json baseRefName,headRefOid`. Check out the branch
  only if clean. Confirm `HEAD` is the PR head, or ahead only by this
  change. Base: `git merge-base HEAD origin/<baseRefName>`.
- Local: `git merge-base HEAD origin/canary`. No remote: a base the user
  names, or `HEAD` for uncommitted changes only.

The change is base to working tree in those paths, with untracked files.
Use one diff command all rounds. State intent and out-of-scope in 1-2
sentences. Run covering checks (root `package.json` scripts, Cargo for Rust).
Do not send code this change breaks. Note missing or pre-failing checks in
the brief.

## 2. Start the reviewer

In T3, pick the model per "Reviewer". Record provider, model, and effort
only if exposed. Use a fresh `delegate_task` every round (`role: "review"`,
`mode: "async"`, the model's provider in `target`, high effort in
`target.options`). Save `taskId`. New `clientRequestId` per round.
`childThreadId` is storage, not the next target. Do not use
`t3_thread_send`, `create_threads`, or `t3_thread_launch` for review.

If T3 tools are not listed, try one direct capability call. Outside T3, walk
the same chain over the native subagents your harness can run (Claude Code:
`Agent` with `model` and `effort: "high"`, so Opus unless a custom subagent
runs Neon or Sol), a fresh one each round. If a model the user named has no
route, report the blocker rather than substitute it.

Do not edit scoped files while review runs. Wait for the notice. Do not
poll or start a second reviewer. Timeout, error, or no reply is not
approval. On failure, cancel, verify stop, restart with the ledger.

Round 1 brief (children get no history):

```
Review only. Do not edit, commit, push, comment on PRs, or start subagents.
Repo: <abs path> Base: <sha> Intent: <intent> Out of scope: <scope> Checks: <results>
See: git diff <base> [-- <paths>]; git status --short (read untracked).
Use the Graphify MCP tools before grep for callers and impact. Read
surrounding code. Find bugs, broken callers, mismatch with intent.
Read the privacy ADRs (docs/adr 0001, 0005, 0009, 0011). Any breach is a blocker, for
example readable Home data reaching Convex, a private key leaving the
Controller, or Device identifiers or state in cloud logs.
Skip style unless it hides a bug. Hold to the smallest change. Flag code,
tests, or guards the intent does not need. Other paths, rare cases, small
perf, extra compat, and code this diff does not touch: nits.
blocker = intended case wrong, or Privacy breach. should = real bug callers will hit, in intent. nit = rest.
Reply:
VERDICT: APPROVE or CHANGES
S1 [blocker|should|nit] <file>:<line> <claim>. Fix: <suggestion> (stable ids)
```

## 3. Answer findings

Check each finding and severity yourself. Another path, rare case, or
small cost is a nit, whatever label it came with. A Privacy breach stays a
blocker.

- Agree: smallest fix. Prefer delete or narrow over new lock, cache,
  helper, or option. Fix the case that happened. Add one focused test
  that fails without the fix, if intent needs it.
- Disagree: say why, with evidence (file:line, test, output).
- Out of scope or nit: decline in one line.

Update the ledger. Re-run checks and `git diff --shortstat <base>`. If
review grew the diff, cut first. Do not agree just to end the loop.

## 4. Next round

Start one only if budget remains and a blocker or should is open, behavior code
changed, or approval does not cover the current behavior diff. Start a fresh
reviewer as in step 2. Send the round 1 brief, the ledger (`fixed:` /
`disagree:` / `declined:` + evidence), the same base diff, and the change
since last round. Tell the reviewer: open ids and changed code only. Mark each
old id `resolved` or `still open: <reason>`.

## 5. Stop and ship

Agreed: APPROVE on the current behavior diff, no blocker or should open,
no concern of your own. Stuck: an item stays disputed after two replies,
or budget ends. Show both sides in 2-3 lines each. The user decides.
Budget end is not approval.

Do not push during the loop. Push after agreement only if the user asked
to push, ship, or update the PR. If you push to a PR, add above the model
blurb:

`Reviewed with opus-loop: <N> rounds with <model>. Reviewer verdict: approved`.

Add `on <effort>` only if verified.

Declined findings become follow-ups only if they meet the bar in "Follow-up
tickets" of `docs/agents/issue-tracker.md`; list the rest as declined in the
report. Under a calling orchestrator (full-send or full-stop), hand both back
to it. Otherwise file each follow-up once under `{identifier} follow-ups`.

Report: rounds, model (and any chain fallback with its reason), what the
reviewer changed, diff size before/after,
fixed and declined findings with reasons, usage if exposed (else say not),
pushed or not.
