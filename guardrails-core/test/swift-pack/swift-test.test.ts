/**
 * `swift test`'s failures and its coverage export (GR-09), read from the
 * recordings of the real tool with the package placed at `/repo/ios`.
 */

import { describe, expect, it } from 'vitest';

import {
  type FloorScope,
  coverageFloor,
  parseCoverageExport,
} from '../../src/swift-pack/coverage-floor.js';
import {
  parseTestEvents,
  parseXctestFailures,
} from '../../src/swift-pack/swift-test-adapter.js';
import { readRecording } from '../swift-tools/recording.js';

const ROOTS = ['/private/repo', '/repo'];
const EVENTS = '.build/guardrails-test-events.jsonl';
const COVERAGE = '.build/arm64-apple-macosx/debug/codecov/Demo.json';
const MANIFEST = 'ios/Package.swift';

function recorded(name: string, file?: string): string {
  const recording = readRecording(name, '/repo/ios');
  return file === undefined
    ? recording.stdout
    : (recording.files?.[file] ?? '');
}

function issue(over: {
  kind?: unknown;
  payloadKind?: unknown;
  issue?: unknown;
  messages?: unknown;
  testID?: unknown;
}): string {
  return JSON.stringify({
    kind: 'kind' in over ? over.kind : 'event',
    payload: {
      kind: 'payloadKind' in over ? over.payloadKind : 'issueRecorded',
      issue:
        'issue' in over
          ? over.issue
          : { sourceLocation: { _filePath: '/repo/T.swift', line: 4 } },
      messages: 'messages' in over ? over.messages : [{ text: 'one' }],
      testID: 'testID' in over ? over.testID : 'M.S/t()/T.swift:3:2',
    },
  });
}

function read(line: string): unknown[] {
  return parseTestEvents(line, ROOTS, MANIFEST).map(
    ({ file, line: at, message }) => [file, at, message],
  );
}

function exportOf(files: unknown[], functions: unknown[]): string {
  return JSON.stringify({ data: [{ files, functions }] });
}

function short(lines: [number, number], regions: [number, number]) {
  return coverageFloor(
    {
      files: [
        {
          file: '/repo/ios/Sources/Demo/A.swift',
          lines: { count: lines[1], covered: lines[0] },
          regions: { count: regions[1], covered: regions[0] },
        },
      ],
      unrun: [],
    },
    scopeOf(['ios/Sources/Demo/A.swift']),
  );
}

/**
The targets of the packages these tests are over, each where SwiftPM puts it.
*/
const TARGETS = ['Demo', 'Idle', 'Other', 'Zed', 'Alpha'].map((name) => ({
  name,
  directory: `Sources/${name}`,
}));

/**
A floor scope whose mutation scope is exactly `files`, all of them on disk.
*/
function scopeOf(
  files: readonly string[],
  packageDirectory = 'ios',
): FloorScope {
  return {
    roots: ROOTS,
    packageDirectory,
    isInScope: (file) => files.includes(file),
    targets: TARGETS,
    sourceFiles: files,
  };
}

