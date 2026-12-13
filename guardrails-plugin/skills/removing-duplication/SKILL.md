---
name: removing-duplication
description: Use when verify reports `fallow/code-duplication` or the gate reports `guardrails/clone-reshaped`, or when deciding whether to extract duplicated code. Covers deciding whether the copies should change together, finding a home for the shared code, keeping the dependency direction legal, moving tests with the code, what does not count as a fix, and the sanction route for accidental similarity.
---

# Removing duplication

A clone finding names two or more blocks that the detector reads as the same
code. Fixing it means a copy goes away: the sites call one shared piece of code,
or one site calls the other. The gate records every clone group it blocks on,
and when the group stops being reported it checks the files for a removed copy.
If both copies are still there, it raises `guardrails/clone-reshaped`.

## 1. Decide first: should these copies change together?

Ask what happens when one copy's behaviour has to change. If the other copy
must change with it, the duplication is real: extract it. If the two would
reasonably drift apart (they describe different things and only happen to look
alike today), the similarity is accidental. Stop here and take the sanction
route below. Do not extract code that only looks the same.

## 2. Find a home before making one

Look for an existing place for the shared code, in this order:

1. A module both sites already import.
2. A module one site owns that the other site may depend on. Export the code
   from there, or have one site call the other's function.
3. A new module, only when neither of those exists.

Where the gate names the `guardrail-refactorer` agent, the refactorer may
create it: up to 3 new source or test files per fix loop, outside the files
the manifest names. Outside those files it may also insert lines into an
existing file, such as an import or an export, and nothing else. A fix that
needs a line already there changed or removed, outside the manifest, goes
back to the main agent, which makes that change itself: it affects callers
the manifest does not know about.

## 3. Keep the dependency direction legal

The site that gains an import must be allowed to depend on the module it now
imports. Do not make a lower layer import a higher one, and do not create an
import cycle. If the only home would break the direction, put the shared code
lower, in a module both sides may import.

## 4. Move or add tests with the code

The shared code needs tests where it now lives. Move the tests that covered
each copy, or write them, so every branch of the extracted code is asserted.
A new module is mutation-tested like any other file, and coverage through its
callers alone often leaves survivors.

## 5. What is not a fix

Each of these breaks the detector's match and leaves both copies in place:

- reordering lines or statements,
- renaming variables, parameters or functions,
- hoisting constants or literals out of one copy,
- wrapping an unchanged body in a new function or callback,
- moving each copy into its own local helper.

The gate checks that a copy was removed, so these come back as
`guardrails/clone-reshaped`. Editing a copy until the match breaks is not a
fix.

## 6. The sanction route

When the similarity is accidental, restore the original code first: undo any
reshaping, so the finding the developer sees is the real one. Then ask the
developer for a sanction, as the project's `CLAUDE.md` describes.
`guardrails sanction` prints the exact entry to bring them. Tell them why the
copies should not change together and what stops being checked once the
exemption is granted. Add neither the `fallow-ignore` comment nor the
`guardrails.config.json` entry until the developer approves it.
