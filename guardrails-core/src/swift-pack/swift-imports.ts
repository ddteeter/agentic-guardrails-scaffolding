/**
 * `swift-imports` (GR-08): the architecture gate for a Swift stack.
 *
 * SwiftPM lets a target import a module it does not declare, as long as
 * some dependency brings it along, and it cannot ban a module at all. So
 * the boundaries are held here: each target's `import` statements, read
 * with the Swift lexer (an `import` in a comment or a string is not one),
 * against the stack's import rules file.
 *
 * The rules file names layers (a layer is a list of target-name patterns,
 * `*` standing for any run of characters) and a list of things that are
 * forbidden:
 *
 * - `{ "name", "rule": "undeclared" }`: importing a module of the stack
 *   that the target does not declare;
 * - `{ "name", "from": L, "modules": [...] }`: a target in layer `L`
 *   (`!L`: not in it) importing one of the modules;
 * - `{ "name", "from": L, "to": M }`: a target in `L` importing a target in
 *   layer `M` (`"rule": "different-target"` may say so explicitly);
 * - `{ "name", "rule": "testable-own" }`: a test target's `@testable
 *   import` of anything but the target it is named for.
 */

import { isRecord } from '../is-record.js';
import { parseJsonText } from '../json-file.js';
import { lexSwift, type SwiftToken } from '../swift-lexer/index.js';
import type { Violation } from '../violation.js';
import { isListOf } from './list-of.js';

export interface SwiftImport {
  module: string;
  line: number;
  isTestable: boolean;
}

/**
What `import` can be followed by to import one declaration of a module.
*/
const DECLARATION_KINDS: ReadonlySet<string> = new Set([
  'struct',
  'class',
  'enum',
  'protocol',
  'typealias',
  'func',
  'let',
  'var',
]);

/**
 * The module an `import` names: the identifier after it on its line, past
 * a declaration kind when one more identifier follows that (`import struct
 * Kit.Thing` imports from `Kit`; `import struct` imports a module called
 * `struct`). `after` is the two tokens that follow the `import`.
 */
function moduleOf(
  after: readonly SwiftToken[],
  line: number,
): string | undefined {
  const [first, second] = after.map((token) =>
    token.kind === 'identifier' && token.line === line ? token.text : undefined,
  );
  // With no name after the `import` there is no kind to look past either.
  return second !== undefined && DECLARATION_KINDS.has(first ?? '')
    ? second
    : first;
}

/**
 * Does the statement an `import` belongs to carry `@testable`? `before` is
 * what precedes the `import` on its line; the statement starts after the
 * last `;` there.
 */
function isTestable(before: readonly SwiftToken[]): boolean {
  const texts = before.map((token) => token.text);
  const statement = texts.slice(texts.lastIndexOf(';') + 1).join(' ');
  // Spaces around it, so that the attribute is matched as whole words.
  return ` ${statement} `.includes(' @ testable ');
}

/**
 * Every `import` statement of a Swift source file, in order. `import` is a
 * reserved word, so outside comments and strings (which the lexer keeps
 * whole) a token spelt `import` with a name after it on its line is one.
 */
export function importsIn(source: string): SwiftImport[] {
  const tokens = lexSwift(source).filter((token) => token.kind !== 'comment');
  const imports: SwiftImport[] = [];
  for (const [at, token] of tokens.entries()) {
    const module =
      token.text === 'import'
        ? moduleOf(tokens.slice(at + 1, at + 3), token.line)
        : undefined;
    if (module !== undefined) {
      const before = tokens
        .slice(0, at)
        .filter((earlier) => earlier.line === token.line);
      imports.push({
        module,
        line: token.line,
        isTestable: isTestable(before),
      });
    }
  }
  return imports;
}

/**
A layer a rule names: the layer, or with `!` everything outside it.
*/
interface LayerReference {
  layer: string;
  isNegated: boolean;
}

type ForbiddenRule =
  | { name: string; kind: 'undeclared' | 'testable-own' }
  | { name: string; kind: 'modules'; from: LayerReference; modules: string[] }
  | { name: string; kind: 'layer'; from: LayerReference; to: LayerReference };

export interface ImportRules {
  layers: Record<string, string[]>;
  forbidden: ForbiddenRule[];
}

