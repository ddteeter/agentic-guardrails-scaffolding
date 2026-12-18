/**
Loose-rule classification (§2.3). A "loose" rule is one where a check only
loosely pins the fix — a *green* result is easily far from a *good* one — so
it must route to the thorough fixer from attempt 1 rather than let the bottom
tier find the cheapest green path. This is a **safety** mechanism, so the
default classification of well-known tool rules ships in core (generic
knowledge, not house policy); a repo extends it via `looseRules` in
`guardrails.config.json`.

The classification asks one question of a rule, and it is not "which
analyzer produced this": it is **can the obvious mechanical fix be wrong?**
The analyzer-category sets below (test integrity, architecture, mutation,
dead code, duplication) are the cases where the answer is usually yes, but
they are a proxy, not the question --
`BEHAVIOUR_CHANGING_FIX_RULE_NAMES` holds the members that the proxy misses.

Surfaced by the dogfooding live proof: `vitest/expect-expect` /
`sonarjs/no-trivial-assertions` ran at the fast tier, which added a trivial
(constant-folded) assertion that tripped the next rule and churned until
escalation. These are textbook loose rules.
*/

import { DUPLICATION_RULE } from './violation.js';

/**
Rule *names* (the segment after the last `/`) that are loose in any plugin.
*/
const LOOSE_RULE_NAMES = new Set([
  'expect-expect',
  'no-trivial-assertions',
  'assertions-in-tests',
  'no-assertionless-test',
  // sonarjs 4.2.3: `it.each([])`, a test whose body never runs. As with the
  // assertionless rules above, deleting it or inventing a row is green, and
  // which case the author meant is judgment.
  'no-empty-parameterized-test-dataset',
  'no-restricted-imports',
]);

/**
Rule *names* whose obvious mechanical fix is a **behaviour change**.

The classes above are named for what the analyzer CHECKS (test integrity,
architecture, mutation, dead code). This one is named for what the FIX does,
because that is the property routing actually turns on: a plain style rule
can still be a rule where the cheapest green edit silently changes what the
code accepts at runtime, and the analyzer's category says nothing about it.

Measured member: `unicorn/no-null`. The bottom tier rewrote a nullable
column's guard `x == null` (null AND undefined) to `x === undefined` (one of
them), which satisfies the rule, passes lint, and leaves the guard
unreachable for exactly the value it existed to catch. The thorough tier,
handed the same rule on the same line, wrote `typeof x !== 'number'` --
green, and also correct.

The other two share the shape: both fire on what the CHECKER believes the
type to be, and their mechanical fix (delete the condition; rewrite
`x === false` to `!x`) is only equivalent while that belief holds. At a
trust boundary -- parsed JSON, a database row, an env var -- the declared
type is an assertion rather than a fact, and the "unnecessary" check being
deleted is the one thing standing between a lie and a runtime error. (See
the `boundary-validation` guidance for why no lint rule can tell the two
apart.)

Deliberately NOT here: `unicorn/no-await-expression-member`. Its obvious fix
-- bind the awaited value to a local, then read the member -- preserves
behaviour except when the member access sits in a conditionally-evaluated
subexpression (`a && (await b()).c`), where hoisting makes the await
unconditional; and its shipped autofix only rewrites the declarator form
into destructuring, which cannot change behaviour at all. Loose-classing
costs a more expensive model on EVERY occurrence, and this is a frequent
rule with a rare failure. Revisit it if one is ever measured.
*/
const BEHAVIOUR_CHANGING_FIX_RULE_NAMES = new Set([
  'no-null',
  'no-unnecessary-condition',
  'no-unnecessary-boolean-literal-compare',
  // typescript-eslint 8.74, the same belief-about-a-type shape: a value not
  // proven to be in the enum. The rule flags the `as` cast too, so the green
  // edits left are validating -- which decides what an out-of-range value
  // does -- or declaring the source enum-typed, which at a trust boundary
  // moves the lie upstream.
  'no-unsafe-enum-assignment',
  // sonarjs 4.2.3. Its own alternatives, `x.trim()` for `$.trim(x)` and
  // `xs.indexOf(v)` for `$.inArray(v, xs)`, throw on the null or undefined
  // jQuery answered with '' or -1.
  'prefer-native-jquery-alternative',
  // unicorn 80 widened it to `x ?? d` / `x || d` reads. Its fix is a
  // suggestion that makes the fallback a default, and a default applies to
  // `undefined` alone: `??` also caught `null`, `||` every falsy value. The
  // rule's docs say so. Typed linting skips what the types admit, which is
  // the `no-unnecessary-condition` shape above: at a trust boundary the type
  // is the claim. Not measured in a fixer run yet; classed by the question.
  'prefer-default-parameters',
  // SwiftLint (GR-07). Each fires on code that says "this cannot fail", and
  // the cheapest green edit decides what happens when it does: `x!` to
  // `x ?? 0`, `try!` to `try?` (the error is swallowed), `as!` to `as?`
  // with a default, `T!` to `T?` with a force at the use, `Bool?` to `Bool`
  // (three states to two). Not measured in a fixer run yet; classed by the
  // question above. Held to SwiftLint's own rule list by the live suite
  // (`swiftlint rules <id>`, see `test/swift-tools/scenarios.ts`).
  'force_unwrapping',
  'force_try',
  'force_cast',
  'implicitly_unwrapped_optional',
  'discouraged_optional_boolean',
]);

