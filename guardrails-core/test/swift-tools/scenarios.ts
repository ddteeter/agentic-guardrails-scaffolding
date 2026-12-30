/**
The Swift tool runs this repository records and re-checks.

Each scenario is a tiny package, held as strings and written to a
temporary directory at run time, plus the one command run in it. Strings
rather than checked-in `.swift` files for the reason the parity fixtures
are JSON: the diff auditor reads every added `.swift` file, and a fixture
whose point is a force cast would block the commit that adds it.

Two suites read this list. `SWIFT_RECORD=1 npm run test:swift-live` runs
every scenario through the real tool and writes what it said to
`fixtures/swift-tools/<name>.json`; the adapters' unit tests, in the
default suite, read those recordings and need no toolchain. Without
`SWIFT_RECORD`, the live suite runs the same scenarios and holds each
adapter's reading of the real output to its reading of the recording.
*/

import { SWIFTLINT_SEED } from '../../src/scaffold/seeds.js';

export type ScenarioTool =
  | 'swift'
  | 'swiftlint'
  | 'swiftformat'
  | 'ast-grep'
  | 'periphery'
  | 'xcodegen'
  | 'xcbeautify'
  | 'xcodebuild'
  | 'xcrun';

/**
A command run in a scenario's directory.
*/
export interface Step {
  tool: ScenarioTool;
  args: readonly string[];
}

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
  `xcode` (the default) runs with the pinned Xcode as `DEVELOPER_DIR`;
  `no-xcode` with an empty directory in its place, the shape of a machine
  whose active developer directory is the Command Line Tools.
  */
  developerDir?: 'xcode' | 'no-xcode';
  /**
  The tool prints its stdout lines in an order that differs from run to
  run (ast-grep's `--json=stream`), so the recording holds them sorted.
  */
  hasUnorderedOutput?: true;
  /**
  The tool prints one JSON document whose object keys (and top-level
  list) come out in an order that differs from run to run (Periphery), so
  the recording holds it with keys and entries sorted.
  */
  hasUnorderedJson?: true;
  /**
  Files the tool writes that the recording keeps, relative to the package.
  */
  captures?: readonly string[];
  /**
  Commands run first, in the same directory and in this order. What they
  print is not kept (a build log is hundreds of lines no adapter reads);
  how each exited is.
  */
  setup?: readonly Step[];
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

export const LINTED = `public func lint(_ value: Any, _ text: String?) -> Int {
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
One finding left standing of each severity, one suppressed in each live
form, one suppression that suppresses nothing, and two that look like
suppressions and are not.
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

const EVENTS = '.build/guardrails-test-events.jsonl';

/**
Where SwiftPM writes the coverage export of the package named `Demo`.
*/
const COVERAGE = '.build/arm64-apple-macosx/debug/codecov/Demo.json';

const TEST_ARGS = [
  'test',
  '--enable-code-coverage',
  '--event-stream-output-path',
  EVENTS,
] as const;

/**
One failure of each library, and a known issue, which is not a failure.
*/
export const FAILING_TESTS = `import Testing
import XCTest
@testable import Demo

@Test func gold() {
    #expect(tier(1000) == "gold")
}

@Suite struct Bronze {
    @Test func bronze() {
        #expect(tier(10) == "silver")
    }

    @Test func known() {
        withKnownIssue {
            #expect(tier(10) == "platinum")
        }
    }
}

final class LegacyTests: XCTestCase {
    func testGold() {
        XCTAssertEqual(tier(2000), "bronze")
    }
}
`;

/**
Passing tests that leave code unrun: one arm of a ternary, a whole
function, and a target (`Idle`) no test target links. `Clock.swift` has
no executable code at all.
*/
export const PARTLY_COVERED: Readonly<Record<string, string>> = {
  'Package.swift': `// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "Demo",
    targets: [
        .target(name: "Demo"),
        .target(name: "Idle"),
        .testTarget(name: "DemoTests", dependencies: ["Demo"]),
    ]
)
`,
  'Sources/Demo/Tier.swift': `public func tier(_ spend: Int) -> String {
    if spend >= 1000 {
        return "gold"
    }
    return spend > 0 && spend < 5 ? "tiny" : "bronze"
}

