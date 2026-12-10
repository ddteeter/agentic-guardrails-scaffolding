/**
 * Drift guard for the tools each host grants a fixer (#319, decision 11).
 *
 * Found by a live Codex check and then in Claude Code's own reference: every
 * fixer declared `Read, Grep, Glob, Edit, Write, Bash`, and on macOS, Linux
 * and WSL declaring `Bash` takes `Grep` and `Glob` away. The fixers had been
 * told to search with tools they did not have, and nothing failed. A host
 * drops a tool it will not grant without a word -- Copilot documents that
 * outright -- so a wrong tools line looks the same as a right one until a
 * fixer needs the tool.
 *
 * Unlike the other guards in this directory this one is a STATIC table, not
 * a live probe: no host's tool list can be read in CI without its
 * credentials. Each host's rules are written down with the page they come
 * from, and every plugin agent and every generated host file is held to them.
 * When a host is upgraded, check a live session's tool list against this table
 * (live-loop-verification step 10) and update both together.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { mcpToolParts } from '../../src/config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');

/**
 * Claude Code's built-in tool names, as its tools reference lists them.
 * https://code.claude.com/docs/en/tools-reference.md
 */
const CLAUDE_TOOLS: ReadonlySet<string> = new Set([
  'Agent',
  'AskUserQuestion',
  'Bash',
  'Edit',
  'Glob',
  'Grep',
  'LSP',
  'Monitor',
  'NotebookEdit',
  'PowerShell',
  'Read',
  'Skill',
  'TodoWrite',
  'WebFetch',
  'WebSearch',
  'Write',
]);

/**
 * "On macOS, Linux, and WSL, Claude Code leaves Glob and Grep out of the
 * default tool set". A subagent gets them back only when its `tools` field
 * lists them "and leaves out `Bash`".
 * https://code.claude.com/docs/en/tools-reference.md#glob-tool-behavior
 */
const REMOVED_BY_BASH: readonly string[] = ['Grep', 'Glob'];

/**
 * Copilot's tool aliases: each primary name and the aliases it accepts, all
 * case-insensitive. "All unrecognized tool names are ignored."
 * https://docs.github.com/en/copilot/reference/custom-agents-configuration
 */
const COPILOT_ALIASES: Readonly<Record<string, readonly string[]>> = {
  execute: ['shell', 'Bash', 'powershell'],
  read: ['Read', 'NotebookRead'],
  edit: ['Edit', 'MultiEdit', 'Write', 'NotebookEdit'],
  search: ['Grep', 'Glob'],
  agent: ['custom-agent', 'Task'],
  web: ['WebSearch', 'WebFetch'],
  todo: ['TodoWrite'],
};

const COPILOT_NAMES: ReadonlySet<string> = new Set(
  Object.entries(COPILOT_ALIASES).flatMap(([primary, aliases]) =>
    [primary, ...aliases].map((name) => name.toLowerCase()),
  ),
);

/**
 * "Tool names from specific MCP servers can be prefixed with the server name
 * followed by a `/`", or `<server>/*` for all of a server's tools (same page).
 */
const COPILOT_MCP_TOOL = /^[\w-]+\/(?:[\w-]+|\*)$/;

/**
Of a Claude agent's declared tools, those Claude Code will not grant it.
*/
function ungrantedClaudeTools(declared: readonly string[]): string[] {
  const removed = declared.includes('Bash') ? REMOVED_BY_BASH : [];
  return declared.filter(
    (tool) =>
      removed.includes(tool) ||
      (!CLAUDE_TOOLS.has(tool) && mcpToolParts(tool) === undefined),
  );
}

/**
Of a Copilot agent's declared tools, those Copilot will ignore.
*/
function ungrantedCopilotTools(declared: readonly string[]): string[] {
  return declared.filter(
    (tool) =>
      !(COPILOT_NAMES.has(tool.toLowerCase()) || COPILOT_MCP_TOOL.test(tool)),
  );
}

/**
 * What a Codex agent file says about its tools, where it should say nothing.
 * Codex agent files have no tool allowlist; the only lever is turning a
 * feature off ("set supported feature keys to `false`", among them
 * `features.shell_tool`), and a fixer without its shell has no reader.
 * https://learn.chatgpt.com/docs/agent-configuration/subagents
 */
