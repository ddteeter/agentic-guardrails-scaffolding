import { describe, expect, it } from 'vitest';
import { LOOSE_SWIFTLINT_RULES } from './swift-tools/scenarios.js';

import {
  isBuiltinLoose,
  isStructural,
  makeIsLoose,
} from '../src/loose-rules.js';

describe('isBuiltinLoose', () => {
  it('classifies test-integrity rules as loose (a green assertion is easily not good)', () => {
    expect(isBuiltinLoose('vitest/expect-expect')).toBe(true);
    expect(isBuiltinLoose('sonarjs/no-trivial-assertions')).toBe(true);
    expect(isBuiltinLoose('sonarjs/assertions-in-tests')).toBe(true);
    expect(isBuiltinLoose('ts/no-assertionless-test')).toBe(true);
  });

  it('classifies an empty parameterized dataset as loose, as an assertionless test is', () => {
    // sonarjs 4.2.3: `it.each([])` registers a test whose body never runs.
    // The cheapest green edits are deleting the test or inventing a row, and
    // which case the author meant to cover is judgment.
    expect(isBuiltinLoose('sonarjs/no-empty-parameterized-test-dataset')).toBe(
      true,
    );
  });

  it('classifies architecture / mutation / dead-code families as loose', () => {
    expect(isBuiltinLoose('boundaries/element-types')).toBe(true);
    expect(isBuiltinLoose('java/archunit/layer-access')).toBe(true);
    expect(isBuiltinLoose('stryker/survived-mutant')).toBe(true);
    expect(isBuiltinLoose('knip/unused-export')).toBe(true);
  });

  it('classifies an unexamined timeout as loose (#254)', () => {
    // The cheapest green edit is wrong two ways: a test that passes without
    // asserting the loop's behaviour, or a loop reshaped until it stops
    // timing out. Both make the finding go away and prove nothing.
    expect(isBuiltinLoose('stryker/timeout-unexamined')).toBe(true);
  });

  it('classifies duplication as loose (a green dedupe is easily not a good one)', () => {
    // "Delete one copy" and "extract into the wrong shape" are both green and
    // both wrong; the right answer depends on whether the two sites should
    // evolve together, which is exactly the judgment the fast tier skips.
    expect(isBuiltinLoose('fallow/code-duplication')).toBe(true);
    expect(isBuiltinLoose('jscpd/code-duplication')).toBe(true);
  });

  it('classifies the complexity ids as loose (where to split is judgment)', () => {
    // The tempting mechanical "fix" fallow itself suggests is a
    // `fallow-ignore-next-line complexity` suppression, and a green split can
    // still cut a function along the wrong seam -- so these route to the
    // thorough fixer from attempt 1.
    expect(isBuiltinLoose('fallow/high-cyclomatic-complexity')).toBe(true);
    expect(isBuiltinLoose('fallow/high-cognitive-complexity')).toBe(true);
    expect(isBuiltinLoose('fallow/high-complexity')).toBe(true);
  });

  it('classifies behaviour-changing mechanical fixes as loose', () => {
    // Not analyzer categories -- plain lint rules whose *obvious* mechanical
    // fix is a behaviour change. `unicorn/no-null` is the measured one: the
    // cheap tier rewrote a `== null` guard (null AND undefined) to
    // `=== undefined` (one of them), leaving the guard unreachable for exactly
    // the value it existed to catch.
    expect(isBuiltinLoose('unicorn/no-null')).toBe(true);
    expect(isBuiltinLoose('@typescript-eslint/no-unnecessary-condition')).toBe(
      true,
    );
    expect(
      isBuiltinLoose(
        '@typescript-eslint/no-unnecessary-boolean-literal-compare',
      ),
    ).toBe(true);
  });

  it('classifies a fallback-to-default rewrite as behaviour-changing', () => {
    // unicorn 80 widened `prefer-default-parameters` to `x ?? d` and `x || d`
    // reads. Its only fix is a suggestion that turns the fallback into a
    // default, which applies to `undefined` alone: `??` also caught `null`,
    // `||` every falsy value. The rule's own docs say the suggestion can
    // change behaviour. With type information it skips the cases the types
    // admit -- but at a trust boundary the type is the claim being relied on,
    // the `no-unnecessary-condition` shape.
    expect(isBuiltinLoose('unicorn/prefer-default-parameters')).toBe(true);
  });

  it('classifies behaviour-changing rules under any plugin namespace', () => {
    // Repos alias plugin namespaces (`ts` for `@typescript-eslint`), so the
    // class matches on the rule *name*, as the test-integrity names do.
    expect(isBuiltinLoose('ts/no-unnecessary-condition')).toBe(true);
  });

  it('classifies an unproven enum value as loose: every green fix decides the invalid case', () => {
    // typescript-eslint 8.74. The rule also flags the `as Level` assertion,
    // so the green edits left are validating (and choosing what happens to
    // an out-of-range value) or declaring the source enum-typed, which at a
    // trust boundary moves the lie upstream rather than removing it.
    expect(isBuiltinLoose('@typescript-eslint/no-unsafe-enum-assignment')).toBe(
      true,
    );
  });

  it('classifies the native-for-jQuery rewrite as loose: jQuery is null-safe', () => {
    // sonarjs 4.2.3. `$.trim(x)` to `x.trim()` and `$.inArray(v, xs)` to
    // `xs.indexOf(v)` are the rule's own alternatives, and both throw on the
    // null or undefined that jQuery answered with `''` or `-1`.
    expect(isBuiltinLoose('sonarjs/prefer-native-jquery-alternative')).toBe(
      true,
    );
  });

  it.each(LOOSE_SWIFTLINT_RULES)(
    'classifies swiftlint/%s as loose: its obvious fix changes what the code does',
    (rule) => {
      // `x!` to `x ?? 0`, `try!` to `try?`, `as!` to `as?` with a default,
      // `T!` to `T?`, `Bool?` to `Bool`: each is green, and each decides what
      // happens to the value the code could not get.
      expect(isBuiltinLoose(`swiftlint/${rule}`)).toBe(true);
    },
  );

  it('classifies a failing Swift test and the coverage floor as loose', () => {
    expect(isBuiltinLoose('swift-test/failed')).toBe(true);
    expect(isBuiltinLoose('swift-test/uncovered-region')).toBe(true);
    expect(isBuiltinLoose('swift-test/untested-target')).toBe(true);
  });

  it('classifies a surviving Swift mutant as loose, as a Stryker one is', () => {
    expect(isBuiltinLoose('swift-mutate/survived')).toBe(true);
    expect(isBuiltinLoose('swift-mutate/baseline-failed')).toBe(true);
    // Its obvious green fix is a disable directive, which is the owner's.
    expect(isBuiltinLoose('swift-mutate/build-timeout')).toBe(true);
  });

  it('classifies the Swift supply-chain gate as loose, and the settings gate not', () => {
    expect(isBuiltinLoose('spm-lock/not-allowlisted')).toBe(true);
    expect(isBuiltinLoose('spm-lock/branch-pin')).toBe(true);
    expect(isBuiltinLoose('periphery/unused')).toBe(true);
    expect(isBuiltinLoose('swift-imports/domain-has-no-ui')).toBe(true);
    // A missing strict setting has one fix, and it is the right one.
    expect(isBuiltinLoose('swift-settings/missing')).toBe(false);
  });

  it('leaves SwiftLint’s style rules and SwiftFormat to the fast tier', () => {
    expect(isBuiltinLoose('swiftlint/trailing_comma')).toBe(false);
    expect(isBuiltinLoose('swiftlint/line_length')).toBe(false);
    expect(isBuiltinLoose('swiftformat/indent')).toBe(false);
    expect(isBuiltinLoose('swift-build/error')).toBe(false);
  });

  it('leaves tight, well-pinned rules to the fast tier', () => {
    expect(isBuiltinLoose('no-console')).toBe(false);
    expect(isBuiltinLoose('@typescript-eslint/no-unused-vars')).toBe(false);
    expect(isBuiltinLoose('prettier/prettier')).toBe(false);
    expect(isBuiltinLoose('TS2322')).toBe(false);
    // Deliberately tight: `unicorn/no-await-expression-member`'s obvious fix
    // (bind the awaited value to a local, then read the member) preserves
    // behaviour everywhere except a conditionally-evaluated subexpression,
    // and its shipped autofix is a destructuring rewrite that cannot change
    // behaviour at all. Common rule, rare failure -- not worth the tier.
    expect(isBuiltinLoose('unicorn/no-await-expression-member')).toBe(false);
    // Considered in the sonarjs 4.2.3 / typescript-eslint 8.74 review and
    // left tight: each one's obvious fix keeps what the code does at runtime.
    // vi.mock is hoisted wherever it is written, so moving it to module
    // scope changes nothing; a duplicate parameterized row tests nothing its
    // twin does not; axios.all is Promise.all.
    expect(isBuiltinLoose('sonarjs/vitest-mock-at-module-scope')).toBe(false);
    expect(isBuiltinLoose('sonarjs/no-duplicate-parameterized-test-case')).toBe(
      false,
    );
    expect(isBuiltinLoose('sonarjs/prefer-native-axios-alternative')).toBe(
      false,
    );
  });
});