public func unused() -> Int {
    return 7
}
`,
  'Sources/Demo/Covered.swift': `public func double(_ value: Int) -> Int {
    return value * 2
}
`,
  'Sources/Demo/Clock.swift': `public protocol Clock {
    func now() -> Int
}

public struct Tick {
    public let at: Int
}
`,
  'Sources/Idle/Idle.swift': `public func idle() -> Int {
    return 0
}
`,
  'Tests/DemoTests/TierTests.swift': `import Testing
@testable import Demo

@Test func gold() {
    #expect(tier(1000) == "gold")
}

@Test func bronze() {
    #expect(tier(10) == "bronze")
}

@Test func doubles() {
    #expect(double(2) == 4)
}
`,
};

/**
A manifest with one of everything the manifest-reading analyzers judge:
the strict settings on one target and their opposites on another, a local
dependency, a remote one under each kind of requirement, a binary target,
a plugin and a use of it. `dump-package` resolves nothing, so no network
is touched.
*/
export const RICH_MANIFEST = `// swift-tools-version: 6.2
import PackageDescription

let strict: [SwiftSetting] = [
    .swiftLanguageMode(.v6),
    .treatAllWarnings(as: .error),
    .strictMemorySafety(),
    .defaultIsolation(MainActor.self),
    .enableUpcomingFeature("ExistentialAny"),
    .enableUpcomingFeature("InternalImportsByDefault"),
    .enableUpcomingFeature("MemberImportVisibility"),
    .enableUpcomingFeature("NonisolatedNonsendingByDefault"),
    .enableUpcomingFeature("InferIsolatedConformances"),
]

let package = Package(
    name: "App",
    platforms: [.macOS(.v14), .iOS(.v17)],
    products: [.library(name: "App", targets: ["App"])],
    dependencies: [
        .package(path: "Core"),
        .package(url: "https://github.com/pointfreeco/swift-tagged", exact: "0.10.0"),
        .package(url: "https://github.com/apple/swift-numerics", from: "1.0.0"),
        .package(url: "https://github.com/apple/swift-atomics", branch: "main"),
        .package(
            url: "https://github.com/apple/swift-log",
            revision: "0123456789abcdef0123456789abcdef01234567"
        ),
    ],
    targets: [
        .target(
            name: "App",
            dependencies: [
                .product(name: "Core", package: "Core"),
                .product(name: "Tagged", package: "swift-tagged"),
                "Loose",
            ],
            swiftSettings: strict,
            plugins: [.plugin(name: "Gen")]
        ),
        .target(
            name: "Loose",
            swiftSettings: [
                .swiftLanguageMode(.v5),
                .unsafeFlags(["-suppress-warnings"]),
                .treatWarning("DeprecatedDeclaration", as: .warning),
                .define("DEBUG_MENU"),
            ]
        ),
        .target(name: "Plain", path: "Elsewhere/Plain"),
        .binaryTarget(
            name: "Blob",
            url: "https://example.com/Blob.xcframework.zip",
            checksum: "abc123"
        ),
        .plugin(name: "Gen", capability: .buildTool()),
        .testTarget(name: "AppTests", dependencies: ["App"], swiftSettings: strict),
    ]
)
`;

export const CORE_MANIFEST = `// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "Core",
    products: [.library(name: "Core", targets: ["Core"])],
    targets: [.target(name: "Core")]
)
`;

/**
`Package.resolved` as `swift package resolve` wrote it on 2026-11-26
(Swift 6.3.3) for a package with one dependency,
`.package(url: "https://github.com/pointfreeco/swift-tagged", exact:
"0.10.0")`. Kept as text, not as a live scenario: resolving needs the
network, and the live suite must not.
*/
export const RESOLVED_FILE = `{
  "originHash" : "fd067232e74060264ef06a9da93fe7f8df78ddd03051080ef56730be4a51474e",
  "pins" : [
    {
      "identity" : "swift-tagged",
      "kind" : "remoteSourceControl",
      "location" : "https://github.com/pointfreeco/swift-tagged",
      "state" : {
        "revision" : "3907a9438f5b57d317001dc99f3f11b46882272b",
        "version" : "0.10.0"
      }
    }
  ],
  "version" : 3
}
`;

/**
A public entry point, what it uses, and three things nothing uses.
*/
export const DEAD_CODE = `import Foundation

