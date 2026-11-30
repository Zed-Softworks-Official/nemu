# Coding standards

Each line names a principle, when it applies, and its skill. Read the linked skill in full for every principle that applies to your change, then follow it. A reviewer checks the change against the same skills.

## Principles

**Core**

- [Laziness Protocol](.agents/skills/principle-laziness-protocol/SKILL.md): refactoring, sizing a diff, or tempted to add abstractions, layers, or signal threading.
- [Foundational Thinking](.agents/skills/principle-foundational-thinking/SKILL.md): before writing logic, when choosing core types and data structures, sequencing scaffold against feature work, or deciding what concurrent actors share.
- [Redesign from First Principles](.agents/skills/principle-redesign-from-first-principles/SKILL.md): integrating a new requirement into an existing design.
- [Subtract Before You Add](.agents/skills/principle-subtract-before-you-add/SKILL.md): sequencing an addition, refactor, or rewrite.
- [Minimize Reader Load](.agents/skills/principle-minimize-reader-load/SKILL.md): writing or reviewing code that is hard to trace.
- [Outcome-Oriented Execution](.agents/skills/principle-outcome-oriented-execution/SKILL.md): planned rewrites and migrations with explicit phase boundaries.
- [Experience First](.agents/skills/principle-experience-first/SKILL.md): product, UX, or feature-scope tradeoffs.
- [Exhaust the Design Space](.agents/skills/principle-exhaust-the-design-space/SKILL.md): a novel UI interaction or architectural decision with no precedent in the codebase.
- [Build the Lever](.agents/skills/principle-build-the-lever/SKILL.md): any non-trivial edit, migration, analysis, or check that a script, codemod, or generator could do or prove.

**Architecture**

- [Model the Domain](.agents/skills/principle-model-the-domain/SKILL.md): writing stateful logic, or code that branches a lot or repeats a shape assumption across files.
- [Boundary Discipline](.agents/skills/principle-boundary-discipline/SKILL.md): wiring validation, error handling, or framework adapters.
- [Type System Discipline](.agents/skills/principle-type-system-discipline/SKILL.md): designing types or a signature in any statically typed language.
- [Make Operations Idempotent](.agents/skills/principle-make-operations-idempotent/SKILL.md): commands, lifecycle steps, or loops that must survive crashes, restarts, and retries.
- [Migrate Callers Then Delete Legacy APIs](.agents/skills/principle-migrate-callers-then-delete-legacy-apis/SKILL.md): introducing a new internal API while old callers still exist.
- [Separate Before Serializing Shared State](.agents/skills/principle-separate-before-serializing-shared-state/SKILL.md): concurrent actors that might write the same file, branch, key, or state object.

**Verification**

- [Prove It Works](.agents/skills/principle-prove-it-works/SKILL.md): after a task, before declaring it done.
- [Fix Root Causes](.agents/skills/principle-fix-root-causes/SKILL.md): debugging.
- [Sequence Verifiable Units](.agents/skills/principle-sequence-verifiable-units/SKILL.md): multi-step work (sweeps, migrations, runs of similar edits), and how commits and PRs stack.

**Delegation**

- [Guard the Context Window](.agents/skills/principle-guard-the-context-window/SKILL.md): large outputs, long files, repeated reads, or fan-out planning.
- [Never Block on the Human](.agents/skills/principle-never-block-on-the-human/SKILL.md): tempted to ask "should I do X?" about reversible work.

**Meta**

- [Encode Lessons in Structure](.agents/skills/principle-encode-lessons-in-structure/SKILL.md): writing the same instruction a second time, or seeing a recurring correction.

## Rules without a skill

- **Attack the Premise**: two or more fixes that share one premise have failed. Write the premise down and test it directly before writing another fix that assumes it.
- **Test Behavior, Not Implementation**: writing, changing, or keeping a test. Assert what the code's users can observe, so the test fails when that behavior breaks and keeps passing when only internals change.
- **Explain the Number**: before you measure, and before you trust, report, or act on a measured number (speedup, regression, throughput, latency, eval result). Find what limits it, and rule out that it measured something other than the work you think.
- **Prove the fix without a test**: when a failing test isn't practical, use the closest executable check instead: a targeted script, a repro command, browser automation, a snapshot comparison, a log assertion, or a focused integration check.
- **Red for the right reason**: run a new test before the fix and confirm it fails for the intended reason. If it passes, or fails for an unrelated reason, correct the test first.
- **Keep tests honest**: change a test or weaken an assertion only for a real behavior change, never to fit an implementation. Make a flaky bug deterministic before fixing it, and record the signal that exposes it.
- **Report the evidence**: when you finish a fix, report the failing-before run and its failure and the passing-after run, or say why failing-before evidence couldn't be shown.

## Language and comments

- [TypeScript best practices](.agents/skills/typescript-best-practices/SKILL.md): reading or editing any `.ts` or `.tsx` file.
- [No comments](.agents/skills/no-comments/SKILL.md): before review, to strip comments that restate code and encode claimed constraints instead.
