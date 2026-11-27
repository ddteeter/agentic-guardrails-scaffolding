/**
 * The Swift tool runs this repository records and re-checks.
 *
 * Each scenario is a tiny package, held as strings and written to a
 * temporary directory at run time, plus the one command run in it. Strings
 * rather than checked-in `.swift` files for the reason the parity fixtures
 * are JSON: the diff auditor reads every added `.swift` file, and a fixture
 * whose point is a force cast would block the commit that adds it.
 *
 * Two suites read this list. `SWIFT_RECORD=1 npm run test:swift-live` runs
 * every scenario through the real tool and writes what it said to
 * `fixtures/swift-tools/<name>.json`; the adapters' unit tests, in the
 * default suite, read those recordings and need no toolchain. Without
 * `SWIFT_RECORD`, the live suite runs the same scenarios and holds each
 * adapter's reading of the real output to its reading of the recording.
 */

export type ScenarioTool =
  | 'swift'
  | 'swiftlint'
  | 'swiftformat'
  | 'ast-grep'
  | 'periphery'
  | 'xcodegen'
  | 'xcbeautify';

export interface Scenario {
  name: string;
  /**
  Whose version the recording notes, and the binary that is run.
  */
  tool: ScenarioTool;
  args: readonly string[];
  /**
  Repo-relative files to write before running, by path.
  */
  files: Readonly<Record<string, string>>;
  /**
   * `xcode` (the default) runs with the pinned Xcode as `DEVELOPER_DIR`;
   * `no-xcode` with an empty directory in its place, the shape of a machine
   * whose active developer directory is the Command Line Tools.
   */
  developerDir?: 'xcode' | 'no-xcode';
  /**
   * The tool prints its stdout lines in an order that differs from run to
   * run (ast-grep's `--json=stream`), so the recording holds them sorted.
   */
  hasUnorderedOutput?: true;
}

const MANIFEST = `// swift-tools-version: 6.2
import PackageDescription

let package = Package(
  name: "Demo",
  products: [.library(name: "Demo", targets: ["Demo"])],
  targets: [
    .target(
      name: "Demo",
      swiftSettings: [.treatAllWarnings(as: .error)]
    ),
    .testTarget(name: "DemoTests", dependencies: ["Demo"]),
  ]
)
`;

const TIER = `public func tier(_ spend: Int) -> String {
    if spend >= 1000 {
        return "gold"
    }
    return "bronze"
}
`;

const TIER_TESTS = `import Testing
@testable import Demo

@Test func gold() {
    #expect(tier(1000) == "gold")
}
`;

/**
A package that builds and passes its tests.
*/
const PACKAGE: Readonly<Record<string, string>> = {
  'Package.swift': MANIFEST,
  'Sources/Demo/Tier.swift': TIER,
  'Tests/DemoTests/TierTests.swift': TIER_TESTS,
};

const BUILD_ARGS = [
  'build',
  '--build-tests',
  '-Xswiftc',
  '-diagnostic-style=llvm',
] as const;

const LINT_CONFIG = `opt_in_rules:
  - force_unwrapping
`;

const LINTED = `public func lint(_ value: Any, _ text: String?) -> Int {
    let number = value as! Int
    return number + text!.count
}
`;

const UNFORMATTED = `public func shout(_ text: String) -> String {
  return text.uppercased()
}
`;

const SG_CONFIG = `ruleDirs:
  - rules
`;

const NO_PRINT_RULE = `id: no-print
language: swift
severity: error
message: Use the logger, not print.
rule:
  pattern: print($$$ARGS)
`;

const NO_DUMP_RULE = `id: no-dump
language: swift
severity: warning
message: dump is for the debugger.
rule:
  pattern: dump($$$ARGS)
`;

/**
 * One finding left standing of each severity, one suppressed in each live
 * form, one suppression that suppresses nothing, and two that look like
 * suppressions and are not.
 */