public func core() -> Int {
    return used()
}

func used() -> Int {
    return 1
}

func unusedHelper() -> Int {
    return 2
}

struct UnusedType {
    let value: Int
}

public func unusedPublic(_ unusedParameter: Int) -> Int {
    return 3
}
`;

const PERIPHERY_ARGS = [
  'scan',
  '--format',
  'json',
  '--retain-public',
  '--quiet',
  '--disable-update-check',
] as const;

const INDEX_STORE_ARGS = [
  '--skip-build',
  '--index-store-path',
  '.build/debug/index/store',
] as const;

/**
A two-target package and the import rules it breaks three ways: an
import of a sibling target it does not declare, a module its layer may
not use, and a test reaching inside a target that is not its own.
*/
export const LAYERED_PACKAGE: Readonly<Record<string, string>> = {
  'Package.swift': `// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "Layered",
    targets: [
        .target(name: "Domain", dependencies: ["Shared"]),
        .target(name: "Shared"),
        .target(name: "Hidden", dependencies: ["Shared"]),
        .testTarget(name: "DomainTests", dependencies: ["Domain", "Hidden"]),
    ]
)
`,
  'guardrails-imports.json': `{
  "layers": { "domain": ["Domain"] },
  "forbidden": [
    { "name": "no-undeclared-import", "rule": "undeclared" },
    { "name": "domain-has-no-ui", "from": "domain", "modules": ["SwiftUI"] },
    { "name": "tests-testable-own", "rule": "testable-own" }
  ]
}
`,
  'Sources/Domain/Model.swift': `import Foundation
import Shared
// import SwiftUI would be a finding; this comment is not.
import Hidden
import SwiftUI

public func model() -> Int { shared() + hidden() }
`,
  'Sources/Shared/Shared.swift': `public func shared() -> Int { 1 }
`,
  'Sources/Hidden/Hidden.swift': `import Shared

public func hidden() -> Int { shared() }
`,
  'Tests/DomainTests/ModelTests.swift': `import Testing
@testable import Domain
@testable import Hidden

@Test func model() {
    #expect(Domain.model() == 2)
}
`,
};

/**
Two packages, the second depending on the first by local path (GR-22):
`Feature` uses `Base.base()` and its test holds it to 2; `Base`'s own
test only to more than 0.
*/
export const PATH_DEPENDENTS: Readonly<Record<string, string>> = {
  'Base/Package.swift': `// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "Base",
    products: [.library(name: "Base", targets: ["Base"])],
    targets: [
        .target(name: "Base"),
        .testTarget(name: "BaseTests", dependencies: ["Base"]),
    ]
)
`,
  'Base/Sources/Base/Base.swift': `public func base() -> Int { 1 }
`,
  'Base/Tests/BaseTests/BaseTests.swift': `import Testing
import Base

@Test func baseIsPositive() {
    #expect(base() > 0)
}
`,
  'Feature/Package.swift': `// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "Feature",
    products: [.library(name: "Feature", targets: ["Feature"])],
    dependencies: [.package(path: "../Base")],
    targets: [
        .target(name: "Feature", dependencies: [.product(name: "Base", package: "Base")]),
        .testTarget(name: "FeatureTests", dependencies: ["Feature"]),
    ]
)
`,
  'Feature/Sources/Feature/Feature.swift': `import Base

public func feature() -> Int { base() + 1 }
`,
  'Feature/Tests/FeatureTests/FeatureTests.swift': `import Testing
import Feature

@Test func featureIsOneMoreThanBase() {
    #expect(Feature.feature() == 2)
}
`,
};

/**
`PATH_DEPENDENTS` with a function in `Base` that its own tests run and
`Feature`'s do not (#427), and a package that only re-exports `Base` and
so has no test target (#428).
*/
export const FLOOR_PACKAGES: Readonly<Record<string, string>> = {
  ...PATH_DEPENDENTS,
  'Base/Sources/Base/Spare.swift': `public func spare() -> Int { 2 }
`,
  'Base/Tests/BaseTests/SpareTests.swift': `import Testing
import Base

