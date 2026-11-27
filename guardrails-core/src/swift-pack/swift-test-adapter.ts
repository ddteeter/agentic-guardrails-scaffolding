/**
 * `swift test` adapter (GR-09): failing tests, as violations.
 *
 * The two test libraries report in two places. XCTest prints a failed
 * assertion on stdout as `<path>:<line>: error: -[Module.Class test] :
 * <message>`. Swift Testing's stdout names only a file's base name, so its
 * failures are read from the event stream (`--event-stream-output-path`):
 * one JSON object per line, an `issueRecorded` event per issue, with the
 * full path. An issue marked known (`withKnownIssue`) is not a failure;
 * the diff auditor is what answers for that call.
 */

import { isRecord } from '../is-record.js';
import { parseJsonText } from '../json-file.js';
import type { Violation } from '../violation.js';
import { repoPathOf } from './diagnostic-paths.js';

function failure(
  file: string,
  line: number | undefined,
  message: string,
): Violation {
  return {
    ruleId: 'swift-test/failed',
    file,
    ...(line !== undefined && { line }),
    message,
    severity: 'error',
    fixable: false,
    tool: 'swift-test',
  };
}

const XCTEST_MARKER = ': error: ';
const WHOLE_NUMBER = /^\d+$/;

/**
 * One stdout line as an XCTest failure. The location is `<path>:<line>`
 * with no column, which is what tells it from a compiler diagnostic.
 */
function xctestFailureOf(
  text: string,
  roots: readonly string[],
): Violation | undefined {
  const at = text.indexOf(XCTEST_MARKER);
  if (at === -1) {
    return undefined;
  }
  const parts = text.slice(0, at).split(':');
  const line = parts.pop() ?? '';
  // `<path>:<line>:<column>` is the compiler's, and `swift-build` reads it.
  if (!WHOLE_NUMBER.test(line) || WHOLE_NUMBER.test(parts.at(-1) ?? '')) {
    return undefined;
  }
  const file = repoPathOf(parts.join(':'), roots);
  return file === undefined
    ? undefined
    : failure(file, Number(line), text.slice(at + XCTEST_MARKER.length));
}

export function parseXctestFailures(
  stdout: string,
  roots: readonly string[],
): Violation[] {
  return stdout.split('\n').flatMap((raw) => {
    const found = xctestFailureOf(raw.trimEnd(), roots);
    return found === undefined ? [] : [found];
  });
}

/**
Where an issue was recorded, as far as the event says.
*/
function locationOf(
  issue: unknown,
  roots: readonly string[],
): { file: string; line?: number } | undefined {
  const location = isRecord(issue) ? issue.sourceLocation : undefined;
  if (!isRecord(location) || typeof location._filePath !== 'string') {
    return undefined;
  }
  const file = repoPathOf(location._filePath, roots);
  if (file === undefined) {
    return undefined;
  }
  return typeof location.line === 'number'
    ? { file, line: location.line }
    : { file };
}

function textOf(messages: unknown): string {
  const texts = Array.isArray(messages)
    ? messages.flatMap((message: unknown) =>
        isRecord(message) && typeof message.text === 'string'
          ? [message.text]
          : [],
      )
    : [];
  return texts.length === 0 ? 'an issue was recorded' : texts.join('; ');
}

/**
 * The test an issue belongs to, without the test's own source location: a
 * test id is `Module.Suite/name()/File.swift:line:column`.
 */
function testNameOf(testID: unknown): string {
  if (typeof testID !== 'string') {
    return '';
  }
  const slash = testID.lastIndexOf('/');
  return `${slash === -1 ? testID : testID.slice(0, slash)}: `;
}

/**
 * The failures in a Swift Testing event stream. An issue the stream gives
 * no usable location for is filed against `fallbackFile`, the package's
 * manifest: it still failed.
 */
export function parseTestEvents(
  stream: string,
  roots: readonly string[],
  fallbackFile: string,
): Violation[] {
  const violations: Violation[] = [];
  for (const line of stream.split('\n')) {
    const { parsed } = parseJsonText(line);
    const payload = isRecord(parsed) ? parsed.payload : undefined;
    if (
      !isRecord(parsed) ||
      parsed.kind !== 'event' ||
      !isRecord(payload) ||
      payload.kind !== 'issueRecorded'
    ) {
      continue;
    }
    if (isRecord(payload.issue) && payload.issue.isKnown === true) {
      continue;
    }
    const location = locationOf(payload.issue, roots);
    violations.push(
      failure(
        location?.file ?? fallbackFile,
        location?.line,
        `${testNameOf(payload.testID)}${textOf(payload.messages)}`,
      ),
    );
  }
  return violations;
}
