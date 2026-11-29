/**
 * The Swift tool adapters, held to output recorded from the real tools
 * (`fixtures/swift-tools/`, see `swift-tools/scenarios.ts`). Each recording
 * is read with its package placed at `/repo/ios`, the shape of a consumer
 * whose Swift stack is rooted at `ios`.
 */

import { describe, expect, it } from 'vitest';

import { parseAstGrepStream } from '../../src/swift-pack/ast-grep-adapter.js';
import {
  repoPathOf,
  rootForms,
} from '../../src/swift-pack/diagnostic-paths.js';
import { parseSwiftBuildOutput } from '../../src/swift-pack/swift-build-adapter.js';
import { parseSwiftformatJson } from '../../src/swift-pack/swiftformat-adapter.js';
import { parseSwiftlintJson } from '../../src/swift-pack/swiftlint-adapter.js';
import { readRecording } from '../swift-tools/recording.js';

const PACKAGE = '/repo/ios';
// Written out, not computed by `rootForms`: a call at module scope runs
// before any mutant is switched on, and one that throws there takes the
// whole file's tests with it instead of failing one.
const ROOTS = ['/private/repo', '/repo'];

/**
One line of `ast-grep scan --json=stream`, with what the adapter reads.
*/
function streamLine(finding: {
  file?: string;
  at?: number;
  ruleId?: string;
  severity?: string;
}): string {
  return JSON.stringify({
    ruleId: finding.ruleId ?? 'x',
    severity: finding.severity ?? 'error',
    message: 'm',
    file: finding.file ?? 'A.swift',
    range: { start: { line: finding.at ?? 0 } },
  });
}

function recorded(name: string): { stdout: string; stderr: string } {
  return readRecording(name, PACKAGE);
}

describe('rootForms', () => {
  it('lists the root and its real path, each with and without /private', () => {
    expect(rootForms('/srv/a', '/private/srv/a')).toStrictEqual([
      '/private/srv/a',
      '/srv/a',
    ]);
    expect(rootForms('/private/var/x', '/private/var/x')).toStrictEqual([
      '/private/var/x',
      '/var/x',
    ]);
  });

  it('lists a root under neither once, with its /private form', () => {
    expect(rootForms('/repo', '/repo')).toStrictEqual([
      '/private/repo',
      '/repo',
    ]);
  });

  it('sorts by length, whichever of the two is longer', () => {
    expect(rootForms('/long/given/root', '/r')).toStrictEqual([
      '/private/long/given/root',
      '/long/given/root',
      '/private/r',
      '/r',
    ]);
  });

  it('puts the longer form first, so it is tried first', () => {
    expect(rootForms('/a', '/real/longer/a')).toStrictEqual([
      '/private/real/longer/a',
      '/real/longer/a',
      '/private/a',
      '/a',
    ]);
  });
});

describe('repoPathOf', () => {
  it('makes a path under any form of the root repository-relative', () => {
    expect(repoPathOf('/repo/ios/A.swift', ROOTS)).toBe('ios/A.swift');
    expect(repoPathOf('/private/repo/ios/A.swift', ROOTS)).toBe('ios/A.swift');
  });

  it('has no path for a file outside the repository', () => {
    expect(repoPathOf('/elsewhere/A.swift', ROOTS)).toBeUndefined();
    expect(repoPathOf('/repository/A.swift', ROOTS)).toBeUndefined();
  });

  it('has no path for a file in a build directory: a dependency checkout', () => {
    expect(
      repoPathOf('/repo/ios/.build/checkouts/dep/Sources/X.swift', ROOTS),
    ).toBeUndefined();
    expect(repoPathOf('/repo/.build/X.swift', ROOTS)).toBeUndefined();
  });

  it('keeps a file whose name merely contains .build', () => {
    expect(repoPathOf('/repo/ios/my.build/X.swift', ROOTS)).toBe(
      'ios/my.build/X.swift',
    );
  });
});

