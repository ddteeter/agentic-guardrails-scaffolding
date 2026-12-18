/**
The normalized violation contract — the linchpin of the guardrail system.

Every check, in every language, funnels into this one schema so that
rule-ID tallying is deterministic and language-agnostic. Adapters
(eslint, tsc, knip, pmd, pitest, ...) are responsible for mapping their
native output into `Violation[]`.
*/

import type { StackPackId } from './packs/pack.js';

/**
A violation is either a hard failure (`error`) or advisory (`warn`).
*/
export type Severity = 'error' | 'warn';

/**
What a run adds to each violation in a repository that configures
`stacks`. Its own interface rather than one more optional member of
`Violation`: with a fifth optional member the `dupes` analyzer read
`Violation` and the unrelated `HookInput` as a 71-line clone of each
other (two interfaces whose member lists rhyme), and the stamp is a
separate fact from the contract an adapter fills in anyway.
*/
interface StackStamp {
  /**
  The pack whose analyzer produced this (`typescript`, `swift`). Absent
  in a repository with no `stacks` key, which therefore reads exactly the
  violations it always has.
  */
  stack?: StackPackId;
}

export interface Violation extends StackStamp {
  /**
  Stable, namespaced id, e.g. `ts/no-assertionless-test`.
  */
  ruleId: string;
  /**
  Repo-relative path.
  */
  file: string;
  /**
  1-indexed line, when the tool reports one.
  */
  line?: number;
  message: string;
  severity: Severity;
  /**
  `true` → belongs to the silent PostToolUse autofix class.
  */
  fixable: boolean;
  /**
  The producing tool, e.g. `eslint` | `tsc` | `knip` | `pmd`.
  */
  tool: string;
  /**
  Workspace/module id in monorepos; `undefined` in single-repo layouts.
  */
  package?: string;
  /**
  Repo-relative paths of the test files that import this violation's file,
  when any do.
  
  Carried ON the violation for the same reason `guidance` is: the manifest
  is the one channel every runtime shares, and a fixer that must strengthen
  a test has to find it first. Two recorded fixer runs failed at exactly
  that step — one guessing filenames that did not exist, one paging a
  4000-line file by eye (plan.md, "fixer-loop hardening").
  
  Absent when nothing imports the file, and absent on a violation that is
  already in a test file.
  */
  relatedTests?: readonly string[];
  /**
  Repo-relative path to guidance for this violation class, when one exists.
  Carried ON the violation so it survives into the manifest the fixer reads —
  that is the only channel every runtime shares. Instruction files, skills and
  index docs are all per-surface and cooperative; this is neither.
  */
  guidance?: string;
  /**
  An npm lockfile makes a clean reinstall possible in this checkout.
  */
  hasNpmLock?: true;
}

/**
Rule id the gate raises for a suppression the fix loop ADDED — the one
violation class whose resolution may legitimately be a config grant rather
than a code change.

Named here, in the shared contract module, rather than spelled as a literal
at each end: the gate emits it and `guardrails sanction` selects on it to
derive the grant entry, so the two must not be able to drift apart.
*/
export const ADDED_SUPPRESSION_RULE = 'guardrails/added-suppression';

/**
Rule id the gate raises when a clone group it blocked on stopped being
reported while every copy is still there (#287): one copy was edited until
the match broke. Named here because the gate raises it and routes on it,
and the guidance index maps it, so the spellings must not drift apart.
*/
export const CLONE_RESHAPED_RULE = 'guardrails/clone-reshaped';

/**
Rule id of the advisory a rung raises for a changed file it did NOT mutate
because the machine-wide mutation lock was busy. `verify` emits it and the
commit gate counts it to say what was left unmeasured (#229), so it is named
once here for the same reason `ADDED_SUPPRESSION_RULE` is.
*/
export const MUTATION_DEFERRED_RULE = 'guardrails/mutation-deferred';

/**
Rule id of a duplication finding: fallow's own id for a clone group, which
the `dupes` analyzer emits verbatim. Named here because the gate's pointer
reads it too -- a duplication fix is the one that can need a file the fixer
may not create -- and the two must not drift apart.
*/
export const DUPLICATION_RULE = 'fallow/code-duplication';

/**
Rule id of a staged file whose content on disk is not what is staged.
`verify` raises it at the commit rung and the commit pointers read it: it is
about the index, which no fixer can touch, so a block for it alone must not
send the agent to one.
*/
export const STAGED_DIFFERS_RULE = 'guardrails/staged-differs';

const SEVERITIES = new Set<Severity>(['error', 'warn']);

function isSeverity(value: unknown): value is Severity {
  // Equivalent mutant on the typeof half: SEVERITIES holds only the strings
  // 'error' and 'warn', so `has(x)` can only be true when x IS a string.
  // Stryker disable next-line ConditionalExpression
  return typeof value === 'string' && SEVERITIES.has(value as Severity);
}