describe('parseXctestFailures', () => {
  it('reads the failing assertion, at its file and line', () => {
    expect(
      parseXctestFailures(recorded('swift-test-failing'), ROOTS),
    ).toStrictEqual([
      {
        ruleId: 'swift-test/failed',
        file: 'ios/Tests/DemoTests/TierTests.swift',
        line: 23,
        message:
          '-[DemoTests.LegacyTests testGold] : XCTAssertEqual failed: ' +
          '("gold") is not equal to ("bronze")',
        severity: 'error',
        fixable: false,
        tool: 'swift-test',
      },
    ]);
  });

  it('reads nothing from a passing run', () => {
    expect(
      parseXctestFailures(recorded('swift-test-xctest-only'), ROOTS),
    ).toStrictEqual([]);
    expect(
      parseXctestFailures(recorded('swift-test-partly-covered'), ROOTS),
    ).toStrictEqual([]);
  });

  it('wants an absolute path, a whole line number and the error marker', () => {
    expect(
      parseXctestFailures(
        [
          'Tests/A.swift:3: error: -[M.C t] : relative',
          '/repo/A.swift:x: error: -[M.C t] : no line',
          '/repo/A.swift:3:9: error: a compiler diagnostic has a column',
          '/repo/A.swift:3: warning: -[M.C t] : not an error',
          '/repo/A.swift:3 error: no colon',
          '/repo/A.swift:12x',
          '/repo/A.swift:x12: error: -[M.C t] : a letter before the line',
          '/repo/A.swift:12x: error: -[M.C t] : a letter after the line',
          '/repo/dir:1/A.swift:3:9: error: a column, under a path with a colon',
          '/elsewhere/A.swift:3: error: -[M.C t] : outside',
          '/repo/A.swift:12: error: -[M.C t] : kept',
        ].join('\n'),
        ROOTS,
      ).map(({ file, line, message }) => [file, line, message]),
    ).toStrictEqual([['A.swift', 12, '-[M.C t] : kept']]);
  });

  it('keeps a message that holds the marker again', () => {
    expect(
      parseXctestFailures(
        '/repo/A.swift:1: error: -[M.C t] : failed: error: twice\r\n',
        ROOTS,
      )[0]?.message,
    ).toBe('-[M.C t] : failed: error: twice');
  });
});

describe('parseTestEvents', () => {
  it('reads a recorded issue with its test and location, and not a known one', () => {
    expect(
      parseTestEvents(recorded('swift-test-failing', EVENTS), ROOTS, MANIFEST),
    ).toStrictEqual([
      {
        ruleId: 'swift-test/failed',
        file: 'ios/Tests/DemoTests/TierTests.swift',
        line: 11,
        message:
          'DemoTests.Bronze/bronze(): Expectation failed: ' +
          '(tier(10) → "bronze") == "silver"',
        severity: 'error',
        fixable: false,
        tool: 'swift-test',
      },
    ]);
  });

  it('reads nothing from a passing run, an XCTest-only run or no stream at all', () => {
    expect(
      parseTestEvents(
        recorded('swift-test-partly-covered', EVENTS),
        ROOTS,
        MANIFEST,
      ),
    ).toStrictEqual([]);
    expect(
      parseTestEvents(
        recorded('swift-test-xctest-only', EVENTS),
        ROOTS,
        MANIFEST,
      ),
    ).toStrictEqual([]);
    expect(parseTestEvents('', ROOTS, MANIFEST)).toStrictEqual([]);
    expect(parseTestEvents('not json\n[]\n3\n', ROOTS, MANIFEST)).toStrictEqual(
      [],
    );
  });

  it('reads only issueRecorded events', () => {
    expect(read(issue({}))).toStrictEqual([['T.swift', 4, 'M.S/t(): one']]);
    expect(read(issue({ kind: 'test' }))).toStrictEqual([]);
    expect(read(issue({ payloadKind: 'testEnded' }))).toStrictEqual([]);
    expect(read('{"kind":"event"}')).toStrictEqual([]);
    expect(read('{"kind":"event","payload":3}')).toStrictEqual([]);
  });

  it('skips an issue only when it says it is known', () => {
    const at = { sourceLocation: { _filePath: '/repo/T.swift', line: 4 } };
    expect(read(issue({ issue: { ...at, isKnown: true } }))).toStrictEqual([]);
    expect(read(issue({ issue: { ...at, isKnown: false } }))).toHaveLength(1);
    expect(read(issue({ issue: { ...at, isKnown: 'yes' } }))).toHaveLength(1);
  });

  it('files an issue with no usable location against the manifest', () => {
    for (const located of [
      3,
      {},
      { sourceLocation: 3 },
      { sourceLocation: { line: 4 } },
      { sourceLocation: { _filePath: '/elsewhere/T.swift', line: 4 } },
      { sourceLocation: { _filePath: 4, line: 4 } },
    ]) {
      expect(read(issue({ issue: located }))).toStrictEqual([
        [MANIFEST, undefined, 'M.S/t(): one'],
      ]);
    }
  });

  it('leaves the line out of a violation that has none', () => {
    expect(
      parseTestEvents(issue({ issue: {} }), ROOTS, MANIFEST),
    ).toStrictEqual([
      {
        ruleId: 'swift-test/failed',
        file: MANIFEST,
        message: 'M.S/t(): one',
        severity: 'error',
        fixable: false,
        tool: 'swift-test',
      },
    ]);
  });

  it('gives a located issue with no line number its file alone', () => {
    expect(
      read(
        issue({
          issue: { sourceLocation: { _filePath: '/repo/T.swift', line: 'x' } },
        }),
      ),
    ).toStrictEqual([['T.swift', undefined, 'M.S/t(): one']]);
  });

  it('joins every message, and says so when there is none', () => {
    expect(
      read(
        issue({ messages: [{ text: 'one' }, { text: 'two' }, { no: 1 }, 3] }),
      ),
    ).toStrictEqual([['T.swift', 4, 'M.S/t(): one; two']]);
    expect(read(issue({ messages: 'none' }))).toStrictEqual([
      ['T.swift', 4, 'M.S/t(): an issue was recorded'],
    ]);
    expect(read(issue({ messages: [] }))).toStrictEqual([
      ['T.swift', 4, 'M.S/t(): an issue was recorded'],
    ]);
  });

  it('names the test without its own source location, or not at all', () => {
    expect(read(issue({ testID: 'M/deep/t()/T.swift:3:2' }))).toStrictEqual([
      ['T.swift', 4, 'M/deep/t(): one'],
    ]);
    expect(read(issue({ testID: 'bare' }))).toStrictEqual([
      ['T.swift', 4, 'bare: one'],
    ]);
    expect(read(issue({ testID: 7 }))).toStrictEqual([['T.swift', 4, 'one']]);
  });
});