describe('parseSwiftBuildOutput', () => {
  it('reads nothing from a clean build', () => {
    const { stdout, stderr } = recorded('swift-build-clean');
    expect(parseSwiftBuildOutput(stdout, stderr, ROOTS)).toStrictEqual([]);
  });

  it('reads a type error, which the compiler gives no group', () => {
    const { stdout, stderr } = recorded('swift-build-type-error');
    expect(parseSwiftBuildOutput(stdout, stderr, ROOTS)).toStrictEqual([
      {
        ruleId: 'swift-build/error',
        file: 'ios/Sources/Demo/Broken.swift',
        line: 2,
        message:
          "cannot convert return expression of type 'String' to return type 'Int'",
        severity: 'error',
        fixable: false,
        tool: 'swift-build',
      },
    ]);
  });

  it('reads a warning made an error, by the group the compiler names', () => {
    const { stdout, stderr } = recorded('swift-build-warning-as-error');
    expect(parseSwiftBuildOutput(stdout, stderr, ROOTS)).toStrictEqual([
      {
        ruleId: 'swift-build/no-usage',
        file: 'ios/Sources/Demo/Unused.swift',
        line: 2,
        message:
          "initialization of immutable value 'spare' was never used; " +
          "consider replacing with assignment to '_' or removing it",
        severity: 'error',
        fixable: false,
        tool: 'swift-build',
      },
    ]);
  });

  it('reads an error in a test target', () => {
    const { stdout, stderr } = recorded('swift-build-test-target-error');
    expect(
      parseSwiftBuildOutput(stdout, stderr, ROOTS).map(({ file, line }) => [
        file,
        line,
      ]),
    ).toStrictEqual([['ios/Tests/DemoTests/BadTests.swift', 5]]);
  });

  it('reads a broken manifest from stderr, once though it is printed twice', () => {
    const { stdout, stderr } = recorded('swift-build-manifest-error');
    expect(parseSwiftBuildOutput(stdout, stderr, ROOTS)).toStrictEqual([
      {
        ruleId: 'swift-build/error',
        file: 'ios/Package.swift',
        line: 15,
        message: "expected initial value after '='",
        severity: 'error',
        fixable: false,
        tool: 'swift-build',
      },
    ]);
  });

  it('blocks on a warning the build did not make an error', () => {
    const [violation] = parseSwiftBuildOutput(
      '/repo/ios/A.swift:3:1: warning: variable was never mutated [#no-var]\n',
      '',
      ROOTS,
    );
    expect(violation).toMatchObject({
      ruleId: 'swift-build/no-var',
      severity: 'error',
      message: 'variable was never mutated',
    });
  });

  it('names an ungrouped warning as a warning', () => {
    expect(
      parseSwiftBuildOutput('/repo/A.swift:1:2: warning: odd\n', '', ROOTS)[0]
        ?.ruleId,
    ).toBe('swift-build/warning');
  });

  it('ignores notes, remarks, code excerpts and unlocated errors', () => {
    expect(
      parseSwiftBuildOutput(
        [
          '/repo/A.swift:1:2: note: did you mean this',
          '/repo/A.swift:1:2: remark: fine',
          '   |   `- error: expected initial value',
          "error: 'x': Invalid manifest",
          'error: link command failed with exit code 1',
          'A.swift:1:2: error: a relative path is no location',
          '/repo/A.swift:x:2: error: no line',
          '/repo/A.swift:1:y: error: no column',
          '/repo/A.swift:1: error: one number',
          '/repo/A.swift:a1:2: error: a line with a letter before it',
          '/repo/A.swift:1:2b: error: a column with a letter after it',
          '/repo/A.swift:1:23',
        ].join('\n'),
        '',
        ROOTS,
      ),
    ).toStrictEqual([]);
  });

  it('drops a diagnostic in a dependency checkout or outside the repository', () => {
    expect(
      parseSwiftBuildOutput(
        '/repo/ios/.build/checkouts/d/X.swift:1:1: error: theirs\n' +
          '/other/X.swift:1:1: error: elsewhere\n',
        '',
        ROOTS,
      ),
    ).toStrictEqual([]);
  });

  it('keeps two different errors on one line, and the same error on two', () => {
    const violations = parseSwiftBuildOutput(
      [
        '/repo/A.swift:1:2: error: one',
        '/repo/A.swift:1:2: error: two',
        '/repo/A.swift:4:2: error: one',
        '/repo/B.swift:1:2: error: one',
      ].join('\n'),
      '',
      ROOTS,
    );
    expect(
      violations.map(
        ({ file, line, message }) => `${file}:${String(line)} ${message}`,
      ),
    ).toStrictEqual([
      'A.swift:1 one',
      'A.swift:1 two',
      'A.swift:4 one',
      'B.swift:1 one',
    ]);
  });

  it('reads a group only after its own marker', () => {
    expect(
      parseSwiftBuildOutput(
        '/repo/A.swift:1:2: error: deprecated]\n',
        '',
        ROOTS,
      )[0],
    ).toMatchObject({ ruleId: 'swift-build/error', message: 'deprecated]' });
  });

  it('reads a Windows-style line ending as the end of the message', () => {
    expect(
      parseSwiftBuildOutput('/repo/A.swift:1:2: error: crlf\r\n', '', ROOTS)[0]
        ?.message,
    ).toBe('crlf');
  });

  it('keeps a message that holds a colon or brackets that are not a group', () => {
    expect(
      parseSwiftBuildOutput(
        '/repo/A.swift:1:2: error: expected: [Int] got [#bad group]\n',
        '',
        ROOTS,
      )[0],
    ).toMatchObject({
      ruleId: 'swift-build/error',
      message: 'expected: [Int] got [#bad group]',
    });
  });
});

