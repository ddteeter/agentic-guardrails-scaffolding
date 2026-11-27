/**
 * `tool-config-escape` (GR-04): the diff auditor's rule for a Swift tool's
 * own config file. A line signature cannot judge these files. They are not
 * source, and whether an added line weakens a check depends on the key it
 * sits under: `- force_cast` under `opt_in_rules` turns a rule on, the same
 * line under `disabled_rules` turns it off.
 *
 * Covered: `.swiftlint.yml` (`disabled_rules`, `excluded`, at any depth, so a
 * rule's own `excluded` list counts), `.periphery.yml` (`retain_*`) and
 * `.swiftformat` (`--disable`, `--exclude`). All three are also on the fixer
 * denylist (`scope.ts`); this rule is what holds the main agent.
 *
 * Imports nothing: pure over the lines it is fed.
 */

/**
 * One file's rule, fed the post-change lines of a hunk in order, context
 * lines included: a context line can be the key the next added line sits
 * under. Whether a line that weakens a check is a FINDING is the caller's to
 * say (only an added line is).
 */
export interface ToolConfigAuditor {
  /**
  Read the next line; `true` when it is one that weakens a check.
  */
  line(text: string): boolean;
}

/**
 * A config line without its comment. Everything from the first `#` goes: in
 * YAML a `#` glued to a word is not a comment, but what precedes it is never
 * blank and never completes a key, so the simpler rule reads every line the
 * same way.
 */
export function withoutComment(text: string): string {
  return text.replace(/#.*/, '');
}

const YAML_KEY = /^\s*([\w-]+)\s*:/;

const JSON_KEY = /^\s*"([\w-]+)"\s*:/;

/**
 * A file of keys in which some keys are escapes. Tracks the last key seen,
 * at any indentation: every non-key line (a list item, a continuation, a
 * closing bracket) belongs to it.
 *
 * `before` holds the post-change lines above the hunk. Without it the key a
 * hunk begins under is unknown, and `isEscapeWhenUnknown` says how a line
 * under an unknown key is read.
 */
function keyedAuditor(
  key: RegExp,
  isEscapeKey: (name: string) => boolean,
  before: readonly string[] | undefined,
  isEscapeWhenUnknown: boolean,
): ToolConfigAuditor {
  let isUnderEscape: boolean | undefined;
  const isEscape = (text: string): boolean => {
    const content = withoutComment(text);
    if (content.trim() === '') {
      return false;
    }
    const name = key.exec(content)?.[1];
    if (name !== undefined) {
      isUnderEscape = isEscapeKey(name);
    }
    return isUnderEscape ?? isEscapeWhenUnknown;
  };
  if (before !== undefined) {
    // A readable file starts under no key at all, and its lines above the
    // hunk say which key the hunk begins under.
    isUnderEscape = false;
    for (const line of before) {
      isEscape(line);
    }
  }
  return { line: isEscape };
}

/**
 * A YAML tool config. A line under an unknown key is treated as an escape:
 * an over-match rather than a miss, the same choice the Swift lexer makes
 * for a hunk that begins inside a comment.
 */
function yamlAuditor(
  isEscapeKey: (key: string) => boolean,
  before: readonly string[] | undefined,
): ToolConfigAuditor {
  return keyedAuditor(YAML_KEY, isEscapeKey, before, true);
}

/**
guardrails' own config, by the name it is read under at the repository root.
*/
const GUARDRAILS_CONFIG = 'guardrails.config.json';

const MUTATION_SCOPE_KEYS = new Set(['mutate', 'mutateExclude', 'operators']);

/**
 * `guardrails.config.json`, for the three keys that say what Swift mutation
 * testing covers: a stack's `mutate` and `mutateExclude`, and the runner's
 * `operators`. A line added under one changes the scope, and which way
 * cannot be read off one line, so each is the owner's to pass. (A line
 * deleted from one adds nothing to see; `sanctions-check` prints the
 * change against the merge base.)
 *
 * This is every repository's config, and most have no Swift stack: a line
 * under an unknown key is NOT an escape here, so a hunk whose file cannot
 * be read flags nothing rather than everything.
 */
function guardrailsConfigAuditor(
  before: readonly string[] | undefined,
): ToolConfigAuditor {
  return keyedAuditor(
    JSON_KEY,
    (name) => MUTATION_SCOPE_KEYS.has(name),
    before,
    false,
  );
}

/**
`--disable` or `--exclude`, as a whole option name, anywhere on the line.
*/
const SWIFTFORMAT_ESCAPE = /--(?:disable|exclude)(?!\S)/;

/**
A `.swiftformat` options file: every line stands alone.
*/
function swiftformatAuditor(): ToolConfigAuditor {
  return {
    line: (text) => SWIFTFORMAT_ESCAPE.test(withoutComment(text)),
  };
}

/**
The Swift stack's import rules, by the name `swift-imports` looks for.
*/
const IMPORT_RULES_FILE = 'guardrails-imports.json';

/**
 * The import rules file holds nothing but the stack's boundaries: which
 * target is in which layer, and what each layer may not import. An added
 * line there changes a boundary, and which way cannot be read off one line
 * (a target added to a layer loosens one rule and tightens another), so
 * every added line that holds anything is a finding for the owner to pass.
 * A removed rule adds no line and is not seen here: the file is on the
 * fixer denylist, and its history is the record.
 */
function importRulesAuditor(): ToolConfigAuditor {
  return { line: (text) => text.trim() !== '' };
}

function isSwiftlintEscape(key: string): boolean {
  return key === 'disabled_rules' || key === 'excluded';
}

function isPeripheryEscape(key: string): boolean {
  return key.startsWith('retain_');
}

/**
The YAML configs this module knows, and which of their keys are escapes.
*/
function yamlEscapeKeys(name: string): ((key: string) => boolean) | undefined {
  if (name === '.swiftlint.yml') {
    return isSwiftlintEscape;
  }
  return name === '.periphery.yml' ? isPeripheryEscape : undefined;
}

/**
 * The rule for `file`, or none when it is not a tool config this module
 * knows. Matched on the base name, so a nested `.swiftlint.yml` (SwiftLint
 * reads one per directory) is held like the root one.
 *
 * `above` answers the post-change lines above the hunk. It is a function
 * because most files are not tool configs and the answer costs a file read:
 * it is called only for a YAML config, whose rule needs it.
 */
export function toolConfigAuditor(
  file: string,
  above: () => readonly string[] | undefined,
): ToolConfigAuditor | undefined {
  const name = file.slice(file.lastIndexOf('/') + 1);
  if (name === '.swiftformat') {
    return swiftformatAuditor();
  }
  if (name === IMPORT_RULES_FILE) {
    return importRulesAuditor();
  }
  if (file === GUARDRAILS_CONFIG) {
    return guardrailsConfigAuditor(above());
  }
  const isEscapeKey = yamlEscapeKeys(name);
  return isEscapeKey === undefined
    ? undefined
    : yamlAuditor(isEscapeKey, above());
}