const PRINTING = `public func shout() {
    print("a")
    dump("b")
    // ast-grep-ignore
    print("c")
    // ast-grep-ignore: no-print
    print("d")
    print("e") // ast-grep-ignore
    /* ast-grep-ignore */
    print("f")
    // ast-grep-ignore: no-such-rule
    print("g")
    // TODO ast-grep-ignore
    print("h")
    let text = "// ast-grep-ignore"
    print(text)
}
`;

/**
A directive on line 1, then a blank line: the whole file is suppressed.
*/
const FILE_SUPPRESSED = `// ast-grep-ignore

public func quiet() {
    print("z")
}
`;

const AST_GREP_PROJECT: Readonly<Record<string, string>> = {
  'sgconfig.yml': SG_CONFIG,
  'rules/no-print.yml': NO_PRINT_RULE,
  'rules/no-dump.yml': NO_DUMP_RULE,
};

/**
 * One package with a known finding for each analyzer, for the live suite's
 * end-to-end run of the pack (`swift-live/pack.live.ts`).
 */
export const LIVE_PACKAGE: Readonly<Record<string, string>> = {
  ...PACKAGE,
  ...AST_GREP_PROJECT,
  '.swiftlint.yml': LINT_CONFIG,
  'Sources/Demo/Broken.swift': `public func broken() -> Int {
    return "x"
}
`,
  'Sources/Demo/Lint.swift': LINTED,
  'Sources/Demo/Shout.swift': UNFORMATTED,
  'Sources/Demo/Printing.swift': PRINTING,
};

/**
 * The SwiftLint rules `loose-rules.ts` names (the behaviour-changing-fix
 * class). `swiftlint rules <id>` exits 0 for a rule that exists and 1 for
 * one that does not, so each of these recordings is the id-existence drift
 * check `test/drift/registry.test.ts` makes for the ESLint plugins: a
 * SwiftLint release that renames one fails the live suite.
 */
export const LOOSE_SWIFTLINT_RULES = [
  'force_unwrapping',
  'force_try',
  'force_cast',
  'implicitly_unwrapped_optional',
  'discouraged_optional_boolean',
] as const;