describe('parseCoverageExport', () => {
  it('reads each file’s line and region counts', () => {
    const report = parseCoverageExport(
      recorded('swift-test-partly-covered', COVERAGE),
    );
    expect(report?.files).toStrictEqual([
      {
        file: '/repo/ios/.build/arm64-apple-macosx/debug/DemoPackageTests.derived/runner.swift',
        lines: { count: 17, covered: 14 },
        regions: { count: 9, covered: 8 },
      },
      {
        file: '/repo/ios/Sources/Demo/Covered.swift',
        lines: { count: 3, covered: 3 },
        regions: { count: 1, covered: 1 },
      },
      {
        file: '/repo/ios/Sources/Demo/Tier.swift',
        lines: { count: 10, covered: 7 },
        regions: { count: 8, covered: 6 },
      },
      {
        file: '/repo/ios/Tests/DemoTests/TierTests.swift',
        lines: { count: 9, covered: 9 },
        regions: { count: 3, covered: 3 },
      },
    ]);
  });

  it('reads the code regions that never ran, by file', () => {
    const report = parseCoverageExport(
      recorded('swift-test-partly-covered', COVERAGE),
    );
    expect(
      report?.unrun.filter(({ file }) => file.endsWith('Tier.swift')),
    ).toStrictEqual([
      {
        file: '/repo/ios/Sources/Demo/Tier.swift',
        start: [5, 37],
        end: [5, 43],
      },
      {
        file: '/repo/ios/Sources/Demo/Tier.swift',
        start: [8, 29],
        end: [10, 2],
      },
    ]);
  });

  it('is nothing for text that is not an export', () => {
    for (const text of [
      '',
      'nope',
      '[]',
      '{}',
      '{"data":3}',
      '{"data":[]}',
      '{"data":[3]}',
      '{"data":[{"files":3,"functions":[]}]}',
      '{"data":[{"files":[],"functions":3}]}',
    ]) {
      expect(parseCoverageExport(text)).toBeUndefined();
    }
    expect(
      parseCoverageExport('{"data":[{"files":[],"functions":[]}]}'),
    ).toStrictEqual({ files: [], unrun: [] });
  });

  const summary = {
    lines: { count: 2, covered: 1 },
    regions: { count: 2, covered: 1 },
  };

  it('skips a file entry or a count it cannot read', () => {
    const good = { filename: '/repo/A.swift', summary };
    expect(
      parseCoverageExport(
        exportOf(
          [
            3,
            { summary },
            { filename: '/repo/B.swift' },
            { filename: '/repo/C.swift', summary: { lines: summary.lines } },
            {
              filename: '/repo/D.swift',
              summary: { ...summary, lines: { count: '2', covered: 1 } },
            },
            {
              filename: '/repo/E.swift',
              summary: { ...summary, regions: { count: 2 } },
            },
            good,
          ],
          [],
        ),
      )?.files,
    ).toStrictEqual([
      {
        file: '/repo/A.swift',
        lines: { count: 2, covered: 1 },
        regions: { count: 2, covered: 1 },
      },
    ]);
  });

  it('counts a region as unrun only when no instantiation ran it', () => {
    const filenames = ['/repo/A.swift', '/repo/B.swift'];
    const report = parseCoverageExport(
      exportOf(
        [],
        [
          // Two instantiations of one generic function: the second ran.
          { filenames, regions: [[1, 2, 3, 4, 0, 0, 0, 0]] },
          { filenames, regions: [[1, 2, 3, 4, 5, 0, 0, 0]] },
          // Never ran, in the second file.
          { filenames, regions: [[7, 1, 9, 2, 0, 1, 0, 0]] },
          // Not code: a gap region (kind 3) and an expansion (kind 1).
          { filenames, regions: [[4, 1, 4, 9, 0, 0, 0, 3]] },
          { filenames, regions: [[5, 1, 5, 9, 0, 0, 0, 1]] },
          // Ran in both of its instantiations.
          { filenames, regions: [[20, 1, 21, 2, 3, 0, 0, 0]] },
          { filenames, regions: [[20, 1, 21, 2, 3, 0, 0, 0]] },
          // Unreadable: skipped.
          { filenames, regions: [[1, 2, 3], 'x', [1, 2, 3, 4, 0, 9, 0, 0]] },
          { filenames, regions: [['30', 1, 31, 2, 0, 0, 0, 0]] },
          { filenames, regions: [[40, '1', '41', '2', 0, 0, 0, 0]] },
          null,
          { filenames: 3, regions: [[1, 2, 3, 4, 0, 0, 0, 0]] },
          { filenames, regions: 3 },
          3,
        ],
      ),
    );
    expect(report?.unrun).toStrictEqual([
      { file: '/repo/B.swift', start: [7, 1], end: [9, 2] },
    ]);
  });

  it('lists unrun regions by file, then by where they start', () => {
    const filenames = ['/repo/B.swift', '/repo/A.swift'];
    const report = parseCoverageExport(
      exportOf(
        [],
        [
          {
            filenames,
            regions: [
              [9, 1, 9, 5, 0, 0, 0, 0],
              [2, 8, 2, 9, 0, 0, 0, 0],
              [2, 3, 2, 4, 0, 0, 0, 0],
              [10, 1, 10, 2, 0, 1, 0, 0],
            ],
          },
        ],
      ),
    );
    expect(
      report?.unrun.map(({ file, start }) => `${file}:${start.join(':')}`),
    ).toStrictEqual([
      '/repo/A.swift:10:1',
      '/repo/B.swift:2:3',
      '/repo/B.swift:2:8',
      '/repo/B.swift:9:1',
    ]);
  });
});

