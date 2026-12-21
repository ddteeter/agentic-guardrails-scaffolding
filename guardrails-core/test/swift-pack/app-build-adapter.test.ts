/**
The app build's adapter (GR-10): where XcodeGen says it wrote the
project, and what `xcresulttool get build-results` says of a build, read
from what the real tools printed (`fixtures/swift-tools/xcodegen-*` and
`app-build-*`).
*/

import { describe, expect, it } from 'vitest';

import {
  parseBuildResults,
  projectFrom,
} from '../../src/swift-pack/app-build-adapter.js';
import { readRecording } from '../swift-tools/recording.js';

const ROOTS = ['/private/repo', '/repo'];
const SPEC = 'ios/project.yml';

function results(name: string) {
  return parseBuildResults(readRecording(name).stdout, ROOTS, SPEC);
}

/**
One issue of a report, as `xcresulttool` writes it.
*/
function issue(message: string, sourceURL?: unknown, issueType = 'Error') {
  return { issueType, message, ...(sourceURL !== undefined && { sourceURL }) };
}

function report(lists: {
  status?: unknown;
  errors?: unknown;
  warnings?: unknown;
  analyzerWarnings?: unknown;
}): string {
  return JSON.stringify({
    status: 'failed',
    errors: [],
    warnings: [],
    analyzerWarnings: [],
    ...lists,
  });
}

/**
A recorded report, read as `swift-build`'s for a package at `Shell`, as
each `rule file line tool`.
*/
function asBuild(name: string) {
  return parseBuildResults(
    readRecording(name).stdout,
    ROOTS,
    'Shell/Package.swift',
    'swift-build',
  )?.map(({ ruleId, file, line, tool }) => [ruleId, file, line, tool]);
}

function parse(text: string) {
  return parseBuildResults(text, ROOTS, SPEC);
}

/**
Each violation as `rule file:line message`.
*/
function lines(text: string): string[] | undefined {
  return parse(text)?.map(
    ({ ruleId, file, line, message }) =>
      `${ruleId} ${file}:${String(line)} ${message}`,
  );
}

describe('projectFrom', () => {
  it('reads where XcodeGen 2.49.0 said it wrote the project', () => {
    expect(projectFrom(readRecording('xcodegen-generate').stdout)).toBe(
      '/repo/Demo.xcodeproj',
    );
  });

  it('takes the line that names the project, wherever it is', () => {
    expect(
      projectFrom('Created project at /repo/ios/My App.xcodeproj \nDone\n'),
    ).toBe('/repo/ios/My App.xcodeproj');
  });

  it('answers nothing for output that names no project', () => {
    expect(projectFrom('')).toBeUndefined();
    expect(projectFrom('Created project at \n')).toBeUndefined();
    expect(
      projectFrom('It said: Created project at /repo/Demo.xcodeproj\n'),
    ).toBeUndefined();
    expect(
      projectFrom(readRecording('xcodegen-unknown-target-type').stdout),
    ).toBeUndefined();
  });
});