export const SCENARIOS: readonly Scenario[] = [
  ...LOOSE_SWIFTLINT_RULES.map((rule): Scenario => ({
    name: `swiftlint-rule-${rule}`,
    tool: 'swiftlint',
    args: ['rules', rule],
    files: {},
  })),
  { name: 'swift-version', tool: 'swift', args: ['--version'], files: {} },
  {
    name: 'swift-build-clean',
    tool: 'swift',
    args: BUILD_ARGS,
    files: PACKAGE,
  },
  {
    name: 'swift-build-type-error',
    tool: 'swift',
    args: BUILD_ARGS,
    files: {
      ...PACKAGE,
      'Sources/Demo/Broken.swift': `public func broken() -> Int {
    return "x"
}
`,
    },
  },
  {
    name: 'swift-build-warning-as-error',
    tool: 'swift',
    args: BUILD_ARGS,
    files: {
      ...PACKAGE,
      'Sources/Demo/Unused.swift': `public func unused() -> Int {
    let spare = 3
    return 1
}
`,
    },
  },
  {
    name: 'swift-build-test-target-error',
    tool: 'swift',
    args: BUILD_ARGS,
    files: {
      ...PACKAGE,
      'Tests/DemoTests/BadTests.swift': `import Testing
@testable import Demo

@Test func bad() {
    let count: Int = "one"
    #expect(count == 1)
}
`,
    },
  },
  {
    name: 'swift-build-manifest-error',
    tool: 'swift',
    args: BUILD_ARGS,
    files: { ...PACKAGE, 'Package.swift': `${MANIFEST}let broken = \n` },
  },
  {
    name: 'swiftlint-version',
    tool: 'swiftlint',
    args: ['version'],
    files: {},
  },
  {
    name: 'swiftlint-findings',
    tool: 'swiftlint',
    args: [
      'lint',
      '--reporter',
      'json',
      '--quiet',
      '--force-exclude',
      'Sources/Demo/Lint.swift',
      'Sources/Demo/Tier.swift',
    ],
    files: {
      '.swiftlint.yml': LINT_CONFIG,
      'Sources/Demo/Lint.swift': LINTED,
      'Sources/Demo/Tier.swift': TIER,
    },
  },
  {
    name: 'swiftlint-warning-only',
    tool: 'swiftlint',
    args: [
      'lint',
      '--reporter',
      'json',
      '--quiet',
      '--force-exclude',
      'Sources/Demo/Unwrap.swift',
    ],
    files: {
      '.swiftlint.yml': LINT_CONFIG,
      'Sources/Demo/Unwrap.swift': `public func size(_ text: String?) -> Int {
    return text!.count
}
`,
    },
  },
  {
    name: 'swiftlint-clean',
    tool: 'swiftlint',
    args: [
      'lint',
      '--reporter',
      'json',
      '--quiet',
      '--force-exclude',
      'Sources/Demo/Tier.swift',
    ],
    files: {
      '.swiftlint.yml': LINT_CONFIG,
      'Sources/Demo/Tier.swift': TIER,
    },
  },
  {
    name: 'swiftlint-no-xcode',
    tool: 'swiftlint',
    args: ['lint', '--reporter', 'json', '--quiet', 'Sources/Demo/Tier.swift'],
    files: { 'Sources/Demo/Tier.swift': TIER },
    developerDir: 'no-xcode',
  },
  {
    name: 'swiftformat-version',
    tool: 'swiftformat',
    args: ['--version'],
    files: {},
  },
  {
    name: 'swiftformat-findings',
    tool: 'swiftformat',
    args: [
      'Sources/Demo/Shout.swift',
      'Sources/Demo/Tier.swift',
      '--lint',
      '--reporter',
      'json',
      '--quiet',
    ],
    files: {
      'Sources/Demo/Shout.swift': UNFORMATTED,
      'Sources/Demo/Tier.swift': TIER,
    },
  },
  {
    name: 'swiftformat-clean',
    tool: 'swiftformat',
    args: [
      'Sources/Demo/Tier.swift',
      '--lint',
      '--reporter',
      'json',
      '--quiet',
    ],
    files: { 'Sources/Demo/Tier.swift': TIER },
  },
  {
    name: 'ast-grep-version',
    tool: 'ast-grep',
    args: ['--version'],
    files: {},
  },
  {
    name: 'ast-grep-findings',
    tool: 'ast-grep',
    args: [
      'scan',
      '--json=stream',
      'Sources/Demo/Printing.swift',
      'Sources/Demo/Quiet.swift',
    ],
    hasUnorderedOutput: true,
    files: {
      ...AST_GREP_PROJECT,
      'Sources/Demo/Printing.swift': PRINTING,
      'Sources/Demo/Quiet.swift': FILE_SUPPRESSED,
    },
  },
  {
    name: 'ast-grep-clean',
    tool: 'ast-grep',
    args: ['scan', '--json=stream', 'Sources/Demo/Tier.swift'],
    files: { ...AST_GREP_PROJECT, 'Sources/Demo/Tier.swift': TIER },
  },
  {
    name: 'ast-grep-no-config',
    tool: 'ast-grep',
    args: ['scan', '--json=stream', 'Sources/Demo/Tier.swift'],
    files: { 'Sources/Demo/Tier.swift': TIER },
  },
  {
    name: 'periphery-version',
    tool: 'periphery',
    args: ['version'],
    files: {},
  },
  {
    name: 'xcodegen-version',
    tool: 'xcodegen',
    args: ['--version'],
    files: {},
  },
  {
    name: 'xcbeautify-version',
    tool: 'xcbeautify',
    args: ['--version'],
    files: {},
  },
];
