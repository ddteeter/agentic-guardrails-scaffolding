/**
 * Hook-boundary I/O: parse the JSON payload agents pipe in on stdin, format the
 * Claude Code Stop-hook decision, and resolve the repo-local tool binaries so
 * the CLI runs the same pinned eslint/tsc the repo installed. Kept separate
 * from `cli.ts` so the formatting/parsing is pure and unit-testable.
 */

import { existsSync } from 'node:fs';
import path from 'node:path';

// The Claude Code hook JSON schema, straight from the SDK the CLI ships. We
// depend on these types directly (a type-only devDependency — erased at build,
// never shipped) so our hook I/O stays provably compatible: if Claude Code
// changes the schema, the SDK type changes and our build breaks, instead of the
// gate silently failing to block or deny at runtime.
import type {
  BaseHookInput,
  PreToolUseHookInput,
  PreToolUseHookSpecificOutput,
  StopHookInput,
  StopHookSpecificOutput,
  SyncHookJSONOutput,
} from '@anthropic-ai/claude-agent-sdk';

import type { GateDecision } from './gate-decision.js';
import { upwardFrom } from './path-walk.js';

/**
Our normalized (camelCase) view of the fields we read from the payload.
*/
// fallow-ignore-next-line code-duplication
export interface HookInput {
  // fallow-ignore-next-line code-duplication
  sessionId?: string;
  cwd?: string;
  filePath?: string;
  /**
  Every path named by a Codex `apply_patch` payload.
  */
  filePaths?: readonly string[];
  toolName?: string;
  command?: string;
  /**
   * `command` is `apply_patch` patch text: Codex's and Copilot's
   * `apply_patch`, or any edit tool whose whole input is a patch string, as
   * VS Code sends one under the Claude tool name `Edit` (#353). Set only
   * when true.
   */
  isPatch?: boolean;
  stopHookActive?: boolean;
  /**
   * Claude Code's Bash `run_in_background`, when the payload carries a boolean
   * one. A backgrounded command wakes the agent once, when it exits, which is
   * what makes a long wait cheap (see `foreground-wait.ts`).
   */
  runInBackground?: boolean;
  /**
   * The calling subagent's id, when the host reports one.
   *
   * ABSENCE IS THE SIGNAL: Claude Code sets this only inside a subagent, never
   * on the main thread, and its SDK documents it as the field to use for that
   * distinction (not `agentType`, which is also set on the main thread of an
   * `--agent` session). Codex sends it for thread-spawned subagents
   * (openai/codex#22882) and omits it on the main thread, as Claude does --
   * but so did every Codex call before that change, so its absence there
   * proves nothing on its own (see `isFixerCaller`). Copilot's hooks reference
   * says a subagent's hooks carry it; no live `preToolUse` has shown one yet,
   * so Copilot is read the way Codex is.
   */
  agentId?: string;
  /**
   * The calling agent's type name, e.g. `guardrail-fixer`.
   *
   * Available on Claude Code's hook events, and on Codex's for thread-spawned
   * subagents (the custom agent's name). Copilot's hooks reference says a
   * subagent's hooks carry it when known; no live `preToolUse` has shown it
   * yet (`docs/copilot-live-loop-verification.md` §6). Consumers must
   * therefore treat its absence as "this host cannot tell me", never as "this
   * is not a fixer".
   */
  agentType?: string;
  /**
   * The text changes an edit tool proposes, when it is one: Claude's
   * Edit/MultiEdit/Write, Copilot's str_replace_editor/edit/create, Codex's
   * apply_patch. Read by the scope-lock to refuse a fixer edit that ADDS a
   * suppression (#77).
   */
  edits?: readonly HookEdit[];
  /**
   * Claude Code's Stop `background_tasks`: the session's work in flight
   * (decision 30). `undefined` when the payload carries no array, which is
   * every host but Claude Code and a Claude Code older than the field; `[]`
   * when it is present and empty, which says nothing is in flight.
   */
  backgroundTasks?: readonly BackgroundTask[];
}

