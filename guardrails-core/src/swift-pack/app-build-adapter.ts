/**
The app build's adapter (GR-10): what XcodeGen and a build's result
bundle said, as the analyzer reads them.

The verdict comes from `xcrun xcresulttool get build-results`, one JSON
document with a schema, and not from the build log: the log is some
hundreds of command lines, and a link failure has no located line in it
at all. Each issue has an `issueType`, a `message` and, when it is
somewhere, a `sourceURL` (`file://<path>#…&StartingLineNumber=<n>`, the
line counted from zero).
*/

import path from 'node:path';

import { isRecord } from '../is-record.js';
import { parseJsonText } from '../json-file.js';
import type { Violation } from '../violation.js';
import { repoPathOf } from './diagnostic-paths.js';

export const APP_BUILD = 'swift-app-build';

const CREATED = 'Created project at ';

/**
Where `xcodegen generate` said it wrote the project: its own last word
on a path that the spec's `name` and options decide.
*/
export function projectFrom(stdout: string): string | undefined {
  const line = stdout.split('\n').find((text) => text.startsWith(CREATED));
  const project = line?.slice(CREATED.length).trim();
  return project === '' ? undefined : project;
}

/**
The statuses of a build that ran to a verdict.
*/
const BUILT: ReadonlySet<unknown> = new Set(['succeeded', 'failed']);

/**
The lists of a report, and whether an issue in no file is still a finding.
*/
const LISTS = [
  ['errors', true],
  ['warnings', false],
  ['analyzerWarnings', false],
] as const;

interface Issue {
  issueType: string;
  message: string;
  sourceURL: unknown;
}

function isIssue(value: unknown): value is Issue {
  return (
    isRecord(value) &&
    typeof value.issueType === 'string' &&
    typeof value.message === 'string'
  );
}

/**
What Xcode generates and the repository does not hold as source.
*/
const GENERATED = /\.(?:xcodeproj|xcworkspace)$/;

interface Place {
  file: string;
  line?: number;
}

/**
The file of the repository an issue is in, and its line when it has one;
`undefined` for an issue that is nowhere, outside the repository, under a
`.build`, or against the generated project.
*/
function placeOf(
  sourceURL: unknown,
  roots: readonly string[],
): Place | undefined {
  if (typeof sourceURL !== 'string' || !URL.canParse(sourceURL)) {
    return undefined;
  }
  const url = new URL(sourceURL);
  if (url.protocol !== 'file:') {
    return undefined;
  }
  const file = repoPathOf(decodeURIComponent(url.pathname), roots);
  if (
    file === undefined ||
    file.split(path.posix.sep).some((segment) => GENERATED.test(segment))
  ) {
    return undefined;
  }
  const start = Number(
    new URLSearchParams(url.hash.slice(1)).get('StartingLineNumber') ?? NaN,
  );
  return Number.isSafeInteger(start) && start >= 0
    ? { file, line: start + 1 }
    : { file };
}

function ruleOf(tool: string, issueType: string): string {
  return `${tool}/${issueType.toLowerCase().replaceAll(/[^a-z\d]+/g, '-')}`;
}

/**
The violations of a build's report, or `undefined` when `text` is not
the report of a build that ran to a verdict (the caller then has no
verdict, and says so).

Every error is a violation, filed against `fallbackFile` (the app's spec,
a package's manifest) when it is in no file. A warning is one only where
it is in a file of the repository: a build raises warnings of its own
that are in none. Each is `tool`'s finding: `swift-app-build`'s, or
`swift-build`'s for an iOS-only package (#415).
*/
export function parseBuildResults(
  text: string,
  roots: readonly string[],
  fallbackFile: string,
  tool = APP_BUILD,
): Violation[] | undefined {
  const { parsed } = parseJsonText(text);
  return isRecord(parsed) && BUILT.has(parsed.status)
    ? violationsOf(parsed, roots, { fallbackFile, tool })
    : undefined;
}

function violationOf(
  { issueType, message }: Issue,
  place: Place,
  tool: string,
): Violation {
  return {
    ruleId: ruleOf(tool, issueType),
    ...place,
    message,
    severity: 'error',
    fixable: false,
    tool,
  };
}

/**
The violations of a report's lists, each issue once; `undefined` when a
list is not a list of issues.
*/
function violationsOf(
  report: Record<string, unknown>,
  roots: readonly string[],
  { fallbackFile, tool }: { fallbackFile: string; tool: string },
): Violation[] | undefined {
  const seen = new Set<string>();
  const violations: Violation[] = [];
  for (const [list, isAlwaysFinding] of LISTS) {
    const issues = report[list];
    if (!Array.isArray(issues) || issues.some((entry) => !isIssue(entry))) {
      return undefined;
    }
    for (const issue of issues) {
      const place =
        placeOf(issue.sourceURL, roots) ??
        (isAlwaysFinding ? { file: fallbackFile } : undefined);
      const key = JSON.stringify([place, issue.message]);
      if (place === undefined || seen.has(key)) {
        continue;
      }

      seen.add(key);
      violations.push(violationOf(issue, place, tool));
    }
  }
  return violations;
}