@Test func spareIsTwo() {
    #expect(spare() == 2)
}
`,
  'Exports/Package.swift': `// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "Exports",
    products: [.library(name: "Exports", targets: ["Exports"])],
    dependencies: [.package(path: "../Base")],
    targets: [
        .target(name: "Exports", dependencies: [.product(name: "Base", package: "Base")]),
    ]
)
`,
  'Exports/Sources/Exports/Exports.swift': `@_exported import Base
`,
};

/**
`PATH_DEPENDENTS` with an unused type in `Base` that `Base` leaves out of
its own report, and one that it does not (#438).
*/
export const UNUSED_IN_DEPENDENCY: Readonly<Record<string, string>> = {
  ...PATH_DEPENDENTS,
  'Base/.periphery.yml': `report_exclude:
  - "**/Generated/**"
`,
  'Base/Sources/Base/Generated/Client.swift': `struct UnusedClient {
    let value: Int
}
`,
  'Base/Sources/Base/Spare.swift': `struct UnusedSpare {
    let value: Int
}
`,
};

/**
Two packages with no targets (#433): `Pins` only pins a dependency, and
`Bare` holds nothing at all. SwiftPM builds the first, to nothing, and
refuses the second.
*/
export const TARGETLESS_PACKAGES: Readonly<Record<string, string>> = {
  ...PATH_DEPENDENTS,
  'Pins/Package.swift': `// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "Pins",
    dependencies: [.package(path: "../Base")]
)
`,
  'Bare/Package.swift': `// swift-tools-version: 6.2
import PackageDescription

let package = Package(name: "Bare")
`,
};

/**
A small Swift adopter that the CI recipe's macOS job should pass (#393):
one package that carries the default strict settings, a test for its one
function, ast-grep's project with its two rules, the SwiftLint seed
`init` writes, and the `.gitignore` the adoption guide asks for.
*/
export const RECIPE_ADOPTER: Readonly<Record<string, string>> = {
  ...AST_GREP_PROJECT,
  '.gitignore': 'node_modules/\n.build/\n.swiftpm/\n',
  '.swiftlint.yml': SWIFTLINT_SEED,
  'Package.swift': `// swift-tools-version: 6.2
import PackageDescription

let strict: [SwiftSetting] = [
    .treatAllWarnings(as: .error),
    .strictMemorySafety(),
    .enableUpcomingFeature("ExistentialAny"),
    .enableUpcomingFeature("InternalImportsByDefault"),
    .enableUpcomingFeature("MemberImportVisibility"),
    .enableUpcomingFeature("NonisolatedNonsendingByDefault"),
    .enableUpcomingFeature("InferIsolatedConformances"),
]

let package = Package(
    name: "Demo",
    products: [.library(name: "Demo", targets: ["Demo"])],
    targets: [
        .target(name: "Demo", swiftSettings: strict),
        .testTarget(name: "DemoTests", dependencies: ["Demo"], swiftSettings: strict),
    ]
)
`,
  'Sources/Demo/Answer.swift': `public func answer() -> Int {
    42
}
`,
  'Tests/DemoTests/AnswerTests.swift': `import Demo
import Testing

@Test func answerIsFortyTwo() {
    #expect(answer() == 42)
}
`,
};

/**
One package with a known finding for each analyzer, for the live suite's
end-to-end run of the pack (`swift-live/pack.live.ts`).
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
The SwiftLint rules `loose-rules.ts` names (the behaviour-changing-fix
class). `swiftlint rules <id>` exits 0 for a rule that exists and 1 for
one that does not, so each of these recordings is the id-existence drift
check `test/drift/registry.test.ts` makes for the ESLint plugins: a
SwiftLint release that renames one fails the live suite.
*/
export const LOOSE_SWIFTLINT_RULES = [
  'force_unwrapping',
  'force_try',
  'force_cast',
  'implicitly_unwrapped_optional',
  'discouraged_optional_boolean',
] as const;

/**
An app target (GR-10): an XcodeGen spec and one SwiftUI file. It builds
for a generic iOS device with no signing.
*/
const APP_SPEC = `name: Demo
options:
  bundleIdPrefix: run.example
  deploymentTarget:
    iOS: "26.0"
