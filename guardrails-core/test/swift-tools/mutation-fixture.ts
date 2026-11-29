/**
 * The package the Swift mutation runner is run over for real (GR-15): two
 * tiny packages, `Core` depending on `Base` by a relative path, with tests
 * that kill most mutants, miss one boundary, and hang on one loop. Held as
 * strings for the reason every Swift fixture here is (`scenarios.ts`).
 *
 * `Core` treats warnings as errors, as a consumer's packages will: what
 * that does to a mutant is part of what the live suite records.
 */

const BASE_MANIFEST = `// swift-tools-version: 6.2
import PackageDescription

let package = Package(
  name: "Base",
  products: [.library(name: "Base", targets: ["Base"])],
  targets: [.target(name: "Base")]
)
`;

const CORE_MANIFEST = `// swift-tools-version: 6.2
import PackageDescription

let package = Package(
  name: "Core",
  products: [.library(name: "Core", targets: ["Core"])],
  dependencies: [.package(path: "../Base")],
  targets: [
    .target(
      name: "Core",
      dependencies: ["Base"],
      swiftSettings: [.treatAllWarnings(as: .error)]
    ),
    .testTarget(name: "CoreTests", dependencies: ["Core"]),
  ]
)
`;

export const TIER_SOURCE = `import Base

public func tier(_ spend: Int) -> String {
    if spend >= threshold() {
        return "gold"
    }
    return "bronze"
}

public func label(_ first: String, _ second: String) -> String {
    let joined = first + second
    return joined
}
`;

export const COUNT_SOURCE = `public func countdown(_ start: Int) -> Int {
    var left = start
    while left > 0 {
        left -= 1
    }
    return left
}
`;

const CORE_TESTS = `import Testing
@testable import Core

@Test func gold() {
    #expect(tier(2000) == "gold")
}

@Test func bronze() {
    #expect(tier(10) == "bronze")
}

@Test func counts() {
    #expect(countdown(3) == 0)
}

@Test func labels() {
    #expect(label("a", "b") == "ab")
}
`;

/**
A repository with the two packages under `Packages/`.
*/
export const MUTATION_FIXTURE: Readonly<Record<string, string>> = {
  'Packages/Base/Package.swift': BASE_MANIFEST,
  'Packages/Base/Sources/Base/Base.swift':
    'public func threshold() -> Int { 1000 }\n',
  'Packages/Core/Package.swift': CORE_MANIFEST,
  'Packages/Core/Sources/Core/Tier.swift': TIER_SOURCE,
  'Packages/Core/Sources/Core/Count.swift': COUNT_SOURCE,
  'Packages/Core/Tests/CoreTests/CoreTests.swift': CORE_TESTS,
};

/**
The same repository with a test that fails before any mutant.
*/
export const FAILING_BASELINE_FIXTURE: Readonly<Record<string, string>> = {
  ...MUTATION_FIXTURE,
  'Packages/Core/Tests/CoreTests/CoreTests.swift': CORE_TESTS.replace(
    'countdown(3) == 0',
    'countdown(3) == 1',
  ),
};