describe('parseSwiftlintJson', () => {
  it('reads each finding with its severity', () => {
    const { stdout } = recorded('swiftlint-findings');
    expect(parseSwiftlintJson(stdout, ROOTS)).toStrictEqual([
      {
        ruleId: 'swiftlint/force_cast',
        file: 'ios/Sources/Demo/Lint.swift',
        line: 2,
        message: 'Force casts should be avoided',
        severity: 'error',
        fixable: false,
        tool: 'swiftlint',
      },
      {
        ruleId: 'swiftlint/force_unwrapping',
        file: 'ios/Sources/Demo/Lint.swift',
        line: 3,
        message: 'Force unwrapping should be avoided',
        severity: 'warn',
        fixable: false,
        tool: 'swiftlint',
      },
    ]);
  });

  it('reads a warning SwiftLint exited 0 for', () => {
    const { stdout } = recorded('swiftlint-warning-only');
    expect(parseSwiftlintJson(stdout, ROOTS)).toHaveLength(1);
  });

  it('reads nothing from a clean run, or from output that is not its report', () => {
    expect(
      parseSwiftlintJson(recorded('swiftlint-clean').stdout, ROOTS),
    ).toStrictEqual([]);
    expect(parseSwiftlintJson('', ROOTS)).toStrictEqual([]);
    expect(parseSwiftlintJson('{"file":"x"}', ROOTS)).toStrictEqual([]);
    expect(parseSwiftlintJson('[{"file":"x"}]', ROOTS)).toStrictEqual([]);
  });

  it('drops a finding outside the repository', () => {
    expect(
      parseSwiftlintJson(
        JSON.stringify([
          {
            file: '/other/A.swift',
            line: 1,
            reason: 'r',
            rule_id: 'x',
            severity: 'Error',
          },
        ]),
        ROOTS,
      ),
    ).toStrictEqual([]);
  });

  it('wants every field the adapter reads to have its type', () => {
    const good = {
      file: '/repo/A.swift',
      line: 1,
      reason: 'r',
      rule_id: 'x',
      severity: 'Error',
    };
    for (const [key, bad] of [
      ['file', 1],
      ['line', '1'],
      ['reason', 1],
      ['rule_id', 1],
      ['severity', 1],
    ] as const) {
      expect(
        parseSwiftlintJson(JSON.stringify([{ ...good, [key]: bad }]), ROOTS),
      ).toStrictEqual([]);
    }
    expect(parseSwiftlintJson(JSON.stringify([good]), ROOTS)).toHaveLength(1);
  });
});

describe('parseSwiftformatJson', () => {
  it('reads each line that needs formatting, as fixable', () => {
    const { stdout } = recorded('swiftformat-findings');
    const violations = parseSwiftformatJson(stdout, ROOTS);
    expect(violations[0]).toStrictEqual({
      ruleId: 'swiftformat/indent',
      file: 'ios/Sources/Demo/Shout.swift',
      line: 2,
      message: 'Indent code in accordance with the scope level.',
      severity: 'error',
      fixable: true,
      tool: 'swiftformat',
    });
    expect(violations.map(({ file }) => file)).not.toContain(
      'ios/Sources/Demo/Tier.swift',
    );
  });

  it('reads nothing from a clean run, or from output that is not its report', () => {
    expect(
      parseSwiftformatJson(recorded('swiftformat-clean').stdout, ROOTS),
    ).toStrictEqual([]);
    expect(parseSwiftformatJson('nope', ROOTS)).toStrictEqual([]);
    expect(
      parseSwiftformatJson('[{"file":"/repo/A.swift"}]', ROOTS),
    ).toStrictEqual([]);
  });

  it('wants every field the adapter reads to have its type', () => {
    const good = { file: '/repo/A.swift', line: 1, reason: 'r', rule_id: 'x' };
    for (const [key, bad] of [
      ['file', 1],
      ['line', '1'],
      ['reason', 1],
      ['rule_id', 1],
    ] as const) {
      expect(
        parseSwiftformatJson(JSON.stringify([{ ...good, [key]: bad }]), ROOTS),
      ).toStrictEqual([]);
    }
  });

  it('drops a finding outside the repository', () => {
    expect(
      parseSwiftformatJson(
        '[{"file":"/x/A.swift","line":1,"reason":"r","rule_id":"x"}]',
        ROOTS,
      ),
    ).toStrictEqual([]);
  });
});

