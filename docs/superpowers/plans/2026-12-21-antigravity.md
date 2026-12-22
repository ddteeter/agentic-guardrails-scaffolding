# Antigravity CLI implementation plan

Follow [the CLI design](../specs/2026-12-21-antigravity.md).

1. Capture native events in a throwaway checkout with marker instructions,
   a read-only child, failure injection, and two short asynchronous commands.
2. Write red tests for the event bridge, native decisions, generated agents,
   skills, hook merge, failure recovery and isolation.
3. Connect the local CLI and generate consumer assets from the dogfood files.
4. Rebuild and run the focused tests. Pack into a fresh TypeScript repository,
   inspect the plan, apply, verify, and exercise a real failure and correction.
5. Exercise the repository hooks, check drift and existing hosts, and run
   the normal commit gate. Record limitations before PR review.
6. Interrupt and resume a bounded background probe. Compare native behavior
   with recorded starts and exits. Verify a single notification and no retry.
7. Correlate parent launches with child events. Test mismatches, lifecycle
   and sibling isolation. Exercise the structural role in a packed consumer.
8. Probe model selection, child Stop and host execution errors. Add
   integrity checks, sibling identity and a lease-bound self-check.
9. Exercise a supervised timeout with an embedded server. Verify the
   conversation ID, no command replay and the original failure status.
