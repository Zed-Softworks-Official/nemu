# Coding standards

Judgment calls no lint can make. A reviewer checks a change against them. Anything a tool can check belongs in Biome, Clippy, a test or `scripts/agent-guardrails.mjs` instead.

- **Red for the right reason.** Run a new test before the fix and see it fail for the reason you expect.
- **Keep tests honest.** Change a test or weaken an assertion only for a real behaviour change, never to fit an implementation.
- **Fix the cause.** When two fixes resting on one premise have failed, test the premise before writing a third.
- **Subtract first.** Prefer deleting or reusing code to adding a layer; migrate callers, then delete the old API.
- **Survive retries.** Commands and lifecycle steps must be safe to run twice and after a crash.
- **Report the evidence.** Say what failed before the fix and what passes after, or why you couldn't show it.