/**
 * One entry of Claude Code's `background_tasks`, as far as the gate reads it.
 * Probed on 2.1.346 (#287 step 20): a background subagent is
 * `{ id, type: "subagent", status: "running", description, agent_type }`,
 * with `agent_type` the bare agent name the identity check reads.
 */
interface BackgroundTask {
  /**
  `subagent`, `shell`, `monitor`, `workflow`, ...
  */
  type: string;
  /**
  The subagent's type name, which only a `subagent` entry carries.
  */
  agentType?: string;
}

/** Paths named by Codex's canonical `apply_patch` envelope. Update+move
 * operations intentionally return both paths: the source is deleted and the
 * destination is written, so both must pass the fixer's manifest scope. */
export function parseApplyPatchFilePaths(command: string): string[] {
  return patchHeaderPaths(command, ALL_PATCH_OPERATIONS);
}

/**
 * The paths a Codex `apply_patch` deletes (`Delete File`) or moves a file to
 * (`Move to`). Neither carries an edit entry, so the add-only grant (#287)
 * reads this to tell such a path from one whose change it can see -- even
 * when the same path also has an entry, as a move onto an updated file does.
 */
export function parseApplyPatchEntrylessPaths(command: string): string[] {
  return patchHeaderPaths(command, ENTRYLESS_PATCH_OPERATIONS);
}

const ALL_PATCH_OPERATIONS: ReadonlySet<string> = new Set([
  'Add File',
  'Delete File',
  'Update File',
  'Move to',
]);

/**
The operations that write a path no edit entry describes.
*/
const ENTRYLESS_PATCH_OPERATIONS: ReadonlySet<string> = new Set([
  'Delete File',
  'Move to',
]);

/**
The paths named by a patch's headers for `operations`, once each, in order.
*/
function patchHeaderPaths(
  command: string,
  operations: ReadonlySet<string>,
): string[] {
  const paths: string[] = [];
  // The `^` anchor is load-bearing: patch BODY lines are prefixed (`+`/`-`), so
  // anchoring is what stops patch content that merely looks like a header from
  // smuggling an extra path past the fixer's manifest scope. No `$` anchor —
  // `.` never matches a newline, so the greedy `(.+)` already stops at the end
  // of the line and a `$` would be an untestable no-op.
  const header = /^\*\*\* (Add File|Delete File|Update File|Move to): (.+)/gm;
  // Destructured with defaults rather than `match[1]?.` — both groups always
  // participate in a successful match, so an optional access here would be
  // unreachable defence that no test can distinguish.
  for (const [, operation = '', captured = ''] of command.matchAll(header)) {
    const candidate = captured.trim();
    if (
      candidate !== '' &&
      operations.has(operation) &&
      !paths.includes(candidate)
    ) {
      paths.push(candidate);
    }
  }
  return paths;
}

const PATCH_FILE_HEADER =
  /^\*\*\* (Add File|Update File|Delete File|Move to): (.+)/;

/**
 * One proposed change to one file. `before` is absent for a whole-file write
 * (Claude's Write, Copilot's create), whose prior content is whatever is on
 * disk -- the caller reads it, so this module stays free of filesystem reads.
 */
interface HookEdit {
  file: string;
  before?: string;
  after: string;
  /**
   * `after` is the file's whole new text: Claude's Write, Copilot's create, a
   * Codex `Add File`. Otherwise `before`/`after` are fragments of it.
   */
  isWholeFile: boolean;
  /**
  A replacement of every occurrence of `before` (Claude's `replace_all`).
  */
  isReplaceAll: boolean;
}

/**
The lines one patch section removes and adds, kept apart.
*/
interface PatchSection {
  file: string;
  before: string[];
  after: string[];
  isWholeFile: boolean;
  /**
  An `Update File` that also has a `Move to`: its own path loses every line.
  */
  isMoved: boolean;
}