targets:
  DemoApp:
    type: application
    platform: iOS
    sources: [App]
    settings:
      base:
        SWIFT_VERSION: "6.0"
        GENERATE_INFOPLIST_FILE: YES
        PRODUCT_BUNDLE_IDENTIFIER: run.example.demo
`;

const APP_MAIN = `import SwiftUI

@main
struct DemoApp: App {
    var body: some Scene {
        WindowGroup {
            Text("demo")
        }
    }
}
`;

export const APP: Readonly<Record<string, string>> = {
  'project.yml': APP_SPEC,
  'App/DemoApp.swift': APP_MAIN,
};

/**
A package of one library and one file, for an app to link.
*/
function linkedPackage(name: string, source: string): Record<string, string> {
  return {
    [`Packages/${name}/Package.swift`]: `// swift-tools-version: 6.2
import PackageDescription

let package = Package(
  name: "${name}",
  platforms: [.iOS(.v26)],
  products: [.library(name: "${name}", targets: ["${name}"])],
  targets: [.target(name: "${name}")]
)
`,
    [`Packages/${name}/Sources/${name}/${name}.swift`]: source,
  };
}

/**
An app that lists two iOS-only packages and links one of them (#485).
*/
export const APP_OVER_PACKAGES: Readonly<Record<string, string>> = {
  'project.yml': APP_SPEC.replace(
    'targets:\n',
    () =>
      'packages:\n  Linked:\n    path: Packages/Linked\n' +
      '  Dropped:\n    path: Packages/Dropped\ntargets:\n',
  ).replace(
    'sources: [App]\n',
    'sources: [App]\n    dependencies:\n      - package: Linked\n',
  ),
  'App/DemoApp.swift': APP_MAIN,
  ...linkedPackage(
    'Linked',
    'import UIKit\n\npublic func tint() -> UIColor { .tintColor }\n',
  ),
  ...linkedPackage(
    'Dropped',
    'import UIKit\n\npublic func shade() -> UIColor { .label }\n',
  ),
};

/**
An app that ships (GR-20): it links a package, and a debug package whose
one file is empty in Release; it has a privacy manifest and one entitlement.
*/
export const SHIPPED_APP: Readonly<Record<string, string>> = {
  'project.yml': APP_SPEC.replace(
    'targets:\n',
    () =>
      'packages:\n  Core:\n    path: Packages/Core\n' +
      '  Hooks:\n    path: Packages/Hooks\ntargets:\n',
  ).replace(
    'sources: [App]\n',
    `sources: [App]
    dependencies:
      - package: Core
      - package: Hooks
    entitlements:
      path: Demo.entitlements
      properties:
        com.apple.security.application-groups: [group.run.example.demo]
`,
  ),
  'App/DemoApp.swift': APP_MAIN.replace(
    'import SwiftUI',
    'import Core\nimport Hooks\nimport SwiftUI',
  ).replace('Text("demo")', 'Text(Greeting().text)'),
  'App/PrivacyInfo.xcprivacy': `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>NSPrivacyTracking</key>
  <false/>
</dict>
</plist>
`,
  ...linkedPackage(
    'Core',
    `public struct Greeting {
    public init() {}
    public var text: String { "demo" }
}
`,
  ),
  ...linkedPackage(
    'Hooks',
    `#if DEBUG
public func hook() -> String { "hook" }
#endif
`,
  ),
};

/**
The same app gone wrong in every way `swift-bundle` looks for: a debug
package whose code (an extension of another module's type, which a mangled
name abbreviates) is not under `#if DEBUG`, a framework nobody listed, no
privacy manifest, and another entitlement.
*/
export const LEAKY_APP: Readonly<Record<string, string>> = {
  ...Object.fromEntries(
    Object.entries(SHIPPED_APP).filter(
      ([file]) => file !== 'App/PrivacyInfo.xcprivacy',
    ),
  ),
  'project.yml': String(SHIPPED_APP['project.yml']).replace(
    'com.apple.security.application-groups: [group.run.example.demo]',
    'com.apple.developer.healthkit: true',
  ),
  'App/DemoApp.swift': String(SHIPPED_APP['App/DemoApp.swift'])
    .replace('import SwiftUI', 'import StoreKit\nimport SwiftUI')
    .replace(
      'Text(Greeting().text)',
      'Text(Greeting().probe() + "\\(AppStore.canMakePayments)")',
    ),
  'Packages/Hooks/Package.swift': String(
    SHIPPED_APP['Packages/Hooks/Package.swift'],
  ).replace(
    '  targets: [.target(name: "Hooks")]',
    () =>
      '  dependencies: [.package(path: "../Core")],\n' +
      '  targets: [.target(name: "Hooks", dependencies: ["Core"])]',
  ),
  'Packages/Hooks/Sources/Hooks/Hooks.swift': `import Core

extension Greeting {
    public func probe() -> String { text + "!" }
}
`,
};