function isNonEmptyString(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0;
}

/** The always-present string fields. `ruleId`/`file` must also be non-empty —
an empty id would collapse distinct rules into one recurrence bucket. */
function hasRequiredFields(v: Record<string, unknown>): boolean {
  return (
    isNonEmptyString(v.ruleId) &&
    isNonEmptyString(v.file) &&
    typeof v.message === 'string' &&
    typeof v.tool === 'string' &&
    typeof v.fixable === 'boolean' &&
    isSeverity(v.severity)
  );
}

/**
Optional fields: absent is fine, present-but-wrongly-typed is not.
*/
function hasValidOptionalFields(v: Record<string, unknown>): boolean {
  return (
    (v.line === undefined || typeof v.line === 'number') &&
    (v.package === undefined || typeof v.package === 'string') &&
    (v.guidance === undefined || typeof v.guidance === 'string') &&
    (v.relatedTests === undefined || isStringArray(v.relatedTests))
  );
}

function isStringArray(value: unknown): boolean {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === 'string')
  );
}

/**
Runtime validator — a type guard for a single violation.
*/
export function isViolation(value: unknown): value is Violation {
  // Equivalent mutant on the typeof half: `value === null` still catches null,
  // and a primitive that slips past is rejected field-by-field below
  // ('str'.ruleId is undefined).
  // Stryker disable next-line ConditionalExpression
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const v = value as Record<string, unknown>;
  return hasRequiredFields(v) && hasValidOptionalFields(v);
}

/**
`verify` exits non-zero when any error-severity violation exists.
*/
/**
Fill one optional key on every violation that lacks it, from `derive`.
Violations that already carry the key are left alone, and one whose derived
value is `undefined` gets no key at all: absent means "not computed", which
is not the same claim as an empty value. Idempotent by construction, so it
is safe to apply at every layer that attributes violations.
*/
export function withDerived(
  violations: readonly Violation[],
  key: 'guidance' | 'package',
  derive: (violation: Violation) => string | undefined,
): Violation[] {
  return violations.map((violation) => {
    if (violation[key] !== undefined) {
      return violation;
    }
    const value = derive(violation);
    return value === undefined ? violation : { ...violation, [key]: value };
  });
}

export function hasErrors(violations: readonly Violation[]): boolean {
  return violations.some((v) => v.severity === 'error');
}

/**
The violations that BLOCK: the error-severity ones. A warning is printed
for whoever is reading, and is neither counted in a block's pointer nor
written to the manifest a fixer is handed -- there is nothing in it to fix.
*/
export function blockingViolations(
  violations: readonly Violation[],
): Violation[] {
  return violations.filter((violation) => violation.severity === 'error');
}

/**
The violations that do NOT block: the advisories. Printed where there is a
terminal to print them to; where there is only a pointer, counted in it, so
that a warning set aside from the manifest is not set aside from view.
*/
export function advisoryViolations(
  violations: readonly Violation[],
): Violation[] {
  return violations.filter((violation) => violation.severity !== 'error');
}

/**
Recurrence memory keys on `package:ruleId` in workspace layouts so a
recurring mistake in one package isn't diluted across the repo; on the
bare `ruleId` in single-repo layouts.
*/
export function recurrenceKey(violation: Violation): string {
  return violation.package === undefined
    ? violation.ruleId
    : `${violation.package}:${violation.ruleId}`;
}

export const PEER_RANGE_RULE = 'guardrails/peer-range-violation';
export const INSTALL_REMEDY =
  'Check the installed dependencies against the lockfile. For a stale npm install, run `npm ci` in the affected checkout. If the peer conflict persists, resolve the incompatible versions.';

export const UNCHECKED_TYPESCRIPT_RULE = 'guardrails/tsc-unchecked';

/**
An install or project configuration change is outside the fixer's scope.
Resolve it before asking a fixer to work on the remaining diagnostics.
*/
export function setupRemedy(
  violations: readonly Violation[],
  hasSession = true,
): string | undefined {
  const peer = violations.find((entry) => entry.ruleId === PEER_RANGE_RULE);
  if (peer?.hasNpmLock) return INSTALL_REMEDY;
  // Without an npm lockfile there is no clean-install step. Keep the
  // ordinary version-range diagnostic in standalone Git hooks. A confined
  // agent still needs the main session to edit the dependency declarations.
  if (peer && hasSession)
    return 'Check installed dependencies against package.json and resolve incompatible versions.';
  return violations.find((entry) => entry.ruleId === UNCHECKED_TYPESCRIPT_RULE)
    ?.message;
}