describe('parseBuildResults, over what xcresulttool printed', () => {
  it('reads a clean build as no violation: its warnings are in no file', () => {
    expect(results('app-build-clean')).toStrictEqual([]);
  });

  it('reads a compiler error at its file, its line counted from one', () => {
    expect(results('app-build-type-error')).toStrictEqual([
      {
        ruleId: 'swift-app-build/swift-compiler-error',
        file: 'App/Broken.swift',
        line: 3,
        message:
          "Cannot convert return expression of type 'String' to return type " +
          "'Int'",
        severity: 'error',
        fixable: false,
        tool: 'swift-app-build',
      },
    ]);
  });

  it('reads an error in a local package at the package’s own file', () => {
    expect(results('app-build-package-error')).toStrictEqual([
      {
        ruleId: 'swift-app-build/swift-compiler-error',
        file: 'Packages/Core/Sources/Core/Tier.swift',
        line: 2,
        message:
          "Cannot convert return expression of type 'Int' to return type " +
          "'String'",
        severity: 'error',
        fixable: false,
        tool: 'swift-app-build',
      },
    ]);
  });

  it('reads a warning in a file of the repository as a blocking violation', () => {
    expect(results('app-build-warning')).toStrictEqual([
      {
        ruleId: 'swift-app-build/no-usage',
        file: 'App/Unused.swift',
        line: 2,
        message:
          "Initialization of immutable value 'spare' was never used; " +
          "consider replacing with assignment to '_' or removing it",
        severity: 'error',
        fixable: false,
        tool: 'swift-app-build',
      },
    ]);
  });

  it('files a link failure against the spec, and drops the linker’s warnings', () => {
    expect(results('app-build-link-error')).toStrictEqual([
      {
        ruleId: 'swift-app-build/error',
        file: SPEC,
        message: 'Undefined symbol: _guardrails_missing_symbol',
        severity: 'error',
        fixable: false,
        tool: 'swift-app-build',
      },
      {
        ruleId: 'swift-app-build/error',
        file: SPEC,
        message:
          'Linker command failed with exit code 1 (use -v to see invocation)',
        severity: 'error',
        fixable: false,
        tool: 'swift-app-build',
      },
    ]);
  });

  it('takes no verdict from a report of a build that was never started', () => {
    expect(results('app-build-no-scheme')).toBeUndefined();
  });

  it('files each finding as the tool it is handed, and one in no file against the fallback', () => {
    expect(asBuild('app-build-type-error')).toStrictEqual([
      [
        'swift-build/swift-compiler-error',
        'App/Broken.swift',
        3,
        'swift-build',
      ],
    ]);
    expect(asBuild('app-build-link-error')).toStrictEqual([
      ['swift-build/error', 'Shell/Package.swift', undefined, 'swift-build'],
      ['swift-build/error', 'Shell/Package.swift', undefined, 'swift-build'],
    ]);
  });
});