/**
The shipped app with a debug package that keeps a stub in Release, and
beside it a private function that takes the stub and was left unguarded.
*/
export const STUBBED_APP: Readonly<Record<string, string>> = {
  ...SHIPPED_APP,
  'App/DemoApp.swift': String(SHIPPED_APP['App/DemoApp.swift']).replace(
    'Text(Greeting().text)',
    'Text(Settings().text)',
  ),
  'Packages/Hooks/Sources/Hooks/Hooks.swift': `public struct Settings {
    public init() {}
    public var text: String { leak(self) }
}

@inline(never)
private func leak(_ settings: Settings) -> String { "\\(settings)" }
`,
};

/**
A type error on line 3.
*/
export const APP_TYPE_ERROR = `func broken() -> Int {
    let text = "text"
    return text
}
`;

/**
A value that is never read, on line 2: a warning, and the build succeeds.
*/
export const UNUSED_VALUE = `func unused() -> Int {
    let spare = 3
    return 4
}
`;

/**
A call to a symbol nothing defines: it compiles, and the link fails.
*/
const APP_LINK_ERROR = `@_silgen_name("guardrails_missing_symbol") func missing() -> Int

func linked() -> Int { missing() }
`;

/**
The app with a local package whose one file has a type error on line 2.
*/
const APP_WITH_BROKEN_PACKAGE: Readonly<Record<string, string>> = {
  'project.yml': APP_SPEC.replace(
    'targets:\n',
    'packages:\n  Core:\n    path: Packages/Core\ntargets:\n',
  ).replace(
    'sources: [App]\n',
    'sources: [App]\n    dependencies:\n      - package: Core\n',
  ),
  'App/DemoApp.swift': APP_MAIN.replace(
    'import SwiftUI',
    'import Core\nimport SwiftUI',
  ),
  'Packages/Core/Package.swift': `// swift-tools-version: 6.2
import PackageDescription

let package = Package(
  name: "Core",
  platforms: [.iOS(.v26)],
  products: [.library(name: "Core", targets: ["Core"])],
  targets: [.target(name: "Core")]
)
`,
  'Packages/Core/Sources/Core/Tier.swift': `public func tier(_ spend: Int) -> String {
    return spend
}
`,
};

const GENERATE: Step = {
  tool: 'xcodegen',
  args: ['generate', '--spec', 'project.yml'],
};

/**
The gate's own build of `scheme`, with everything it writes kept in the
scenario's directory.
*/
function appBuild(scheme: string): Step {
  return {
    tool: 'xcodebuild',
    args: [
      'build',
      '-project',
      'Demo.xcodeproj',
      '-scheme',
      scheme,
      '-destination',
      'generic/platform=iOS',
      '-derivedDataPath',
      '.build/DerivedData',
      '-resultBundlePath',
      'build.xcresult',
      'CODE_SIGNING_ALLOWED=NO',
    ],
  };
}

/**
What the result bundle says of a build of `files`, generated first.
*/
function appResults(
  name: string,
  files: Readonly<Record<string, string>>,
  scheme = 'DemoApp',
): Scenario {
  return {
    name,
    tool: 'xcrun',
    args: [
      'xcresulttool',
      'get',
      'build-results',
      '--path',
      'build.xcresult',
      '--compact',
    ],
    files,
    setup: [GENERATE, appBuild(scheme)],
    hasUnorderedJson: true,
  };
}

