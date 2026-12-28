/**
`tool-config-escape` (GR-04): the diff auditor's rule for a Swift tool's
own config file. A line signature cannot judge these files. They are not
source, and whether an added line weakens a check depends on the key it
sits under: `- force_cast` under `opt_in_rules` turns a rule on, the same
line under `disabled_rules` turns it off.

Covered: `.swiftlint.yml` (every line but a rule turned on and
`strict: true`), `.periphery.yml`, `sgconfig.yml` and an ast-grep rule
file (every line), `.swiftformat` (`--disable`, `--exclude`,
`--rules`), and jscpd's config wherever it reads one (every line of
`.jscpd.json`, of a `.config/jscpd.json`, and of the `jscpd` value of a
`package.json`). The named files are also on the fixer denylist
(`scope.ts`); this rule is what holds the main agent.

Imports nothing: pure over the lines it is fed.
*/

/**
One file's rule, fed the post-change lines of a hunk in order, context
lines included: a context line can be the key the next added line sits
under. Whether a line that weakens a check is a FINDING is the caller's to
say (only an added line is).
*/
export interface ToolConfigAuditor {
  /**
  Read the next line; `true` when it is one that weakens a check.
  */
  line(text: string): boolean;
}

/**
A config line without its comment. Everything from the first `#` goes: in
YAML a `#` glued to a word is not a comment, but what precedes it is never
blank and never completes a key, so the simpler rule reads every line the
same way.
*/
export function withoutComment(text: string): string {
  return text.replace(/#.*/, '');
}

/**
A key at the start of a line, bare or in either kind of quotes: YAML reads
`"disabled_rules":` as the key `disabled_rules`.
*/
const YAML_KEY = /^\s*(["']?)([\w-]+)\1\s*:/;

/**
One line of a YAML config that holds something, as its file's rule sees it.
*/
interface YamlPlace {
  /**
  The key the line opens or sits under; none at the top of a file.
  */
  readonly key: string | undefined;
  /**
  What follows the key on its own line; otherwise the whole line.
  */
  readonly value: string;
  readonly opensKey: boolean;
}

/**
A YAML file whose rule judges each line by the key it belongs to. Tracks
the last key seen, at any indentation: every non-key line (a list item, a
continuation) belongs to it.

`before` holds the post-change lines above the hunk. Without it the key a
hunk begins under is unknown, and a line under no key is handed to the
rule with `key` undefined, which the rule treats as an escape: an
over-match rather than a miss, the same choice the Swift lexer makes for a
hunk that begins inside a comment.
*/
function yamlAuditor(
  isEscapeAt: (place: YamlPlace) => boolean,
  before: readonly string[] | undefined,
): ToolConfigAuditor {
  let key: string | undefined;
  const isEscape = (text: string): boolean => {
    const content = withoutComment(text);
    if (content.trim() === '') {
      return false;
    }
    const found = YAML_KEY.exec(content);
    if (found === null) {
      return isEscapeAt({ key, value: content, opensKey: false });
    }
    key = found[2];
    return isEscapeAt({
      key,
      value: content.slice(found[0].length),
      opensKey: true,
    });
  };
  if (before !== undefined) {
    // The lines above the hunk say which key the hunk begins under.
    for (const line of before) {
      isEscape(line);
    }
  }
  return { line: isEscape };
}

/**
guardrails' own config, by the name it is read under at the repository root.
*/
const GUARDRAILS_CONFIG = 'guardrails.config.json';

/**
Every key on a line of JSON: a quoted name, then a colon.
*/
const JSON_KEYS = /"([\w-]+)"\s*:/g;

const MUTATION_SCOPE_KEYS: ReadonlySet<string | undefined> = new Set([
  'mutate',
  'mutateExclude',
  'operators',
]);

const STACKS_KEY = /"stacks"\s*:/;

/**
Follows `guardrails.config.json` a line at a time and answers, for each
line, whether it is part of the `stacks` value: from the key's own line
to the bracket that closes the list, however the block is laid out (on
one line, or with the list opening on a later line than its key).
*/
function stacksTracker(): (text: string) => boolean {
  let depth = 0;
  let isAwaitingValue = false;
  return (text) => {
    const key = STACKS_KEY.exec(text);
    if (key === null && depth === 0 && !isAwaitingValue) {
      return false;
    }
    const value = key === null ? text : text.slice(key.index + key[0].length);
    let opened = 0;
    for (const token of jsonTokens(value)) {
      if (JSON_OPENERS.has(token)) {
        opened += 1;
      } else if (JSON_CLOSERS.has(token)) {
        opened -= 1;
      }
    }
    // A bracket that closes more than the value opened closes the object
    // the key is in, which is no part of the value.
    depth = Math.max(0, depth + opened);
    // Read only at depth 0, and a line reaches here at depth 0 only after
    // the key or while awaiting its value. A blank line inside the value
    // leaves it set for nothing: the line that brings the depth back to 0
    // is not blank, and clears it.
    isAwaitingValue = value.trim() === '';
    return true;
  };
}

/**
Where a line of `guardrails.config.json` stands, as `toolPinTracker`
writes it: the key each open bracket was opened under, outermost first,
joined by `/`, with nothing for the file's own bracket or a list's item.
A key is written in its quotes, so no two places read alike.
*/
const STACK_PLACE = '/"stacks"/';
const PIN_PLACE = '/"stacks"//"tools"';

/**
A tool pin, alone on its line: a name, and a version that is exactly
`major.minor.patch` in ASCII digits, with at most the comma after it.
That is the one shape `parseTools` keeps as a pin and a tool prints its
version in, written with nothing for the parser to trim or unescape.
*/
const PIN_LINE = /^"[\w-]+"\s*:\s*"\d+\.\d+\.\d+",?$/;

/**
Follows `guardrails.config.json` a token at a time and answers, for each
line, whether it is a tool pin directly inside the `tools` of a stack of
the top-level `stacks` whose `pack`, above it in the same stack, is
`"swift"`. Only a Swift stack reads its `tools`, and a pack named below
them is not known yet: the pin is flagged, the over-match.
*/
function toolPinTracker(): (text: string) => boolean {
  const keys: (string | undefined)[] = [];
  let previous: string | undefined;
  let beforePrevious: string | undefined;
  let pack: string | undefined;
  const place = (): string => keys.join('/');
  const read = (token: string): void => {
    if (JSON_OPENERS.has(token)) {
      keys.push(previous === ':' ? beforePrevious : undefined);
      if (place() === STACK_PLACE) {
        // A new stack has no pack until its own `pack` key names one.
        pack = undefined;
      }
    } else if (JSON_CLOSERS.has(token)) {
      keys.pop();
    } else if (
      previous === ':' &&
      beforePrevious === '"pack"' &&
      place() === STACK_PLACE
    ) {
      pack = token;
    }
    beforePrevious = previous;
    previous = token;
  };
  return (text) => {
    for (const token of jsonTokens(text)) {
      read(token);
    }
    return (
      pack === '"swift"' && place() === PIN_PLACE && PIN_LINE.test(text.trim())
    );
  };
}

/**
`guardrails.config.json`, for everything inside `stacks` and, wherever
they stand, the three keys that say what Swift mutation
testing covers: a stack's `mutate` and `mutateExclude`, and the runner's
`operators`. A line that names one of them, anywhere on it (a stack may
be written on one line), or that sits under one (the last key of the
lines before it), changes the scope. Which way cannot be read off one
line, so each is the owner's to pass. (A line deleted from one adds
nothing to see; `sanctions-check` prints the change against the merge
base.)

Every added line inside `stacks` is a finding as well. A stack's other
keys loosen as surely as those three: `exclude` and `debugTargets` take
files out of a check, `requiredSettings: []` requires nothing,
`allowPluginsIn` and `allowlist` approve what `spm-lock` would refuse,
`importRules` points the import rules at another file, the runner's
time limits turn every mutant into one that did not build, a `tools`
pin that is not a version turns its tool off, and a misspelt `pack`
drops the stack. Listing the keys would miss the next one, so the block
is read as a whole.

One line inside it is not a finding, by the owner's decision
(the Swift pack design, Owner decisions 24): a pin moved to an exact version under a Swift
stack's `tools` (`toolPinTracker`). It is the one line that says all it
does: the tool runs at that version or the run fails, and a version that
is not installed fails it. The lines that open or close `tools`, a value
of any other shape, and a pin taken out (which adds no line, and which
`sanctions-check` prints) are as before.

This is every repository's config, and most have no Swift stack: when
the lines above a hunk cannot be read, the hunk begins under no key and
outside `stacks`, so it flags nothing rather than everything.
*/
function guardrailsConfigAuditor(
  before: readonly string[] | undefined,
): ToolConfigAuditor {
  let isUnderScope = false;
  const isInStacks = stacksTracker();
  const isToolPin = toolPinTracker();
  const isEscape = (text: string): boolean => {
    const keys = Array.from(text.matchAll(JSON_KEYS), (match) => match[1]);
    const hasScopeKey = keys.some((key) => MUTATION_SCOPE_KEYS.has(key));
    if (keys.length > 0) {
      isUnderScope = MUTATION_SCOPE_KEYS.has(keys.at(-1));
    }
    // Both asked of every line, blank ones included: they follow the file.
    const isStackLine = isInStacks(text);
    const isPin = isToolPin(text);
    return (
      text.trim() !== '' &&
      (hasScopeKey || isUnderScope || (isStackLine && !isPin))
    );
  };
  if (before !== undefined) {
    for (const line of before) {
      isEscape(line);
    }
  }
  return { line: isEscape };
}

/**
`--disable`, `--exclude` or `--rules` (which keeps only the rules it
lists), as a whole option name, anywhere on the line. Measured with
SwiftFormat 0.64.7: these are the options that narrow what `--lint`
reports from a config file. The ones that would silence it outright
(`--lenient`, `--report`, `--reporter`, `--quiet`) are refused there, and
the run fails.
*/
const SWIFTFORMAT_ESCAPE = /--(?:disable|exclude|rules)(?![\w-])/;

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
export const IMPORT_RULES_FILE = 'guardrails-imports.json';

/**
The import rules file holds nothing but the stack's boundaries: which
target is in which layer, and what each layer may not import. An added
line there changes a boundary, and which way cannot be read off one line
(a target added to a layer loosens one rule and tightens another), so
every added line that holds anything is a finding for the owner to pass.
A removed rule adds no line and is not seen here: the file is on the
fixer denylist, and its history is the record.

It is a JSON file's rule: a line is held for what it is, with no comment
to take off it.
*/
function everyAddedLineAuditor(): ToolConfigAuditor {
  return { line: (text) => text.trim() !== '' };
}

/**
A YAML file in which every added line that holds something is a finding,
whatever its key and however the key is written.

`.periphery.yml` holds nothing that tightens the scan: its keys retain
declarations, exclude files and targets from the index or the report,
name the targets to scan at all, or filter the results through a
baseline. The gate passes the flags it needs itself.

`sgconfig.yml` says which directories ast-grep loads its rules from, and
a rule file is the rule: its `severity` (only `error` blocks), the files
it `ignores`, and the pattern itself, which one changed word can make
match nothing. Neither had any rule here.
*/
function everyLineAuditor(): ToolConfigAuditor {
  return { line: (text) => withoutComment(text).trim() !== '' };
}

/**
jscpd's own config file, in the places jscpd 5.4.3 was measured to read
one from its working directory: `.jscpd.json`, and either name inside a
`.config` directory. A `jscpd.json` anywhere else is not read.

Every added line is a finding, as in the import rules: the gate passes
the flags that decide what a clone is, and a flag wins over the same key
in a config, so what a config can still set is what the gate does not
pass, and each of those takes something out of the scan (`ignore`,
`pattern`, `maxLines`, `maxSize`, `kind`, `formatsExts`, an
`ignorePattern` that makes any text a marker).
*/
function isJscpdConfigFile(file: string, name: string): boolean {
  return (
    name === '.jscpd.json' ||
    (name === 'jscpd.json' && file.split('/').at(-2) === '.config')
  );
}

const PACKAGE_MANIFEST = 'package.json';

/**
What the caller knows of the repository that a file's name does not say.
*/
export interface KnownConfigs {
  /**
  Every file a Swift stack's duplication scan reads its config from,
  repo-relative: the four places under each stack's root. jscpd reads
  the ones in its working directory and no other, so the gate, which
  knows the stacks, holds exactly these, and none in a repository with
  no Swift stack, whose own use of jscpd is not this gate's. Absent
  (a caller that does not know the stacks), each is known by its name
  wherever it is: an over-match rather than a miss.
  */
  jscpdConfigs?: readonly string[] | undefined;
}

/**
The rule for `file` as jscpd's config, or none when it is not one.
*/
function jscpdConfigAuditor(
  place: { file: string; name: string },
  above: () => readonly string[] | undefined,
  known: KnownConfigs,
): ToolConfigAuditor | undefined {
  const { file, name } = place;
  const isManifest = name === PACKAGE_MANIFEST;
  const isConfig =
    known.jscpdConfigs?.includes(file) ??
    (isManifest || isJscpdConfigFile(file, name));
  if (!isConfig) {
    return undefined;
  }
  return isManifest ? packageJsonAuditor(above()) : everyAddedLineAuditor();
}

/**
Where the JSON string that opens at `from` ends, just past its closing quote,
or `undefined` when no quote closes it. A `\` escapes the next character.
*/
function endOfString(text: string, from: number): number | undefined {
  let at = from + 1;
  let character = text.charAt(at);
  while (character !== '' && character !== '"') {
    at += character === '\\' ? 2 : 1;
    character = text.charAt(at);
  }
  return character === '' ? undefined : at + 1;
}

/**
What a line of JSON is built from: each string, bracket, colon and comma, in
order. A number or a bare word is whatever is between them.

A quote that no other closes is skipped, and so is every quote after it: the
scan for its end passed over each of them as escaped, so none of them is
closed either. Looking again from each would take time in the square of the
line's length.
*/
function jsonTokens(text: string): string[] {
  const start = /["[\]{}:,]/g;
  const tokens: string[] = [];
  let isUnclosed = false;
  for (let found = start.exec(text); found !== null; found = start.exec(text)) {
    if (found[0] !== '"') {
      tokens.push(found[0]);
    } else if (!isUnclosed) {
      const end = endOfString(text, found.index);
      if (end === undefined) {
        isUnclosed = true;
      } else {
        tokens.push(text.slice(found.index, end));
        start.lastIndex = end;
      }
    }
  }
  return tokens;
}

const JSON_OPENERS: ReadonlySet<string> = new Set(['{', '[']);
const JSON_CLOSERS: ReadonlySet<string> = new Set(['}', ']']);

/**
Follows a JSON file a line at a time and answers, for each line, whether
any of it is inside the value of the top-level key `key` (given in its
quotes): from the bracket that opens the value to the one that closes
it. A key of that name deeper in the file is another thing, and a value
that is not an object or a list has no lines.
*/
function topLevelValueTracker(key: string): (text: string) => boolean {
  let depth = 0;
  let closesAt: number | undefined;
  let isAwaitingValue = false;
  let previous = '';
  const read = (token: string): void => {
    const isValueOpening = isAwaitingValue;
    isAwaitingValue = token === ':' && depth === 1 && previous === key;
    previous = token;
    if (JSON_OPENERS.has(token)) {
      if (isValueOpening) {
        closesAt = depth;
      }
      depth += 1;
    } else if (JSON_CLOSERS.has(token)) {
      depth -= 1;
      if (depth === closesAt) {
        closesAt = undefined;
      }
    }
  };
  return (text) => {
    let isInValue = closesAt !== undefined;
    for (const token of jsonTokens(text)) {
      read(token);
      isInValue ||= closesAt !== undefined;
    }
    return isInValue;
  };
}

/**
A `package.json`, for the lines of its top-level `jscpd` value: the
fourth place jscpd reads its config from. `"jscpd": "5.4.3"` under
`devDependencies` is a version at another depth, and a string is not a
config wherever it stands.

This is every Node repository's file. When the lines above a hunk cannot
be read, the hunk is read as the top of the file: a whole file audited
as one hunk is, and in any other a key is not known to be at the top
level and is left alone, rather than every line of a manifest flagged.
*/
function packageJsonAuditor(
  before: readonly string[] | undefined,
): ToolConfigAuditor {
  const isInConfig = topLevelValueTracker('"jscpd"');
  if (before !== undefined) {
    for (const line of before) {
      isInConfig(line);
    }
  }
  return {
    // Asked of every line, blank ones included: it is what follows the file.
    line: (text) => isInConfig(text) && text.trim() !== '',
  };
}

/**
The keys every ast-grep rule has, at the top level of its document.
*/
const AST_GREP_RULE_KEYS = ['id', 'language', 'rule'];

/**
True when `name` is a YAML file whose text holds an ast-grep rule. Rule
files are found by what they hold, because where they live is in
`sgconfig.yml`'s `ruleDirs`, which nothing here reads: any directory,
any name. A YAML file that cannot be read is not one.
*/
function isAstGrepRuleFile(
  name: string,
  source: () => string | undefined,
): boolean {
  if (!/\.ya?ml$/.test(name)) {
    return false;
  }
  const keys = new Set(
    (source() ?? '')
      .split('\n')
      .map((line) => /^(["']?)([\w-]+)\1\s*:/.exec(line)?.[2]),
  );
  return AST_GREP_RULE_KEYS.every((key) => keys.has(key));
}

/**
The two SwiftLint keys that can only turn a rule on.
*/
const SWIFTLINT_RULE_LISTS: ReadonlySet<string | undefined> = new Set([
  'opt_in_rules',
  'analyzer_rules',
]);

/**
Rule names and the punctuation of a list of them, and nothing else: no
quote, colon, brace or tag that could make the line say something more.
*/
const RULE_NAMES = /^[\s\w,[\]-]*$/;

/**
`.swiftlint.yml` is read the other way round from a list of escapes: a
line is left alone only when it can do nothing but tighten. That is a rule
name under `opt_in_rules` or `analyzer_rules`, and `strict: true`. Every
other key weakens a check or may: `disabled_rules`, `excluded` and
`included`, `only_rules`, a `child_config` or `parent_config` that brings
in another file, `strict: false` (every finding becomes a warning, and
only an error blocks), `lenient`, a baseline, and a rule's own
configuration (`force_cast: warning`), whose key is any rule's name and
so cannot be listed. Which way such a line goes cannot be read off the
line, so each is the owner's to pass.
*/
function isSwiftlintEscape({ key, value, opensKey }: YamlPlace): boolean {
  return opensKey && key === 'strict'
    ? value.trim() !== 'true'
    : !(SWIFTLINT_RULE_LISTS.has(key) && RULE_NAMES.test(value));
}

/**
The rule for `file`, or none when it is not a tool config this module
knows. Matched on the base name, so a nested `.swiftlint.yml` (SwiftLint
reads one per directory) is held like the root one.

`above` answers the post-change lines above the hunk. It is a function
because most files are not tool configs and the answer costs a file read:
it is called only for a YAML config, whose rule needs it. `source`
answers the whole post-change file, and is asked only of a YAML file no
name here settles, to see whether it is an ast-grep rule. `known` is
what the caller knows of the repository's stacks.
*/
export function toolConfigAuditor(
  file: string,
  above: () => readonly string[] | undefined,
  source: () => string | undefined,
  known: KnownConfigs = {},
): ToolConfigAuditor | undefined {
  const name = file.slice(file.lastIndexOf('/') + 1);
  if (name === '.swiftformat') {
    return swiftformatAuditor();
  }
  if (name === IMPORT_RULES_FILE) {
    return everyAddedLineAuditor();
  }
  if (file === GUARDRAILS_CONFIG) {
    return guardrailsConfigAuditor(above());
  }
  if (name === '.periphery.yml' || name === 'sgconfig.yml') {
    return everyLineAuditor();
  }
  if (name === '.swiftlint.yml') {
    return yamlAuditor(isSwiftlintEscape, above());
  }
  return (
    jscpdConfigAuditor({ file, name }, above, known) ??
    (isAstGrepRuleFile(name, source) ? everyLineAuditor() : undefined)
  );
}
