---
name: architect
description: "Sketch types, signatures, and module structure before code, then stay in the loop while implementation fills in. Use for /architect, 'architect this', 'design this', or non-trivial work where jumping to code would lock in the wrong shape."
disable-model-invocation: true
---

# Architect

Repo-owned fork of pstack `architect` at
`cursor/plugins@7a583913eb1b8d1a0ee76753d1a2cf072e7b54f9`. It is not in
`skills-lock.json`; re-sync by hand.

Before writing code, trace every system the change touches, then sketch two different shapes for it (types, signatures, module boundaries) and pick the one where each piece of state has one owner, each task has one way to do it, and callers need to know least. Redesign instead of patching if workarounds repeat.

For a large or contested design, run the **council** skill on it instead of sketching alone.
