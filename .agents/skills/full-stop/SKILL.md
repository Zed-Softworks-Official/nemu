---
name: full-stop
description: Trigger this if the user says 'full stop', usually as "implement NEM-XX full stop", even as a closing "Full stop." that reads like emphasis.
---

# Full Stop

Repo-owned fork of tstack `full-stop` at
`t3dotgg/tstack@11e37a74d0a6868c121cd0910ab2b3bd9873b92a`. It is not in
`skills-lock.json`; re-sync by hand.

Do the same work as `full-send`, but stop with the PR to `canary` ready for
the user to merge. Never merge it.

Read [full-send](../full-send/SKILL.md) and follow it in full: routing,
ticket generation without approval, implementation, review, proof, the PR,
Linear, and babysitting. An explicit "full stop" request authorizes that
work without a separate "full send" request. That includes full-send's
testing permission. A "full stop" request is the permission for the test
methods Proof needs, even when a project file says to ask first, for
example before computer use. Use those methods directly. Its merge
permission does not apply. The overrides below take precedence.

## No merging

You may commit, push, merge `origin/canary` in, fix conflicts, and use
`--force-with-lease` on this task's branch. Never merge the PR, enable
auto-merge, enter a merge queue, push to `canary` or `master`, bypass branch
protection, or delegate those actions.

Auto-merge is off at the repo level. Still check the PR after filing it
(`gh pr view <n> --json autoMergeRequest`), disable any auto-merge with
`gh pr merge <n> --disable-auto`, and keep it out of any merge queue; check
again before each push. Report these changes. If you cannot prevent automatic
merging, report the blocker before proceeding.

## Stop at the gate

Use full-send's merge gate as the readiness check. Replace its merge (in
step 9) and its report (step 11) with a handoff. Proof and review must cover
the final diff; recheck behavior changes and meaningful conflict fixes before
handoff.

Fetch `origin/canary` and check the live PR's head, base, checks, reviews,
and mergeability. Confirm it is open, not a draft, based on `canary`, and not
set to merge without the user. If someone else merged it, report that
instead.

- **Ready to merge:** the merge gate passes. Leave the PR open and unmerged.
- **Waiting for required approval:** only human approval remains, such as the
  `canary` ruleset's approving or code-owner review. Confirm that this is the
  actual blocker. This counts as ready for the user.
- **Blocked:** explain what prevents readiness, what you tried, and what is
  needed. Follow full-send's rules for asking the user.

Once the PR is ready (either of the first two), run full-send's step 10
cleanup: remove the implementer worktrees and local ticket branches. Tickets
stay In Review.

In T3 Code, call `unwatch_pull_request` before the handoff or a question.
Report the PR link, final head, verdict, proof commands and results, reviewer
outcomes, the generated ticket breakdown and sizing choices, follow-ups
filed, the decision log, and remaining risks. State whether the PR is still
open and unmerged.