/**
 * What a Codex `apply_patch` removes and adds, per file: `-` lines are the
 * before, `+` lines the after. Context lines are the same on both sides and
 * carry nothing. A deleted file adds nothing, so it has no entry; a `Move to`
 * keeps the hunks with the file being updated.
 */
function parseApplyPatchEdits(command: string): HookEdit[] {
  return patchSections(command).map(({ file, before, after, isWholeFile }) => ({
    file,
    before: before.join('\n'),
    after: after.join('\n'),
    isWholeFile,
    isReplaceAll: false,
  }));
}

/**
 * The files a Codex `apply_patch` removes at least one line from (#287). Not
 * readable off `HookEdit.before`: one removed blank line joins to `''`, the
 * same as no removed line at all. A file it moves elsewhere is listed too,
 * with or without a `-` line: the move takes every line off its path.
 */
export function parseApplyPatchRemovingPaths(command: string): string[] {
  return patchSections(command)
    .filter((section) => section.isMoved || section.before.length > 0)
    .map((section) => section.file);
}

function patchSections(command: string): PatchSection[] {
  const edits: PatchSection[] = [];
  let current: PatchSection | undefined;
  for (const line of command.split('\n')) {
    const header = PATCH_FILE_HEADER.exec(line);
    if (header === null) {
      addBodyLine(current, line);
      continue;
    }
    const [, operation = '', file = ''] = header;
    current = nextSection(current, operation, file.trim());
    if (current !== undefined && !edits.includes(current)) {
      edits.push(current);
    }
  }
  return edits;
}

/**
A `+` or `-` body line, kept with the section it belongs to.
*/
function addBodyLine(section: PatchSection | undefined, line: string): void {
  if (line.startsWith('+')) {
    section?.after.push(line.slice(1));
  } else if (line.startsWith('-')) {
    section?.before.push(line.slice(1));
  }
}

/**
 * The section a header opens, or keeps open: a `Move to` marks the section it
 * follows as moved, and its hunks stay with that section's file.
 */
function nextSection(
  current: PatchSection | undefined,
  operation: string,
  file: string,
): PatchSection | undefined {
  if (operation === 'Add File' || operation === 'Update File') {
    return {
      file,
      before: [],
      after: [],
      isWholeFile: operation === 'Add File',
      isMoved: false,
    };
  }
  if (operation === 'Move to' && current !== undefined) {
    current.isMoved = true;
    return current;
  }
  return undefined;
}

/**
A string-replacement edit (Claude's old/new_string, Copilot's old/new_str).
*/
function replacement(file: string, args: Record<string, unknown>): HookEdit[] {
  const before = firstString(args.old_string, args.old_str);
  const after = firstString(args.new_string, args.new_str);
  return before === undefined || after === undefined
    ? []
    : [
        {
          file,
          before,
          after,
          isWholeFile: false,
          isReplaceAll: args.replace_all === true,
        },
      ];
}

/**
The edits named by a single-file edit tool's arguments.
*/
function textEdits(file: string, args: Record<string, unknown>): HookEdit[] {
  if (Array.isArray(args.edits)) {
    return args.edits
      .filter((edit) => isRecord(edit))
      .flatMap((edit) => replacement(file, edit));
  }
  const replaced = replacement(file, args);
  if (replaced.length > 0) {
    return replaced;
  }
  const content = firstString(args.content, args.file_text);
  return content === undefined
    ? []
    : [{ file, after: content, isWholeFile: true, isReplaceAll: false }];
}

/** The files a hook payload names: Codex's multi-path `apply_patch` list when
 * present, else the single-path field, else nothing. A copy, so a caller cannot
 * reach back through it into the payload. */
export function hookFilePaths(input: HookInput): string[] {
  const paths =
    input.filePaths ?? (input.filePath === undefined ? [] : [input.filePath]);
  return [...paths];
}