describe('parseBuildResults, by rule', () => {
  it('takes no verdict from text that is not a report', () => {
    expect(parse('')).toBeUndefined();
    expect(parse('Error: File or directory doesn’t exist')).toBeUndefined();
    expect(parse('[]')).toBeUndefined();
    expect(parse('null')).toBeUndefined();
    expect(parse(report({ status: 3 }))).toBeUndefined();
    expect(parse(report({ status: 'cancelled' }))).toBeUndefined();
  });

  it('reads a succeeded and a failed build alike', () => {
    expect(parse(report({ status: 'succeeded' }))).toStrictEqual([]);
    expect(parse(report({ status: 'failed' }))).toStrictEqual([]);
  });

  it.each(['errors', 'warnings', 'analyzerWarnings'] as const)(
    'takes no verdict from a report whose %s is not a list of issues',
    (list) => {
      expect(parse(report({ [list]: undefined }))).toBeUndefined();
      expect(parse(report({ [list]: {} }))).toBeUndefined();
      expect(parse(report({ [list]: ['text'] }))).toBeUndefined();
      expect(parse(report({ [list]: [null] }))).toBeUndefined();
      expect(
        parse(report({ [list]: [issue('fine'), { issueType: 'Error' }] })),
      ).toBeUndefined();
      expect(
        parse(report({ [list]: [{ issueType: 'Error' }] })),
      ).toBeUndefined();
      expect(
        parse(report({ [list]: [{ message: 'no type' }] })),
      ).toBeUndefined();
      expect(
        parse(report({ [list]: [{ issueType: 3, message: 'm' }] })),
      ).toBeUndefined();
      expect(
        parse(report({ [list]: [{ issueType: 'Error', message: 3 }] })),
      ).toBeUndefined();
    },
  );

  it('reads a located static-analyzer warning as it reads a warning', () => {
    expect(
      lines(
        report({
          status: 'succeeded',
          analyzerWarnings: [
            issue('leak', 'file:///repo/App/A.m#StartingLineNumber=4', 'Leak'),
            issue('nowhere', undefined, 'Leak'),
          ],
        }),
      ),
    ).toStrictEqual(['swift-app-build/leak App/A.m:5 leak']);
  });

  it('names a rule for an issue type, each run of other characters a hyphen', () => {
    expect(
      lines(
        report({
          errors: [
            issue('a', undefined, 'Swift  Compiler: Error'),
            issue('b', undefined, 'No-usage'),
            issue('c', undefined, 'Interface Builder 2'),
          ],
        }),
      ),
    ).toStrictEqual([
      `swift-app-build/swift-compiler-error ${SPEC}:undefined a`,
      `swift-app-build/no-usage ${SPEC}:undefined b`,
      `swift-app-build/interface-builder-2 ${SPEC}:undefined c`,
    ]);
  });

  it('places an issue by its URL, in whichever form the root takes', () => {
    expect(
      lines(
        report({
          errors: [
            issue('real path', 'file:///private/repo/App/A.swift'),
            issue(
              'a space',
              'file:///repo/My%20App/A.swift#StartingLineNumber=0',
            ),
            issue('no line', 'file:///repo/App/Assets.xcassets#Timestamp=1'),
            issue(
              'not a number',
              'file:///repo/App/A.swift#StartingLineNumber=x',
            ),
            issue(
              'later key',
              'file:///repo/App/A.swift#Timestamp=1&StartingLineNumber=9',
            ),
            issue(
              'a fraction',
              'file:///repo/App/A.swift#StartingLineNumber=4.5',
            ),
            issue(
              'below zero',
              'file:///repo/App/A.swift#StartingLineNumber=-1',
            ),
            issue(
              'a file named like a project',
              'file:///repo/App/Demo.xcodeproj.swift',
            ),
          ],
        }),
      ),
    ).toStrictEqual([
      'swift-app-build/error App/A.swift:undefined real path',
      'swift-app-build/error My App/A.swift:1 a space',
      'swift-app-build/error App/Assets.xcassets:undefined no line',
      'swift-app-build/error App/A.swift:undefined not a number',
      'swift-app-build/error App/A.swift:10 later key',
      'swift-app-build/error App/A.swift:undefined a fraction',
      'swift-app-build/error App/A.swift:undefined below zero',
      'swift-app-build/error App/Demo.xcodeproj.swift:undefined a file named like a project',
    ]);
  });

  it('files an error against the spec when it is in no file of the repository', () => {
    expect(
      lines(
        report({
          errors: [
            issue('outside', 'file:///elsewhere/A.swift#StartingLineNumber=1'),
            issue(
              'a checkout',
              'file:///repo/ios/.build/x/A.swift#StartingLineNumber=1',
            ),
            issue('the project', 'file:///repo/ios/Demo.xcodeproj'),
            issue(
              'inside the project',
              'file:///repo/Demo.xcodeproj/project.pbxproj#StartingLineNumber=1',
            ),
            issue(
              'a workspace',
              'file:///repo/Demo.xcworkspace/contents.xcworkspacedata',
            ),
            issue(
              'not a file',
              'https://host/repo/App/A.swift#StartingLineNumber=1',
            ),
            issue('not a URL', 'App/A.swift'),
            issue('not text', ['file:///repo/App/A.swift']),
          ],
        }),
      ),
    ).toStrictEqual(
      [
        'outside',
        'a checkout',
        'the project',
        'inside the project',
        'a workspace',
        'not a file',
        'not a URL',
        'not text',
      ].map((message) => `swift-app-build/error ${SPEC}:undefined ${message}`),
    );
  });

  it('drops a warning that is in no file of the repository', () => {
    expect(
      lines(
        report({
          status: 'succeeded',
          warnings: [
            issue('outside', 'file:///elsewhere/A.swift#StartingLineNumber=1'),
            issue('the project', 'file:///repo/Demo.xcodeproj'),
            issue('nowhere'),
            issue('here', 'file:///repo/App/A.swift#StartingLineNumber=1'),
          ],
        }),
      ),
    ).toStrictEqual(['swift-app-build/error App/A.swift:2 here']);
  });

  it('reports an issue once, however often the build raised it', () => {
    const twice = [
      issue('same', 'file:///repo/App/A.swift#StartingLineNumber=1'),
      issue('same', 'file:///repo/App/A.swift#StartingLineNumber=1'),
      issue('same', 'file:///repo/App/A.swift#StartingLineNumber=2'),
      issue('same', 'file:///repo/App/B.swift#StartingLineNumber=1'),
      issue('other', 'file:///repo/App/A.swift#StartingLineNumber=1'),
    ];
    expect(lines(report({ errors: twice, warnings: twice }))).toStrictEqual([
      'swift-app-build/error App/A.swift:2 same',
      'swift-app-build/error App/A.swift:3 same',
      'swift-app-build/error App/B.swift:2 same',
      'swift-app-build/error App/A.swift:2 other',
    ]);
  });

  it('leaves the line out of a violation that has none', () => {
    const [violation] = parse(report({ errors: [issue('nowhere')] })) ?? [];
    expect(violation).toStrictEqual({
      ruleId: 'swift-app-build/error',
      file: SPEC,
      message: 'nowhere',
      severity: 'error',
      fixable: false,
      tool: 'swift-app-build',
    });
  });
});