/**
Plugin/tool prefixes whose rules are loose as a family.
*/
const LOOSE_PREFIXES = [
  'boundaries/',
  'stryker/',
  'knip/',
  'dependency-cruiser/',
  // Duplication. "Delete one copy" and "extract into the wrong shape" are both
  // green and both wrong; whether two sites should be unified depends on
  // whether their behaviour must evolve together, which is judgment the fast
  // tier does not spend.
  'fallow/',
  // The same judgment for Swift, where the detector is jscpd.
  'jscpd/',
  // Swift tests and the coverage floor (GR-09). The cheapest green fix of a
  // failing test is to weaken it, and of an unrun region a test that runs
  // the code and asserts nothing.
  'swift-test/',
  // The Swift supply-chain gate (GR-08). Its findings are about what the
  // stack allows, and the cheapest green edit is to allow it: loosen a
  // requirement, or add an allowlist entry that is the owner's to add.
  'spm-lock/',
  // Swift dead code (GR-08), as `knip/` is: deleting what is reached in a
  // way the indexer cannot see is green and wrong.
  'periphery/',
  // Swift architecture (GR-08), as `dependency-cruiser/` is: where the
  // code that needs a forbidden module should move is judgment.
  'swift-imports/',
  // Swift mutants (GR-15), as `stryker/` is: an assertion that passes
  // against the mutant is green and proves nothing.
  'swift-mutate/',
];

/**
Cross-cutting patterns (e.g. Java tools embed the tool name in the id).
*/
const LOOSE_PATTERNS = [/archunit/i, /\bpitest\b/i, /\bdescartes\b/i];

/**
The bare rule name: `no-console` from `eslint/no-console`, and `TS2322`
unchanged.

Branchless on purpose. The guard this replaced (`slash === -1 ? ruleId :
...`) had an unkillable mutant in it: `lastIndexOf` answers -1 when there is
no slash, and `slice(-1 + 1)` is `slice(0)`, which is the whole string -- so
removing the guard changes no output for any input. Deleting the branch is
the honest fix; a suppression would have been recording that we could not
tell the difference.
*/
function ruleName(ruleId: string): string {
  return ruleId.slice(ruleId.lastIndexOf('/') + 1);
}

/**
The generic, ships-in-core default: is this a known loose-class rule?
*/
export function isBuiltinLoose(ruleId: string): boolean {
  return (
    LOOSE_RULE_NAMES.has(ruleName(ruleId)) ||
    BEHAVIOUR_CHANGING_FIX_RULE_NAMES.has(ruleName(ruleId)) ||
    LOOSE_PREFIXES.some((prefix) => ruleId.startsWith(prefix)) ||
    LOOSE_PATTERNS.some((pattern) => pattern.test(ruleId))
  );
}

/**
Is this a structural finding: one whose fix removes a copy rather than
edits a line (#287)? Such a finding goes to the structural fixer, which may
delete the copy and add a shared module; the line-level fixers may do
neither.

fallow's clone group only. Swift's `jscpd/code-duplication` is not one: the
evidence check that tells a removed copy from a reshaped one reads fallow's
clone record, so a jscpd clone stays with the thorough fixer. Not
repo-configurable yet.
*/
export function isStructural(ruleId: string): boolean {
  return ruleId === DUPLICATION_RULE;
}

/**
Build the gate's `isLoose` predicate: the built-in default OR-ed with the
repo's own exact rule-ids from `looseRules`.
*/
export function makeIsLoose(
  repoLooseRules: readonly string[],
): (violation: { ruleId: string }) => boolean {
  const repo = new Set(repoLooseRules);
  return (violation) =>
    isBuiltinLoose(violation.ruleId) || repo.has(violation.ruleId);
}