function referenceOf(text: string): LayerReference {
  return text.startsWith('!')
    ? { layer: text.slice(1), isNegated: true }
    : { layer: text, isNegated: false };
}

/**
One entry of `forbidden`: the rule, or what is wrong with the entry.
*/
type ParsedRule = { rule: ForbiddenRule } | { problem: string };

const WHOLE_RULES = ['undeclared', 'testable-own'] as const;

/**
The rule a `from` entry is, once its `from` is known to be a string.
*/
function layeredRule(
  entry: Record<string, unknown>,
  name: string,
  fromText: string,
  layers: Record<string, unknown>,
): ParsedRule {
  const from = referenceOf(fromText);
  const to = typeof entry.to === 'string' ? referenceOf(entry.to) : undefined;
  const unknown = [from, to].find(
    (reference) =>
      reference !== undefined && !Object.hasOwn(layers, reference.layer),
  );
  if (unknown !== undefined) {
    return { problem: `names a layer that is not defined: ${unknown.layer}` };
  }
  if (Object.hasOwn(entry, 'modules')) {
    return isListOf(entry.modules, 'string')
      ? { rule: { name, kind: 'modules', from, modules: entry.modules } }
      : { problem: 'has modules that are not a list of names' };
  }
  return to === undefined
    ? { problem: NO_FORM }
    : { rule: { name, kind: 'layer', from, to } };
}

const NO_FORM =
  'is none of the forms: a rule, from with modules, or from with to';

function ruleOf(
  entry: Record<string, unknown>,
  name: string,
  layers: Record<string, unknown>,
): ParsedRule {
  const whole = WHOLE_RULES.find((kind) => kind === entry.rule);
  if (whole !== undefined) {
    return { rule: { name, kind: whole } };
  }
  if (entry.rule !== undefined && entry.rule !== 'different-target') {
    return {
      problem: `has a rule this version does not know: ${JSON.stringify(entry.rule)}`,
    };
  }
  return typeof entry.from === 'string'
    ? layeredRule(entry, name, entry.from, layers)
    : { problem: NO_FORM };
}

function parseForbidden(
  forbidden: readonly unknown[],
  layers: Record<string, unknown>,
): { rules: ForbiddenRule[]; problems: string[] } {
  const rules: ForbiddenRule[] = [];
  const problems: string[] = [];
  for (const [index, entry] of forbidden.entries()) {
    const label = `forbidden entry ${String(index + 1)}`;
    if (!isRecord(entry)) {
      problems.push(`${label} is not an object`);
    } else if (typeof entry.name === 'string') {
      const parsed = ruleOf(entry, entry.name, layers);
      if ('rule' in parsed) {
        rules.push(parsed.rule);
      } else {
        problems.push(`${label} (${entry.name}) ${parsed.problem}`);
      }
    } else {
      problems.push(`${label} has no name`);
    }
  }
  return { rules, problems };
}

/**
 * The rules file, or everything that is wrong with it. A file with one
 * entry that cannot be read yields no rules at all: a rule that was skipped
 * is not a rule that passed.
 */
export function parseImportRules(
  text: string,
): { rules: ImportRules } | { problems: string[] } {
  const { parsed } = parseJsonText(text);
  if (!isRecord(parsed)) {
    return { problems: ['the file is not a JSON object'] };
  }
  const layers = parsed.layers ?? {};
  if (!isRecord(layers)) {
    return { problems: ['layers is not an object of layer to target names'] };
  }
  const forbidden = parsed.forbidden ?? [];
  if (!Array.isArray(forbidden)) {
    return { problems: ['forbidden is not a list of rules'] };
  }
  const named: Record<string, string[]> = {};
  const problems: string[] = [];
  for (const [layer, patterns] of Object.entries(layers)) {
    if (isListOf(patterns, 'string')) {
      named[layer] = patterns;
    } else {
      problems.push(`layers.${layer} is not a list of target names`);
    }
  }
  const read = parseForbidden(forbidden, layers);
  problems.push(...read.problems);
  return problems.length > 0
    ? { problems }
    : { rules: { layers: named, forbidden: read.rules } };
}