describe('parseAstGrepStream', () => {
  it('reads every finding left standing, and no suppressed one, in order', () => {
    const { stdout } = recorded('ast-grep-findings');
    expect(
      parseAstGrepStream(stdout, 'ios').map(
        ({ ruleId, line, severity }) => `${ruleId}:${String(line)}:${severity}`,
      ),
    ).toStrictEqual([
      'ast-grep/no-print:2:error',
      'ast-grep/no-dump:3:warn',
      'ast-grep/unused-suppression:11:warn',
      'ast-grep/no-print:12:error',
      'ast-grep/no-print:14:error',
      'ast-grep/no-print:16:error',
    ]);
  });

  it('carries the file under the stack root, and the rule’s message', () => {
    const [first] = parseAstGrepStream(
      recorded('ast-grep-findings').stdout,
      'ios',
    );
    expect(first).toStrictEqual({
      ruleId: 'ast-grep/no-print',
      file: 'ios/Sources/Demo/Printing.swift',
      line: 2,
      message: 'Use the logger, not print.',
      severity: 'error',
      fixable: false,
      tool: 'ast-grep',
    });
  });

  it('reads files of a stack at the repository root', () => {
    const [first] = parseAstGrepStream(
      recorded('ast-grep-findings').stdout,
      '.',
    );
    expect(first?.file).toBe('Sources/Demo/Printing.swift');
  });

  it('reads nothing from a clean run, or from lines that are not findings', () => {
    expect(
      parseAstGrepStream(recorded('ast-grep-clean').stdout, 'ios'),
    ).toStrictEqual([]);
    expect(
      parseAstGrepStream('not json\n[]\n{"ruleId":"x"}\n', 'ios'),
    ).toStrictEqual([]);
  });

  it('wants every field the adapter reads to have its type', () => {
    const good = {
      ruleId: 'x',
      severity: 'error',
      message: 'm',
      file: 'A.swift',
      range: { start: { line: 0 } },
    };
    const bad = [
      { ...good, ruleId: 1 },
      { ...good, severity: 1 },
      { ...good, message: 1 },
      { ...good, file: 1 },
      { ...good, range: 1 },
      { ...good, range: { start: 1 } },
      { ...good, range: { start: { line: '0' } } },
    ];
    expect(
      parseAstGrepStream(
        bad.map((line) => JSON.stringify(line)).join('\n'),
        'ios',
      ),
    ).toStrictEqual([]);
    expect(parseAstGrepStream(JSON.stringify(good), 'ios')).toHaveLength(1);
  });

  it('sorts by file, then line, then rule, whatever order the tool printed', () => {
    expect(
      parseAstGrepStream(
        [
          streamLine({ file: 'B.swift', at: 0, ruleId: 'a' }),
          streamLine({ file: 'A.swift', at: 9, ruleId: 'a' }),
          streamLine({ file: 'A.swift', at: 1, ruleId: 'z' }),
          streamLine({ file: 'A.swift', at: 1, ruleId: 'b' }),
        ].join('\n'),
        '.',
      ).map(({ file, line: at, ruleId }) => `${file}:${String(at)}:${ruleId}`),
    ).toStrictEqual([
      'A.swift:2:ast-grep/b',
      'A.swift:2:ast-grep/z',
      'A.swift:10:ast-grep/a',
      'B.swift:1:ast-grep/a',
    ]);
  });

  it('maps only the error severity to error', () => {
    expect(
      parseAstGrepStream(
        ['error', 'warning', 'info', 'hint']
          .map((severity) => streamLine({ severity }))
          .join('\n'),
        'ios',
      ).map(({ severity }) => severity),
    ).toStrictEqual(['error', 'warn', 'warn', 'warn']);
  });
});