describe('isStructural', () => {
  it('is true for a fallow clone group: its fix removes a copy (#287)', () => {
    expect(isStructural('fallow/code-duplication')).toBe(true);
  });

  it('is false for everything else, loose or not', () => {
    // Swift's clone rule stays with the thorough fixer: the refactorer's
    // evidence check reads fallow's clone record only.
    expect(isStructural('jscpd/code-duplication')).toBe(false);
    expect(isStructural('guardrails/clone-reshaped')).toBe(false);
    expect(isStructural('stryker/survived')).toBe(false);
    expect(isStructural('fallow/high-cyclomatic-complexity')).toBe(false);
    expect(isStructural('code-duplication')).toBe(false);
  });
});

describe('makeIsLoose', () => {
  it('routes built-in loose rules regardless of repo config', () => {
    const isLoose = makeIsLoose([]);
    expect(isLoose({ ruleId: 'vitest/expect-expect' })).toBe(true);
    expect(isLoose({ ruleId: 'no-console' })).toBe(false);
  });

  it('extends the built-in set with exact repo rule-ids', () => {
    const isLoose = makeIsLoose(['house/no-raw-sql']);
    expect(isLoose({ ruleId: 'house/no-raw-sql' })).toBe(true);
    expect(isLoose({ ruleId: 'house/other' })).toBe(false);
  });
});
