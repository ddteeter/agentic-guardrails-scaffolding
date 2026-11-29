/**
 * `swift build` adapter (GR-07): the compiler's located diagnostics, as
 * violations.
 *
 * Run with `-Xswiftc -diagnostic-style=llvm`, the compiler prints each
 * diagnostic on stdout as one line, `<path>:<line>:<col>: error: <message>`,
 * with ` [#Group]` at the end when it has a group. A broken `Package.swift`
 * is reported on stderr in the default style instead, each diagnostic
 * twice, around a code excerpt. Both streams are read, and a diagnostic is
 * reported once. Notes and remarks are context, not findings; a warning is
 * a finding (the stack's contract is warnings as errors, which
 * `swift-settings` enforces), so it blocks too.
 */

import type { Violation } from '../violation.js';
import { repoPathOf } from './diagnostic-paths.js';

const KINDS = ['error', 'warning'] as const;

type Kind = (typeof KINDS)[number];

interface Diagnostic {
  file: string;
  line: number;
  kind: Kind;
  message: string;
}

const WHOLE_NUMBER = /^\d+$/;

/**
`<path>:<line>:<col>`, with an absolute path and two whole numbers.
*/
function locationOf(text: string): { file: string; line: number } | undefined {
  const parts = text.split(':');
  const column = parts.pop() ?? '';
  const line = parts.pop() ?? '';
  const file = parts.join(':');
  if (
    !file.startsWith('/') ||
    !WHOLE_NUMBER.test(line) ||
    !WHOLE_NUMBER.test(column)
  ) {
    return undefined;
  }
  return { file, line: Number(line) };
}

function diagnosticOf(text: string): Diagnostic | undefined {
  for (const kind of KINDS) {
    const marker = `: ${kind}: `;
    const at = text.indexOf(marker);
    const location = at === -1 ? undefined : locationOf(text.slice(0, at));
    if (location !== undefined) {
      return { ...location, kind, message: text.slice(at + marker.length) };
    }
  }
  return undefined;
}

const GROUP = /^[\w-]+$/;

/**
The message without its ` [#Group]`, and the group, when it has one.
*/
function splitGroup(message: string): { text: string; group?: string } {
  const open = message.lastIndexOf(' [#');
  const group = message.slice(open + 3, -1);
  return open !== -1 && message.endsWith(']') && GROUP.test(group)
    ? { text: message.slice(0, open), group }
    : { text: message };
}

export function parseSwiftBuildOutput(
  stdout: string,
  stderr: string,
  roots: readonly string[],
): Violation[] {
  const seen = new Set<string>();
  const violations: Violation[] = [];
  const lines = `${stdout}\n${stderr}`.split('\n');
  for (const raw of lines) {
    const diagnostic = diagnosticOf(raw.trimEnd());
    if (diagnostic === undefined) {
      continue;
    }
    const file = repoPathOf(diagnostic.file, roots);
    if (file === undefined) {
      continue;
    }
    const key = `${file}:${String(diagnostic.line)}:${diagnostic.message}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const { text, group } = splitGroup(diagnostic.message);
    violations.push({
      ruleId: `swift-build/${group ?? diagnostic.kind}`,
      file,
      line: diagnostic.line,
      message: text,
      severity: 'error',
      fixable: false,
      tool: 'swift-build',
    });
  }
  return violations;
}