/**
An iOS-only package (#415): one library that imports UIKit, which SwiftPM
cannot build on the macOS host, and a Swift Testing target.
*/
const IOS_MANIFEST = `// swift-tools-version: 6.2
import PackageDescription

let package = Package(
  name: "Shell",
  platforms: [.iOS(.v26)],
  products: [.library(name: "Shell", targets: ["Shell"])],
  targets: [
    .target(name: "Shell"),
    .testTarget(name: "ShellTests", dependencies: ["Shell"]),
  ]
)
`;

export const IOS_PACKAGE: Readonly<Record<string, string>> = {
  'Package.swift': IOS_MANIFEST,
  'Sources/Shell/Screen.swift': `import UIKit

public func screenColor() -> UIColor {
    UIColor.systemBackground
}

public func greeting() -> String {
    "hello"
}
`,
  'Tests/ShellTests/ScreenTests.swift': `import Testing
@testable import Shell

@Test func greets() {
    #expect(greeting() == "hello")
}
`,
};

/**
The iOS-only package with a local dependency that treats every warning as
an error (#426). xcodebuild suppresses a dependency's warnings unless told
not to, and the compiler refuses the two flags together.
*/
export const IOS_PACKAGE_STRICT_DEPENDENCY: Readonly<Record<string, string>> = {
  ...IOS_PACKAGE,
  'Package.swift': IOS_MANIFEST.replace(
    '  targets: [\n    .target(name: "Shell"),',
    '  dependencies: [.package(path: "Kit")],\n  targets: [\n    .target(name: "Shell", dependencies: ["Kit"]),',
  ),
  'Kit/Package.swift': `// swift-tools-version: 6.2
import PackageDescription

let package = Package(
  name: "Kit",
  platforms: [.iOS(.v26)],
  products: [.library(name: "Kit", targets: ["Kit"])],
  targets: [
    .target(name: "Kit", swiftSettings: [.treatAllWarnings(as: .error)]),
  ]
)
`,
  'Kit/Sources/Kit/Tint.swift': `import UIKit

public func tint() -> UIColor {
    UIColor.tintColor
}
`,
};

/**
A type error on line 4, in a file that imports UIKit.
*/
export const IOS_TYPE_ERROR = `import UIKit

func broken() -> UIColor {
    return "text"
}
`;

/**
The gate's build of the iOS-only package, everything it writes kept in the
scenario's directory.
*/
function iosPackageBuild(scheme: string): Step {
  return {
    tool: 'xcodebuild',
    args: [
      'build-for-testing',
      '-scheme',
      scheme,
      'SWIFT_SUPPRESS_WARNINGS=NO',
      '-destination',
      'generic/platform=iOS',
      '-derivedDataPath',
      '.build/guardrails-ios',
      '-resultBundlePath',
      'build.xcresult',
      'CODE_SIGNING_ALLOWED=NO',
    ],
  };
}