/**
One target's imports, with what the rules ask about the target.
*/
export interface TargetImports {
  name: string;
  isTest: boolean;
  /**
  The modules its manifest lets it import: its dependencies, spelt out.
  */
  declared: readonly string[];
  imports: readonly (SwiftImport & { file: string })[];
}

const REGEX_SPECIAL = /[.*+?^${}()|[\]\\]/g;

/**
Does `name` match `pattern`, where `*` is any run of characters?
*/
function isNamed(name: string, pattern: string): boolean {
  const parts = pattern
    .split('*')
    .map((part) => part.replaceAll(REGEX_SPECIAL, String.raw`\$&`));
  return new RegExp(`^${parts.join('.*')}$`).test(name);
}

function isInLayer(
  name: string,
  reference: LayerReference,
  rules: ImportRules,
): boolean {
  // Every layer a rule names is defined: the rules were refused otherwise.
  const isMember =
    rules.layers[reference.layer]?.some((pattern) => isNamed(name, pattern)) ===
    true;
  return isMember !== reference.isNegated;
}

/**
The target a test target is named for: `CoreTests` tests `Core`.
*/
function ownTargetOf(testTarget: string): string {
  return testTarget.endsWith('Tests') ? testTarget.slice(0, -5) : testTarget;
}

interface Judged {
  target: TargetImports;
  imported: TargetImports['imports'][number];
  rules: ImportRules;
  /**
  Every module the stack's covered packages define.
  */
  modules: readonly string[];
}

function isForbiddenLayer(
  rule: Extract<ForbiddenRule, { kind: 'layer' }>,
  { target, imported, rules, modules }: Judged,
): boolean {
  // "Everything outside a layer" means every module of the stack outside
  // it, not every system framework.
  const isTarget = !rule.to.isNegated || modules.includes(imported.module);
  return (
    isTarget &&
    imported.module !== target.name &&
    isInLayer(target.name, rule.from, rules) &&
    isInLayer(imported.module, rule.to, rules)
  );
}

/**
What is wrong with one import under one rule, when something is.
*/
function messageOf(rule: ForbiddenRule, judged: Judged): string | undefined {
  const { target, imported, rules, modules } = judged;
  const { module } = imported;
  const forbidden =
    `target ${target.name} imports ${module}, which the stack’s import ` +
    `rules forbid it (${rule.name}). Move the code that needs ${module} to ` +
    `a target that may use it; the rules are the owner’s, in the import ` +
    `rules file.`;
  switch (rule.kind) {
    case 'undeclared': {
      return modules.includes(module) &&
        module !== target.name &&
        !target.declared.includes(module)
        ? `target ${target.name} imports ${module}, which it does not ` +
            `declare as a dependency: it builds only because another ` +
            `dependency happens to bring ${module} along. Add ${module} to ` +
            `the target’s dependencies in Package.swift, or drop the import.`
        : undefined;
    }
    case 'testable-own': {
      const own = ownTargetOf(target.name);
      return module !== own && target.isTest && imported.isTestable
        ? `test target ${target.name} has a @testable import of ${module}. ` +
            `A test target may reach inside only the target it is named ` +
            `for (${own}); test ${module} through its public API, or in ` +
            `its own test target.`
        : undefined;
    }
    case 'modules': {
      return isInLayer(target.name, rule.from, rules) &&
        rule.modules.includes(module)
        ? forbidden
        : undefined;
    }
    case 'layer': {
      return isForbiddenLayer(rule, judged) ? forbidden : undefined;
    }
  }
}

/**
 * Every import of `targets` that a rule forbids: by target, then by import,
 * then in the order the rules are written. `modules` is every module the
 * covered packages define.
 */
export function importViolations(
  targets: readonly TargetImports[],
  rules: ImportRules,
  modules: readonly string[],
): Violation[] {
  const violations: Violation[] = [];
  for (const target of targets) {
    for (const imported of target.imports) {
      for (const rule of rules.forbidden) {
        const message = messageOf(rule, { target, imported, rules, modules });
        if (message !== undefined) {
          violations.push({
            ruleId: `swift-imports/${rule.name}`,
            file: imported.file,
            line: imported.line,
            message,
            severity: 'error',
            fixable: false,
            tool: 'swift-imports',
          });
        }
      }
    }
  }
  return violations;
}