function codexToolSettings(toml: string): string[] {
  const settings = toml.split("developer_instructions = '''", 1)[0] ?? '';
  return settings
    .split('\n')
    .filter((line) => /^(?:tools\b|\[features\]|features\.)/.test(line));
}

/**
The `tools:` line of a Claude agent file, as a list.
*/
function claudeTools(content: string): string[] {
  const line = /^tools: (.*)$/m.exec(content)?.[1] ?? '';
  return line.split(',').map((tool) => tool.trim());
}

/**
The `tools: [...]` flow list of a Copilot agent file.
*/
function copilotTools(content: string): string[] {
  const list = /^tools: \[(.*)\]$/m.exec(content)?.[1] ?? '';
  return list.split(',').map((tool) => tool.trim());
}

/**
The files in `directory` (repository-relative) that end in `suffix`.
*/
function filesIn(directory: string, suffix: string): string[] {
  return readdirSync(path.join(repoRoot, directory))
    .filter((file) => file.endsWith(suffix))
    .map((file) => path.join(directory, file));
}

function read(relative: string): string {
  return readFileSync(path.join(repoRoot, relative), 'utf8');
}

const CLAUDE_FILES = [
  ...filesIn('guardrails-plugin/agents', '.md'),
  ...filesIn('guardrails-core/templates/claude/agents', '.md'),
];
const COPILOT_FILES = [
  ...filesIn('.github/agents', '.agent.md'),
  ...filesIn('guardrails-core/templates/copilot/agents', '.agent.md'),
];
const CODEX_FILES = [
  ...filesIn('.codex/agents', '.toml'),
  ...filesIn('guardrails-core/templates/codex/agents', '.toml'),
];

describe('host tool grants — the table', () => {
  it('refuses a Claude agent declaring Grep or Glob beside Bash', () => {
    expect(
      ungrantedClaudeTools(['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash']),
    ).toEqual(['Grep', 'Glob']);
  });

  it('grants Grep and Glob to a Claude agent without Bash', () => {
    expect(ungrantedClaudeTools(['Read', 'Grep', 'Glob'])).toEqual([]);
  });

  it('refuses a name Claude Code does not have, and grants an MCP tool', () => {
    expect(
      ungrantedClaudeTools(['Read', 'Search', 'mcp__docs__read_page']),
    ).toEqual(['Search']);
  });

  it('refuses a Copilot name outside its alias table, case-insensitively', () => {
    expect(
      ungrantedCopilotTools(['READ', 'grep', 'view', 'create', 'docs/read']),
    ).toEqual(['view', 'create']);
  });

  it('flags a Codex agent that lists tools or turns a feature off', () => {
    const toml = [
      'name = "fixer"',
      'tools = ["shell"]',
      '[features]',
      'shell_tool = false',
      "developer_instructions = '''",
      'tools: inside the prompt is prose',
      "'''",
    ].join('\n');
    expect(codexToolSettings(toml)).toEqual([
      'tools = ["shell"]',
      '[features]',
    ]);
  });
});

describe('host tool grants — every fixer file', () => {
  it('finds the files it guards', () => {
    expect(CLAUDE_FILES).toHaveLength(6);
    expect(COPILOT_FILES).toHaveLength(4);
    expect(CODEX_FILES).toHaveLength(6);
  });

  it.each(CLAUDE_FILES)('%s declares only tools Claude Code grants', (file) => {
    const tools = claudeTools(read(file));
    expect(tools).toContain('Bash');
    expect(ungrantedClaudeTools(tools)).toEqual([]);
  });

  it.each(COPILOT_FILES)('%s declares only tools Copilot grants', (file) => {
    const tools = copilotTools(read(file));
    expect(tools).toContain('search');
    expect(ungrantedCopilotTools(tools)).toEqual([]);
  });

  it.each(CODEX_FILES)('%s leaves its tools to the host', (file) => {
    const toml = read(file);
    expect(toml).toContain("developer_instructions = '''");
    expect(codexToolSettings(toml)).toEqual([]);
  });
});