/**
What the result bundle says of the gate's build of the iOS-only package's
`Shell` scheme.
*/
function iosPackageResults(
  name: string,
  files: Readonly<Record<string, string>>,
): Scenario {
  return {
    name,
    tool: 'xcrun',
    args: [
      'xcresulttool',
      'get',
      'build-results',
      '--path',
      'build.xcresult',
      '--compact',
    ],
    files,
    setup: [iosPackageBuild('Shell')],
    hasUnorderedJson: true,
  };
}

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
    name: 'swift-test-failing',
    tool: 'swift',
    args: TEST_ARGS,
    files: { ...PACKAGE, 'Tests/DemoTests/TierTests.swift': FAILING_TESTS },
    hasUnorderedOutput: true,
    captures: [EVENTS, COVERAGE],
  },
  {
    name: 'swift-test-partly-covered',
    tool: 'swift',
    args: TEST_ARGS,
    files: PARTLY_COVERED,
    hasUnorderedOutput: true,
    captures: [EVENTS, COVERAGE],
  },
  {
    name: 'swift-test-xctest-only',
    tool: 'swift',
    args: TEST_ARGS,
    files: {
      ...PACKAGE,
      'Tests/DemoTests/TierTests.swift': `import XCTest
@testable import Demo

final class TierTests: XCTestCase {
    func testGold() {
        XCTAssertEqual(tier(1000), "gold")
        XCTAssertEqual(tier(1), "bronze")
    }
}
`,
    },
    hasUnorderedOutput: true,
    captures: [EVENTS, COVERAGE],
  },
  {
    name: 'swift-test-build-error',
    tool: 'swift',
    args: TEST_ARGS,
    files: {
      ...PACKAGE,
      'Tests/DemoTests/TierTests.swift': `import Testing
@testable import Demo

@Test func gold() {
    #expect(tier("a lot") == "gold")
}
`,
    },
    hasUnorderedOutput: true,
    captures: [EVENTS, COVERAGE],
  },
  {
    name: 'swift-test-codecov-path',
    tool: 'swift',
    args: ['test', '--show-codecov-path'],
    files: PACKAGE,
  },
  {
    name: 'dump-package-rich',
    tool: 'swift',
    args: ['package', 'dump-package'],
    files: {
      'Package.swift': RICH_MANIFEST,
      'Core/Package.swift': CORE_MANIFEST,
    },
  },
  {
    name: 'dump-package-minimal',
    tool: 'swift',
    args: ['package', 'dump-package'],
    files: PACKAGE,
  },
  {
    name: 'dump-package-broken',
    tool: 'swift',
    args: ['package', 'dump-package'],
    files: { 'Package.swift': `${MANIFEST}let broken = \n` },
  },
  {
    name: 'periphery-findings',
    tool: 'periphery',
    args: PERIPHERY_ARGS,
    hasUnorderedJson: true,
    files: {
      'Package.swift': CORE_MANIFEST,
      'Sources/Core/Core.swift': DEAD_CODE,
    },
  },
  {
    name: 'periphery-clean',
    tool: 'periphery',
    args: PERIPHERY_ARGS,
    hasUnorderedJson: true,
    files: {
      'Package.swift': CORE_MANIFEST,
      'Sources/Core/Core.swift':
        'public func core() -> Int {\n    return 1\n}\n',
    },
  },
  {
    name: 'periphery-no-index-store',
    tool: 'periphery',
    args: [...PERIPHERY_ARGS, ...INDEX_STORE_ARGS],
    files: {
      'Package.swift': CORE_MANIFEST,
      'Sources/Core/Core.swift': DEAD_CODE,
    },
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
  {
    name: 'xcodegen-generate',
    tool: 'xcodegen',
    args: GENERATE.args,
    files: APP,
  },
  {
    name: 'xcodegen-unknown-target-type',
    tool: 'xcodegen',
    args: GENERATE.args,
    files: {
      ...APP,
      'project.yml': APP_SPEC.replace('application', 'nonsense'),
    },
  },
  {
    name: 'xcodegen-missing-sources',
    tool: 'xcodegen',
    args: GENERATE.args,
    files: { 'project.yml': APP_SPEC },
  },
  {
    name: 'xcodebuild-no-scheme',
    tool: 'xcodebuild',
    args: appBuild('Nope').args,
    files: APP,
    setup: [GENERATE],
  },
  appResults('app-build-clean', APP),
  appResults('app-build-type-error', {
    ...APP,
    'App/Broken.swift': APP_TYPE_ERROR,
  }),
  appResults('app-build-warning', { ...APP, 'App/Unused.swift': UNUSED_VALUE }),
  appResults('app-build-package-error', APP_WITH_BROKEN_PACKAGE),
  appResults('app-build-link-error', {
    ...APP,
    'App/Missing.swift': APP_LINK_ERROR,
  }),
  appResults('app-build-no-scheme', APP, 'Nope'),
  {
    name: 'ios-package-no-scheme',
    ...iosPackageBuild('Shell-Package'),
    files: IOS_PACKAGE,
  },
  iosPackageResults('ios-package-build-clean', IOS_PACKAGE),
  iosPackageResults(
    'ios-package-build-strict-dependency',
    IOS_PACKAGE_STRICT_DEPENDENCY,
  ),
  iosPackageResults('ios-package-build-type-error', {
    ...IOS_PACKAGE,
    'Sources/Shell/Broken.swift': IOS_TYPE_ERROR,
  }),
  iosPackageResults('ios-package-build-warning', {
    ...IOS_PACKAGE,
    'Sources/Shell/Unused.swift': UNUSED_VALUE,
  }),
];