/**
The raw payload fields we read, typed against the SDK schema.
*/
type RawHookPayload = Partial<
  // `agent_id`/`agent_type` are picked from the SDK type rather than declared
  // locally, so a rename upstream breaks this build instead of silently
  // disengaging the fixer scope-lock's narrowing.
  Pick<BaseHookInput, 'session_id' | 'cwd' | 'agent_id' | 'agent_type'> &
    Pick<PreToolUseHookInput, 'tool_name' | 'tool_input'> &
    Pick<StopHookInput, 'stop_hook_active' | 'background_tasks'>
>;

/**
 * Copilot camelCase hook payload — the fields we read. GitHub Copilot's real
 * `BaseHookInput`/`PreToolUseHookInput` (`sessionId`, `workingDirectory`,
 * `toolName`, `toolArgs: unknown`) live in `@github/copilot-sdk`'s
 * `dist/types.d.ts`, but the package's `exports` map only exposes `.` (→
 * `dist/index.d.ts`, which does not re-export them) and `./extension` — there
 * is no supported subpath to import them from. `@github/copilot-sdk` is
 * therefore *not* a devDependency here (it was imported by nothing and only
 * pulled in native FFI deps for zero drift-safety); this interface is
 * hand-declared and local until a future SDK release exports the hook wire
 * types via a supported path — see the Phase-B risk note in `plan.md`.
 */
interface CopilotHookPayload {
  sessionId?: unknown;
  /**
  Present on `subagentStop`, absent on `preToolUse` -- see `HookInput`.
  */
  agentId?: unknown;
  agentType?: unknown;
  workingDirectory?: unknown;
  toolName?: unknown;
  toolArgs?: unknown;
  stopHookActive?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
First candidate that is a string, else undefined.
*/
function firstString(...candidates: readonly unknown[]): string | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      return candidate;
    }
  }
  return undefined;
}

/**
 * The entries of a `background_tasks` value that carry a string `type`, or
 * `undefined` when the value is no array: a malformed field reads as absent,
 * so the gate falls back to the heartbeat rather than trusting it.
 */
function parseBackgroundTasks(value: unknown): BackgroundTask[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.flatMap((entry: unknown) => {
    if (!isRecord(entry) || typeof entry.type !== 'string') {
      return [];
    }
    return typeof entry.agent_type === 'string'
      ? [{ type: entry.type, agentType: entry.agent_type }]
      : [{ type: entry.type }];
  });
}

/**
 * Is this tool input patch text: a string that opens an `apply_patch`
 * envelope? VS Code sends a file create or edit that way (#353). Any other
 * string is left unread.
 */
function isPatchText(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('*** Begin Patch');
}

/**
 * The tool-argument bag: Claude's `tool_input` or Copilot's `toolArgs`, in
 * that order. A patch string stands for the `apply_patch` command it is.
 */
function selectArguments(
  claude: RawHookPayload,
  copilot: CopilotHookPayload,
): { args: Record<string, unknown>; isStringPatch: boolean } {
  for (const candidate of [claude.tool_input, copilot.toolArgs]) {
    if (isRecord(candidate)) {
      return { args: candidate, isStringPatch: false };
    }
    if (isPatchText(candidate)) {
      return { args: { command: candidate }, isStringPatch: true };
    }
  }
  return { args: {}, isStringPatch: false };
}

function proposedEdits(
  input: HookInput,
  args: Record<string, unknown>,
): HookEdit[] {
  if (input.isPatch === true) {
    return parseApplyPatchEdits(input.command ?? '');
  }
  return input.filePath === undefined ? [] : textEdits(input.filePath, args);
}

/**
The paths and edits a patch call names, onto `input`.
*/
function addPatchFields(input: HookInput, isStringPatch: boolean): void {
  if (!isStringPatch && input.toolName !== 'apply_patch') {
    return;
  }
  input.isPatch = true;
  const filePaths = parseApplyPatchFilePaths(input.command ?? '');
  if (filePaths.length > 0) {
    input.filePaths = filePaths;
  }
}

