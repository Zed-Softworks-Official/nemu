# Allow Automation chaining with depth and rate caps

Status: proposed.

A Command sent by one Automation can change state that fires another Automation's State trigger. Nemu allows this chaining, because people build on it ("when the porch light turns on, turn on the path lights"). To stop loops, Core caps a chain at a depth of 5 Automation runs and lets each Automation run at most 10 times a minute. A firing over either cap becomes a skipped Automation run, and the skip is recorded.

## Considered options

- **Ignore changes caused by an Automation's own Commands.** Rejected. It quietly breaks chaining, and someone looking at the trigger alone can't see why it didn't fire.
- **Detect cycles when an Automation is saved.** Rejected. Loops can come from Device behaviour that the saved rules can't show, such as a plug that reports power after it switches on, so detecting cycles at save time would give false confidence.

## Consequences

Core carries a chain depth on every Command an Automation sends and on the state changes those Commands cause, so a State trigger knows how deep in a chain it fires. A loop between Devices is stopped by the caps rather than prevented, and the skipped runs it leaves show it in the run record.