describe('coverageFloor', () => {
  const scoped = [
    'ios/Sources/Demo/Clock.swift',
    'ios/Sources/Demo/Covered.swift',
    'ios/Sources/Demo/Tier.swift',
    'ios/Sources/Idle/Idle.swift',
  ];

  // Parsed inside each test, not while the suite is collected: a mutant
  // that throws during collection takes every test in the file with it.
  function floor(files: readonly string[] = scoped): unknown[] {
    const report = parseCoverageExport(
      recorded('swift-test-partly-covered', COVERAGE),
    );
    if (report === undefined) {
      throw new Error('the recorded export did not parse');
    }
    return coverageFloor(report, scopeOf(files));
  }

  it('reports each unrun region of a file in scope, and a target nothing tests', () => {
    expect(floor()).toStrictEqual([
      {
        ruleId: 'swift-test/uncovered-region',
        file: 'ios/Sources/Demo/Tier.swift',
        line: 5,
        message:
          'this code never ran under the package’s tests (5:37 to 5:43). ' +
          'Until mutation testing gates this stack, every file in its ' +
          'mutation scope is held to 100% line and region coverage: add a ' +
          'test that reaches it and asserts on what it does.',
        severity: 'error',
        fixable: false,
        tool: 'swift-test',
      },
      {
        ruleId: 'swift-test/uncovered-region',
        file: 'ios/Sources/Demo/Tier.swift',
        line: 8,
        message:
          'this code never ran under the package’s tests (8:29 to 10:2). ' +
          'Until mutation testing gates this stack, every file in its ' +
          'mutation scope is held to 100% line and region coverage: add a ' +
          'test that reaches it and asserts on what it does.',
        severity: 'error',
        fixable: false,
        tool: 'swift-test',
      },
      {
        ruleId: 'swift-test/untested-target',
        file: 'ios/Package.swift',
        message:
          'target Idle has 1 file in the mutation scope and none of its ' +
          'files is in the coverage report: no test target links it, so ' +
          'nothing it holds was run. Add a test target that depends on ' +
          'Idle (or take it out of the stack’s "mutate" scope, which is ' +
          'the owner’s decision).',
        severity: 'error',
        fixable: false,
        tool: 'swift-test',
      },
    ]);
  });

  it('holds only the files in scope', () => {
    expect(floor(['ios/Sources/Demo/Covered.swift'])).toStrictEqual([]);
    expect(floor([])).toStrictEqual([]);
  });

  it('passes a file with no executable code in a target that is tested', () => {
    expect(
      floor(['ios/Sources/Demo/Clock.swift', 'ios/Sources/Demo/Covered.swift']),
    ).toStrictEqual([]);
  });

  it('names no target for a scoped file outside a target directory, whatever the report holds', () => {
    const empty = { files: [], unrun: [] };
    expect(
      coverageFloor(
        empty,
        scopeOf([
          'ios/Plugins/Tool/main.swift',
          'ios/Package.swift',
          'ios/Sources/main.swift',
        ]),
      ),
    ).toStrictEqual([]);
  });

  it('does not call a target untested for a scoped file outside Sources', () => {
    expect(
      floor(['ios/Plugins/Tool/main.swift', 'ios/Package.swift']),
    ).toStrictEqual([]);
  });

  it('counts the files of an untested target, and reports targets in name order', () => {
    const violations = coverageFloor(
      { files: [], unrun: [] },
      scopeOf(
        [
          'ios/Packages/P/Sources/Zed/A.swift',
          'ios/Packages/P/Sources/Alpha/A.swift',
          'ios/Packages/P/Sources/Alpha/Deep/B.swift',
        ],
        'ios/Packages/P',
      ),
    );
    expect(
      violations.map(({ file, message }) => [file, message.slice(0, 48)]),
    ).toStrictEqual([
      [
        'ios/Packages/P/Package.swift',
        'target Alpha has 2 files in the mutation scope a',
      ],
      [
        'ios/Packages/P/Package.swift',
        'target Zed has 1 file in the mutation scope and ',
      ],
    ]);
  });

  it('knows a target by the directory its manifest gives it, wherever that is', () => {
    // `.target(name: "Core", path: "Lib/Core")`: read off the path, such a
    // target had no files, and was never missed from a report.
    const scope: FloorScope = {
      roots: ROOTS,
      packageDirectory: 'ios',
      isInScope: () => true,
      targets: [
        { name: 'Core', directory: 'Lib/Core' },
        { name: 'Shell', directory: 'Lib/CoreShell' },
      ],
      sourceFiles: ['ios/Lib/Core/A.swift', 'ios/Lib/CoreShell/B.swift'],
    };
    expect(
      coverageFloor({ files: [], unrun: [] }, scope).map(({ message }) =>
        message.slice(0, 26),
      ),
    ).toStrictEqual([
      'target Core has 1 file in ',
      'target Shell has 1 file in',
    ]);
    // A file of the target in the report makes the target a tested one.
    expect(
      coverageFloor(
        {
          files: [
            {
              file: '/repo/ios/Lib/Core/Other.swift',
              lines: { count: 1, covered: 1 },
              regions: { count: 1, covered: 1 },
            },
          ],
          unrun: [],
        },
        scope,
      ).map(({ message }) => message.slice(0, 26)),
    ).toStrictEqual(['target Shell has 1 file in']);
  });

  it('counts only the files in scope toward an untested target', () => {
    expect(
      coverageFloor(
        { files: [], unrun: [] },
        {
          roots: ROOTS,
          packageDirectory: 'ios',
          isInScope: (file) => file.endsWith('In.swift'),
          targets: TARGETS,
          sourceFiles: [
            'ios/Sources/Idle/In.swift',
            'ios/Sources/Idle/Out.swift',
            'ios/Sources/Other/Out.swift',
          ],
        },
      ).map(({ message }) => message.slice(0, 26)),
    ).toStrictEqual(['target Idle has 1 file in ']);
  });

  it('calls a target tested when any file of it is in the report, in scope or not', () => {
    expect(
      coverageFloor(
        {
          files: [
            {
              file: '/repo/ios/Sources/Demo/Other.swift',
              lines: { count: 1, covered: 1 },
              regions: { count: 1, covered: 1 },
            },
          ],
          unrun: [],
        },
        scopeOf(['ios/Sources/Demo/Clock.swift']),
      ),
    ).toStrictEqual([]);
  });

  it('reports a file short of its counts with no unrun region to point at', () => {
    expect(short([3, 4], [2, 2])).toStrictEqual([
      {
        ruleId: 'swift-test/uncovered-file',
        file: 'ios/Sources/Demo/A.swift',
        message:
          'the package’s tests ran 3 of 4 lines and 2 of 2 regions of this ' +
          'file. Until mutation testing gates this stack, every file in its ' +
          'mutation scope is held to 100% line and region coverage: add a ' +
          'test that reaches the rest and asserts on what it does.',
        severity: 'error',
        fixable: false,
        tool: 'swift-test',
      },
    ]);
    expect(short([4, 4], [1, 2])).toHaveLength(1);
    expect(short([4, 4], [2, 2])).toStrictEqual([]);
  });

  it('does not also report the file when it has an unrun region', () => {
    expect(
      coverageFloor(
        {
          files: [
            {
              file: '/repo/ios/Sources/Demo/A.swift',
              lines: { count: 4, covered: 3 },
              regions: { count: 2, covered: 1 },
            },
          ],
          unrun: [
            {
              file: '/repo/ios/Sources/Demo/A.swift',
              start: [2, 1],
              end: [3, 2],
            },
            { file: '/elsewhere/B.swift', start: [1, 1], end: [1, 2] },
            {
              file: '/repo/ios/Sources/Demo/Unscoped.swift',
              start: [1, 1],
              end: [1, 2],
            },
          ],
        },
        scopeOf(['ios/Sources/Demo/A.swift']),
      ).map(({ ruleId, file, line }) => [ruleId, file, line]),
    ).toStrictEqual([
      ['swift-test/uncovered-region', 'ios/Sources/Demo/A.swift', 2],
    ]);
  });
});