export function parseHookInput(stdin: string): HookInput {
  let parsed: unknown;
  // prettier-ignore
  try {
    parsed = JSON.parse(stdin);
  }
  // Emptying this catch leaves `parsed` undefined, which the isRecord guard
  // immediately rejects with the same empty HookInput.
  // Stryker disable next-line BlockStatement
  catch {
    return {};
  }
  if (!isRecord(parsed)) {
    return {};
  }
  // Defensive over untrusted input: field NAMES come from the SDK types (so a
  // rename breaks the build), values are still runtime-checked. Claude's
  // snake_case is read first; Copilot's camelCase is the fallback.
  const claude = parsed as RawHookPayload;
  const copilot = parsed as CopilotHookPayload;
  const { args, isStringPatch } = selectArguments(claude, copilot);

  // (field, [candidates in precedence order]) — Claude first, Copilot fallback.
  type StringHookField = Exclude<
    keyof HookInput,
    | 'filePaths'
    | 'isPatch'
    | 'stopHookActive'
    | 'edits'
    | 'runInBackground'
    | 'backgroundTasks'
  >;
  const fields: readonly [StringHookField, readonly unknown[]][] = [
    ['sessionId', [claude.session_id, copilot.sessionId]],
    ['agentId', [claude.agent_id, copilot.agentId]],
    ['agentType', [claude.agent_type, copilot.agentType]],
    ['cwd', [claude.cwd, copilot.workingDirectory]],
    ['toolName', [claude.tool_name, copilot.toolName]],
    ['filePath', [args.file_path, args.path]],
    ['command', [args.command]],
  ];

  const input: HookInput = {};
  for (const [key, candidates] of fields) {
    const value = firstString(...candidates);
    if (value !== undefined) {
      input[key] = value;
    }
  }
  const stopHookActive =
    typeof claude.stop_hook_active === 'boolean'
      ? claude.stop_hook_active
      : copilot.stopHookActive;
  if (typeof stopHookActive === 'boolean') {
    input.stopHookActive = stopHookActive;
  }
  const backgroundTasks = parseBackgroundTasks(claude.background_tasks);
  if (backgroundTasks !== undefined) {
    input.backgroundTasks = backgroundTasks;
  }
  if (typeof args.run_in_background === 'boolean') {
    input.runInBackground = args.run_in_background;
  }
  addPatchFields(input, isStringPatch);
  const edits = proposedEdits(input, args);
  if (edits.length > 0) {
    input.edits = edits;
  }
  return input;
}

/**
Claude Code hook output — the SDK's canonical synchronous shape.
*/
export type HookOutput = SyncHookJSONOutput;

/**
 * Claude Code Stop-hook output. `null` means "let the turn end" (no block).
 * A block carries the terse pointer as `reason`; any behavioral correction
 * rides separately in `hookSpecificOutput.additionalContext`, which Claude Code
 * injects as a system reminder alongside the block.
 */
export function formatStopHookOutput(
  decision: GateDecision,
): HookOutput | null {
  if (!decision.block) {
    return null;
  }
  const output: HookOutput = {
    decision: 'block',
    reason: decision.message,
  };
  if (decision.additionalContext !== undefined) {
    const stop: StopHookSpecificOutput = {
      hookEventName: 'Stop',
      additionalContext: decision.additionalContext,
    };
    output.hookSpecificOutput = stop;
  }
  return output;
}

export type Dialect = 'claude' | 'codex' | 'copilot';

/**
 * A Copilot `preToolUse` deny: `permissionDecision`/`permissionDecisionReason`
 * live at the top level of the response, not nested under
 * `hookSpecificOutput` the way Claude Code's `SyncHookJSONOutput` requires
 * (its `hookSpecificOutput.PreToolUseHookSpecificOutput` is the only place the
 * SDK type permits those fields). There is no single SDK type that admits
 * both shapes, so `formatPreToolUseDeny` returns a union rather than forcing
 * the Copilot shape through a cast.
 */
export type PreToolUseDenyOutput =
  HookOutput | { permissionDecision: 'deny'; permissionDecisionReason: string };

/** PreToolUse deny in the requested dialect. Claude nests it under
 * hookSpecificOutput (the only shape SyncHookJSONOutput permits); Copilot
 * wants a top-level permissionDecision, which is why the return type is a
 * union rather than HookOutput alone. */
export function formatPreToolUseDeny(
  reason: string,
  dialect: Dialect,
): PreToolUseDenyOutput {
  if (dialect === 'copilot') {
    return { permissionDecision: 'deny', permissionDecisionReason: reason };
  }
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  };
}

/**
 * A passing Claude PreToolUse that tells the agent something (#298): the
 * text rides in `additionalContext`, and no `permissionDecision` is given,
 * so the normal permission flow decides the call as if the hook were silent.
 * Copilot and Codex have no channel on a passing hook, so there is no
 * dialect here.
 */
export function formatPreToolUseContext(context: string): HookOutput {
  const preToolUse: PreToolUseHookSpecificOutput = {
    hookEventName: 'PreToolUse',
    additionalContext: context,
  };
  return { hookSpecificOutput: preToolUse };
}

/** Flat Stop block for Copilot and Codex: correction folded into `reason`
 * because neither host has Claude's additionalContext channel. `null` lets
 * the turn end. This duplicates the
 * one-liner in gate.ts's `stopHookReason` rather than importing it, to avoid
 * a hook-io -> gate dependency (gate.ts is the higher-level module that
 * orchestrates verify/audit/state and is expected to depend on hook-io, not
 * the reverse). */
export function formatCopilotStopOutput(
  decision: GateDecision,
): HookOutput | null {
  if (!decision.block) {
    return null;
  }
  const reason =
    decision.additionalContext === undefined
      ? decision.message
      : `${decision.message}\n\n${decision.additionalContext}`;
  return { decision: 'block', reason };
}

/**
 * Resolve a repo-local Node tool (`node_modules/.bin/<tool>`), else fall back to
 * the bare name on PATH. This is the **TypeScript-pack** binary resolver:
 * eslint/tsc/knip are Node bins, and resolving `.bin` directly is more
 * deterministic than going through `npm run` scripts (which vary per repo) and
 * avoids `npx`'s overhead/registry check.
 *
 * The Java pack does *not* use this. There is no analogous single binary to
 * resolve — the Java adapter invokes build-tool goals through the repo's
 * wrapper (`./mvnw` / `./gradlew`, e.g. `pmd:check`, `-Dtest=ArchitectureTest`)
 * so the tool versions are pinned by the build, which is exactly why the
 * reviewer's instinct is right: for Java we lean on the build tool, not a bin.
 *
 * The lookup walks UP from `repoRoot`, because npm hoisting leaves a
 * subpackage with no `node_modules` of its own — before that, eslint and tsc
 * fell through to PATH there and ran an unpinned version. It stops at the
 * repository root: no `.git` anywhere above means no bound to apply, which
 * degrades to a full walk rather than to a failure.
 */
export function resolveLocalBin(repoRoot: string, tool: string): string {
  const suffix = process.platform === 'win32' ? '.cmd' : '';
  const name = `${tool}${suffix}`;
  for (const directory of upwardFrom(repoRoot)) {
    const candidate = path.join(directory, 'node_modules', '.bin', name);
    if (existsSync(candidate)) {
      return candidate;
    }
    // Inclusive bound: this directory's node_modules was just checked, and a
    // bin ABOVE the repository is not the version this repo pinned. Running it
    // would silently change what counts as a violation.
    if (existsSync(path.join(directory, '.git'))) {
      break;
    }
  }
  return tool;
}
