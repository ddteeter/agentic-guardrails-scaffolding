import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type CliDependencies, runCommand } from '../src/cli-core.js';
import { saveCloneRecord } from '../src/clone-check.js';
import { type Exec, type ExecResult, spawnExec } from '../src/exec.js';
import type { Dialect } from '../src/hook-io.js';
import { isRecord } from '../src/is-record.js';
import { fixerCheckLine, fixerCheckNote } from '../src/fixer-check-line.js';
import { preflightErrorLine, preflightFailedLine } from '../src/preflight.js';
import { collectSessionScope } from '../src/scope.js';
import { parseRuns, runLogPath } from '../src/run-log.js';
import { PUSH_GATE_ARGS } from '../src/push-hook.js';
import { gateFailures, SHIP_POINTER_MARKER } from '../src/ship.js';
import { STRANGER_PACKAGE_DENIAL } from '../src/stranger-package.js';
import {
  computeFingerprint,
  serializeFingerprint,
} from '../src/verify/cache-fingerprint.js';
import {
  appendDecision,
  appendRefusal,
  baseReferenceCache,
  isAgentIdentityReported,
  leasesFile,
  loadEditedWorktrees,
  loadLeases,
  loadLoopAdditions,
  loadSession,
  markAgentIdentityReported,
  readDecisions,
  readRefusals,
  saveEditedWorktrees,
  saveLeases,
  saveLoopAdditions,
  saveSession,
  sessionFile,
  stateDirectory,
  writeViolations,
} from '../src/state-store.js';
import {
  type FixerLease,
  isWaitHonoured,
  withHeartbeat,
  withReport,
} from '../src/state.js';
import {
  CLONE_RESHAPED_RULE,
  DUPLICATION_RULE,
  type Violation,
} from '../src/violation.js';
import { checksum as scaffoldChecksum } from '../src/scaffold/manifest.js';
import {
  CHANGED_FILES,
  SEED_COMMAND,
  SUPPORT_CHANGED_FILES,
  keptKills,
  keptKillsOf,
  seedFixtureExec,
  writeCacheFixture,
  writeSeedFixture,
  writeSupportFixture,
} from './mutation-cache-fixture.js';
import {
  WHOLE,
  rangeFixtureExec,
  writeRangeFixture,
} from './mutation-scope-fixture.js';
import {
  timeoutFixtureExec,
  writeTimeoutFixture,
} from './timeout-retest-fixture.js';
import {
  type Answers,
  answerGitHub,
  included,
  pullRow,
} from './github-fixture.js';
import { linkWorktree } from './worktree-fixture.js';

/**
Close the inheritance channel for CLAUDE_PROJECT_DIR, at module scope,
before anything runs.

`sessionCwd` reads it through `dependencies.env ?? process.env`, and every
test injects an empty `env`. But the commit gate runs stryker from INSIDE a
Claude Code hook, whose environment carries CLAUDE_PROJECT_DIR pointing at the
real checkout. Stryker's workers inherit it, so a mutant that drops the
injected env made the stop-gate tests below verify -- and write fixture state
into -- the developer's real repository. That happened seven times while this
was being built, and once in a worktree a live check was running in. Scrubbing
it here holds because stryker never mutates test files.
*/
delete process.env.CLAUDE_PROJECT_DIR;

let root: string;
let out: string[];
let errors: string[];

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'guardrails-cli-'));
  out = [];
  errors = [];
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const ok = (stdout: string): ExecResult => ({ stdout, stderr: '', code: 0 });

function dependencies(over: Partial<CliDependencies> = {}): CliDependencies {
  return {
    cwd: root,
    exec: () => Promise.resolve(ok('')),
    readStdin: () => Promise.resolve(''),
    selfPath: path.join(
      root,
      'node_modules',
      'guardrails-core',
      'dist',
      'cli.mjs',
    ),
    stdout: (text) => {
      out.push(text);
    },
    stderr: (text) => {
      errors.push(text);
    },
    // Explicitly empty: a developer running the suite from inside a Claude
    // Code session must not have CLAUDE_PROJECT_DIR re-root every hook test.
    env: {},
    // Now, not the process start: under stryker a vitest worker outlives the
    // hook deadline, and every hook test would be abandoned at once (#317).
    startedAt: Date.now(),
    // `ship` waits minutes between its looks at CI.
    delay: () => Promise.resolve(),
    ...over,
  };
}

function violation(file: string): Violation {
  return {
    ruleId: 'no-console',
    file,
    message: 'Unexpected console.',
    severity: 'error',
    fixable: false,
    tool: 'eslint',
  };
}

function writeActiveViolations(
  sessionId: string,
  violations: readonly Violation[],
): void {
  const directory = stateDirectory(root);
  writeViolations(directory, sessionId, violations);
  writeFileSync(path.join(directory, `${sessionId}.pre-fix.json`), '[]');
}

/** A repo whose commit gate blocks: one eslint error on a changed TS file.
`enforcement` is written into the config the command will load. */
function blockingCommitDependencies(
  enforcement: 'warn' | 'block',
): CliDependencies {
  writeFileSync(
    path.join(root, 'guardrails.config.json'),
    JSON.stringify({ baseBranch: 'main', enforcement }),
  );
  const eslintJson = JSON.stringify([
    {
      filePath: path.join(root, 'src/foo.ts'),
      messages: [
        {
          ruleId: 'no-console',
          severity: 2,
          message: 'Unexpected console.',
          line: 1,
        },
      ],
    },
  ]);
  const exec: Exec = (command, args) => {
    const line = [command, ...args].join(' ');
    if (line.includes('--name-only')) return Promise.resolve(ok('src/foo.ts'));
    if (line.includes('eslint')) return Promise.resolve(ok(eslintJson));
    // merge-base resolves to nothing, so branchDiff falls back to the staged
    // diff, which is empty — the block comes from the violation, not a finding.
    return Promise.resolve(ok(''));
  };
  return dependencies({ exec });
}

describe('runCommand — verify', () => {
  it('returns 0 when no TypeScript files changed', async () => {
    expect(await runCommand('verify', [], dependencies())).toBe(0);
  });

  it('returns 1 and reports violations when verify fails', async () => {
    const eslint = JSON.stringify([
      {
        filePath: path.join(root, 'src/foo.ts'),
        messages: [
          { ruleId: 'no-console', severity: 2, message: 'x', line: 1 },
        ],
      },
    ]);
    const exec = (command: string, args: string[]) => {
      const line = [command, ...args].join(' ');
      if (line.includes('--name-only'))
        return Promise.resolve(ok('src/foo.ts'));
      if (line.includes('eslint')) return Promise.resolve(ok(eslint));
      return Promise.resolve(ok(''));
    };
    expect(await runCommand('verify', [], dependencies({ exec }))).toBe(1);
    expect(errors.join('')).toContain('no-console');
  });
});

/**
A `git diff HEAD` that was killed: exit 0, no output, a signal.
*/
const killedDiffExec = (): Promise<ExecResult> =>
  Promise.resolve({
    stdout: '',
    stderr: '',
    code: 0,
    signal: 'SIGTERM' as const,
  });

describe.each(['audit', 'sanction'])(
  'runCommand — %s of the working diff',
  (command) => {
    it('knows an ast-grep rule file by what it holds on disk (#429)', async () => {
      mkdirSync(path.join(root, 'rules'), { recursive: true });
      writeFileSync(
        path.join(root, 'rules/a.yml'),
        'id: a\nlanguage: swift\nseverity: off\nrule: { kind: x }\n',
      );
      const diff = [
        '+++ b/rules/a.yml',
        '@@ -2,0 +3,1 @@',
        '+severity: off',
      ].join('\n');
      const exec = () => Promise.resolve(ok(diff));
      await runCommand(command, [], dependencies({ exec }));
      expect(errors.join('')).toContain('tool-config-escape');
      expect(errors.join('')).toContain('severity: off');
    });
  },
);

describe('runCommand — audit', () => {
  it('returns 1 when the working diff adds a suppression', async () => {
    const diff = [
      '+++ b/src/a.ts',
      '@@ -1,0 +1,1 @@',
      '+  // eslint-disable-next-line',
    ].join('\n');
    const exec = () => Promise.resolve(ok(diff));
    expect(await runCommand('audit', [], dependencies({ exec }))).toBe(1);
    expect(errors.join('')).toContain('eslint-disable');
  });

  it('exits non-zero and NOT 1 when the diff was killed, so "clean" and "could not look" differ', async () => {
    // A killed child reports exit 0 with empty stdout, so this used to return 0
    // -- a clean audit of a diff nobody read (#92). 1 would be just as wrong
    // here: it means "findings were found", and a caller branching on the exit
    // code has to be able to tell the two apart.
    const exit = await runCommand(
      'audit',
      [],
      dependencies({ exec: killedDiffExec }),
    );
    expect(exit).not.toBe(0);
    expect(exit).not.toBe(1);
    expect(errors.join('')).toContain('SIGTERM');
    expect(errors.join('')).toContain('git diff HEAD');
  });
});

describe('runCommand — state', () => {
  it('prints the current session and recurrence as JSON', async () => {
    expect(await runCommand('state', [], dependencies())).toBe(0);
    const printed: unknown = JSON.parse(out.join(''));
    expect(printed).toMatchObject({
      session: { attempts: 0, ruleCounts: {}, corrected: [] },
      recurrence: {},
    });
  });
});

describe('runCommand — report', () => {
  const row = {
    at: '2026-09-01T10:00:00.000Z',
    rung: 'stop',
    session: 'sid',
    outcome: 'delegate' as const,
    fixer: 'guardrail-fixer',
    attempt: 1,
    violations: 1,
    rules: { 'stryker/survived': 1 },
    introduced: 0,
    resolved: 0,
    stalled: false,
  };

  it('says the log is empty rather than printing a table of zeroes', async () => {
    expect(await runCommand('report', [], dependencies())).toBe(0);
    expect(out.join('')).toContain('no gate decisions recorded');
  });

  it('reports the delegation share over the recorded decisions', async () => {
    // The headline number of #83: what fraction of the blocking decisions a
    // fixer handled without ever reaching the main agent.
    const directory = stateDirectory(root);
    appendDecision(directory, row);
    appendDecision(directory, row);
    appendDecision(directory, row);
    appendDecision(directory, {
      ...row,
      outcome: 'escalate',
      fixer: undefined,
      introduced: 2,
    });

    expect(await runCommand('report', [], dependencies())).toBe(0);
    const text = out.join('');
    expect(text).toContain('delegation share');
    expect(text).toContain('75%');
    expect(text).toContain('stryker/survived');
  });
});

describe('runCommand — scope-check', () => {
  it('denies an edit to a file outside the manifest', async () => {
    writeActiveViolations('sid', [violation('src/allowed.ts')]);
    const stdin = JSON.stringify({
      cwd: root,
      tool_input: { file_path: path.join(root, 'src/forbidden.ts') },
      agent_id: 'fixer',
      agent_type: 'guardrail-fixer',
    });
    await runCommand(
      'scope-check',
      [],
      dependencies({ readStdin: () => Promise.resolve(stdin) }),
    );
    expect(out.join('')).toContain('deny');
  });

  it('stays silent for a file inside the manifest', async () => {
    writeActiveViolations('sid', [violation('src/allowed.ts')]);
    const stdin = JSON.stringify({
      cwd: root,
      tool_input: { file_path: path.join(root, 'src/allowed.ts') },
    });
    await runCommand(
      'scope-check',
      [],
      dependencies({ readStdin: () => Promise.resolve(stdin) }),
    );
    expect(out.join('')).toBe('');
  });

  it('denies a fixer Read outside the repo (e.g. ~/.claude memory)', async () => {
    // The manifest is what makes this a FIXER session. Without it the read
    // lock must stand aside -- see 'allows an out-of-repo read when NO fixer
    // is active' below.
    writeActiveViolations('default', [violation('src/a.ts')]);
    const stdin = JSON.stringify({
      cwd: root,
      tool_name: 'Read',
      tool_input: { file_path: '/home/u/.claude/projects/x/memory/y.md' },
      agent_id: 'fixer',
      agent_type: 'guardrail-fixer',
    });
    await runCommand(
      'scope-check',
      [],
      dependencies({ readStdin: () => Promise.resolve(stdin) }),
    );
    expect(out.join('')).toContain('deny');
  });

  it('denies a fixer Grep outside the repo', async () => {
    // Grep and Glob widened the fixer's tool list so it can FIND the test for
    // a violated function (two runs died guessing filenames — plan.md,
    // "fixer-loop hardening"). Search is a read, so it inherits the read-lock:
    // a search rooted outside the repo would reach exactly what the Read lock
    // exists to keep out, one `pattern` at a time.
    writeActiveViolations('default', [violation('src/a.ts')]);
    const stdin = JSON.stringify({
      cwd: root,
      tool_name: 'Grep',
      tool_input: { pattern: 'apiKey', path: '/home/u/.claude/projects' },
      agent_id: 'fixer',
      agent_type: 'guardrail-fixer',
    });
    await runCommand(
      'scope-check',
      [],
      dependencies({ readStdin: () => Promise.resolve(stdin) }),
    );
    expect(out.join('')).toContain('deny');
  });

  it('denies a fixer Glob outside the repo', async () => {
    writeActiveViolations('default', [violation('src/a.ts')]);
    const stdin = JSON.stringify({
      cwd: root,
      tool_name: 'Glob',
      tool_input: { pattern: '**/*.md', path: '/home/u/.claude' },
      agent_id: 'fixer',
      agent_type: 'guardrail-fixer',
    });
    await runCommand(
      'scope-check',
      [],
      dependencies({ readStdin: () => Promise.resolve(stdin) }),
    );
    expect(out.join('')).toContain('deny');
  });

  it('allows a fixer Grep inside the repo', async () => {
    // The point of granting the tool: searching the repo is how the fixer
    // finds the test file for the code it must fix.
    writeActiveViolations('default', [violation('src/a.ts')]);
    const stdin = JSON.stringify({
      cwd: root,
      tool_name: 'Grep',
      tool_input: { pattern: 'strykerMutatePositives', path: root },
      agent_id: 'fixer',
      agent_type: 'guardrail-fixer',
    });
    await runCommand(
      'scope-check',
      [],
      dependencies({ readStdin: () => Promise.resolve(stdin) }),
    );
    expect(out.join('')).toBe('');
  });

  it('denies a fixer Copilot `search` outside the repo', async () => {
    // Copilot names the tool `search`, with `Grep`/`Glob` as documented
    // aliases. The Claude-side grant does not carry to that surface, so
    // neither may the read rule be left behind there.
    writeActiveViolations('default', [violation('src/a.ts')]);
    const stdin = JSON.stringify({
      cwd: root,
      tool_name: 'search',
      tool_input: { path: '/home/u/.claude/projects' },
      agent_id: 'fixer',
      agent_type: 'guardrail-fixer',
    });
    await runCommand(
      'scope-check',
      [],
      dependencies({ readStdin: () => Promise.resolve(stdin) }),
    );
    expect(out.join('')).toContain('deny');
  });

  it('allows a fixer Copilot `search` inside the repo', async () => {
    writeActiveViolations('default', [violation('src/a.ts')]);
    const stdin = JSON.stringify({
      cwd: root,
      tool_name: 'search',
      tool_input: { path: root },
      agent_id: 'fixer',
      agent_type: 'guardrail-fixer',
    });
    await runCommand(
      'scope-check',
      [],
      dependencies({ readStdin: () => Promise.resolve(stdin) }),
    );
    expect(out.join('')).toBe('');
  });

  it('allows a fixer Grep with no path, which defaults to the repo', async () => {
    // `path` is optional on both tools; absent means "search from here", and
    // `hookFilePaths` yields nothing, so there is no path to judge. Must not
    // deny — an unconditional deny for the pathless form would take the tool
    // away again in its most common shape.
    writeActiveViolations('default', [violation('src/a.ts')]);
    const stdin = JSON.stringify({
      cwd: root,
      tool_name: 'Grep',
      tool_input: { pattern: 'strykerMutatePositives' },
      agent_id: 'fixer',
      agent_type: 'guardrail-fixer',
    });
    await runCommand(
      'scope-check',
      [],
      dependencies({ readStdin: () => Promise.resolve(stdin) }),
    );
    expect(out.join('')).toBe('');
  });

  it('allows a Read inside the repo (incl. node_modules)', async () => {
    const stdin = JSON.stringify({
      cwd: root,
      tool_name: 'Read',
      tool_input: {
        file_path: path.join(root, 'node_modules/some-plugin/rule.js'),
      },
    });
    await runCommand(
      'scope-check',
      [],
      dependencies({ readStdin: () => Promise.resolve(stdin) }),
    );
    expect(out.join('')).toBe('');
  });

  it('allows a Copilot `view` read inside the repo, not in the manifest', async () => {
    // A manifest IS active (for a different file) — this is the regression
    // case: a `view` read must not fall through to the edit-family
    // manifest-lock, which would wrongly deny it.
    writeActiveViolations('sid', [violation('src/allowed.ts')]);
    const stdin = JSON.stringify({
      workingDirectory: root,
      toolName: 'view',
      toolArgs: { path: path.join(root, 'src/not-in-manifest.ts') },
    });
    await runCommand(
      'scope-check',
      [],
      dependencies({ readStdin: () => Promise.resolve(stdin) }),
    );
    expect(out.join('')).toBe('');
  });

  // `guardrails/analyzer-missing`, `guardrails/analyzer-failed` (both
  // `file: 'package.json'`) and `guardrails/analyzer-unknown`
  // (`file: 'guardrails.config.json'`) are all error-severity, so a repo with
  // clean code but a missing or crashing analyzer produces a manifest whose
  // every entry names an undeditable policy file — and still spawns a fixer.
  // That manifest must lock the fixer OUT, not disengage the lock.
  describe('a manifest naming only denied files', () => {
    beforeEach(() => {
      writeActiveViolations('sid', [
        violation('package.json'),
        violation('guardrails.config.json'),
      ]);
    });

    it('denies an edit to the denied file itself', async () => {
      expect(
        await runScopeCheck(
          scopeStdin('edit', path.join(root, 'package.json')),
        ),
      ).toContain('deny');
    });

    it('denies an edit to an arbitrary unrelated file', async () => {
      // THE regression pin: an all-denied manifest yields an empty file set,
      // and a scope-lock keyed on "is the set non-empty" would read that as
      // "no fixer is running" and hand the fixer the whole repo.
      expect(
        await runScopeCheck(
          scopeStdin('edit', path.join(root, 'src/anything.ts')),
        ),
      ).toContain('deny');
    });
  });

  it('keeps the non-denied files of a mixed manifest editable', async () => {
    writeActiveViolations('sid', [
      violation('src/allowed.ts'),
      violation('package.json'),
    ]);
    expect(
      await runScopeCheck(
        scopeStdin('edit', path.join(root, 'src/allowed.ts')),
      ),
    ).toBe('');
    expect(
      await runScopeCheck(scopeStdin('edit', path.join(root, 'package.json'))),
    ).toContain('deny');
  });

  it('denies a denied file named with different casing', async () => {
    // macOS and Windows resolve `Package.json` to the real file on write, so a
    // case-sensitive denylist lookup would be a way straight through it.
    writeActiveViolations('sid', [
      violation('src/allowed.ts'),
      violation('Package.json'),
    ]);
    expect(
      await runScopeCheck(scopeStdin('edit', path.join(root, 'Package.json'))),
    ).toContain('deny');
  });

  it('denies a fixer Copilot `view` read outside the repo', async () => {
    writeActiveViolations('default', [violation('src/a.ts')]);
    const stdin = JSON.stringify({
      workingDirectory: root,
      toolName: 'view',
      toolArgs: { path: '/home/u/.claude/projects/x/memory/y.md' },
    });
    // Under the copilot dialect: its preToolUse carries no agent fields, so
    // absence is "I cannot tell you" and the session-scoped lock stands.
    await runCommand(
      'scope-check',
      ['--dialect=copilot'],
      dependencies({ readStdin: () => Promise.resolve(stdin) }),
    );
    expect(out.join('')).toContain('deny');
    expect(out.join('')).toContain('outside the repository');
  });
});

describe('runCommand — gate stop', () => {
  it('emits a block decision when verify fails', async () => {
    const eslint = JSON.stringify([
      {
        filePath: path.join(root, 'src/foo.ts'),
        messages: [
          { ruleId: 'no-console', severity: 2, message: 'x', line: 1 },
        ],
      },
    ]);
    const exec = (command: string, args: string[]) => {
      const line = [command, ...args].join(' ');
      if (line.includes('--name-only'))
        return Promise.resolve(ok('src/foo.ts'));
      if (line.includes('HEAD')) return Promise.resolve(ok(''));
      if (line.includes('eslint')) return Promise.resolve(ok(eslint));
      return Promise.resolve(ok(''));
    };
    const stdin = JSON.stringify({ session_id: 'sid', cwd: root });
    await runCommand(
      'gate',
      ['--mode=stop'],
      dependencies({ exec, readStdin: () => Promise.resolve(stdin) }),
    );
    const printed: unknown = JSON.parse(out.join(''));
    expect(printed).toMatchObject({ decision: 'block' });
  });
});

/** Canned exec for the pretooluse-gate tests: `merge-base` resolves to a sha,
`diff <sha>` returns the mapped diff text, everything else is empty. */
/**
Records every tool the gate spawns, and answers the git it needs.
*/
function recordingExec(): { exec: Exec; spawned: string[] } {
  const spawned: string[] = [];
  const exec: Exec = (command, args) => {
    spawned.push(path.basename(command));
    if (args[0] === 'merge-base') {
      return Promise.resolve(ok('BASESHA\n'));
    }
    if (args.slice(0, 2).join(' ') === 'diff BASESHA') {
      return Promise.resolve(ok(''));
    }
    if (args[0] === 'diff') {
      return Promise.resolve(ok('src/a.ts\n'));
    }
    return Promise.resolve(ok(''));
  };
  return { exec, spawned };
}

/**
Which tools `gate --mode=<mode>` spawns, in a repo whose config has moved
stryker to the push rung, or whose `stryker` entry is the one given.
*/
const STRYKER_AT_PUSH: Readonly<Record<string, string>> = {
  mode: 'required',
  rung: 'push',
};

async function spawnedAt(
  mode: string,
  stryker: Readonly<Record<string, string>> = STRYKER_AT_PUSH,
  command = 'gate',
): Promise<string[]> {
  writeFileSync(
    path.join(root, 'guardrails.config.json'),
    JSON.stringify({ analyzers: { stryker } }),
  );
  const { exec, spawned } = recordingExec();
  // No locker on this machine, so stryker is spawned bare and the spawn list
  // names it -- this is about which rung runs it, not the lock around it.
  const noLocker: Exec = (spawnedCommand, args, options) =>
    spawnedCommand === 'sh'
      ? Promise.resolve({ stdout: '', stderr: '', code: 1 })
      : exec(spawnedCommand, args, options);
  await runCommand(
    command,
    command === 'gate' ? [`--mode=${mode}`] : [],
    dependencies({ exec: noLocker }),
  );
  return spawned;
}

function gitExec(map: Record<string, string>): Exec {
  return (command, args) => {
    let key: string | undefined;
    if (args[0] === 'merge-base') {
      key = 'merge-base';
    } else if (args.slice(0, 2).join(' ') === 'diff BASESHA') {
      key = 'diff BASESHA';
    }
    const stdout = key === undefined ? '' : (map[key] ?? '');
    return Promise.resolve(ok(stdout));
  };
}

/**
This is the surface that actually consumes agent context. It already
emitted counts only, and told the agent to `run 'guardrails verify'` --
which dumps every violation into the transcript. On the reported adoption
that was 214 mutants worked through inline.

Pointing at a manifest instead is the same trade the stop rung already
makes: the agent gets an instruction, not the dump.
*/
function denyReason(printed: unknown): string {
  const payload = printed as {
    permissionDecisionReason?: string;
    reason?: string;
  };
  return payload.permissionDecisionReason ?? payload.reason ?? '';
}

/** Explicit 'block': the default 'warn' routes the deny to stderr rather
than the stdout payload these tests read. */
function enforceBlock(): void {
  writeFileSync(
    path.join(root, 'guardrails.config.json'),
    JSON.stringify({ enforcement: 'block' }),
  );
}

async function denyFor(): Promise<string> {
  enforceBlock();
  const stdin = JSON.stringify({
    toolName: 'bash',
    toolArgs: { command: 'git commit -m wip' },
    cwd: root,
    sessionId: 'sid',
  });
  const exec = gitExec({
    'merge-base': 'BASESHA\n',
    'diff BASESHA': [
      '+++ b/src/a.ts',
      '@@ -1,0 +1,1 @@',
      '+// eslint-disable-next-line',
    ].join('\n'),
  });
  await runCommand(
    'gate',
    ['--mode=pretooluse', '--dialect=copilot'],
    dependencies({ exec, readStdin: () => Promise.resolve(stdin) }),
  );
  return denyReason(JSON.parse(out.join('')));
}

describe('runCommand — gate pretooluse (copilot commit/push gate)', () => {
  it('denies a git commit when the tree is dirty (copilot dialect)', async () => {
    // Explicit 'block': this test is about the deny payload shape, not
    // enforcement, and the default 'warn' would route it to stderr instead.
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({ enforcement: 'block' }),
    );
    const stdin = JSON.stringify({
      toolName: 'bash',
      toolArgs: { command: 'git commit -m wip' },
      cwd: root,
    });
    const exec = gitExec({
      'merge-base': 'BASESHA\n',
      'diff BASESHA': [
        '+++ b/src/a.ts',
        '@@ -1,0 +1,1 @@',
        '+// eslint-disable-next-line',
      ].join('\n'),
    });
    const code = await runCommand(
      'gate',
      ['--mode=pretooluse', '--dialect=copilot'],
      dependencies({ exec, readStdin: () => Promise.resolve(stdin) }),
    );
    expect(code).toBe(0);
    const printed: unknown = JSON.parse(out.join(''));
    expect(printed).toMatchObject({ permissionDecision: 'deny' });
  });

  describe('runCommand — gate --mode=pretooluse: the delegation pointer (#49)', () => {
    it('names the manifest and the fixer instead of sending the agent to verify', async () => {
      const reason = await denyFor();

      expect(reason).toContain('.guardrails/state/');
      expect(reason).toMatch(/guardrail-fixer/);
    });

    it('no longer tells the agent to run verify, which is what dumps', async () => {
      const reason = await denyFor();

      expect(reason).not.toContain("run 'guardrails verify'");
    });

    it('tells the agent not to read the manifest itself', async () => {
      // The whole point is that the violations do NOT enter the main agent's
      // context; a pointer it reads is a dump with extra steps.
      const reason = await denyFor();

      expect(reason).toContain('Do NOT read it');
    });

    it('still denies — the pointer changes the message, not the verdict', async () => {
      enforceBlock();
      const stdin = JSON.stringify({
        toolName: 'bash',
        toolArgs: { command: 'git commit -m wip' },
        cwd: root,
        sessionId: 'sid',
      });
      const exec = gitExec({
        'merge-base': 'BASESHA\n',
        'diff BASESHA': [
          '+++ b/src/a.ts',
          '@@ -1,0 +1,1 @@',
          '+// eslint-disable-next-line',
        ].join('\n'),
      });
      await runCommand(
        'gate',
        ['--mode=pretooluse', '--dialect=copilot'],
        dependencies({ exec, readStdin: () => Promise.resolve(stdin) }),
      );

      expect(JSON.parse(out.join(''))).toMatchObject({
        permissionDecision: 'deny',
      });
    });
  });

  it('keys the manifest on the session when the payload carries one', async () => {
    enforceBlock();
    const stdin = JSON.stringify({
      toolName: 'bash',
      toolArgs: { command: 'git commit -m wip' },
      cwd: root,
      sessionId: 'abc',
    });
    const exec = gitExec({
      'merge-base': 'BASESHA\n',
      'diff BASESHA': [
        '+++ b/src/a.ts',
        '@@ -1,0 +1,1 @@',
        '+// eslint-disable-next-line',
      ].join('\n'),
    });
    await runCommand(
      'gate',
      ['--mode=pretooluse', '--dialect=copilot'],
      dependencies({ exec, readStdin: () => Promise.resolve(stdin) }),
    );

    expect(denyReason(JSON.parse(out.join('')))).toContain('abc-commit');
  });

  it('falls back to a fixed manifest id when there is no session', async () => {
    // `.husky/pre-commit` has no hook payload, and a Copilot shell call need
    // not carry a session either. The pointer still has to name a real path.
    enforceBlock();
    const stdin = JSON.stringify({
      toolName: 'bash',
      toolArgs: { command: 'git commit -m wip' },
      cwd: root,
    });
    const exec = gitExec({
      'merge-base': 'BASESHA\n',
      'diff BASESHA': [
        '+++ b/src/a.ts',
        '@@ -1,0 +1,1 @@',
        '+// eslint-disable-next-line',
      ].join('\n'),
    });
    await runCommand(
      'gate',
      ['--mode=pretooluse', '--dialect=copilot'],
      dependencies({ exec, readStdin: () => Promise.resolve(stdin) }),
    );

    expect(denyReason(JSON.parse(out.join('')))).toContain('nosession-commit');
  });

  it('stays silent for a non-git shell command', async () => {
    const stdin = JSON.stringify({
      toolName: 'bash',
      toolArgs: { command: 'ls -la' },
    });
    const code = await runCommand(
      'gate',
      ['--mode=pretooluse', '--dialect=copilot'],
      dependencies({ readStdin: () => Promise.resolve(stdin) }),
    );
    expect(code).toBe(0);
    expect(out.join('')).toBe('');
  });

  it('stays silent on a clean commit', async () => {
    const stdin = JSON.stringify({
      toolName: 'bash',
      toolArgs: { command: 'git commit -m ok' },
      cwd: root,
    });
    const exec = gitExec({
      'merge-base': 'BASESHA\n',
      'diff BASESHA': '+const x = 1;\n',
    });
    const code = await runCommand(
      'gate',
      ['--mode=pretooluse', '--dialect=copilot'],
      dependencies({ exec, readStdin: () => Promise.resolve(stdin) }),
    );
    expect(code).toBe(0);
    expect(out.join('')).toBe('');
    // Also asserts stderr: a clean gate must stay fully silent. Without this,
    // a mutant that skips the `!blocked` early return would still pass the
    // stdout check above (the default 'warn' enforcement routes the deny to
    // stderr, not stdout), leaving the mutant alive.
    expect(errors.join('')).toBe('');
  });
});

describe('runCommand — session lifecycle', () => {
  it('session-start sweeps and returns 0', async () => {
    expect(await runCommand('session-start', [], dependencies())).toBe(0);
  });

  it('session-end returns 0', async () => {
    const stdin = JSON.stringify({ session_id: 'sid', cwd: root });
    expect(
      await runCommand(
        'session-end',
        [],
        dependencies({ readStdin: () => Promise.resolve(stdin) }),
      ),
    ).toBe(0);
  });
});

/**
Every command but `init` and `install-hooks` computed `repoRoot` as
`input.cwd ?? deps.cwd` and trusted it. Measured on a scaffolded greenfield
repo, `gate --mode=stop` run from `src/` exited 0 with NO output while a live
TS2322 sat in the tree: at that root no `tsconfig.json`, `package.json` or
`guardrails.config.json` resolves, so every analyzer is `auto` + undeclared,
which is skip-in-silence. It also wrote a stray `src/.guardrails/` that the
root-anchored `.gitignore` pattern does not cover.

`resolveRepoRoot` already existed, was tested, and was used by
`scaffold/detect.ts` -- which is exactly why `init` was the one command that
behaved from a subdirectory. These pin that the rest now agree with it.
*/
/**
A subdirectory of a repository, with the root marked the way a LINKED
worktree marks it: `.git` as a file, not a directory. `findGitRoot` matches
it by plain existence for exactly that reason, so this shape covers both.
*/
function subdirectoryOf(repoRoot: string): string {
  writeFileSync(path.join(repoRoot, '.git'), 'gitdir: elsewhere\n');
  const nested = path.join(repoRoot, 'src');
  mkdirSync(nested, { recursive: true });
  return nested;
}

describe('runCommand — anchors on the git root, not the invocation directory', () => {
  it('session-end deletes the root session, not one under the subdirectory', async () => {
    const nested = subdirectoryOf(root);
    saveSession(stateDirectory(root), 'sid', {
      attempts: 2,
      ruleCounts: {},
      corrected: [],
    });
    const stdin = JSON.stringify({ session_id: 'sid', cwd: nested });

    expect(
      await runCommand(
        'session-end',
        [],
        dependencies({ cwd: nested, readStdin: () => Promise.resolve(stdin) }),
      ),
    ).toBe(0);

    expect(existsSync(sessionFile(stateDirectory(root), 'sid'))).toBe(false);
    // The hygiene half of the same bug: state written anywhere but the true
    // root escapes `.gitignore`'s root-anchored pattern and is committable.
    expect(existsSync(path.join(nested, '.guardrails'))).toBe(false);
  });

  it('scope-check still enforces a lock recorded at the root', async () => {
    // The fail-open that matters most: the manifest lives at the repo root, so
    // reading state relative to a subdirectory found none and the fixer's
    // scope-lock silently stood aside.
    const nested = subdirectoryOf(root);
    writeActiveViolations('sid', [violation('src/allowed.ts')]);
    const stdin = JSON.stringify({
      session_id: 'sid',
      cwd: nested,
      tool_input: { file_path: path.join(root, 'src/forbidden.ts') },
      agent_id: 'fixer',
      agent_type: 'guardrail-fixer',
    });

    await runCommand(
      'scope-check',
      [],
      dependencies({ cwd: nested, readStdin: () => Promise.resolve(stdin) }),
    );

    expect(out.join('')).toContain('deny');
  });

  it('falls back to the invocation directory outside a repository', async () => {
    // `resolveRepoRoot` degrades to `cwd` rather than throwing, so a non-git
    // directory keeps working exactly as it did.
    saveSession(stateDirectory(root), 'sid', {
      attempts: 1,
      ruleCounts: {},
      corrected: [],
    });
    const stdin = JSON.stringify({ session_id: 'sid', cwd: root });
    expect(
      await runCommand(
        'session-end',
        [],
        dependencies({ readStdin: () => Promise.resolve(stdin) }),
      ),
    ).toBe(0);
    expect(existsSync(sessionFile(stateDirectory(root), 'sid'))).toBe(false);
  });
});

describe('runCommand — unknown', () => {
  // The banner is the discoverability surface for an unattended agent that
  // guessed a command wrong -- so it has to name the bin that actually exists
  // (`guardrails-core`; a real, unrelated package owns `guardrails` on npm)
  // and every rung and flag, or it sends the reader somewhere that does not
  // work. `--mode=push` and `--mode=ci`, and `init`'s three decision flags,
  // shipped without ever reaching it.
  it('names the real bin, not the pre-rename one', async () => {
    await runCommand('bogus', [], dependencies());
    expect(errors.join('')).toContain('usage: guardrails-core');
  });

  it.each([
    '--mode=stop|commit|push|ci|pretooluse',
    '--enforcement=warn|block',
    '--analyzers=',
    '--distribution=solo|team',
    '--base=<ref>',
  ])('names %s', async (flag) => {
    await runCommand('bogus', [], dependencies());
    expect(errors.join('')).toContain(flag);
  });

  it('prints usage and returns 1', async () => {
    expect(await runCommand('bogus', [], dependencies())).toBe(1);
    expect(errors.join('')).toContain('usage:');
  });
});

/** git fake for install-hooks: `rev-parse --show-toplevel` always resolves to
the fixture `root`, regardless of the cwd it is asked from -- which is
exactly what lets a test prove the SECOND call (`git config`) used that
resolved root rather than whatever cwd it was invoked with. `configResult`
is what the `git config` call itself resolves to. */
/**
`install-hooks` reads the repo through `detect`, so its fake git has to
answer everything `detect` asks: the toplevel, the base branch, and the
`core.hooksPath` already configured (`existingHooksPath`, '' for none).
Only the WRITE -- `git config core.hooksPath .githooks` -- gets
`configResult`.
*/
function installHooksExec(
  configResult: ExecResult,
  existingHooksPath = '',
): {
  exec: Exec;
  calls: { args: string[]; cwd: string | undefined }[];
} {
  const calls: { args: string[]; cwd: string | undefined }[] = [];
  const exec: Exec = (command, args, execOptions) => {
    calls.push({ args, cwd: execOptions?.cwd });
    if (args[0] === 'rev-parse') {
      return Promise.resolve(ok(`${root}\n`));
    }
    if (args[0] === 'symbolic-ref') {
      return Promise.resolve(ok('origin/main\n'));
    }
    if (args[1] === '--get') {
      return Promise.resolve(ok(existingHooksPath));
    }
    return Promise.resolve(configResult);
  };
  return { exec, calls };
}

const HOOKS_WRITE = ['config', 'core.hooksPath', '.githooks'];

describe('runCommand — install-hooks', () => {
  // `core.hooksPath` is per-clone LOCAL git config: setting it from anywhere
  // but the resolved repo root configures the wrong repository (or none), so
  // the whole point of this command lives in that cwd, not merely its argv.
  it('resolves the repo root and runs git config core.hooksPath there, not from cwd', async () => {
    const subdirectory = path.join(root, 'packages', 'app');
    mkdirSync(subdirectory, { recursive: true });
    const { exec, calls } = installHooksExec(ok(''));
    expect(
      await runCommand(
        'install-hooks',
        [],
        dependencies({ exec, cwd: subdirectory }),
      ),
    ).toBe(0);
    expect(calls[0]).toEqual({
      args: ['rev-parse', '--show-toplevel'],
      cwd: subdirectory,
    });
    expect(calls).toContainEqual({ args: HOOKS_WRITE, cwd: root });
  });

  // `scripts.prepare` runs this on EVERY `npm install`, so an unconditional
  // repoint does not merely break a husky consumer's hooks once -- it
  // re-breaks them forever, immediately after `husky` restores them.
  it('leaves an existing foreign core.hooksPath alone and warns instead', async () => {
    const { exec, calls } = installHooksExec(ok(''), '.husky/_\n');
    expect(await runCommand('install-hooks', [], dependencies({ exec }))).toBe(
      0,
    );
    expect(calls.map((call) => call.args)).not.toContainEqual(HOOKS_WRITE);
    const warned = errors.join('');
    expect(warned).toContain('.husky/_');
    expect(warned).toContain('.githooks/pre-commit');
  });

  it('still repoints when core.hooksPath already points at .githooks', async () => {
    const { exec, calls } = installHooksExec(ok(''), '.githooks\n');
    expect(await runCommand('install-hooks', [], dependencies({ exec }))).toBe(
      0,
    );
    expect(calls.map((call) => call.args)).toContainEqual(HOOKS_WRITE);
    expect(errors.join('')).toBe('');
  });

  it('reports a non-zero git exit and returns 1', async () => {
    const { exec } = installHooksExec({
      stdout: '',
      stderr: 'error: could not lock config file\n',
      code: 1,
    });
    expect(await runCommand('install-hooks', [], dependencies({ exec }))).toBe(
      1,
    );
    expect(errors.join('')).toContain('core.hooksPath');
    expect(errors.join('')).toContain('could not lock config file');
  });
});

/**
stdin payload for the pretooluse gate.
*/
function preToolUseStdin(toolName: unknown, command: unknown): string {
  return JSON.stringify({ toolName, toolArgs: { command }, cwd: root });
}

/** An exec whose branch diff always carries a suppression, so the gate DENIES
whenever it actually runs — making "did the gate fire?" observable. */
function dirtyExec(): Exec {
  return gitExec({
    'merge-base': 'BASESHA\n',
    'diff BASESHA': [
      '+++ b/src/a.ts',
      '@@ -1,0 +1,1 @@',
      '+// eslint-disable-next-line',
    ].join('\n'),
  });
}

async function runPreToolUse(stdin: string): Promise<string> {
  // A repository root, so a write a `cd` or `git -C` moves into a
  // subdirectory still resolves here (#123).
  mkdirSync(path.join(root, '.git'), { recursive: true });
  // These trigger-condition tests are about the shell-tool + git-write
  // self-filter, not about enforcement, so make that assumption explicit:
  // without it the default 'warn' would route the deny to stderr instead.
  writeFileSync(
    path.join(root, 'guardrails.config.json'),
    JSON.stringify({ enforcement: 'block' }),
  );
  await runCommand(
    'gate',
    ['--mode=pretooluse', '--dialect=copilot'],
    dependencies({
      exec: dirtyExec(),
      readStdin: () => Promise.resolve(stdin),
    }),
  );
  return out.join('');
}

/**
The git argv lines a pretooluse gate run over `command` spawned.
*/
async function preToolUseGitLines(command: string): Promise<string[]> {
  mkdirSync(path.join(root, '.git'), { recursive: true });
  writeFileSync(
    path.join(root, 'guardrails.config.json'),
    JSON.stringify({ enforcement: 'block' }),
  );
  const lines: string[] = [];
  const inner = dirtyExec();
  const exec: Exec = (spawned, args, options) => {
    lines.push([spawned, ...args].join(' '));
    return inner(spawned, args, options);
  };
  await runCommand(
    'gate',
    ['--mode=pretooluse', '--dialect=copilot'],
    dependencies({
      exec,
      readStdin: () => Promise.resolve(preToolUseStdin('bash', command)),
    }),
  );
  return lines;
}

const STAGED_FILES = 'git diff --cached --name-only --diff-filter=ACMR';

describe('pretooluse commit gate scope', () => {
  it('keeps branch scope for a push it gates itself', async () => {
    // A push the pre-push hook will not see (--no-verify) is checked here, and
    // a push is judged over the whole branch.
    expect(await preToolUseGitLines('git push --no-verify')).not.toContain(
      STAGED_FILES,
    );
  });

  it('keeps branch scope when a push rides along with the commit', async () => {
    expect(
      await preToolUseGitLines('git commit -m x && git push --no-verify'),
    ).not.toContain(STAGED_FILES);
  });

  it('judges a push in a bypassing heredoc over the whole branch', async () => {
    const lines = await preToolUseGitLines(
      "bash <<'EOF'\ngit push --no-verify\nEOF",
    );
    // It ran, and over the branch: the untracked-file listing is branch
    // scope's alone.
    expect(lines).toContain('git ls-files --others --exclude-standard');
    expect(lines).not.toContain(STAGED_FILES);
  });

  it('judges a push put together from adjacent quoted pieces over the branch', async () => {
    const lines = await preToolUseGitLines(`bash -c 'true'';'" git push"`);
    expect(lines).toContain('git ls-files --others --exclude-standard');
    expect(lines).not.toContain(STAGED_FILES);
  });

  it('judges a bypassing push it cannot place over the whole branch', async () => {
    const lines = await preToolUseGitLines('env git push --no-verify');
    expect(lines).toContain('git ls-files --others --exclude-standard');
    expect(lines).not.toContain(STAGED_FILES);
  });

  it('judges a bypassing commit it cannot place over the staged files', async () => {
    expect(
      await preToolUseGitLines('command git commit --no-verify -m x'),
    ).toContain(STAGED_FILES);
  });

  it('does not take a word that only contains push for a push', async () => {
    expect(
      await preToolUseGitLines('command git commit --no-verify -m pushed'),
    ).toContain(STAGED_FILES);
  });

  it('judges a commit whose message names a push over the branch, as it did', async () => {
    // The wider reading is the price of failing closed: git is not a program
    // that only reads its strings, so this command keeps them, and the push
    // named after a `;` in the message reads as a push.
    expect(
      await preToolUseGitLines('git commit -m "wip; git push later"'),
    ).not.toContain(STAGED_FILES);
  });

  it('checks only the staged files, like the git pre-commit hook', async () => {
    // The commit rung is staged-scoped by design (see `gateCommitCommand`):
    // under branch scope stryker re-mutates everything the branch has touched
    // -- untracked files included -- on every commit. The PreToolUse gate fell
    // back to branch scope, so every agent commit on a long branch outgrew
    // `hookDeadlineSeconds` (found 2026-11-01, dogfooding the mutation lock).
    const lines = await preToolUseGitLines('git commit -m x');
    expect(lines).toContain(STAGED_FILES);
    expect(lines).not.toContain('git ls-files --others --exclude-standard');
  });
});

describe('pretooluse gate trigger conditions', () => {
  it('fires only for an exact shell tool name, case-insensitively', async () => {
    // Kills the SHELL_TOOLS anchor mutants: unanchored, any tool whose name
    // merely CONTAINS "bash" would be gated.
    expect(
      await runPreToolUse(preToolUseStdin('BASH', 'git commit -m x')),
    ).toContain('deny');
    out.length = 0;
    expect(
      await runPreToolUse(preToolUseStdin('run-bash-task', 'git commit -m x')),
    ).toBe('');
  });

  it('matches git commit/push on word boundaries and any spacing', async () => {
    // Kills the GIT_WRITE mutants: `\s+` -> `\s` misses double spaces, and a
    // dropped `\b` would match `legit commit` or `git commits-are-fun`.
    expect(await runPreToolUse(preToolUseStdin('bash', 'git push'))).toContain(
      'deny',
    );
    out.length = 0;
    expect(
      await runPreToolUse(preToolUseStdin('bash', 'git  commit -m x')),
    ).toContain('deny');
    out.length = 0;
    expect(
      await runPreToolUse(preToolUseStdin('bash', 'legit commit -m x')),
    ).toBe('');
    out.length = 0;
    expect(
      await runPreToolUse(preToolUseStdin('bash', 'git commits-are-fun')),
    ).toBe('');
  });

  it('does not fire on a git write merely MENTIONED inside an argument', async () => {
    // The matcher governs Claude's Bash tool now, not only Copilot's much
    // lower-frequency shell calls, so the cost of a spurious match is paid
    // interactively on ordinary commands. Measured on this repo before the
    // command-position anchor: `echo remember to git commit later` ran the full
    // branch-scoped commit gate — stryker included — for 1m43s. Prose that
    // happens to name a git write is not a git write.
    expect(
      await runPreToolUse(
        preToolUseStdin('bash', 'echo remember to git commit later'),
      ),
    ).toBe('');
    out.length = 0;
    expect(
      await runPreToolUse(
        preToolUseStdin('bash', 'gh pr create --body "then git push it"'),
      ),
    ).toBe('');
    out.length = 0;
    expect(
      await runPreToolUse(
        preToolUseStdin('bash', 'git log --grep "git commit"'),
      ),
    ).toBe('');
    out.length = 0;
    // Reading commands stay cheap even once global options are allowed between
    // `git` and the subcommand: the option run must not swallow the subcommand.
    expect(
      await runPreToolUse(preToolUseStdin('bash', 'git -c color.ui=false log')),
    ).toBe('');
    out.length = 0;
    expect(
      await runPreToolUse(preToolUseStdin('bash', 'git status --porcelain')),
    ).toBe('');
  });

  it('does not read a QUOTED heredoc body as commands', async () => {
    // A quoted heredoc (`<<'EOF'`, `<<"EOF"`, `<<\EOF`) is literal text: the
    // shell runs nothing inside it. Its backticks used to count as command
    // separators, so a script or a commit message that merely quoted
    // `git commit` in backticks ran the commit gate -- three times while this
    // very fix was being built.
    for (const command of [
      "cat > notes.md <<'EOF'\nRun `git commit` when ready.\nEOF",
      "python3 - <<'EOF'\nprint('x')  # then `git push`\nEOF",
      'cat <<"EOF"\n`git commit -m x`\nEOF',
      'cat <<\\EOF\n$(git push)\nEOF',
      "cat <<-'EOF'\n\t`git commit`\n\tEOF",
      "a <<'ONE' && b <<'TWO'\n`git commit`\nONE\n`git push`\nTWO",
      // Every leading tab of a `<<-` terminator is stripped, not just one.
      "cat <<-'EOF'\n\t`git commit`\n\t\tEOF",
      // An unquoted heredoc closes at its own full delimiter, so the quoted
      // one queued after it is still stripped.
      "cat <<EOF && cat <<'TWO'\nplain\nEOF\n`git commit`\nTWO",
    ]) {
      out.length = 0;
      expect(
        await runPreToolUse(preToolUseStdin('bash', command)),
        `should not gate: ${JSON.stringify(command)}`,
      ).toBe('');
    }
  });

  it('does not read a git write inside a QUOTED STRING as a command', async () => {
    // Found dogfooding: a process listing piped into a grep whose pattern
    // ended `|git commit"` ran the whole commit gate, stryker included, and
    // was denied with 32 violations for a commit nobody asked for. The
    // alternation puts `git commit` right after a `|`, which is where a
    // pipeline stage starts -- outside a string.
    for (const command of [
      'ps aux | grep -E "eslint|tsc|vitest|stryker|git commit" | grep -v grep',
      "ps aux | grep -E 'eslint|tsc|git push'",
      'echo "first; git commit -m x" && ls',
      'echo "one\ngit push" ; ls',
      // The other kind of quote, and an escaped one, are text inside a string.
      `echo 'say "hi"; git commit' ; ls`,
      String.raw`echo "a \" | git commit" ; ls`,
      // A redirection of one descriptor onto another separates nothing.
      'ps aux 2>&1 | grep -E "eslint|git commit"',
    ]) {
      out.length = 0;
      expect(
        await runPreToolUse(preToolUseStdin('bash', command)),
        `should not gate: ${JSON.stringify(command)}`,
      ).toBe('');
    }
  });

  /**
  The first reading of quoted strings emptied every string it could not
  show to be a script. Each shape here was gated before that change and
  passed after it: a PLAIN commit, which still met the git hook, and lost
  this rung. A string is now emptied only where every program on the line
  can do nothing with it but read it.
  */
  it('keeps the PreToolUse rung for a commit inside a string that is run', async () => {
    for (const command of [
      // 1. A script piped or here-stringed to a shell.
      `echo 'true; git commit -m x' | sh`,
      `bash <<< 'true; git commit -m x'`,
      // 2. `-c` that is not last in its flag group, or has an option after.
      `bash -ce 'true; git commit -m x'`,
      `bash -c -e 'true; git commit -m x'`,
      `bash -c -- 'true; git commit -m x'`,
      `zsh -cf 'true; git commit -m x'`,
      // 3. A script in adjacent quoted pieces.
      `bash -c 'cd packages'"; git commit -m x"`,
      `bash -c 'cd packages'' && git push'`,
      // 4. A script held in a variable.
      `S='true; git commit -m x'; eval "$S"`,
      `S='true; git commit -m x'; bash -c "$S"`,
      `S='true; git commit -m x'; eval $S`,
      // 5. Other programs that run their string.
      `git rebase -x 'true; git commit --amend'`,
      `git submodule foreach 'true; git commit -m y'`,
      `git -c alias.x='!f(){ true; git commit -m y; }; f' x`,
      `node -e 'x(); git commit'`,
      `perl -e 'system("true; git commit -m x")'`,
      `awk 'BEGIN{system("true; git commit -m x")}'`,
      // 7. A heredoc whose delimiter is not a word.
      "cat <<.\nit's\n.\ngit commit -m x # it's ok",
      "cat <<''\nit's\n\ngit commit -m x # it's ok",
      // And a string the shell expands something in.
      'echo "$HOME; git commit"',
    ]) {
      out.length = 0;
      expect(
        await runPreToolUse(preToolUseStdin('bash', command)),
        `should gate: ${JSON.stringify(command)}`,
      ).toContain('deny');
    }
  });

  it('reads a script put together from adjacent quoted pieces', async () => {
    // The shell joins adjacent pieces into one word before anything runs,
    // so the separator in one piece and the `git` in the next are side by
    // side to it, and had quote marks between them to the pattern. An old
    // miss, older than the reading of strings.
    for (const command of [
      `bash -c 'true'';'" git commit -m x"`,
      `bash -c "true;"' git push'`,
      `sh -c 'cd packages''&&'"git commit -m x"`,
      `bash -c 'true;'git' commit -m x'`,
    ]) {
      out.length = 0;
      expect(
        await runPreToolUse(preToolUseStdin('bash', command)),
        `should gate: ${command}`,
      ).toContain('deny');
    }
  });

  it('reads a command both as written and with its quote marks gone', async () => {
    // Either reading is enough. The first of these is a git write only as
    // written, the second only with the marks gone; a search that names a
    // separator and a commit as two patterns is the price of the second.
    for (const command of [
      "make; git commit'x' -m y",
      `rg -e ';' "git commit" src`,
    ]) {
      out.length = 0;
      expect(
        await runPreToolUse(preToolUseStdin('bash', command)),
        `is gated: ${command}`,
      ).toContain('deny');
    }
  });

  it('does not join the strings of a program that only reads them', async () => {
    out.length = 0;
    expect(
      await runPreToolUse(
        preToolUseStdin('bash', `echo "a" ";" "git commit -m x"`),
      ),
    ).toBe('');
  });

  it('reads only the bash tool with bash quoting: another shell keeps its strings', async () => {
    // PowerShell escapes with a backtick and reads `\` as a character, so a
    // string bash would close here is still open there, and the other way
    // round. Read with bash rules, each of these is one harmless string;
    // in PowerShell each runs a commit. There is no pwsh to run them on, so
    // the rule is the conservative one: only a tool called `bash` has its
    // strings set aside, and any other shell is read as it always was.
    for (const command of [
      String.raw`echo "a\"; git commit -m x; echo \"b"`,
      "echo `'; git commit -m x; echo `'",
      // The finding the reading exists for stays gated on any other shell.
      'ps aux | grep -E "eslint|tsc|git commit"',
    ]) {
      for (const tool of ['powershell', 'PowerShell', 'shell']) {
        out.length = 0;
        expect(
          await runPreToolUse(preToolUseStdin(tool, command)),
          `should gate on ${tool}: ${JSON.stringify(command)}`,
        ).toContain('deny');
      }
    }
  });

  it('sets a data string aside for the bash tool, however its name is cased', async () => {
    for (const tool of ['bash', 'Bash', 'BASH']) {
      out.length = 0;
      expect(
        await runPreToolUse(
          preToolUseStdin(tool, 'ps aux | grep -E "eslint|tsc|git commit"'),
        ),
        tool,
      ).toBe('');
    }
  });

  it('still fires on a real git write beside, inside or after a quoted string', async () => {
    // The direction this must never be wrong in. Each of these RUNS a git
    // write; a reading of quotes that emptied any of them would let a commit
    // past this gate unchecked.
    for (const command of [
      // After a string, and with strings of its own.
      'echo "a|b" && git commit -m "x; y"',
      `grep -E 'a|b' log ; git push`,
      // A command substitution inside double quotes runs.
      'echo "$(git commit -m x)"',
      'echo "`git commit -m x`"',
      // An escaped quote opens no string, so nothing between two is hidden.
      String.raw`echo \" ; git commit -m x ; echo \"`,
      String.raw`echo 'it'\''s' ; git commit -m x`,
      String.raw`echo $'a\'' ; git commit -m x ; echo 'b'\'`,
      // A string that never closes hides nothing.
      'echo "abc ; git commit -m x',
      // An apostrophe in a comment, or in a heredoc body, opens no string.
      "# don't forget\ngit commit -m 'x' ; echo 'y'",
      "cat <<EOF\nit's\nEOF\ngit commit -m x\ncat <<EOF\nit's\nEOF",
      // A string a shell is handed to run.
      'bash -c "cd packages && git commit -m x"',
      "sh -lc 'true; git push --force'",
      'eval "true; git commit -m x"',
      // A hook bypass is read the old way wherever it is written: a string
      // typed into another shell still commits past the git-hook floor.
      'tmux send-keys "true; git commit --no-verify -m x" Enter',
      `watch 'true; git -c core.hooksPath=/dev/null commit -m x'`,
    ]) {
      out.length = 0;
      expect(
        await runPreToolUse(preToolUseStdin('bash', command)),
        `should gate: ${command}`,
      ).toContain('deny');
    }
  });

  /**
  The owner's ruling on the hardening lane's sixth question (2026-11-27).
  `-n` is `git commit`'s short form of `--no-verify`, and the bypass check
  did not know it: a string emptied because it "named no bypass" could
  carry one. Checked against git itself: `-n`, `-nm`, `-an` and `-anm` all
  skip the pre-commit hook, and `-mn` does not -- that is `-m` with the
  message "n".
  */
  it('reads `git commit -n` as a hook bypass wherever it is written', async () => {
    for (const command of [
      'tmux send-keys "true; git commit -n -m x" Enter',
      'tmux send-keys "true; git commit -nm x" Enter',
      'tmux send-keys "true; git commit -an" Enter',
      'tmux send-keys "true; git commit -anm x" Enter',
      // Flags before it, and git's own options before the subcommand.
      `watch 'true; git commit --amend --no-edit -n'`,
      'tmux send-keys "true; git  -c a=b  commit  -m x  -n" Enter',
      // The last thing in the command.
      `watch 'true; git commit -n`,
      // And unquoted, where it was gated already and still is.
      'git commit -n -m x',
      'git commit -anm x',
    ]) {
      out.length = 0;
      expect(
        await runPreToolUse(preToolUseStdin('bash', command)),
        `should gate: ${command}`,
      ).toContain('deny');
    }
  });

  it('reads past a global option that takes its value as the next word', async () => {
    // `-c` and `-C` were the only ones allowed a separate value, so the word
    // after any other was taken for the subcommand and the write behind it
    // was not seen, even in command position.
    for (const command of [
      'git --namespace x commit -m y',
      'git --work-tree . commit -m y',
      'git --git-dir .git push',
      'git --config-env a.b=C commit -m y',
      'git --namespace x --work-tree . -c a=b commit -m y',
      'git --attr-source HEAD commit -m y',
      'git --super-prefix x push',
      'git --namespace x commit -n -m y',
    ]) {
      out.length = 0;
      expect(
        await runPreToolUse(preToolUseStdin('bash', command)),
        `should gate: ${command}`,
      ).toContain('deny');
    }
  });

  it('does not take a read behind such an option for a write', async () => {
    for (const command of [
      'git --namespace x log',
      'git --work-tree . status',
      'git --git-dir .git rev-parse HEAD',
    ]) {
      out.length = 0;
      expect(
        await runPreToolUse(preToolUseStdin('bash', command)),
        `should not gate: ${command}`,
      ).toBe('');
    }
  });

  it('refuses a command that spells a bypass through quotes or backslashes', async () => {
    for (const command of [
      'git commit --n"o-verify" -m x',
      "git commit -'n' -m x",
      'git -c core.hooks"Path"=/dev/null push',
      "g''it commit --no-verify -m x",
    ]) {
      out.length = 0;
      const output = await runPreToolUse(preToolUseStdin('bash', command));
      expect(output, command).toContain(
        'spells a way past the git hooks through quotes or backslashes',
      );
      // Refused before anything is checked: this is not the gate's verdict.
      expect(output, command).not.toContain('added suppression(s)');
    }
  });

  it('refuses it for every shell tool, and for no other tool', async () => {
    const command = 'git commit --n"o-verify" -m x';
    for (const tool of ['Bash', 'shell', 'powershell']) {
      out.length = 0;
      expect(
        await runPreToolUse(preToolUseStdin(tool, command)),
        tool,
      ).toContain('spells a way past the git hooks');
    }
    out.length = 0;
    expect(await runPreToolUse(preToolUseStdin('Edit', command))).toBe('');
    out.length = 0;
    expect(await runPreToolUse(preToolUseStdin(undefined, command))).toBe('');
  });

  it('gates, and does not refuse, a bypass that is written plainly', async () => {
    out.length = 0;
    const output = await runPreToolUse(
      preToolUseStdin('bash', 'git commit "--no-verify" -m "it\'s x"'),
    );
    expect(output).toContain('added suppression(s)');
    expect(output).not.toContain('spells a way past');
  });

  it('gates -n on a subcommand that may be an alias for commit', async () => {
    // git expands an alias before it reads the flag: in a repository whose
    // config says `ci` is `commit`, this is a commit with no hook. The
    // command does not say so, and the gate cannot ask.
    for (const command of [
      'git ci -n -m x',
      'git -c alias.ci=commit ci -n -m x',
      "git -c alias.ci='commit -n' ci -m x",
      'npm test && git ci -anm x',
    ]) {
      out.length = 0;
      expect(
        await runPreToolUse(preToolUseStdin('bash', command)),
        `should gate: ${command}`,
      ).toContain('deny');
    }
  });

  it('leaves an alias used without a bypass to the git hooks, as before', async () => {
    out.length = 0;
    expect(await runPreToolUse(preToolUseStdin('bash', 'git ci -m x'))).toBe(
      '',
    );
  });

  it('does not take another -n, or another flag, for that bypass', async () => {
    // Each of these only MENTIONS a git write inside a string, so each is
    // text unless something in it names a bypass. None does: `-n` is a dry
    // run for push, clean and add, and a count for log and head.
    for (const command of [
      'echo "x; git push -n"',
      'echo "x; git clean -n"',
      'echo "x; git add -n ."',
      // `-n` belongs to the command before the commit, or after it.
      'echo "x; git log -n 3 && git commit -m y"',
      'echo "x; git commit -m y; head -n 3"',
      'echo "x; git commit -m y | head -n 3"',
      'echo "x; git commit -m y\nhead -n 3"',
      // Not `-n`: a message that is "n", a long option, a word with an n.
      'echo "x; git commit -mn"',
      'echo "x; git commit -m n"',
      'echo "x; git commit --no-edit"',
      'echo "x; git commit -m no-nonsense"',
      'echo "x; git commit -F notes"',
      // A flag that takes its value attached, then letters that include n.
      'echo "x; git commit -Cnewer"',
      // A dash that does not start a word.
      'echo "x; git commit x-n"',
    ]) {
      out.length = 0;
      expect(
        await runPreToolUse(preToolUseStdin('bash', command)),
        `should not gate: ${JSON.stringify(command)}`,
      ).toBe('');
    }
  });

  /**
  Owner-approved (2026-11-27): the spellings GIT accepts, not the one the
  manual prints. Checked against git 2.43 in a throwaway repository whose
  hooks always fail: `--no-veri` and `--no-verif` skip the pre-commit and
  the pre-push hook alike (a long option may be cut to any unambiguous
  prefix), and `core.hooksPath` is honoured in any letter case, through
  `-c`, `--config-env` and the `GIT_CONFIG_*` variables. The check knew
  `--no-verify` and `hooksPath`, spelled exactly so.
  */
  it('reads every prefix of --no-verify, and hooksPath in any case, as a bypass', async () => {
    for (const command of [
      'tmux send-keys "true; git commit --no-verif -m x" Enter',
      'tmux send-keys "true; git commit --no-veri -m x" Enter',
      'tmux send-keys "true; git push --no-verif" Enter',
      // Shorter than git accepts today, and a prefix of nothing else.
      'tmux send-keys "true; git commit --no-ver -m x" Enter',
      'tmux send-keys "true; git commit --no-ve -m x" Enter',
      'tmux send-keys "true; git commit --no-v" Enter',
      // The config key, in the cases git folds together.
      `watch 'true; git -c core.hookspath=/dev/null commit -m x'`,
      `watch 'true; git -c CORE.HOOKSPATH=/dev/null push'`,
      // And by another route a config value reaches git.
      `watch 'true; git --config-env=core.hookspath=NOWHERE commit -m x'`,
    ]) {
      out.length = 0;
      expect(
        await runPreToolUse(preToolUseStdin('bash', command)),
        `should gate: ${command}`,
      ).toContain('deny');
    }
  });

  it('gates a script piped or here-stringed to a shell, however its bypass is spelled', async () => {
    // A string handed to a shell on its stdin has no `-c` before it, so it
    // is text to the reader of quotes -- unless the command names a bypass,
    // in which case its strings are kept and the git write in them is read.
    // These two named one in a spelling the check did not know, so each was
    // emptied, and ran: a commit with no hook and no gate.
    for (const command of [
      `echo 'true; git commit --no-verif -m x' | sh`,
      `bash <<< 'true; git -c core.hookspath=/dev/null commit -m x'`,
      // The documented spellings, which were caught before and still are.
      `echo 'true; git commit --no-verify -m x' | sh`,
      `bash <<< 'true; git -c core.hooksPath=/dev/null commit -m x'`,
      `printf '%s\n' 'true; git push --no-veri' | bash`,
    ]) {
      out.length = 0;
      expect(
        await runPreToolUse(preToolUseStdin('bash', command)),
        `should gate: ${command}`,
      ).toContain('deny');
    }
  });

  it('reads a quoted heredoc body that names a bypass, instead of dropping it', async () => {
    // A quoted heredoc is text when it is written to a file and a SCRIPT
    // when it is fed to a shell, and nothing in its opener says which. Its
    // body used to be dropped before the bypass check ran, so this ran a
    // commit with no hook and no gate:
    //   bash <<'EOF'
    //   git commit --no-verify -m x
    //   EOF
    for (const command of [
      "bash <<'EOF'\ngit commit --no-verify -m x\nEOF",
      'sh <<"EOF"\ngit push --no-verif\nEOF',
      'bash <<\\EOF\n  git -c core.hookspath=/dev/null commit -m x\nEOF',
      "bash <<-'EOF'\n\tgit commit -n -m x\n\tEOF",
      "bash -s <<'EOF'\nset -e\nnpm test && git commit --no-veri -m x\nEOF",
    ]) {
      out.length = 0;
      expect(
        await runPreToolUse(preToolUseStdin('bash', command)),
        `should gate: ${JSON.stringify(command)}`,
      ).toContain('deny');
    }
  });

  it('gates a note that quotes a bypassing commit, which it cannot tell from a script', async () => {
    // The price of the rule above, pinned: these run nothing, and are gated
    // because a quoted heredoc that names a bypass is read whole.
    for (const command of [
      "cat > notes.md <<'EOF'\nNever run:\ngit commit --no-verify\nEOF",
      "cat > notes.md <<'EOF'\nNever run `git push --no-verify`.\nEOF",
    ]) {
      out.length = 0;
      expect(
        await runPreToolUse(preToolUseStdin('bash', command)),
        `is gated: ${JSON.stringify(command)}`,
      ).toContain('deny');
    }
  });

  /**
  Owner-approved (2026-11-27). The gate fires on a git write in COMMAND
  POSITION, and a write that is not there was an accepted miss "because the
  git hooks still run". With a bypass on it they do not, so each of these
  landed with no check at either rung. A command that names a bypass and
  runs git at all is now gated wherever git stands.
  */
  it('gates a bypassing write wherever git stands in the command', async () => {
    for (const command of [
      // After a reserved word.
      'if git commit --no-verify -m x; then echo ok; fi',
      '! git push --no-verify',
      'for i in 1; do git commit --no-verify -m x; done',
      'while true; do git push --no-veri; done',
      'time git commit --no-verify -m x',
      // After a wrapper, a path or a backslash.
      'command git commit --no-verify -m x',
      'env git push --no-verify',
      'xargs git commit --no-verify -m x',
      String.raw`\git commit --no-verify -m x`,
      '/usr/bin/git push --no-verify',
      // Across a line continuation.
      'git \\\n commit --no-verify -m x',
      // The other spellings, in the same places.
      'env git commit -n -m x',
      'git \\\n commit -n -m x',
      'if git -c core.hookspath=/dev/null commit -m x; then echo ok; fi',
      'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hookspath GIT_CONFIG_VALUE_0=/dev/null git push',
      // Inside a string, with nothing before git to separate it.
      'tmux send-keys "git commit --no-verify -m x" Enter',
      `sh -c 'git commit -n -m x'`,
      // The word alone is enough: what runs it is not this gate's to parse.
      'G=git; $G commit --no-verify -m x',
    ]) {
      out.length = 0;
      expect(
        await runPreToolUse(preToolUseStdin('bash', command)),
        `should gate: ${JSON.stringify(command)}`,
      ).toContain('deny');
    }
  });

  it('still leaves the same shapes to the git hooks when they name no bypass', async () => {
    // The accepted miss stays a miss: these meet the pre-commit and pre-push
    // hooks, which is the floor the command-position test relies on.
    for (const command of [
      'if git commit -m x; then echo ok; fi',
      'command git commit -m x',
      'env git push',
      '/usr/bin/git push origin HEAD',
      'git \\\n commit -m x',
    ]) {
      out.length = 0;
      expect(
        await runPreToolUse(preToolUseStdin('bash', command)),
        `should not gate: ${JSON.stringify(command)}`,
      ).toBe('');
    }
  });

  it('gates a harmless command that names a bypass and git: the price of that rule', async () => {
    // None of these writes anything. Each names a bypass and has the word
    // `git` in it, and the rule does not model the shell to tell them from
    // the commands above. Pinned so the cost is a decision, not a surprise.
    for (const command of [
      'git grep hooksPath',
      'git config --get core.hooksPath && git push --no-verify',
      'git log --grep=--no-verify',
      'gh pr create --body "never run git commit --no-verify"',
      'echo "git commit -n"',
      'grep -n hookspath .git/config',
      "cat > notes.md <<'EOF'\nNever pass --no-verify to git.\nEOF",
    ]) {
      out.length = 0;
      expect(
        await runPreToolUse(preToolUseStdin('bash', command)),
        `is gated: ${JSON.stringify(command)}`,
      ).toContain('deny');
    }
  });

  it('allows literal Git queries and bypass mentions outside Git', async () => {
    for (const command of [
      'git config --get core.hooksPath',
      'echo "--no-verify is forbidden here"',
      'grep -rn hooksPath guardrails-core/src',
      'npm run release -- --no-verify',
      // `git` as part of another word is not git.
      'legit --no-verify',
      'grep -rn hookspath .github/workflows',
      'cat .gitignore --no-verify',
    ]) {
      out.length = 0;
      expect(
        await runPreToolUse(preToolUseStdin('bash', command)),
        `should not gate: ${JSON.stringify(command)}`,
      ).toBe('');
    }
  });

  it('refuses a bypassing write it cannot place when the command also changes directory', async () => {
    // Gating is only worth something over the repository the write lands
    // in. Where git stands out of the reader's sight AND the command moves,
    // that repository is not knowable, and checking this one would be a pass
    // for a push somewhere else.
    for (const command of [
      'env git -C ../other push --no-verify',
      `sh -c 'cd ../other && git push --no-verify'`,
      "bash <<'EOF'\ncd ../other\ngit commit --no-verify -m x\nEOF",
      'GIT_DIR=../other/.git command git commit --no-verify -m x',
      'command git --git-dir=../other/.git commit -n',
      'command git --work-tree=../other commit -n',
      'GIT_WORK_TREE=../other xargs git commit --no-verify',
      'pushd ../other; env git push --no-verify',
      'env git push --no-verify; popd',
      // Unreadable to the placing reader as well: nothing in it is placed.
      'env git -C ../other push --no-verify "unclosed',
      // A second git, out of sight, beside one that is placed.
      'git commit -m x; env git -C ../other push --no-verify',
      // The price again: the word git in a message counts as one.
      'cd packages && git commit --no-verify -m "about git"',
    ]) {
      out.length = 0;
      const output = await runPreToolUse(preToolUseStdin('bash', command));
      expect(output, JSON.stringify(command)).toContain(
        'names a way past the git hooks, runs git where this gate cannot ' +
          'read it',
      );
      expect(output, JSON.stringify(command)).not.toContain(
        'added suppression(s)',
      );
    }
  });

  it('gates, in the repository it lands in, a bypassing write it can place', async () => {
    // Placed means the reader that resolves the directory read every git in
    // the command, reserved words included; the gate then runs as it always
    // did, here over a subdirectory of this repository.
    for (const command of [
      'cd packages && git commit --no-verify -m x',
      'git -C packages commit --no-verify -m x',
      'cd packages && if git commit --no-verify -m x; then echo ok; fi',
      String.raw`cd packages && \git commit -n -m x`,
      'cd packages && FOO=1 git commit -n -m x',
      // A command that is only an assignment runs nothing, git included.
      'cd packages && FOO=1 && git commit -n -m x',
    ]) {
      out.length = 0;
      expect(
        await runPreToolUse(preToolUseStdin('bash', command)),
        JSON.stringify(command),
      ).toContain('added suppression(s)');
    }
  });

  it('gates a bypassing write it cannot place when nothing moves it', async () => {
    for (const command of [
      'env git push --no-verify',
      `sh -c 'git commit -n -m x'`,
      // Words that only resemble the ones that move a command.
      'env git push --no-verify abcd',
      'env git push --no-verify x-C',
    ]) {
      out.length = 0;
      expect(
        await runPreToolUse(preToolUseStdin('bash', command)),
        JSON.stringify(command),
      ).toContain('added suppression(s)');
    }
  });

  it('does not take a longer or a different long option for --no-verify', async () => {
    for (const command of [
      'echo "x; git commit --no-verbose"',
      'echo "x; git commit --no-verifying"',
      'echo "x; git commit --no-vx"',
      'echo "x; git commit --no-edit"',
    ]) {
      out.length = 0;
      expect(
        await runPreToolUse(preToolUseStdin('bash', command)),
        `should not gate: ${JSON.stringify(command)}`,
      ).toBe('');
    }
  });

  it('finds no bypass in a long run of commits in time that grows with it', async () => {
    // The scan from each `git commit` runs to the end of its command, so a
    // command that never ends one is the costly shape.
    const command = `echo "${'git commit -m x '.repeat(3000)}"`;
    const started = process.hrtime.bigint();
    await runPreToolUse(preToolUseStdin('bash', command));
    expect(Number(process.hrtime.bigint() - started) / 1e6).toBeLessThan(2000);
  });

  it('reads a quoted heredoc as a script when it is fed to a shell', async () => {
    // Quoting a heredoc's delimiter stops the OUTER shell expanding its
    // body; it says nothing about who reads it. Fed to a shell it is a
    // script, and its body used to be dropped like a note's, so a plain
    // commit on one of its lines skipped this rung.
    for (const command of [
      "bash <<'EOF'\ngit commit -m x\nEOF",
      'sh <<"EOF"\n  git push\nEOF',
      "/bin/bash -s <<'EOF'\nset -e\ngit commit -m x\nEOF",
      'sudo zsh <<\\EOF\ngit commit -m x\nEOF',
      "cat setup | bash<<'EOF'\ngit commit -m x\nEOF",
      "dash <<'EOF'\ngit commit -m x\nEOF",
      "ksh <<'EOF'\ngit commit -m x\nEOF",
      "fish <<'EOF'\ngit commit -m x\nEOF",
      "env FOO=1 /usr/bin/env bash <<-'EOF'\n\tgit commit -m x\n\tEOF",
    ]) {
      out.length = 0;
      expect(
        await runPreToolUse(preToolUseStdin('bash', command)),
        `should gate: ${JSON.stringify(command)}`,
      ).toContain('deny');
    }
  });

  it('still drops a quoted heredoc that is written to a file or read as data', async () => {
    for (const command of [
      // A file whose name ends in a shell's name is not a shell.
      "cat > install.sh <<'EOF'\ngit commit -m x\nEOF",
      "cat > notes-on-bash.md <<'EOF'\ngit commit -m x\nEOF",
      "tee crash.log <<'EOF'\ngit commit -m x\nEOF",
      // Nor is a program whose name only begins like one.
      "shasum <<'EOF'\ngit commit -m x\nEOF",
      // Another interpreter's source is not shell: a line of it that looks
      // like a command is not one.
      "python3 - <<'EOF'\nprint('x')  # then `git push`\nEOF",
      "node <<'EOF'\n// `git commit -m x`\nEOF",
    ]) {
      out.length = 0;
      expect(
        await runPreToolUse(preToolUseStdin('bash', command)),
        `should not gate: ${JSON.stringify(command)}`,
      ).toBe('');
    }
  });

  it('cannot be made to backtrack catastrophically by a run of flags', async () => {
    // ReDoS regression. The first version of the global-option run was
    // `(?:-[cC][ \t]+[^ \t]+|-[^ \t]+)*`, whose two alternatives could tile the
    // SAME token sequence two ways -- `-c -c` as one flag-plus-value, or as two
    // flags -- giving Fibonacci(k) equivalent partitions that a failing match
    // has to exhaust. Measured before the fix: 0.5ms at 20 tokens, 2.9ms at 24,
    // 5.69s at 40, quadrupling every four. This runs on `input.command` from
    // the Bash PreToolUse hook, the agent's highest-frequency tool, so a long
    // enough command would have hung the session.
    //
    // The fix is to make a `-c` VALUE unable to start with `-`, which leaves
    // exactly one way to read any sequence. Asserted by time, because the
    // property is "no exponential path exists" and no example input can state
    // that on its own -- and because the pattern is assembled from String.raw
    // fragments, which is what put it out of `sonarjs`'s reach in the first
    // place.
    const adversarial = `git ${'-c '.repeat(64)}status`;
    const started = process.hrtime.bigint();
    await runPreToolUse(preToolUseStdin('bash', adversarial));
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    expect(elapsedMs).toBeLessThan(1000);
  });

  it('still fires wherever a git write is actually a command', async () => {
    // The anchor must not become a hole. Every position a shell would run a
    // command from still counts — this is the half that keeps `--no-verify`
    // from walking past the gate, which is the whole reason the Claude channel
    // has this hook.
    for (const command of [
      'git commit --no-verify -m x',
      'cd packages/web && git commit --no-verify -m x',
      'npm test; git push --no-verify',
      'npm test || git commit -m x',
      'npm run build\ngit push',
      '(git commit -m x)',
      // Command substitution is covered by the `(` in the separator class; the
      // case is listed so that stays true however the pattern is refactored.
      '$(git commit -m x)',
      // git's GLOBAL options sit between `git` and the subcommand. The one
      // that matters is `-c core.hooksPath=...`: unlike `git -C <path> commit`
      // (a long-accepted miss, because the repo's hooks still run), this one
      // DEFEATS the git-hook floor, and it is the exact bypass the scaffolded
      // AGENTS.md forbids by name. An instruction that names a bypass the hook
      // cannot see is worse than no instruction.
      'git -c core.hooksPath=/dev/null commit -m x',
      'git -c core.hooksPath=/dev/null push',
      'git -c a=b -c c=d commit -m x',
      'git --no-pager commit -m x',
      'git -C packages/web commit -m x',
      // Into a subdirectory of this repo: since #123 a `cd` elsewhere gates
      // THAT repository, which here has no config to block with.
      'cd packages && git -c core.hooksPath=/dev/null commit -m x',
      // A config VALUE that itself starts with `-`. The linearity fix stops the
      // value slot accepting a `-`-leading token, so this one is read as two
      // flags instead of flag-plus-value -- a different internal parse, same
      // verdict. Raised in review as the one place the fix could have traded
      // linear time for a false negative; it does not.
      'git -c http.extraHeader=-x commit -m y',
      'git -c a=-1 -c b=-2 push',
      // An UNQUOTED heredoc expands command substitutions, so its body runs.
      'cat <<EOF\n`git commit -m x`\nEOF',
      // A quoted heredoc ends at its delimiter; what follows is a command.
      "cat > notes.md <<'EOF'\nnotes\nEOF\ngit commit -m x",
      // A delimiter that never arrives leaves nothing stripped: being wrong
      // here must cost a spurious gate run, never a missed commit.
      "cat <<'EOF'\nnotes\ngit commit -m x",
      // Only `<<-` lets the terminator be tab-indented; a plain `<<'EOF'`
      // body is not closed by "\tEOF", so it stays unterminated.
      "cat <<'EOF'\n`git commit`\n\tEOF",
      // Tabs are stripped only from the line's START, never from its middle.
      "cat <<-'EOF'\n`git commit`\nE\tOF",
      // An unquoted heredoc's body runs, even beside a quoted one.
      "a <<ONE && b <<'TWO'\n`git commit`\nONE\n`git push`\nTWO",
    ]) {
      out.length = 0;
      expect(
        await runPreToolUse(preToolUseStdin('bash', command)),
        `should gate: ${command}`,
      ).toContain('deny');
    }
  });

  it('stays silent when toolName or command is absent', async () => {
    // Kills the `=== undefined` equality mutants and the `||` -> `&&` chain
    // mutants, which would let a non-matching invocation reach the gate.
    expect(await runPreToolUse(preToolUseStdin(undefined, 'git commit'))).toBe(
      '',
    );
    out.length = 0;
    expect(await runPreToolUse(preToolUseStdin('bash', undefined))).toBe('');
    out.length = 0;
    // A shell command that is not a git write must not reach the gate even
    // though the tree is dirty.
    expect(await runPreToolUse(preToolUseStdin('bash', 'ls -la'))).toBe('');
  });
});

describe('cli-core wiring', () => {
  it('prints ? for a violation with no line number', async () => {
    // Kills `violation.line ?? '?'` -> `&&`. ESLint can report a message with
    // no line (a whole-file parse failure), and the printer must not emit
    // `src/a.ts:undefined`.
    const lineless = JSON.stringify([
      {
        filePath: path.join(root, 'src/a.ts'),
        messages: [
          { ruleId: 'no-console', severity: 2, message: 'Unexpected console.' },
        ],
      },
    ]);
    const exec = eslintReportExec(lineless, 'src/a.ts');
    await runCommand('verify', [], dependencies({ exec }));
    expect(errors.join('')).toContain('src/a.ts:?');
  });

  it('resolves tool binaries against the repo-local node_modules', async () => {
    // Kills the binResolver block removal, which silently degrades every tool
    // lookup to a bare PATH name — the repo-local pin is how the gate avoids
    // running whatever version happens to be on PATH.
    mkdirSync(path.join(root, 'node_modules', '.bin'), { recursive: true });
    writeFileSync(path.join(root, 'node_modules', '.bin', 'eslint'), '');
    const seen: string[] = [];
    const exec: Exec = (command, args) => {
      seen.push(command);
      return Promise.resolve(
        ok(args.includes('--name-only') ? 'src/a.ts' : ''),
      );
    };
    await runCommand('verify', [], dependencies({ exec }));
    expect(seen.some((command) => command.includes('node_modules'))).toBe(true);
  });
});

const OUTSIDE_PATH = path.join(tmpdir(), 'outside-the-repo.ts');

/**
stdin payload for the scope-check hook, as the FIXER would send it.

The agent fields are part of the default because the lock only ever applies
to a fixer: on the claude dialect a payload without `agentId` is the main
thread, which is deliberately never confined. A test that wants the main
thread, or a sibling subagent, says so explicitly rather than relying on
their absence.
*/
function scopeStdin(toolName: unknown, filePath: unknown): string {
  // filePath rides in toolArgs.path (parseHookInput reads tool_input.file_path
  // / toolArgs.path), NOT at the top level.
  return JSON.stringify({
    toolName,
    toolArgs: { path: filePath },
    cwd: root,
    agentId: 'fixer',
    agentType: 'guardrail-fixer',
  });
}

async function runScopeCheck(stdin: string): Promise<string> {
  await runCommand(
    'scope-check',
    [],
    dependencies({ readStdin: () => Promise.resolve(stdin) }),
  );
  return out.join('');
}

/**
An exec whose eslint run reports the given JSON and whose changed-file list is
just src/foo.ts, so verify's outcome is decided by the eslint messages alone.
*/
function eslintReportExec(eslint: string, file = 'src/foo.ts'): Exec {
  return (command, args) => {
    const line = [command, ...args].join(' ');
    if (line.includes('--name-only')) return Promise.resolve(ok(file));
    if (line.includes('eslint')) return Promise.resolve(ok(eslint));
    if (line.includes('--showConfig'))
      return Promise.resolve(ok(JSON.stringify({ files: [file] })));
    return Promise.resolve(ok(''));
  };
}

/**
An exec that fails verify, so the stop gate produces a blocking decision.
*/
function failingVerifyExec(): Exec {
  const eslintJson = JSON.stringify([
    {
      filePath: path.join(root, 'src/foo.ts'),
      messages: [
        {
          ruleId: 'no-console',
          severity: 2,
          message: 'Unexpected console.',
          line: 2,
        },
      ],
    },
  ]);
  return (command, args) => {
    const line = [command, ...args].join(' ');
    if (line.includes('--name-only')) return Promise.resolve(ok('src/foo.ts'));
    if (line.includes('eslint')) return Promise.resolve(ok(eslintJson));
    if (command === 'stryker') {
      // The `verify` CLI command runs at the 'ci' profile, so stryker runs too
      // and reads its report from the REAL filesystem (CliDependencies has no readFile
      // seam). Write an empty-but-valid report at stryker's DEFAULT path — the
      // only path it can use, since the report location is not relocatable per
      // run — so this fixture stays about eslint's finding rather than a
      // fabricated mutation failure.
      const fullPath = path.join(root, 'reports', 'mutation', 'mutation.json');
      mkdirSync(path.dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, JSON.stringify({ files: {} }));
      return Promise.resolve(ok(''));
    }
    return Promise.resolve(ok(''));
  };
}

function codexEdit(agent: Record<string, string> = {}): string {
  return JSON.stringify({
    cwd: root,
    session_id: 'sid',
    tool_name: 'apply_patch',
    tool_input: {
      command: [
        '*** Begin Patch',
        '*** Update File: src/other.ts',
        '*** End Patch',
      ].join('\n'),
    },
    ...agent,
  });
}

/**
A Copilot `edit` of a file outside the manifest, with any agent fields.
*/
function copilotEdit(agent: Record<string, string> = {}): string {
  return JSON.stringify({
    cwd: root,
    sessionId: 'sid',
    toolName: 'edit',
    toolArgs: { path: path.join(root, 'src/other.ts') },
    ...agent,
  });
}

async function runCopilotScopeCheck(stdin: string): Promise<string> {
  out.length = 0;
  await runCommand(
    'scope-check',
    ['--dialect=copilot'],
    dependencies({ readStdin: () => Promise.resolve(stdin) }),
  );
  return out.join('');
}

async function runCodexScopeCheck(stdin: string): Promise<string> {
  out.length = 0;
  await runCommand(
    'scope-check',
    ['--dialect=codex'],
    dependencies({ readStdin: () => Promise.resolve(stdin) }),
  );
  return out.join('');
}

function claudeEdit(agent: Record<string, string>): string {
  return JSON.stringify({
    cwd: root,
    session_id: 'sid',
    tool_name: 'Edit',
    tool_input: { file_path: path.join(root, 'src/a.ts') },
    ...agent,
  });
}

/**
A Claude `Bash` call in session `sid`, from the caller `agent` names.
*/
function claudeBash(command: string, agent: Record<string, string>): string {
  return JSON.stringify({
    cwd: root,
    session_id: 'sid',
    tool_name: 'Bash',
    tool_input: { command },
    ...agent,
  });
}

/**
The fixer-check line for session `sid`'s Stop manifest.
*/
function stopCheckLine(): string {
  return fixerCheckLine('.guardrails/state/sid.last.json') ?? '';
}

describe('scope-check trigger conditions', () => {
  it('denies a multi-file Codex patch when any path is outside the manifest', async () => {
    writeActiveViolations('default', [violation('src/allowed.ts')]);
    const command = [
      '*** Begin Patch',
      '*** Update File: src/allowed.ts',
      '*** Add File: src/forbidden.ts',
      '*** End Patch',
    ].join('\n');
    const stdin = JSON.stringify({
      cwd: root,
      tool_name: 'apply_patch',
      tool_input: { command },
    });
    // No agent fields, and this session has never shown any: on Codex that
    // is indistinguishable from an older Codex's fixer, so the
    // session-scoped lock is what confines it.
    await runCommand(
      'scope-check',
      ['--dialect=codex'],
      dependencies({ readStdin: () => Promise.resolve(stdin) }),
    );
    expect(out.join('')).toContain('src/forbidden.ts');
  });

  it('denies shell and MCP tools while a fixer manifest is active', async () => {
    writeActiveViolations('default', [violation('src/a.ts')]);
    expect(await runScopeCheck(scopeStdin('Bash', undefined))).toContain(
      'deny',
    );
    out.length = 0;
    expect(
      await runScopeCheck(scopeStdin('mcp__server__write', undefined)),
    ).toContain('deny');
  });

  it('treats only an exact read-tool name as a read (my-read)', async () => {
    // Kills the READ_TOOLS anchor mutants. Both paths DENY here, so the
    // assertion is on WHICH denial: an unanchored pattern classifies `my-read`
    // as a read and rejects it with the read-scope message, where the correct
    // edit-family path rejects it with the manifest scope-lock message.
    writeActiveViolations('default', [violation('src/a.ts')]);
    expect(await runScopeCheck(scopeStdin('my-read', OUTSIDE_PATH))).toContain(
      'scope-lock',
    );
  });

  it('treats only an exact read-tool name as a read (read-only)', async () => {
    writeActiveViolations('default', [violation('src/a.ts')]);
    expect(
      await runScopeCheck(scopeStdin('read-only', OUTSIDE_PATH)),
    ).toContain('scope-lock');
  });

  it('does not treat an arbitrary defined tool name as a read', async () => {
    // Kills `toolName !== undefined && ...` -> `||` (and -> true): an edit tool
    // would be read-classified and rejected with the read-scope message.
    writeActiveViolations('default', [violation('src/a.ts')]);
    expect(await runScopeCheck(scopeStdin('edit', OUTSIDE_PATH))).toContain(
      'scope-lock',
    );
  });

  it('still denies a genuine out-of-repo read while a fixer is active', async () => {
    writeActiveViolations('default', [violation('src/a.ts')]);
    expect(await runScopeCheck(scopeStdin('Read', OUTSIDE_PATH))).toContain(
      'read-scope',
    );
  });

  it('allows an out-of-repo read when NO fixer is active', async () => {
    // The scope-lock is a FIXER lock. With no manifest this session is the
    // main agent, which legitimately reads outside the repo -- the user's
    // ~/.claude memory, a sibling checkout, a build log. The read branch was
    // the only one of the three not gated on `scope.active`, which made the
    // lock permanent for every session in every repo that scaffolds
    // guardrails. Found by it denying the main agent mid-session.
    expect(await runScopeCheck(scopeStdin('Read', OUTSIDE_PATH))).toBe('');
  });

  it('does not confine a sibling subagent while a fixer is active', async () => {
    // The reported problem: fanning out parallel subagents during a fix
    // confined all of them, because the lock could only see a session id that
    // every agent in the session shares.
    writeActiveViolations('default', [violation('src/a.ts')]);
    const stdin = JSON.stringify({
      cwd: root,
      tool_name: 'Edit',
      tool_input: { file_path: path.join(root, 'src/other.ts') },
      agent_id: 'sibling',
      agent_type: 'general-purpose',
    });
    expect(await runScopeCheck(stdin)).toBe('');
  });

  it('does not confine the main thread while a fixer is active', async () => {
    // Claude Code omits agent_id on the main thread but still reports
    // agent_type in an --agent session, so the main agent is identified by a
    // NON-FIXER type rather than by absence.
    writeActiveViolations('default', [violation('src/a.ts')]);
    const stdin = JSON.stringify({
      cwd: root,
      tool_name: 'Edit',
      tool_input: { file_path: path.join(root, 'src/other.ts') },
      agent_type: 'general-purpose',
    });
    expect(await runScopeCheck(stdin)).toBe('');
  });

  it('confines the fixer itself', async () => {
    writeActiveViolations('default', [violation('src/a.ts')]);
    const stdin = JSON.stringify({
      cwd: root,
      tool_name: 'Edit',
      tool_input: { file_path: path.join(root, 'src/other.ts') },
      agent_id: 'fixer',
      agent_type: 'guardrail-fixer',
    });
    expect(await runScopeCheck(stdin)).toContain('scope-lock');
  });

  it('confines the thorough fixer too', async () => {
    writeActiveViolations('default', [violation('src/a.ts')]);
    const stdin = JSON.stringify({
      cwd: root,
      tool_name: 'Edit',
      tool_input: { file_path: path.join(root, 'src/other.ts') },
      agent_id: 'fixer',
      agent_type: 'guardrail-fixer-thorough',
    });
    expect(await runScopeCheck(stdin)).toContain('scope-lock');
  });

  it('does not confine the Claude main thread, which reports no agent_id', async () => {
    // The gap the dialect check closes. A NORMAL Claude session's main thread
    // sends neither agent field -- agent_type appears only in --agent
    // sessions -- so it used to look identical to a host that cannot report
    // identity, and stayed confined during a fix. On this dialect a missing
    // agent_id positively identifies the main thread.
    writeActiveViolations('default', [violation('src/a.ts')]);
    const stdin = JSON.stringify({
      cwd: root,
      tool_name: 'Edit',
      tool_input: { file_path: path.join(root, 'src/other.ts') },
    });
    expect(await runScopeCheck(stdin)).toBe('');
  });

  it('confines a Claude subagent whose type is unreported', async () => {
    // agent_id present but no type: a subagent we cannot identify. Unknown is
    // not the same as "not the fixer", so it is confined.
    writeActiveViolations('default', [violation('src/a.ts')]);
    const stdin = JSON.stringify({
      cwd: root,
      tool_name: 'Edit',
      tool_input: { file_path: path.join(root, 'src/other.ts') },
      agent_id: 'mystery',
    });
    expect(await runScopeCheck(stdin)).toContain('scope-lock');
  });

  it('falls back to session scope when the host reports no identity', async () => {
    // A Codex call with no agent fields, in a session that has never shown
    // any, could be an older Codex's fixer; Copilot's preToolUse reports none
    // either. Those surfaces must not silently lose the lock -- Codex
    // especially, which has no per-agent tool allowlist to fall back on.
    writeActiveViolations('default', [violation('src/a.ts')]);
    const stdin = JSON.stringify({
      cwd: root,
      tool_name: 'Edit',
      tool_input: { file_path: path.join(root, 'src/other.ts') },
    });
    expect(
      await runCommand(
        'scope-check',
        ['--dialect=codex'],
        dependencies({ readStdin: () => Promise.resolve(stdin) }),
      ),
    ).toBe(0);
    expect(out.join('')).toContain('scope-lock');
  });

  it('does not confine a Codex sibling subagent, which reports its own type', async () => {
    // Codex has sent agent_id/agent_type on PreToolUse for thread-spawned
    // subagents since openai/codex#22882, so a non-fixer type is as positive
    // an identification there as it is on Claude.
    writeActiveViolations('sid', [violation('src/a.ts')]);
    expect(
      await runCodexScopeCheck(
        codexEdit({ agent_id: 'thread-2', agent_type: 'explorer' }),
      ),
    ).toBe('');
  });

  it('confines a Codex fixer that reports its identity', async () => {
    writeActiveViolations('sid', [violation('src/a.ts')]);
    expect(
      await runCodexScopeCheck(
        codexEdit({ agent_id: 'thread-2', agent_type: 'guardrail-fixer' }),
      ),
    ).toContain('src/other.ts');
  });

  it('frees the Codex main thread once this session has shown it reports identity', async () => {
    // A Codex main thread sends no agent fields, and neither did ANY Codex
    // call before #22882 -- the payloads are identical, so absence alone
    // cannot tell the main thread from an old Codex's fixer. A fixer call that
    // DID carry agent_id settles it for the session: this Codex reports
    // identity, so a later call without it is the main thread.
    writeActiveViolations('sid', [violation('src/a.ts')]);
    expect(await runCodexScopeCheck(codexEdit())).toContain('src/other.ts');
    await runCodexScopeCheck(
      codexEdit({ agent_id: 'thread-2', agent_type: 'guardrail-fixer' }),
    );
    expect(await runCodexScopeCheck(codexEdit())).toBe('');
  });

  it('does not learn identity from a different session', async () => {
    writeActiveViolations('sid', [violation('src/a.ts')]);
    await runCodexScopeCheck(
      JSON.stringify({
        ...(JSON.parse(
          codexEdit({ agent_id: 'thread-2', agent_type: 'guardrail-fixer' }),
        ) as Record<string, unknown>),
        session_id: 'other',
      }),
    );
    expect(await runCodexScopeCheck(codexEdit())).toContain('src/other.ts');
  });

  describe('fixer heartbeat', () => {
    const lease = {
      owner: 'commit:sid-commit',
      manifestPath: '.guardrails/state/sid-commit.last.json',
      fixerAgent: 'guardrail-fixer-thorough',
      files: ['src/a.ts'],
      grantedAt: Date.now(),
      deferrals: 1,
    };

    it.each(['claude', 'codex'])(
      'tracks matching %s fixer lifetimes independently',
      async (dialect) => {
        writeActiveViolations('sid', [violation('src/a.ts')]);
        const foreign = { ...lease, owner: 'stop:other' };
        const sibling = {
          ...lease,
          owner: 'stop:sid',
          fixerAgent: 'guardrail-fixer',
        };
        const directory = stateDirectory(root);
        saveLeases(directory, [lease, foreign, sibling]);
        const fire = async (
          phase: string,
          id: string,
          role = 'guardrail-fixer-thorough',
        ) => {
          const event = {
            session_id: 'sid',
            cwd: root,
            agent_type: role,
            agent_id: id,
          };
          expect(
            await runCommand(
              'fixer-' + phase,
              ['--dialect=' + dialect],
              dependencies({
                readStdin: () => Promise.resolve(JSON.stringify(event)),
              }),
            ),
          ).toBe(0);
          return loadLeases(directory);
        };
        expect(await fire('start', '')).toEqual([lease, foreign, sibling]);
        expect(await fire('start', 'worker', 'ordinary')).toEqual([
          lease,
          foreign,
          sibling,
        ]);
        const started = await fire(
          'start',
          'first',
          'plugin:guardrail-fixer-thorough',
        );
        expect(started[0]?.lastSeenAt).toBeGreaterThanOrEqual(lease.grantedAt);
        expect(started[0]?.isReported).toBe(false);
        expect(withReport(started, 'sid')[0]?.isReported).toBe(false);
        expect(started.slice(1)).toEqual([foreign, sibling]);
        if (dialect === 'codex')
          expect(await runCodexScopeCheck(codexEdit())).toBe('');
        await fire('start', 'second');
        const file = leasesFile(directory);
        const past = new Date(Date.now() - 3_600_000);
        utimesSync(file, past, past);
        const before = statSync(file).mtimeMs;
        const unknown = await fire('end', 'unknown');
        expect(statSync(file).mtimeMs).toBe(before);
        expect(unknown[0]?.isReported).toBe(false);
        const first = await fire('end', 'first');
        expect(first[0]?.isReported).toBe(false);
        const ended = await fire('end', 'second');
        expect(ended[0]?.isReported).toBe(true);
        expect(ended.slice(1)).toEqual([foreign, sibling]);
      },
    );

    it('stamps the session lease when a fixer makes a tool call', async () => {
      // The Stop gate gave up on a running fixer after one wait, because
      // nothing told it the fixer was still alive. The fixer's own tool calls
      // pass through here, so this is where liveness is visible.
      writeActiveViolations('sid', [violation('src/a.ts')]);
      saveLeases(stateDirectory(root), [lease]);
      const before = Date.now();
      await runScopeCheck(
        claudeEdit({
          agent_id: 'fixer',
          agent_type: 'guardrail-fixer-thorough',
        }),
      );
      const [stamped] = loadLeases(stateDirectory(root));
      expect(stamped?.lastSeenAt).toBeGreaterThanOrEqual(before);
    });

    it('does not stamp it for the main thread or a sibling', async () => {
      // A heartbeat from anything but the fixer would keep a dead fixer's
      // lease looking alive, and the Stop gate would wait on it forever.
      writeActiveViolations('sid', [violation('src/a.ts')]);
      saveLeases(stateDirectory(root), [lease]);
      await runScopeCheck(claudeEdit({}));
      await runScopeCheck(
        claudeEdit({ agent_id: 'sib', agent_type: 'general-purpose' }),
      );
      expect(loadLeases(stateDirectory(root))).toEqual([lease]);
    });

    it('does not stamp it for a subagent of unreported type', async () => {
      // Confined, because unknown is not "not the fixer" -- but not evidence
      // the fixer is alive either.
      writeActiveViolations('sid', [violation('src/a.ts')]);
      saveLeases(stateDirectory(root), [lease]);
      await runScopeCheck(claudeEdit({ agent_id: 'mystery' }));
      expect(loadLeases(stateDirectory(root))).toEqual([lease]);
    });

    it('does not stamp it for a fixer type that carries no agent_id', async () => {
      // A type with no id is not a positive attribution to a subagent.
      writeActiveViolations('sid', [violation('src/a.ts')]);
      saveLeases(stateDirectory(root), [lease]);
      await runScopeCheck(claudeEdit({ agent_type: 'guardrail-fixer' }));
      expect(loadLeases(stateDirectory(root))).toEqual([lease]);
    });

    it('stamps the session lease and leaves another session lease alone', async () => {
      writeActiveViolations('sid', [violation('src/a.ts')]);
      const other = { ...lease, owner: 'commit:other-commit' };
      saveLeases(stateDirectory(root), [other, lease]);
      await runScopeCheck(
        claudeEdit({ agent_id: 'fixer', agent_type: 'guardrail-fixer' }),
      );
      const [first, second] = loadLeases(stateDirectory(root));
      expect(first).toEqual(other);
      expect(second?.lastSeenAt).toBeDefined();
    });

    it('writes no leases file when the session holds no lease', async () => {
      writeActiveViolations('sid', [violation('src/a.ts')]);
      await runScopeCheck(
        claudeEdit({ agent_id: 'fixer', agent_type: 'guardrail-fixer' }),
      );
      expect(existsSync(leasesFile(stateDirectory(root)))).toBe(false);
    });

    it('marks the session lease reported when the fixer runs its fixer-check line (decision 22)', async () => {
      // The refactorer must run the line before it reports, so this call is
      // the one sign that "still working" is over.
      writeActiveViolations('sid', [violation('src/a.ts')]);
      saveLeases(stateDirectory(root), [{ ...lease, lastSeenAt: Date.now() }]);
      const fixer = { agent_id: 'fixer', agent_type: 'guardrail-refactorer' };
      expect(await runScopeCheck(claudeBash(stopCheckLine(), fixer))).toBe('');
      const [marked] = loadLeases(stateDirectory(root));
      expect(marked?.isReported).toBe(true);
    });

    it('never marks it for the main thread or a sibling running the line', async () => {
      writeActiveViolations('sid', [violation('src/a.ts')]);
      saveLeases(stateDirectory(root), [lease]);
      await runScopeCheck(claudeBash(stopCheckLine(), {}));
      await runScopeCheck(
        claudeBash(stopCheckLine(), {
          agent_id: 'sib',
          agent_type: 'general-purpose',
        }),
      );
      expect(loadLeases(stateDirectory(root))).toEqual([lease]);
    });

    it('does not mark it for a fixer shell call that is not the line', async () => {
      writeActiveViolations('sid', [violation('src/a.ts')]);
      saveLeases(stateDirectory(root), [lease]);
      await runScopeCheck(
        claudeBash(`${stopCheckLine()} && ls`, {
          agent_id: 'fixer',
          agent_type: 'guardrail-fixer',
        }),
      );
      expect(loadLeases(stateDirectory(root))[0]?.isReported).not.toBe(true);
    });

    it('reads the fixer as working again after a later edit, inside the refresh window', async () => {
      writeActiveViolations('sid', [violation('src/a.ts')]);
      const seenAt = Date.now();
      saveLeases(stateDirectory(root), [
        { ...lease, lastSeenAt: seenAt, isReported: true },
      ]);
      await runScopeCheck(
        claudeEdit({ agent_id: 'fixer', agent_type: 'guardrail-fixer' }),
      );
      const [cleared] = loadLeases(stateDirectory(root));
      expect(cleared?.isReported).toBe(false);
      expect(cleared?.lastSeenAt).toBeGreaterThanOrEqual(seenAt);
    });

    it('does not rewrite the leases file when the stamp is still fresh', async () => {
      writeActiveViolations('sid', [violation('src/a.ts')]);
      saveLeases(stateDirectory(root), [{ ...lease, lastSeenAt: Date.now() }]);
      const file = leasesFile(stateDirectory(root));
      const past = new Date(Date.now() - 3_600_000);
      utimesSync(file, past, past);
      const before = statSync(file).mtimeMs;
      await runScopeCheck(
        claudeEdit({ agent_id: 'fixer', agent_type: 'guardrail-fixer' }),
      );
      expect(statSync(file).mtimeMs).toBe(before);
    });
  });

  describe('agent identity learning', () => {
    it('does not learn identity from a Codex call that carries none', async () => {
      writeActiveViolations('sid', [violation('src/a.ts')]);
      expect(await runCodexScopeCheck(codexEdit())).toContain('src/other.ts');
      expect(isAgentIdentityReported(stateDirectory(root), 'sid')).toBe(false);
      expect(await runCodexScopeCheck(codexEdit())).toContain('src/other.ts');
    });

    it('does not rewrite the marker once identity is known', async () => {
      writeActiveViolations('sid', [violation('src/a.ts')]);
      const agent = { agent_id: 'thread-2', agent_type: 'guardrail-fixer' };
      await runCodexScopeCheck(codexEdit(agent));
      const marker = path.join(stateDirectory(root), 'sid.identity.json');
      const past = new Date(Date.now() - 3_600_000);
      utimesSync(marker, past, past);
      const before = statSync(marker).mtimeMs;
      await runCodexScopeCheck(codexEdit(agent));
      expect(statSync(marker).mtimeMs).toBe(before);
    });

    it('records identity from a Copilot call that carries an agentId', async () => {
      writeActiveViolations('sid', [violation('src/a.ts')]);
      await runCopilotScopeCheck(
        copilotEdit({ agentId: 'sub-1', agentType: 'guardrail-fixer' }),
      );
      expect(isAgentIdentityReported(stateDirectory(root), 'sid')).toBe(true);
    });

    it('confines a Copilot main thread until the session shows an agentId, then frees it', async () => {
      writeActiveViolations('sid', [violation('src/a.ts')]);
      expect(await runCopilotScopeCheck(copilotEdit())).toContain(
        'src/other.ts',
      );
      await runCopilotScopeCheck(
        copilotEdit({ agentId: 'sub-1', agentType: 'general-purpose' }),
      );
      expect(await runCopilotScopeCheck(copilotEdit())).toBe('');
    });

    it('confines a Copilot subagent whose type it was not told', async () => {
      // The docs say `agentType` is sent "when known": unknown is not "not
      // the fixer".
      writeActiveViolations('sid', [violation('src/a.ts')]);
      expect(
        await runCopilotScopeCheck(copilotEdit({ agentId: 'sub-1' })),
      ).toContain('src/other.ts');
    });

    it('does not confine a Copilot subagent of another type', async () => {
      writeActiveViolations('sid', [violation('src/a.ts')]);
      expect(
        await runCopilotScopeCheck(
          copilotEdit({ agentId: 'sub-1', agentType: 'general-purpose' }),
        ),
      ).toBe('');
    });
  });

  it('does not deny a fixer tool call that names no tool at all', async () => {
    // A payload with no toolName is neither a shell tool nor an MCP one, so
    // the capability-lock must not fire on it. Kills the `?? false` -> `?? true`
    // mutant, which would deny every unnamed tool while a fixer is active.
    writeActiveViolations('default', [violation('src/a.ts')]);
    expect(await runScopeCheck(scopeStdin(undefined, undefined))).toBe('');
  });

  it('allows an in-repo read while a fixer IS active', async () => {
    // The positive control for the pair above: in-repo exploration is how the
    // thorough tier diagnoses subtle rules, so gating the branch must not turn
    // it into deny-every-read.
    writeActiveViolations('default', [violation('src/a.ts')]);
    expect(
      await runScopeCheck(scopeStdin('Read', path.join(root, 'src/other.ts'))),
    ).toBe('');
  });

  it('denies a fixer edit that supplies no filePath (#353)', async () => {
    // This once pinned an early return that let a pathless edit through. An
    // edit whose target the hook cannot read is now refused: an empty target
    // list breaks no scope, so allowing it was failing open.
    writeActiveViolations('default', [violation('src/a.ts')]);
    expect(await runScopeCheck(scopeStdin('edit', undefined))).toContain(
      'could not tell which file',
    );
  });

  it('allows any edit when no manifest is active', async () => {
    // Kills `scope.active` -> true: with no manifest the fixer is not running,
    // and the scope-lock must not interfere. This escape is what the all-denied
    // manifest tests above must NOT be allowed to reuse.
    expect(
      await runScopeCheck(scopeStdin('edit', path.join(root, 'src/a.ts'))),
    ).toBe('');
  });
});

describe('cli-core defaults and dialects', () => {
  it('falls back to deps.cwd and the default session when stdin omits them', async () => {
    // Kills the `input.cwd ?? deps.cwd` / `?? 'default'` -> `&&` mutants across
    // the stop, pretooluse, scope-check and session-end paths: with `&&` the
    // repoRoot becomes undefined and the path helpers throw.
    expect(
      await runCommand(
        'gate',
        ['--mode=stop'],
        dependencies({ readStdin: () => Promise.resolve('{}') }),
      ),
    ).toBe(0);
    expect(
      await runCommand(
        'gate',
        ['--mode=pretooluse'],
        dependencies({
          readStdin: () =>
            Promise.resolve(
              JSON.stringify({
                toolName: 'bash',
                toolArgs: { command: 'git commit -m x' },
              }),
            ),
        }),
      ),
    ).toBe(0);
    await runCommand(
      'scope-check',
      [],
      dependencies({
        readStdin: () =>
          Promise.resolve(
            JSON.stringify({ toolName: 'edit', filePath: 'a.ts' }),
          ),
      }),
    );
    expect(
      await runCommand(
        'session-end',
        [],
        dependencies({ readStdin: () => Promise.resolve('{}') }),
      ),
    ).toBe(0);
    expect(await runCommand('state', [], dependencies())).toBe(0);
  });

  it('prints nothing when the stop gate produces no hook output', async () => {
    // Kills `if (output)` -> true, which would print `undefined`.
    const code = await runCommand(
      'gate',
      ['--mode=stop'],
      dependencies({
        readStdin: () => Promise.resolve(JSON.stringify({ cwd: root })),
      }),
    );
    expect(code).toBe(0);
    expect(out.join('')).toBe('');
  });
});

describe('verify and audit exit codes', () => {
  it('reports the clean message only when there are no violations', async () => {
    // Kills the `violations.length === 0` conditional/equality mutants.
    await runCommand('verify', [], dependencies());
    expect(errors.join('')).toContain('clean (0 violations)');
    errors.length = 0;
    await runCommand('verify', [], dependencies({ exec: failingVerifyExec() }));
    // A count, not a specific number: the fixture supplies no stryker report,
    // so the fail-closed check correctly adds an analyzer-failed violation too.
    expect(errors.join('')).toContain(' error(s), ');
    expect(errors.join('')).not.toContain(' 0 error(s)');
    expect(errors.join('')).not.toContain('clean (0 violations)');
  });

  it('counts warnings apart from errors, so an advisory does not read as a failure', async () => {
    // A non-blocking advisory (stryker-out-of-scope, an eslint warning) was
    // printed as "1 violation(s)." next to an exit code of 0, and agents went
    // looking for what had failed.
    const eslint = JSON.stringify([
      {
        filePath: path.join(root, 'src/foo.ts'),
        messages: [
          { ruleId: 'no-console', severity: 1, message: 'x', line: 1 },
        ],
      },
    ]);
    const exec = eslintReportExec(eslint);
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({ analyzers: { stryker: 'off' } }),
    );

    const code = await runCommand('verify', [], dependencies({ exec }));

    expect(code).toBe(0);
    expect(errors.join('')).toContain('0 error(s), 1 warning(s).');
  });

  it('counts errors and warnings separately when both are present', async () => {
    // One error plus one warning: the warning count must be total minus errors
    // (1), not total plus errors (3).
    const eslint = JSON.stringify([
      {
        filePath: path.join(root, 'src/foo.ts'),
        messages: [
          { ruleId: 'no-console', severity: 2, message: 'x', line: 1 },
          { ruleId: 'no-alert', severity: 1, message: 'y', line: 2 },
        ],
      },
    ]);
    const exec = eslintReportExec(eslint);
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({ analyzers: { stryker: 'off' } }),
    );

    await runCommand('verify', [], dependencies({ exec }));

    expect(errors.join('')).toContain('1 error(s), 1 warning(s).');
  });

  it('warns that an enabled analyzer was silently skipped, on the very run that reports clean', async () => {
    // `adopting-guardrails` names a green `verify` as THE exit criterion of an
    // adoption. Until now the only place that said "three of your five
    // analyzers did not run" was `init`, so the command the adopter is told to
    // trust printed `clean (0 violations)` with nothing behind it. The warning
    // has to be where the claim is made, not only where the repo was scaffolded.
    writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'probe', devDependencies: { eslint: '^9' } }),
    );
    await runCommand('verify', [], dependencies());
    const said = errors.join('');
    expect(said).toContain('clean (0 violations)');
    expect(said).toContain('typescript');
    expect(said).toContain('knip');
    expect(said).not.toContain('(needs eslint)');
    // ...and names the command that seeds the config the analyzer needs. `init`
    // only seeds a starter config for an analyzer the repo ALREADY declares, so
    // a bare greenfield `init --apply` writes none of them; installing the
    // analyzers afterwards leaves the adopter with `analyzer-failed` from
    // dependency-cruiser and upstream's own `--init` advice, which writes a
    // different config than the seed. Measured on a real adoption.
    expect(said).toContain('npx --no-install guardrails-core init --apply');
  });

  it('warns about silently skipped analyzers at the commit gate too', async () => {
    // The rung that ENFORCES has the same duty as the one that reports: a
    // passing commit gate on a repo where three analyzers never ran is a pass
    // the adopter will read as a guarantee.
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({ baseBranch: 'main', enforcement: 'block' }),
    );
    writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'probe', devDependencies: { eslint: '^9' } }),
    );
    await runCommand('gate', ['--mode=commit'], dependencies());
    expect(errors.join('')).toContain('is not in package.json');
  });

  it('says nothing about skipped analyzers when every enabled one can run', async () => {
    // Kills the "warn unconditionally" mutant: a warning that fires on a fully
    // installed repo is noise the reader learns to skip past, which costs the
    // real warning its only job.
    writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'probe',
        devDependencies: {
          eslint: '^9',
          typescript: '^5',
          knip: '^6',
          'dependency-cruiser': '^18',
          '@stryker-mutator/core': '^9',
        },
      }),
    );
    await runCommand('verify', [], dependencies());
    expect(errors.join('')).not.toContain('is not in package.json');
  });

  it('audits the working diff from cwd and exits per findings', async () => {
    // Kills the audit argv/cwd mutants and `findings.length > 0` -> true/>=0.
    const calls: { args: string[]; cwd: string | undefined }[] = [];
    const auditExec =
      (diff: string): Exec =>
      (command, args, execOptions) => {
        calls.push({ args, cwd: execOptions?.cwd });
        return Promise.resolve(ok(diff));
      };
    expect(
      await runCommand('audit', [], dependencies({ exec: auditExec('') })),
    ).toBe(0);
    expect(calls[0]?.args).toEqual(['diff', 'HEAD']);
    expect(calls[0]?.cwd).toBe(root);

    const dirty = [
      '+++ b/src/a.ts',
      '@@ -1,0 +1,1 @@',
      '+// eslint-disable-next-line',
    ].join('\n');
    expect(
      await runCommand('audit', [], dependencies({ exec: auditExec(dirty) })),
    ).toBe(1);
  });
});

describe('cli-core residual hardening', () => {
  it('anchors the shell-tool name at BOTH ends', async () => {
    // Kills the two SHELL_TOOLS anchor mutants individually: `bash-task`
    // starts with bash, `run-bash` ends with it — neither may gate.
    expect(
      await runPreToolUse(preToolUseStdin('bash-task', 'git commit')),
    ).toBe('');
    out.length = 0;
    expect(await runPreToolUse(preToolUseStdin('run-bash', 'git commit'))).toBe(
      '',
    );
  });

  it('scope-locks an edit to the manifest, using deps.cwd when stdin omits it', async () => {
    // Kills `toolName !== undefined && READ_TOOLS.test(...)` -> true (an edit
    // treated as a read would be allowed anywhere in-repo) and the
    // `input.cwd ?? deps.cwd` -> `&&` mutant (a lost repoRoot finds no manifest,
    // so the scope-lock silently disengages).
    writeActiveViolations('default', [violation('src/a.ts')]);
    await runCommand(
      'scope-check',
      [],
      dependencies({
        readStdin: () =>
          Promise.resolve(
            JSON.stringify({
              toolName: 'edit',
              toolArgs: { path: path.join(root, 'src/b.ts') },
              agentId: 'fixer',
              agentType: 'guardrail-fixer',
            }),
          ),
      }),
    );
    expect(out.join('')).toContain('deny');
  });

  /**
  Every blocking mode routes to the commit gate, and each kills a distinct
  mutant on the routing chain:
  
  - `commit` -- `mode === 'commit'` -> false would fall through to the stop
    gate and never block a dirty commit.
  - `push` -- the rung that catches what staged scope cannot: a commit
    removing the test that killed a mutant in a file it does not touch.
  - `ci` -- CI must ask for the branch explicitly now that `commit` means
    "staged", because nothing is staged in a CI checkout.
  
  Asserting the EXIT CODE, not the git argv: the stop gate also asks for a
  branch diff, so an argv assertion cannot tell "routed to the commit gate"
  from "fell through to the stop gate". Only the commit gate exits non-zero
  on a blocking finding. `enforcement: 'block'` because the default is
  'warn' (see "gate --mode=commit enforcement" below) and these are about
  routing, not the enforcement policy.
  */
  it.each([undefined, '{', 'null', '[]', '"value"'])(
    'CI rejects unreadable policy %s',
    async (text) => {
      if (text !== undefined)
        writeFileSync(path.join(root, 'guardrails.config.json'), text);
      expect(await runCommand('gate', ['--mode=ci'], dependencies())).toBe(1);
      expect(errors.join('')).toContain(
        'CI requires a readable guardrails.config.json',
      );
    },
  );

  it('CI blocks even when local enforcement is warn', async () => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      '{"enforcement":"warn"}',
    );
    const exec = gitExec({
      'merge-base': 'BASESHA\n',
      'diff BASESHA':
        '+++ b/src/a.ts\n@@ -1,0 +1,1 @@\n+// eslint-disable-next-line',
    });
    expect(
      await runCommand('gate', ['--mode=ci'], dependencies({ exec })),
    ).toBe(1);
    expect(errors.join('')).toContain('eslint-disable');
    expect(errors.join('')).not.toContain('not blocking');
  });

  it.each(['commit', 'push', 'ci'])(
    'routes --mode=%s to the commit gate',
    async (mode) => {
      writeFileSync(
        path.join(root, 'guardrails.config.json'),
        JSON.stringify({ enforcement: 'block' }),
      );
      const exec = gitExec({
        'merge-base': 'BASESHA\n',
        'diff BASESHA': [
          '+++ b/src/a.ts',
          '@@ -1,0 +1,1 @@',
          '+// eslint-disable-next-line',
        ].join('\n'),
      });
      expect(
        await runCommand('gate', [`--mode=${mode}`], dependencies({ exec })),
      ).toBe(1);
    },
  );

  /**
  The mode→rung dispatch itself, which nothing else pins (#61).
  
  `commit-gate.test.ts` proves `runCommitGate` honours the `profile` it is
  GIVEN, and the routing cases above prove each mode reaches the commit gate
  at all — but neither sees which rung `runCommand` hands over. Collapsing
  this back to the pre-#61 shape
  (`if (mode === 'push' || mode === 'ci') return gateCommitCommand(deps,
  'branch')`) leaves every other test green while silently restoring the bug
  the whole change exists to fix: an analyzer the consumer moved to `push`
  runs at `commit` again.
  
  Asserting on the SPAWN, because that is the observable difference — the
  exit code is the same either way here.
  */
  describe('the rung each gate mode runs at', () => {
    it('does not reach a push-rung analyzer through --mode=commit', async () => {
      expect(await spawnedAt('commit')).not.toContain('stryker');
    });

    it('reaches it through --mode=push', async () => {
      expect(await spawnedAt('push')).toContain('stryker');
    });

    it('reaches it through --mode=ci, which sits above push', async () => {
      expect(await spawnedAt('ci')).toContain('stryker');
    });
  });

  /**
  The ceiling (#182): stryker required at push and capped there, which is
  what a repository whose CI has its own whole-scope mutation job sets. The
  ci rung must not run it, and must say by name that it did not, so the
  CI job's pass is never read as a mutation pass.
  */
  describe('an analyzer capped at push', () => {
    const CAPPED = { mode: 'required', rung: 'push', until: 'push' };

    it('still runs at push', async () => {
      expect(await spawnedAt('push', CAPPED)).toContain('stryker');
      expect(errors.join('')).not.toContain('skipped by config');
    });

    it('does not run at ci, and says so by name', async () => {
      expect(await spawnedAt('ci', CAPPED)).not.toContain('stryker');
      expect(errors.join('')).toContain(
        'guardrails: skipped by config at ci: stryker. Each is capped below ' +
          'this rung by its "until" in guardrails.config.json',
      );
    });

    it('does not run under verify, which checks at the ci rung', async () => {
      expect(await spawnedAt('ci', CAPPED, 'verify')).not.toContain('stryker');
      expect(errors.join('')).toContain(
        'guardrails: skipped by config at ci: stryker.',
      );
    });

    it('says nothing about config skips when nothing is capped', async () => {
      expect(await spawnedAt('ci')).toContain('stryker');
      expect(errors.join('')).not.toContain('skipped by config');
    });

    it('blocks on a ceiling below the floor, and runs the analyzer uncapped', async () => {
      const spawned = await spawnedAt('ci', {
        mode: 'required',
        rung: 'push',
        until: 'commit',
      });
      expect(spawned).toContain('stryker');
      expect(errors.join('')).toContain(
        'guardrails/analyzer-ceiling-below-floor',
      );
    });
  });

  it('points at the manifest without hiding the detail from a human', async () => {
    // The husky surface keeps the dump, unlike the PreToolUse deny (#49). Two
    // readers: `.husky/pre-commit` prints into a developer's terminal, and an
    // agent committing through Bash was already stopped at PreToolUse before
    // reaching here. So this one GAINS the pointer rather than trading the
    // detail for it.
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({ enforcement: 'block' }),
    );
    const exec = gitExec({
      'merge-base': 'BASESHA\n',
      'diff BASESHA': [
        '+++ b/src/a.ts',
        '@@ -1,0 +1,1 @@',
        '+// eslint-disable-next-line',
      ].join('\n'),
    });

    expect(
      await runCommand('gate', ['--mode=commit'], dependencies({ exec })),
    ).toBe(1);
    const printed = errors.join('');
    // The detail is still there...
    expect(printed).toContain('eslint-disable');
    // ...and so is the delegation route out of reading it inline.
    expect(printed).toContain('.guardrails/state/');
    expect(printed).toMatch(/guardrail-fixer/);
  });

  it('says nothing about a manifest when the commit gate passes', async () => {
    const exec = gitExec({
      'merge-base': 'BASESHA\n',
      'diff BASESHA': '+const x = 1;\n',
    });

    expect(
      await runCommand('gate', ['--mode=commit'], dependencies({ exec })),
    ).toBe(0);
    expect(errors.join('')).not.toContain('.guardrails/state/');
  });

  it('scopes --mode=commit to the staged files', async () => {
    // The mutation tax: under branch scope the analyzers re-check everything
    // the branch has touched on EVERY commit, so committing gets slower the
    // longer the branch runs.
    const calls: string[] = [];
    const exec: Exec = (command, args) => {
      calls.push([command, ...args].join(' '));
      return Promise.resolve(ok(''));
    };
    await runCommand('gate', ['--mode=commit'], dependencies({ exec }));
    expect(calls).toContain('git diff --cached --name-only --diff-filter=ACMR');
  });

  it('defaults the session id for state and session-end', async () => {
    // Kills the `flag(rest,'session') ?? 'default'` and
    // `input.sessionId ?? 'default'` -> `&&` mutants.
    writeViolations(stateDirectory(root), 'default', [violation('src/a.ts')]);
    expect(await runCommand('state', [], dependencies())).toBe(0);
    expect(out.join('')).toContain('session');
    expect(
      await runCommand(
        'session-end',
        [],
        dependencies({ readStdin: () => Promise.resolve('{}') }),
      ),
    ).toBe(0);
  });
});

/** Run the stop gate three times against a failing verify, returning the last
stdout. Three runs cross the default recurrence threshold, which is the only
condition under which the two dialects' payloads differ. */
async function primeStopGate(dialectArguments: string[]): Promise<string> {
  const stdin = JSON.stringify({ cwd: root, sessionId: 'sid' });
  let last = '';
  for (let run = 0; run < 3; run += 1) {
    out.length = 0;
    await runCommand(
      'gate',
      ['--mode=stop', ...dialectArguments],
      dependencies({
        exec: failingVerifyExec(),
        readStdin: () => Promise.resolve(stdin),
      }),
    );
    last = out.join('');
  }
  return last;
}

describe('cli-core final hardening', () => {
  it('sweeps sessions older than the TTL and keeps fresh ones', async () => {
    // Kills the four SESSION_TTL_MS arithmetic mutants (each shrinks the TTL to
    // milliseconds, sweeping everything) and the `case 'session-start'` block
    // removal (which sweeps nothing).
    const directory = stateDirectory(root);
    mkdirSync(directory, { recursive: true });
    const stale = sessionFile(directory, 'stale');
    const fresh = sessionFile(directory, 'fresh');
    writeFileSync(stale, '{}');
    writeFileSync(fresh, '{}');
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    utimesSync(stale, eightDaysAgo, eightDaysAgo);
    // The fresh file must be meaningfully old (but under the TTL), otherwise a
    // mutant that shrinks the TTL to milliseconds still keeps a just-created
    // file and the assertion below passes vacuously.
    const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    utimesSync(fresh, oneDayAgo, oneDayAgo);

    expect(await runCommand('session-start', [], dependencies())).toBe(0);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  it('emits dialect-specific stop payloads once a rule crosses recurrence', async () => {
    // Kills the `dialect === 'copilot'` mutants and the dialect resolution
    // default. The two formatters are byte-identical UNTIL additionalContext is
    // present, which only happens on the run that crosses recurThreshold.
    const copilot = await primeStopGate(['--dialect=copilot']);
    rmSync(stateDirectory(root), { recursive: true, force: true });
    const codex = await primeStopGate(['--dialect=codex']);
    rmSync(stateDirectory(root), { recursive: true, force: true });
    const claude = await primeStopGate([]);

    expect(copilot).not.toBe('');
    expect(claude).not.toBe('');
    // Claude carries additionalContext in hookSpecificOutput; Copilot inlines
    // it into `reason` because its hook host has no such field.
    expect(claude).toContain('hookSpecificOutput');
    expect(copilot).not.toContain('hookSpecificOutput');
    expect(codex).not.toContain('hookSpecificOutput');
    expect(codex).toContain('reason');
  });

  it('defaults the session id to "default" across stop, state and session-end', async () => {
    // Kills the `?? 'default'` -> `&&` mutants, which route reads and writes to
    // an `undefined.json` session instead.
    const directory = stateDirectory(root);
    await runCommand(
      'gate',
      ['--mode=stop'],
      dependencies({
        exec: failingVerifyExec(),
        readStdin: () => Promise.resolve(JSON.stringify({ cwd: root })),
      }),
    );
    expect(loadSession(directory, 'default').attempts).toBe(1);

    out.length = 0;
    await runCommand('state', [], dependencies());
    expect(out.join('')).toContain('"attempts": 1');

    await runCommand(
      'session-end',
      [],
      dependencies({ readStdin: () => Promise.resolve('{}') }),
    );
    expect(existsSync(sessionFile(directory, 'default'))).toBe(false);
  });

  it('forwards the host retry marker into the stop decision', async () => {
    const run = (isStopHookActive: boolean) =>
      runCommand(
        'gate',
        ['--mode=stop'],
        dependencies({
          exec: failingVerifyExec(),
          readStdin: () =>
            Promise.resolve(
              JSON.stringify({
                cwd: root,
                session_id: 'retry-session',
                stop_hook_active: isStopHookActive,
              }),
            ),
        }),
      );
    await run(false);
    await run(true);
    const counts = loadSession(
      stateDirectory(root),
      'retry-session',
    ).ruleCounts;
    expect(counts['no-console']).toBe(1);
    expect(counts['guardrails/analyzer-failed']).toBe(1);
  });

  it('warns when an unresolved terminal retry is released', async () => {
    saveSession(stateDirectory(root), 'release-session', {
      attempts: 0,
      escalated: true,
      ruleCounts: {},
      corrected: [],
    });
    await runCommand(
      'gate',
      ['--mode=stop'],
      dependencies({
        exec: failingVerifyExec(),
        readStdin: () =>
          Promise.resolve(
            JSON.stringify({
              cwd: root,
              session_id: 'release-session',
              stop_hook_active: true,
            }),
          ),
      }),
    );
    expect(out.join('')).toBe('');
    expect(errors.join('')).toContain(
      'releasing Stop retry with unresolved violations',
    );
    expect(errors.join('')).toContain('commit and CI gates remain active');
  });

  it('does not warn about a release when the stop still blocks', async () => {
    await runCommand(
      'gate',
      ['--mode=stop'],
      dependencies({
        exec: failingVerifyExec(),
        readStdin: () =>
          Promise.resolve(
            JSON.stringify({ cwd: root, session_id: 'blocking-session' }),
          ),
      }),
    );
    expect(out.join('')).toContain('"decision"');
    expect(errors.join('')).not.toContain('releasing Stop retry');
  });

  it('prints each added suppression found by the commit gate', async () => {
    // Kills the findings-loop block removal: the gate would block with no
    // explanation of WHICH suppression tripped it. `enforcement: 'block'`
    // because the default is 'warn' and this test is about the findings
    // message, not the enforcement policy.
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({ enforcement: 'block' }),
    );
    const exec = gitExec({
      'merge-base': 'BASESHA\n',
      'diff BASESHA': [
        '+++ b/src/a.ts',
        '@@ -1,0 +1,1 @@',
        '+// eslint-disable-next-line',
      ].join('\n'),
    });
    expect(
      await runCommand('gate', ['--mode=commit'], dependencies({ exec })),
    ).toBe(1);
    expect(errors.join('')).toContain('added eslint-disable');
  });
});

describe('what ship reads out of a blocked gate (#204)', () => {
  // ship's `failing` is parsed from what the gate prints, so these pin the
  // parser to the printers rather than to a copy of their format.
  it('reads each violation as file:line ruleId', async () => {
    await runCommand(
      'gate',
      ['--mode=push'],
      blockingCommitDependencies('block'),
    );
    const failing = gateFailures(errors.join(''));
    expect(failing[0]).toBe('src/foo.ts:1 no-console');
    // The analyzers this fixture does not answer fail with no line: `?`.
    expect(failing).toContain('package.json:? guardrails/analyzer-failed');
  });

  it('reads each added suppression as file:line added kind', async () => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({ enforcement: 'block' }),
    );
    const exec = gitExec({
      'merge-base': 'BASESHA\n',
      'diff BASESHA': [
        '+++ b/src/a.ts',
        '@@ -1,0 +1,1 @@',
        '+// eslint-disable-next-line',
      ].join('\n'),
    });
    await runCommand('gate', ['--mode=push'], dependencies({ exec }));
    expect(gateFailures(errors.join(''))).toEqual([
      'src/a.ts:1 added eslint-disable',
    ]);
  });
});

describe('sanctioned suppressions reach the commit gate', () => {
  it('exempts a finding whose key is sanctioned in the policy file', async () => {
    // Kills a dropped-forwarding mutant: if `--mode=commit` stopped passing
    // `config.sanctionedSuppressions` through to `runCommitGate`, this finding
    // would exempt nothing and the gate would still block.
    // `enforcement: 'block'` here (rather than the default 'warn') proves the
    // 0 comes from the exemption clearing the block, not from the enforcement
    // policy silently downgrading a real block to a warning.
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({
        enforcement: 'block',
        sanctionedSuppressions: [
          {
            key: 'src/a.ts|eslint-disable|// eslint-disable-next-line',
            reason: 'reviewed and approved for this fixture',
          },
        ],
      }),
    );
    // The granted suppression has to EXIST in the source the key names. The
    // sanction-integrity check (#103) now runs on this rung, and a grant whose
    // file holds zero occurrences of it is drift -- the deleted-file case --
    // so a fixture that faked the diff without writing the file was declaring
    // a budget of 1 against a source of 0.
    mkdirSync(path.join(root, 'src'), { recursive: true });
    writeFileSync(
      path.join(root, 'src', 'a.ts'),
      '// eslint-disable-next-line\nfoo();\n',
    );
    const exec = gitExec({
      'merge-base': 'BASESHA\n',
      'diff BASESHA': [
        '+++ b/src/a.ts',
        '@@ -1,0 +1,1 @@',
        '+// eslint-disable-next-line',
      ].join('\n'),
    });
    expect(
      await runCommand('gate', ['--mode=commit'], dependencies({ exec })),
    ).toBe(0);
  });

  it('also forwards sanctions from the pretooluse gate', async () => {
    // The pretooluse path forwards the list independently of --mode=commit;
    // kills the same dropped-forwarding mutant on that second call site.
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({
        sanctionedSuppressions: [
          {
            key: 'src/a.ts|eslint-disable|// eslint-disable-next-line',
            reason: 'reviewed and approved for this fixture',
          },
        ],
      }),
    );
    const exec = gitExec({
      'merge-base': 'BASESHA\n',
      'diff BASESHA': [
        '+++ b/src/a.ts',
        '@@ -1,0 +1,1 @@',
        '+// eslint-disable-next-line',
      ].join('\n'),
    });
    await runCommand(
      'gate',
      ['--mode=pretooluse', '--dialect=copilot'],
      dependencies({
        exec,
        readStdin: () =>
          Promise.resolve(preToolUseStdin('bash', 'git commit -m x')),
      }),
    );
    expect(out.join('')).toBe('');
  });
});

/** git fake for sanctions-check: merge-base resolves, `git show` returns the
base revision of the policy file. Records calls for argv/cwd assertions. */
function sanctionsExec(
  baseConfig: string | null,
  mergeBase: ExecResult = ok('BASESHA\n'),
  showCode = 0,
): { exec: Exec; calls: { args: string[]; cwd: string | undefined }[] } {
  const calls: { args: string[]; cwd: string | undefined }[] = [];
  const exec: Exec = (command, args, execOptions) => {
    calls.push({ args, cwd: execOptions?.cwd });
    if (args[0] === 'merge-base') return Promise.resolve(mergeBase);
    if (args[0] === 'show') {
      return Promise.resolve(
        baseConfig === null
          ? { stdout: '', stderr: 'does not exist', code: 128 }
          : { stdout: baseConfig, stderr: '', code: showCode },
      );
    }
    return Promise.resolve(ok(''));
  };
  return { exec, calls };
}

/** Writes the policy file AND materializes the source each key names, so the
count drift-guard sees a repo whose suppressions match what is declared.
Fixture keys are real auditable lines for the same reason: a synthetic key
no auditor could ever produce would make the drift-guard the thing under
test in every unrelated case. */
function writeRepoConfig(sanctions: unknown[], files: unknown[] = []): void {
  writeFileSync(
    path.join(root, 'guardrails.config.json'),
    JSON.stringify({
      sanctionedSuppressions: sanctions,
      sanctionedFiles: files,
    }),
  );
  const linesByFile = new Map<string, string[]>();
  for (const [key, total] of declaredCounts(sanctions)) {
    const [file, , text] = key.split('|', 3);
    if (file === undefined || text === undefined || total < 1) {
      continue;
    }
    linesByFile.set(file, [
      ...(linesByFile.get(file) ?? []),
      ...Array.from({ length: total }, () => text),
    ]);
  }
  for (const [file, lines] of linesByFile) {
    writeFileSync(path.join(root, file), `${lines.join('\n')}\n`);
  }
}

/** Each sanctioned key's declared count, summed over the entries naming it;
an entry with no count counts once, and one with no key is skipped. */
function declaredCounts(sanctions: unknown[]): Map<string, number> {
  const declared = new Map<string, number>();
  for (const entry of sanctions as { key?: string; count?: number }[]) {
    if (typeof entry.key !== 'string') {
      continue;
    }
    const count = typeof entry.count === 'number' ? entry.count : 1;
    declared.set(entry.key, (declared.get(entry.key) ?? 0) + count);
  }
  return declared;
}

/** git fake where the base branch resolves ONLY as `origin/<branch>` (the CI
checkout shape), or as nothing at all when `resolvable` is empty. */
function baseReferenceExec(resolvable: readonly string[]): {
  exec: Exec;
  calls: string[][];
} {
  const calls: string[][] = [];
  const exec: Exec = (command, args) => {
    calls.push([command, ...args]);
    if (args[0] === 'rev-parse') {
      const reference = args.at(-1) ?? '';
      return Promise.resolve(
        resolvable.some((candidate) => reference.startsWith(candidate))
          ? ok('SHA\n')
          : { stdout: '', stderr: 'fatal: bad revision', code: 128 },
      );
    }
    if (args[0] === 'merge-base') return Promise.resolve(ok('BASESHA\n'));
    if (args[0] === 'show') return Promise.resolve(ok('{}'));
    return Promise.resolve(ok(''));
  };
  return { exec, calls };
}

const REVIEWED_KEY = 'a.ts|cast-any|const value = input as any;';
const REQUESTED_KEY = 'b.ts|cast-any|const other = input as any;';
const REVIEWED = { key: REVIEWED_KEY, reason: 'proven equivalent' };
const REQUESTED = { key: REQUESTED_KEY, reason: 'newly requested' };

describe('runCommand — sanctions-check (CI approval-visibility gate)', () => {
  it('passes in a repo that has no policy file at all', async () => {
    // Raised in review of #103. Before this PR the command read
    // `readConfigText(cwd) ?? ''` and handed that to `parseSanctionsJson`,
    // where `JSON.parse('')` throws and comes back as
    // `malformed: ['config is not valid JSON']` — so an un-scaffolded repo
    // failed this check on every CI run. `sanctionIntegrity` defaults to
    // `'{}'` instead, and this pins that at the CLI boundary rather than only
    // at the unit one: `init` seeds the file today, which is exactly the kind
    // of "unreachable in practice" that stops being true later.
    expect(
      await runCommand(
        'sanctions-check',
        [],
        dependencies({ exec: sanctionsExec('').exec }),
      ),
    ).toBe(0);
    expect(errors.join('')).not.toContain('malformed');
  });

  it('passes when the branch adds no new exemption', async () => {
    writeRepoConfig([REVIEWED]);
    const base = JSON.stringify({ sanctionedSuppressions: [REVIEWED] });
    expect(
      await runCommand(
        'sanctions-check',
        [],
        dependencies({ exec: sanctionsExec(base).exec }),
      ),
    ).toBe(0);
    expect(errors.join('')).toContain('no new diff-auditor exemptions');
  });

  it('passes and prominently prints each newly-granted exemption', async () => {
    // A new grant is informational, not a failure: the PR merge IS the
    // approval, so a required check that failed here would deadlock it.
    writeRepoConfig([REVIEWED, REQUESTED]);
    const base = JSON.stringify({ sanctionedSuppressions: [REVIEWED] });
    expect(
      await runCommand(
        'sanctions-check',
        [],
        dependencies({ exec: sanctionsExec(base).exec }),
      ),
    ).toBe(0);
    const printed = errors.join('');
    expect(printed).toContain(REQUESTED_KEY);
    expect(printed).toContain('newly requested');
    // The converse of the whole-file case: a branch adding only a keyed grant
    // must not be told it granted a whole-file exemption.
    expect(printed).not.toContain('WHOLE-FILE');
    expect(printed).toContain('1 new diff-auditor exemption');
    // The already-approved entry must not be re-reported.
    expect(printed).not.toContain(REVIEWED_KEY);
  });

  it('prints a raised count as a new grant, even though the key already existed', async () => {
    // The headline case a bare key-set diff would miss: the key was already
    // approved, but the branch raises how many occurrences it covers.
    const raised = { ...REVIEWED, count: 2 };
    writeRepoConfig([raised]);
    const base = JSON.stringify({ sanctionedSuppressions: [REVIEWED] });
    expect(
      await runCommand(
        'sanctions-check',
        [],
        dependencies({ exec: sanctionsExec(base).exec }),
      ),
    ).toBe(0);
    const printed = errors.join('');
    expect(printed).toContain(REVIEWED_KEY);
    expect(printed).toContain('count: 2');
  });

  it('treats every entry as newly granted when the base has no policy file, and still passes', async () => {
    writeRepoConfig([REVIEWED]);
    expect(
      await runCommand(
        'sanctions-check',
        [],
        dependencies({ exec: sanctionsExec(null).exec }),
      ),
    ).toBe(0);
    expect(errors.join('')).toContain(REVIEWED_KEY);
  });

  it('fails and names each malformed entry in the head config', async () => {
    writeRepoConfig([REVIEWED, { key: 'c.ts|cast-any|const z = q as any;' }]);
    const base = JSON.stringify({ sanctionedSuppressions: [] });
    expect(
      await runCommand(
        'sanctions-check',
        [],
        dependencies({ exec: sanctionsExec(base).exec }),
      ),
    ).toBe(1);
    const printed = errors.join('');
    expect(printed).toContain('missing reason');
    expect(printed).toContain('malformed');
    // The summary sentence, which only the trailing stderr call emits -- the
    // per-entry violations above carry the word 'malformed' on their own, so
    // asserting that alone left the summary untested.
    expect(printed).toContain('fix before merging');
  });

  it('fails on a non-integer or non-positive count', async () => {
    writeRepoConfig([{ ...REVIEWED, count: 0 }]);
    const base = JSON.stringify({ sanctionedSuppressions: [] });
    expect(
      await runCommand(
        'sanctions-check',
        [],
        dependencies({ exec: sanctionsExec(base).exec }),
      ),
    ).toBe(1);
    expect(errors.join('')).toContain('count must be a positive integer');
  });

  it('does not report a new grant when the head config is malformed', async () => {
    // Malformed-entry failure is the ONLY failure mode; it must not also spend
    // effort computing (or printing) grants from a config it is rejecting.
    writeRepoConfig([REQUESTED, { key: 'c.ts|cast-any|z' }]);
    const base = JSON.stringify({ sanctionedSuppressions: [] });
    await runCommand(
      'sanctions-check',
      [],
      dependencies({ exec: sanctionsExec(base).exec }),
    );
    expect(errors.join('')).not.toContain('newly requested');
  });
});

describe('sanctions-check git plumbing', () => {
  it('resolves the merge-base and reads the policy file at that revision', async () => {
    // Kills the argv/cwd/trim mutants: a lost `.trim()` yields the ref
    // "BASESHA\n:guardrails.config.json", and a dropped cwd reads the wrong repo.
    writeRepoConfig([REVIEWED]);
    const base = JSON.stringify({ sanctionedSuppressions: [REVIEWED] });
    const { exec, calls } = sanctionsExec(base);
    await runCommand('sanctions-check', [], dependencies({ exec }));
    const mergeBaseCall = calls.find((call) => call.args[0] === 'merge-base');
    const showCall = calls.find((call) => call.args[0] === 'show');
    expect(mergeBaseCall?.args).toEqual(['merge-base', 'main', 'HEAD']);
    expect(mergeBaseCall?.cwd).toBe(root);
    expect(showCall?.args).toEqual(['show', 'BASESHA:guardrails.config.json']);
    expect(showCall?.cwd).toBe(root);
  });

  it('falls back to the base branch when merge-base fails or is empty', async () => {
    // Kills the `code === 0 && sha` conditional/logical/equality mutants: each
    // would use a bogus (or empty) ref instead of the branch name.
    writeRepoConfig([REVIEWED]);
    const base = JSON.stringify({ sanctionedSuppressions: [REVIEWED] });

    const failed = sanctionsExec(base, {
      stdout: 'noise\n',
      stderr: '',
      code: 1,
    });
    await runCommand(
      'sanctions-check',
      [],
      dependencies({ exec: failed.exec }),
    );
    expect(failed.calls.find((call) => call.args[0] === 'show')?.args).toEqual([
      'show',
      'main:guardrails.config.json',
    ]);

    const empty = sanctionsExec(base, ok('   \n'));
    await runCommand('sanctions-check', [], dependencies({ exec: empty.exec }));
    expect(empty.calls.find((call) => call.args[0] === 'show')?.args).toEqual([
      'show',
      'main:guardrails.config.json',
    ]);
  });

  it('ignores the base file contents when git show fails', async () => {
    // Kills `base.code === 0 ? parse : []` -> true. A failed `git show` may
    // still print stdout; trusting it would treat REVIEWED as already known
    // (base === head) instead of reporting it as a new grant.
    writeRepoConfig([REVIEWED]);
    const { exec } = sanctionsExec(
      JSON.stringify({ sanctionedSuppressions: [REVIEWED] }),
      ok('BASESHA\n'),
      128,
    );
    expect(
      await runCommand('sanctions-check', [], dependencies({ exec })),
    ).toBe(0);
    expect(errors.join('')).toContain(REVIEWED_KEY);
  });
});

function execRecorder(): { exec: Exec; calls: string[][] } {
  const calls: string[][] = [];
  const exec: Exec = (command, args) => {
    calls.push([command, ...args]);
    return Promise.resolve(ok(''));
  };
  return { exec, calls };
}

// The PostToolUse hook entry point. It runs on every edit in a guarded session,
// and had no test at all: stryker reported its whole body as NoCoverage, which
// the mutation gate did not flag before this change.
describe('autofix command', () => {
  it('runs eslint --fix on every TypeScript file in a Codex apply_patch', async () => {
    const { exec, calls } = execRecorder();
    const command = [
      '*** Begin Patch',
      '*** Update File: src/a.ts',
      '*** Add File: src/b.tsx',
      '*** Update File: README.md',
      '*** End Patch',
    ].join('\n');
    await runCommand(
      'autofix',
      [],
      dependencies({
        exec,
        readStdin: () =>
          Promise.resolve(
            JSON.stringify({
              cwd: root,
              tool_name: 'apply_patch',
              tool_input: { command },
            }),
          ),
      }),
    );
    const eslintCall = calls.find(
      (call) => call[0]?.includes('eslint') === true,
    );
    expect(eslintCall).toContain('src/a.ts');
    expect(eslintCall).toContain('src/b.tsx');
    expect(eslintCall).not.toContain('README.md');
  });

  it('runs eslint --fix on the file a string patch names (#353)', async () => {
    const { exec, calls } = execRecorder();
    await runCommand(
      'autofix',
      [],
      dependencies({
        exec,
        readStdin: () =>
          Promise.resolve(
            JSON.stringify({
              cwd: root,
              tool_name: 'Edit',
              tool_input:
                '*** Begin Patch\n*** Add File: src/patched.ts\n+x\n*** End Patch\n',
            }),
          ),
      }),
    );
    const eslintCall = calls.find(
      (call) => call[0]?.includes('eslint') === true,
    );
    expect(eslintCall).toContain('--fix');
    expect(eslintCall).toContain('src/patched.ts');
  });

  it('runs eslint --fix on the edited file named by the hook payload', async () => {
    const { exec, calls } = execRecorder();
    const stdin = JSON.stringify({
      cwd: root,
      tool_name: 'Edit',
      tool_input: { file_path: 'src/edited.ts' },
    });
    const code = await runCommand(
      'autofix',
      [],
      dependencies({ exec, readStdin: () => Promise.resolve(stdin) }),
    );
    expect(code).toBe(0);
    const eslintCall = calls.find(
      (call) => call[0]?.includes('eslint') === true,
    );
    expect(eslintCall).toBeDefined();
    expect(eslintCall).toContain('--fix');
    expect(eslintCall).toContain('src/edited.ts');
  });

  // Asserts on the ESLINT call rather than an empty exec log: every command now
  // resolves the repository root first, and outside a repository (this tmpdir)
  // that falls back through `git rev-parse --show-toplevel`. The claim being
  // pinned is unchanged — autofix spawns no linter when there is nothing to
  // lint.
  it('runs nothing when the hook payload carries no file path', async () => {
    const { exec, calls } = execRecorder();
    const stdin = JSON.stringify({ cwd: root, tool_name: 'Bash' });
    const code = await runCommand(
      'autofix',
      [],
      dependencies({ exec, readStdin: () => Promise.resolve(stdin) }),
    );
    expect(code).toBe(0);
    expect(
      calls.find((call) => call[0]?.includes('eslint') === true),
    ).toBeUndefined();
  });

  it('runs nothing when the edited file is not TypeScript', async () => {
    // Paired with the positive case above so an autofix that silently stopped
    // running eslint entirely would still fail this file.
    const { exec, calls } = execRecorder();
    const stdin = JSON.stringify({
      cwd: root,
      tool_input: { file_path: 'README.md' },
    });
    const code = await runCommand(
      'autofix',
      [],
      dependencies({ exec, readStdin: () => Promise.resolve(stdin) }),
    );
    expect(code).toBe(0);
    expect(
      calls.find((call) => call[0]?.includes('eslint') === true),
    ).toBeUndefined();
  });

  it("resolves eslint from the payload cwd's local bin, not the process cwd", async () => {
    // Two things at once, because they can only fail together: the payload
    // `cwd` wins over `deps.cwd` as the repo root, AND the repo-local
    // node_modules/.bin binary is preferred over a bare PATH lookup. A local
    // bin is planted under the payload root only — so a resolver that used
    // `deps.cwd` would fall back to the bare name and fail this.
    const { exec, calls } = execRecorder();
    const payloadRoot = path.join(root, 'nested');
    const localBin = path.join(payloadRoot, 'node_modules', '.bin');
    mkdirSync(localBin, { recursive: true });
    const binName = process.platform === 'win32' ? 'eslint.cmd' : 'eslint';
    writeFileSync(path.join(localBin, binName), '');
    const stdin = JSON.stringify({
      cwd: payloadRoot,
      tool_input: { file_path: 'src/edited.ts' },
    });
    await runCommand(
      'autofix',
      [],
      dependencies({ exec, readStdin: () => Promise.resolve(stdin) }),
    );
    const eslintCall = calls.find(
      (call) => call[0]?.includes('eslint') === true,
    );
    expect(eslintCall?.[0]).toBe(path.join(localBin, binName));
  });
});

/**
The worktrees session `sid` is recorded as having edited, kept at `sessionRoot`.
*/
function editedWorktreesAt(sessionRoot: string): string[] {
  return loadEditedWorktrees(stateDirectory(sessionRoot), 'sid');
}

describe('autofix records the worktrees the main thread edited (#334)', () => {
  /**
  The Stop gate anchors on the session root (#175), so a worktree the main
  thread edited itself would go unchecked. `autofix` runs after every
  landed Edit or Write, and records it.
  */
  let lane: string;

  beforeEach(() => {
    mkdirSync(path.join(root, '.git'));
    lane = linkWorktree(
      path.join(root, '.git'),
      path.join(root, '.claude', 'worktrees', 'lane'),
      'lane',
    );
  });

  function editStdin(
    file: string,
    extra: Record<string, unknown> = {},
  ): string {
    return JSON.stringify({
      session_id: 'sid',
      cwd: lane,
      tool_name: 'Edit',
      tool_input: { file_path: file },
      ...extra,
    });
  }

  it('records a worktree a root session edited', async () => {
    await runCommand(
      'autofix',
      [],
      dependencies({
        env: { CLAUDE_PROJECT_DIR: root },
        readStdin: () =>
          Promise.resolve(editStdin(path.join(lane, 'src', 'a.ts'))),
      }),
    );

    expect(editedWorktreesAt(root)).toEqual([realpathSync(lane)]);
  });

  it('reads a relative path from the payload cwd', async () => {
    await runCommand(
      'autofix',
      [],
      dependencies({
        env: { CLAUDE_PROJECT_DIR: root },
        readStdin: () => Promise.resolve(editStdin('src/a.ts')),
      }),
    );

    expect(editedWorktreesAt(root)).toEqual([realpathSync(lane)]);
  });

  it("records nothing for a subagent's edit", async () => {
    await runCommand(
      'autofix',
      [],
      dependencies({
        env: { CLAUDE_PROJECT_DIR: root },
        readStdin: () =>
          Promise.resolve(
            editStdin(path.join(lane, 'a.ts'), {
              agent_id: 'lane',
              agent_type: 'general-purpose',
            }),
          ),
      }),
    );

    expect(editedWorktreesAt(root)).toEqual([]);
  });

  it('records nothing when CLAUDE_PROJECT_DIR is unset', async () => {
    await runCommand(
      'autofix',
      [],
      dependencies({
        readStdin: () => Promise.resolve(editStdin(path.join(lane, 'a.ts'))),
      }),
    );

    expect(editedWorktreesAt(root)).toEqual([]);
  });

  it('leaves no record for a Read, which only the PreToolUse hook sees', async () => {
    await runCommand(
      'scope-check',
      [],
      dependencies({
        env: { CLAUDE_PROJECT_DIR: root },
        readStdin: () =>
          Promise.resolve(
            JSON.stringify({
              session_id: 'sid',
              cwd: lane,
              tool_name: 'Read',
              tool_input: { file_path: path.join(lane, 'a.ts') },
            }),
          ),
      }),
    );

    expect(editedWorktreesAt(root)).toEqual([]);
  });

  it("records under an ancestor's install, and spawns no eslint there", async () => {
    // A nested worktree with no install of its own runs the session root's
    // copy, which is exactly the worktree this record exists for.
    const { exec, calls } = execRecorder();
    await runCommand('autofix', [], {
      ...ancestorInstall(editStdin(path.join(lane, 'a.ts'))),
      exec,
      env: { CLAUDE_PROJECT_DIR: root },
    });

    expect(editedWorktreesAt(root)).toEqual([realpathSync(lane)]);
    expect(
      calls.find((call) => call[0]?.includes('eslint') === true),
    ).toBeUndefined();
  });
});

describe('gate --mode=commit enforcement', () => {
  it('exits 1 on a blocking violation when enforcement is block', async () => {
    const code = await runCommand(
      'gate',
      ['--mode=commit'],
      blockingCommitDependencies('block'),
    );
    expect(code).toBe(1);
    expect(errors.join('')).not.toContain('enforcement: warn');
  });

  it('exits 0 when enforcement is warn, but still prints the violations', async () => {
    const code = await runCommand(
      'gate',
      ['--mode=commit'],
      blockingCommitDependencies('warn'),
    );
    expect(code).toBe(0);
    const output = errors.join('');
    expect(output).toContain('not blocking (enforcement: warn)');
    // A passing exit code must never be mistakable for a clean gate.
    expect(output).toContain('no-console');
  });
});

/** As blockingCommitDeps, plus the preToolUse hook payload that gets past the
command's shell-tool + git-commit self-filter. */
function blockingPreToolUseDependencies(
  enforcement: 'warn' | 'block',
): CliDependencies {
  const base = blockingCommitDependencies(enforcement);
  return {
    ...base,
    readStdin: () =>
      Promise.resolve(
        JSON.stringify({
          cwd: root,
          tool_name: 'bash',
          tool_input: { command: 'git commit -m x' },
        }),
      ),
  };
}

describe('gate --mode=pretooluse enforcement', () => {
  it('emits a deny payload when enforcement is block', async () => {
    await runCommand(
      'gate',
      ['--mode=pretooluse'],
      blockingPreToolUseDependencies('block'),
    );
    expect(out.join('')).toContain('deny');
  });

  it('writes feedback to stderr and emits no deny payload when enforcement is warn', async () => {
    await runCommand(
      'gate',
      ['--mode=pretooluse'],
      blockingPreToolUseDependencies('warn'),
    );
    // A deny payload IS the block in both hook dialects, so there is no
    // allow-with-message channel: stdout must stay empty.
    expect(out.join('')).toBe('');
    const output = errors.join('');
    expect(output).toContain('not blocking (enforcement: warn)');
    // Counts alone would leave a zero-exit hook mistakable for a clean gate, so
    // this path prints the same per-violation detail its commit-gate sibling
    // does, and the same pointer at the setting that makes it enforce.
    expect(output).toContain('src/foo.ts:1 [no-console] Unexpected console.');
    expect(output).toContain('"enforcement": "block"');
    // The summary line itself, distinct from the per-violation detail above
    // and from the not-blocking note below it: dropping it would leave the
    // reader the findings and the policy but not the verdict.
    expect(output).toContain('violation(s)');
  });

  it('denies with a wait, not a spawn, when a Stop-rung fixer holds the file', async () => {
    // The cross-rung collision (#76) seen from the other side: this is the
    // surface an agent committing through Bash reads, and an unqualified
    // "spawn the fixer" here is how the second fixer gets into the file.
    const directory = stateDirectory(root);
    mkdirSync(directory, { recursive: true });
    saveLeases(directory, [
      {
        owner: 'stop:sid',
        manifestPath: '.guardrails/state/sid.last.json',
        fixerAgent: 'guardrail-fixer-thorough',
        files: ['src/foo.ts'],
        grantedAt: Date.now(),
        deferrals: 0,
      },
    ]);

    await runCommand(
      'gate',
      ['--mode=pretooluse'],
      blockingPreToolUseDependencies('block'),
    );

    const reason = out.join('');
    expect(reason).toContain('sid.last.json');
    expect(reason).toContain('guardrail-fixer-thorough');
    expect(reason).toContain('src/foo.ts');
    expect(reason).toContain('commit again');
    expect(reason).not.toContain('Spawn the');
  });
});

/**
A repo whose commit gate raises `guardrails/clone-reshaped` (#287), plus a
no-console error that waits: a recorded group of `src/a.ts` and `src/b.ts`
whose `src/a.ts` copy git reports edited inside its span, and a dupes
report that no longer holds the group.
*/
function reshapedCommitDependencies(
  enforcement: 'warn' | 'block',
  eslintMessages: readonly object[] = [
    {
      ruleId: 'no-console',
      severity: 2,
      message: 'Unexpected console.',
      line: 1,
    },
  ],
  /**
  One recorded group per entry, each already reported or not: a reported
  group is released (#298).
  */
  reported: readonly boolean[] = [false],
): CliDependencies {
  writeFileSync(
    path.join(root, 'guardrails.config.json'),
    JSON.stringify({
      baseBranch: 'main',
      enforcement,
      analyzers: {
        dupes: 'required',
        tsc: 'off',
        stryker: 'off',
        knip: 'off',
        'dependency-cruiser': 'off',
      },
    }),
  );
  mkdirSync(path.join(root, 'src'), { recursive: true });
  writeFileSync(path.join(root, 'src', 'a.ts'), 'one\nTWO\nthree\n');
  writeFileSync(path.join(root, 'src', 'b.ts'), 'one\ntwo\nthree\n');
  saveCloneRecord(
    stateDirectory(root),
    'nosession-commit',
    reported.map((isReported) => ({
      lineCount: 3,
      isReported,
      instances: [
        { file: 'src/a.ts', start: 1, end: 3, blob: 'OLD' },
        { file: 'src/b.ts', start: 1, end: 3, blob: 'SAME' },
      ],
    })),
  );
  const eslintJson = JSON.stringify([
    { filePath: path.join(root, 'src/a.ts'), messages: eslintMessages },
  ]);
  const answers: Record<string, string> = {
    'git hash-object -w -- src/a.ts': 'NEW\n',
    'git hash-object -w -- src/b.ts': 'SAME\n',
    'git diff --no-color --no-ext-diff -U0 OLD NEW':
      '@@ -2 +2 @@\n-two\n+TWO\n',
    'git cat-file -p OLD': 'one\ntwo\nthree\n',
  };
  const exec: Exec = (command, args) => {
    const line = [command, ...args].join(' ');
    const answer = answers[line];
    if (answer !== undefined) return Promise.resolve(ok(answer));
    if (line.includes('--name-only')) return Promise.resolve(ok('src/a.ts'));
    if (line.includes('eslint')) return Promise.resolve(ok(eslintJson));
    if (line.includes('fallow dupes')) {
      return Promise.resolve(
        ok(JSON.stringify({ kind: 'dupes', clone_groups: [] })),
      );
    }
    return Promise.resolve(ok(''));
  };
  return dependencies({ exec });
}

/**
The pointer both commit surfaces give for that block.
*/
const RESHAPED_POINTER =
  'guardrails: 2 guardrails/clone-reshaped finding(s) written to ' +
  '.guardrails/state/nosession-commit.last.json: these blocks were edited ' +
  'until the duplication detector stopped matching, and the copies are ' +
  'still there. Read that manifest and resolve them yourself; do NOT spawn ' +
  'a fixer. Extract the shared code and call it from every copy, make one ' +
  'site call the other, or delete a copy. If the similarity is accidental, ' +
  'restore the original and ask the developer for a sanction; `npx --no-install guardrails-core ' +
  'sanction --from=<manifest>` derives it from the next block’s manifest, ' +
  'not this one. 1 other finding(s) are held back and will be reported on the next commit ' +
  'attempt. Then commit again.';

describe('a commit block holding clone-reshaped goes to the main agent (#287)', () => {
  it('gate --mode=commit prints the direct pointer and names no fixer', async () => {
    const code = await runCommand(
      'gate',
      ['--mode=commit'],
      reshapedCommitDependencies('block'),
    );

    expect(code).toBe(1);
    const output = errors.join('');
    expect(output).toContain(`${RESHAPED_POINTER}\n`);
    expect(output).not.toContain('guardrail-fixer');
    // Every finding is still printed for the developer.
    expect(output).toContain('[no-console]');
    expect(output).toContain('[guardrails/clone-reshaped]');
  });

  it('names no findings held back when there are none', async () => {
    await runCommand(
      'gate',
      ['--mode=commit'],
      reshapedCommitDependencies('block', []),
    );

    expect(errors.join('')).toContain(
      'manifest, not this one. Then commit again.\n',
    );
    expect(errors.join('')).not.toContain('other finding(s)');
  });

  it('gate --mode=commit still exits 0 under enforcement: warn', async () => {
    const code = await runCommand(
      'gate',
      ['--mode=commit'],
      reshapedCommitDependencies('warn'),
    );

    expect(code).toBe(0);
    expect(errors.join('')).toContain(RESHAPED_POINTER);
    expect(errors.join('')).toContain('not blocking (enforcement: warn)');
  });

  it('gate --mode=pretooluse denies with the direct pointer and names no fixer', async () => {
    await runCommand('gate', ['--mode=pretooluse'], {
      ...reshapedCommitDependencies('block'),
      readStdin: () =>
        Promise.resolve(
          JSON.stringify({
            cwd: root,
            tool_name: 'bash',
            tool_input: { command: 'git commit -m x' },
          }),
        ),
    });

    const payload = out.join('');
    expect(payload).toContain('deny');
    expect(payload).toContain(JSON.stringify(RESHAPED_POINTER).slice(1, -1));
    expect(payload).not.toContain('guardrail-fixer');
  });

  it('gate --mode=pretooluse allows under enforcement: warn, saying the pointer on stderr', async () => {
    await runCommand('gate', ['--mode=pretooluse'], {
      ...reshapedCommitDependencies('warn'),
      readStdin: () =>
        Promise.resolve(
          JSON.stringify({
            cwd: root,
            tool_name: 'bash',
            tool_input: { command: 'git commit -m x' },
          }),
        ),
    });

    expect(out.join('')).toBe('');
    expect(errors.join('')).toContain(RESHAPED_POINTER);
    expect(errors.join('')).toContain('not blocking (enforcement: warn)');
  });
});

/**
What the commit gate says when it releases the reshaped group's two findings.
*/
const RELEASE_LINE =
  'guardrails: released 2 clone-reshaped finding(s) reported on the ' +
  'previous attempt: src/a.ts:1, src/b.ts:1';

/**
`gate --mode=pretooluse` in `dialect` on an agent's `git commit`.
*/
async function preToolUseCommit(
  base: CliDependencies,
  dialect: Dialect = 'claude',
): Promise<void> {
  await runCommand('gate', ['--mode=pretooluse', `--dialect=${dialect}`], {
    ...base,
    readStdin: () =>
      Promise.resolve(
        JSON.stringify({
          cwd: root,
          tool_name: 'bash',
          tool_input: { command: 'git commit -m x' },
        }),
      ),
  });
}

/**
The deny reason in a PreToolUse payload of either shape.
*/
function preToolUseReason(payload: string): unknown {
  const parsed: unknown = JSON.parse(payload);
  if (!isRecord(parsed)) return undefined;
  const nested = parsed.hookSpecificOutput;
  return isRecord(nested)
    ? nested.permissionDecisionReason
    : parsed.permissionDecisionReason;
}

/**
The end of `reason` as long as a blank line and the release line.
*/
function releaseSuffix(reason: unknown): string {
  return String(reason).slice(-(RELEASE_LINE.length + 2));
}

describe('the clone release line reaches the agent through PreToolUse (#298)', () => {
  beforeEach(() => {
    // The gate also writes the line to the real stderr, for a terminal.
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('allows a Claude commit that released findings, carrying the line as context', async () => {
    await preToolUseCommit(reshapedCommitDependencies('block', [], [true]));

    expect(out.join('')).toBe(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          additionalContext: RELEASE_LINE,
        },
      }),
    );
    expect(out.join('')).not.toContain('permissionDecision');
  });

  it('stays silent on a Claude pass that released nothing', async () => {
    await preToolUseCommit(reshapedCommitDependencies('block', [], []));

    expect(out.join('')).toBe('');
    expect(errors.join('')).toBe('');
  });

  it.each<Dialect>(['copilot', 'codex'])(
    'stays silent on a %s pass that released findings: it has no channel',
    async (dialect) => {
      await preToolUseCommit(
        reshapedCommitDependencies('block', [], [true]),
        dialect,
      );

      expect(out.join('')).toBe('');
    },
  );

  it.each<Dialect>(['claude', 'copilot', 'codex'])(
    'adds the line to the reason of a %s deny for something else',
    async (dialect) => {
      await preToolUseCommit(
        reshapedCommitDependencies('block', undefined, [true]),
        dialect,
      );

      const reason = preToolUseReason(out.join(''));
      expect(reason).toEqual(expect.stringContaining('guardrail-fixer'));
      expect(releaseSuffix(reason)).toBe(`\n\n${RELEASE_LINE}`);
    },
  );

  it('adds nothing to the reason of a deny that released nothing', async () => {
    await preToolUseCommit(reshapedCommitDependencies('block'));

    expect(preToolUseReason(out.join(''))).toBe(RESHAPED_POINTER);
  });

  it('adds the line to the reason of a deny that hands a reshape to the main agent', async () => {
    await preToolUseCommit(
      reshapedCommitDependencies('block', [], [false, true]),
    );

    const reason = preToolUseReason(out.join(''));
    expect(reason).toEqual(expect.stringContaining('do NOT spawn a fixer'));
    expect(releaseSuffix(reason)).toBe(`\n\n${RELEASE_LINE}`);
  });
});

/**
Mock exec that returns a killed signal for merge-base, ok otherwise.
*/
const unreadableDiffExec: Exec = (command, args) => {
  const line = [command, ...args].join(' ');
  if (line.includes('merge-base')) {
    return Promise.resolve({
      stdout: '',
      stderr: '',
      code: 0,
      signal: 'SIGTERM' as const,
    });
  }
  return Promise.resolve(ok(''));
};

/** `git merge-base` killed by a signal, exit 0 and empty stdout otherwise: the
unreadable-diff branch of `gate --mode=commit` and `--mode=pretooluse`
(#92). `enforcement` is threaded through like `blockingCommitDependencies`,
but this exercises the FAIL-CLOSED path, which is never softened by it. */
function unreadableDiffDependencies(
  enforcement: 'warn' | 'block',
): CliDependencies {
  writeFileSync(
    path.join(root, 'guardrails.config.json'),
    JSON.stringify({ baseBranch: 'main', enforcement }),
  );
  return dependencies({ exec: unreadableDiffExec });
}

/** As `unreadableDiffDependencies`, plus the preToolUse hook payload that gets
past the command's shell-tool + git-commit self-filter. */
function unreadableDiffPreToolUseDependencies(
  enforcement: 'warn' | 'block',
): CliDependencies {
  const base = unreadableDiffDependencies(enforcement);
  return {
    ...base,
    readStdin: () =>
      Promise.resolve(
        JSON.stringify({
          cwd: root,
          tool_name: 'bash',
          tool_input: { command: 'git commit -m x' },
        }),
      ),
  };
}

describe('gate --mode=commit: the branch diff could not be read (#92)', () => {
  it('exits 1 and reports the kill on stderr when enforcement is block', async () => {
    const code = await runCommand(
      'gate',
      ['--mode=commit'],
      unreadableDiffDependencies('block'),
    );
    expect(code).toBe(1);
    const output = errors.join('');
    expect(output).toContain('git merge-base');
    expect(output).toContain('SIGTERM');
  });

  it('still exits 1 when enforcement is warn: an unreadable diff is not a finding "warn" can soften', async () => {
    const code = await runCommand(
      'gate',
      ['--mode=commit'],
      unreadableDiffDependencies('warn'),
    );
    expect(code).toBe(1);
    // Contrast with `gate --mode=commit enforcement`'s "warn" case above: a
    // real finding trades its block for this note. An unreadable diff has no
    // verdict to trade -- it must never appear here.
    expect(errors.join('')).not.toContain('not blocking (enforcement: warn)');
  });
});

describe('gate --mode=pretooluse: the branch diff could not be read (#92)', () => {
  it('denies, not allows-with-a-warning, when enforcement is block', async () => {
    await runCommand(
      'gate',
      ['--mode=pretooluse'],
      unreadableDiffPreToolUseDependencies('block'),
    );
    const payload = out.join('');
    expect(payload).toContain('deny');
    expect(payload).toContain('SIGTERM');
  });

  it('still denies when enforcement is warn: this rung is never softened (#92)', async () => {
    await runCommand(
      'gate',
      ['--mode=pretooluse'],
      unreadableDiffPreToolUseDependencies('warn'),
    );
    // Denied outright, never allowed-through-with-a-warning: this rung stands
    // in front of the agent's own `git commit`, and `warn` governs only the
    // findings a gate actually made -- not the absence of a verdict.
    expect(out.join('')).toContain('deny');
    expect(errors.join('')).not.toContain('not blocking (enforcement: warn)');
  });
});

describe('sanctions-check base branch resolution', () => {
  // In a GitHub Actions PR checkout the base branch exists only as
  // `origin/main`. An unresolved merge-base would make EVERY entry read as
  // newly granted, turning the one report a reviewer relies on into noise.
  it('takes the merge-base against origin/<branch> when only that resolves', async () => {
    writeRepoConfig([REVIEWED]);
    const { exec, calls } = baseReferenceExec(['origin/main']);
    await runCommand('sanctions-check', [], dependencies({ exec }));
    const mergeBase = calls.find((call) => call[1] === 'merge-base');
    expect(mergeBase).toContain('origin/main');
  });

  it('falls back to the configured branch name when nothing resolves', async () => {
    // Paired with the case above so a fallback that produced `undefined`
    // (rather than the branch name) fails here instead of silently passing.
    writeRepoConfig([REVIEWED]);
    const { exec, calls } = baseReferenceExec([]);
    await runCommand('sanctions-check', [], dependencies({ exec }));
    const mergeBase = calls.find((call) => call[1] === 'merge-base');
    expect(mergeBase).toEqual(['git', 'merge-base', 'main', 'HEAD']);
    expect(mergeBase?.includes('undefined')).toBe(false);
  });
});

describe('sanctions-check count drift-guard', () => {
  it('fails and names each entry whose declared count exceeds the source', async () => {
    // The stale-config case: a refactor deleted one of two suppressed sites
    // without touching the policy file, over-provisioning the budget.
    writeRepoConfig([{ ...REVIEWED, count: 2 }]);
    writeFileSync(path.join(root, 'a.ts'), 'const value = input as any;\n');
    const code = await runCommand(
      'sanctions-check',
      [],
      dependencies({ exec: sanctionsExec('{}').exec }),
    );
    expect(code).toBe(1);
    const printed = errors.join('');
    expect(printed).toContain(`${REVIEWED_KEY}: declared 2, found 1`);
    expect(printed).toContain('no longer match the source');
  });

  it('passes when every declared count matches, and still reports grants', async () => {
    // Paired with the case above so a guard that always failed — or never ran —
    // is caught rather than passing silently.
    writeRepoConfig([{ ...REVIEWED, count: 2 }]);
    const code = await runCommand(
      'sanctions-check',
      [],
      dependencies({ exec: sanctionsExec('{}').exec }),
    );
    expect(code).toBe(0);
    expect(errors.join('')).not.toContain('no longer match the source');
  });

  it('does not read a source file outside the repo to satisfy a count', async () => {
    // A key that escapes the repo must read as ABSENT, not be followed. The
    // escape target really exists and really contains the suppression, so a
    // reader without the containment guard would find it and report no drift.
    const escapee = path.join(root, '..', 'guardrails-escape-probe.ts');
    writeFileSync(escapee, 'const value = input as any;\n');
    try {
      const key =
        '../guardrails-escape-probe.ts|cast-any|const value = input as any;';
      writeFileSync(
        path.join(root, 'guardrails.config.json'),
        JSON.stringify({
          sanctionedSuppressions: [{ key, reason: 'escapes the repo' }],
        }),
      );
      const code = await runCommand(
        'sanctions-check',
        [],
        dependencies({ exec: sanctionsExec('{}').exec }),
      );
      expect(code).toBe(1);
      expect(errors.join('')).toContain('declared 1, found 0');
    } finally {
      rmSync(escapee, { force: true });
    }
  });
});

/** A granted Stryker region in `m.ts`, with the source written by hand so the
directives sit where the test means them to. */
function writeMutationGrant(lines: readonly string[]): void {
  writeFileSync(
    path.join(root, 'guardrails.config.json'),
    JSON.stringify({
      sanctionedSuppressions: [
        {
          key: 'm.ts|mutation-suppress|// Stryker disable BlockStatement',
          reason: 'proven equivalent',
        },
        {
          key: 'm.ts|mutation-suppress|// Stryker restore BlockStatement',
          reason: 'closes the region above',
        },
      ],
    }),
  );
  writeFileSync(path.join(root, 'm.ts'), `${lines.join('\n')}\n`);
}

describe('sanctions-check placement guard', () => {
  it('fails on a restore that binds to nothing, naming the fail-open', async () => {
    // The 21-mutant bug: the restore sits after the last statement of the
    // block, never attaches, and the disable runs to end of file — at a green
    // mutation score, which is why nothing else catches it.
    writeMutationGrant([
      'export function one(): number {',
      '  // Stryker disable BlockStatement',
      '  const a = 1;',
      '  return a;',
      '  // Stryker restore BlockStatement',
      '}',
    ]);

    const code = await runCommand(
      'sanctions-check',
      [],
      dependencies({ exec: sanctionsExec('{}').exec }),
    );

    expect(code).toBe(1);
    const printed = errors.join('');
    expect(printed).toContain('m.ts:5');
    expect(printed).toContain('runs to end of file');
    expect(printed).toContain('no longer cover what they were granted for');
  });

  it('fails on a region disable with no restore, naming the range it covers', async () => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({
        sanctionedSuppressions: [
          {
            key: 'm.ts|mutation-suppress|// Stryker disable BlockStatement',
            reason: 'proven equivalent',
          },
        ],
      }),
    );
    writeFileSync(
      path.join(root, 'm.ts'),
      ['// Stryker disable BlockStatement', 'export const a = 1;', ''].join(
        '\n',
      ),
    );

    const code = await runCommand(
      'sanctions-check',
      [],
      dependencies({ exec: sanctionsExec('{}').exec }),
    );

    expect(code).toBe(1);
    expect(errors.join('')).toContain('covers lines 1-3, to end of file');
  });

  it('passes a correctly placed region, and still reports the grants', async () => {
    // Paired with the failures above so a guard that always fired — or never
    // ran — is caught rather than passing silently.
    writeMutationGrant([
      'export function one(): number {',
      '  // Stryker disable BlockStatement',
      '  const a = 1;',
      '  // Stryker restore BlockStatement',
      '  return a;',
      '}',
    ]);

    const code = await runCommand(
      'sanctions-check',
      [],
      dependencies({ exec: sanctionsExec('{}').exec }),
    );

    expect(code).toBe(0);
    const printed = errors.join('');
    expect(printed).not.toContain('no longer cover what they were granted for');
    expect(printed).toContain('2 new diff-auditor exemption');
  });
});

/**
A CLI path that is in no test's repository.
*/
const ELSEWHERE_CLI = path.join(
  tmpdir(),
  'guardrails-elsewhere',
  'node_modules',
  'guardrails-core',
  'dist',
  'cli.mjs',
);

/**
A guardrails-core under `nodeModules` that resolves the way the hook command
imports it, and the real path its `./cli` export lands on.
*/
function writeOwnInstall(nodeModules: string): string {
  const packageRoot = path.join(nodeModules, 'guardrails-core');
  mkdirSync(path.join(packageRoot, 'dist'), { recursive: true });
  writeFileSync(
    path.join(packageRoot, 'package.json'),
    JSON.stringify({
      name: 'guardrails-core',
      exports: { './cli': './dist/cli.mjs' },
    }),
  );
  writeFileSync(path.join(packageRoot, 'dist', 'cli.mjs'), '');
  return realpathSync(path.join(packageRoot, 'dist', 'cli.mjs'));
}

describe('out-of-repo self-check', () => {
  it('refuses to run when resolved from outside the repository', async () => {
    // Node's node_modules walk does not stop at the repo, so an install in an
    // ancestor directory satisfies it. Guarding a repo with a version nobody
    // in it chose, silently, is worse than not running.
    mkdirSync(path.join(root, '.git'));
    const outside = path.join(
      path.dirname(root),
      'node_modules',
      'guardrails-core',
      'dist',
      'cli.mjs',
    );

    const code = await runCommand(
      'verify',
      [],
      dependencies({ selfPath: outside }),
    );

    expect(code).not.toBe(0);
    expect(errors.join('')).toContain(outside);
    expect(errors.join('')).toContain(root);
  });

  /**
  The dogfooding finding: in a fresh worktree `npx guardrails-core` ran an
  enclosing checkout's build, and the refusal said only "npm install" -- in
  a checkout that HAD its own install and lacked nothing but the bin link.
  */
  it('says to install when this checkout has no guardrails-core', async () => {
    mkdirSync(path.join(root, '.git'));

    await runCommand('verify', [], dependencies({ selfPath: ELSEWHERE_CLI }));

    const said = errors.join('');
    expect(said).toContain(
      `pointing outside the repo. Run \`npm ci\` in ${root} to install it ` +
        `there, then retry.\n`,
    );
    expect(said).not.toContain('npm rebuild');
  });

  it('says how to reach the copy this checkout already has', async () => {
    mkdirSync(path.join(root, '.git'));
    const own = writeOwnInstall(path.join(root, 'node_modules'));

    await runCommand('verify', [], dependencies({ selfPath: ELSEWHERE_CLI }));

    const said = errors.join('');
    expect(said).toContain(
      `pointing outside the repo. ${root} has its own copy, at ${own}, ` +
        'which this command did not reach: `npx guardrails-core` walks up ' +
        'to an enclosing directory when node_modules/.bin/guardrails-core ' +
        `is missing. Run \`npm rebuild guardrails-core\` in ${root} to ` +
        `create that link, or run \`node ${own}\` directly.\n`,
    );
    expect(said).not.toContain('npm ci');
  });

  it('does not count a linked install that points outside as its own', async () => {
    mkdirSync(path.join(root, '.git'));
    const elsewhere = mkdtempSync(path.join(tmpdir(), 'guardrails-linked-'));
    try {
      writeOwnInstall(elsewhere);
      mkdirSync(path.join(root, 'node_modules'));
      symlinkSync(
        path.join(elsewhere, 'guardrails-core'),
        path.join(root, 'node_modules', 'guardrails-core'),
      );

      await runCommand('verify', [], dependencies({ selfPath: ELSEWHERE_CLI }));

      expect(errors.join('')).toContain(`Run \`npm ci\` in ${root}`);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it('runs normally when resolved from inside the repository', async () => {
    mkdirSync(path.join(root, '.git'));
    const inside = path.join(
      root,
      'node_modules',
      'guardrails-core',
      'dist',
      'cli.mjs',
    );

    const code = await runCommand(
      'verify',
      [],
      dependencies({ selfPath: inside }),
    );

    expect(code).toBe(0);
    expect(errors.join('')).not.toContain('outside');
  });

  it('accepts the installed CLI when the checkout is reached by a directory alias', async () => {
    mkdirSync(path.join(root, '.git'));
    const selfPath = writeOwnInstall(path.join(root, 'node_modules'));
    const alias = root + '-alias';
    symlinkSync(root, alias);
    try {
      const code = await runCommand(
        'verify',
        [],
        dependencies({ cwd: alias, selfPath }),
      );
      expect(code).toBe(0);
      expect(errors.join('')).not.toContain('outside');
    } finally {
      rmSync(alias, { force: true });
    }
  });

  it('skips the check when there is no repository to bound', async () => {
    // Advisory, not authoritative: a non-git directory has no boundary, so the
    // check must degrade to today's behaviour rather than reject a directory
    // it cannot bound. `root` has no .git here.
    const outside = path.join(path.dirname(root), 'elsewhere', 'cli.mjs');

    const code = await runCommand(
      'verify',
      [],
      dependencies({ selfPath: outside }),
    );

    expect(code).toBe(0);
    expect(errors.join('')).not.toContain('outside');
  });

  it('falls back to import.meta.url when selfPath is not injected', async () => {
    // Production-only path: cli.ts is a logic-free wire that must stay out of
    // the mutation gate's diff scope, so it cannot inject selfPath itself.
    // outsideRepoMessage falls back to reading import.meta.url from inside
    // this already-covered module instead. Under vitest that resolves to
    // cli-core.ts's own real source path, so the fixture directory must be
    // this real repository (not a disposable temp directory the way the
    // other tests here use) for that path to land inside the bound.
    const { selfPath: _selfPath, ...withoutSelfPath } = dependencies({
      cwd: process.cwd(),
    });

    const code = await runCommand('verify', [], withoutSelfPath);

    expect(code).toBe(0);
    expect(errors.join('')).not.toContain('outside');
  });
});

describe('runCommand — sanctions-check with whole-file grants', () => {
  const GENERATED = {
    path: 'src/routeTree.gen.ts',
    kind: 'cast-any',
    reason: 'Generated by TanStack Router; never hand-edited.',
  };

  it('prints a new whole-file grant under its own heading', async () => {
    // A path grant is the broader of the two forms -- every occurrence of a
    // kind in a file, forever, with no count bounding it. A reviewer skimming
    // the check output must not have to work out which kind they are
    // approving, so it is labelled rather than mixed in with keyed grants.
    writeRepoConfig([], [GENERATED]);
    const base = JSON.stringify({ sanctionedSuppressions: [] });

    expect(
      await runCommand(
        'sanctions-check',
        [],
        dependencies({ exec: sanctionsExec(base).exec }),
      ),
    ).toBe(0);
    const printed = errors.join('');
    expect(printed).toContain('WHOLE-FILE');
    expect(printed).toContain('src/routeTree.gen.ts');
    expect(printed).toContain('cast-any');
    expect(printed).toContain('never hand-edited');
    // And ONLY that heading: a branch adding no keyed grant must not be told
    // it granted one.
    expect(printed).not.toContain('new diff-auditor exemption(s) granted on');
  });

  it('says nothing new when the grant already exists on the base', async () => {
    writeRepoConfig([], [GENERATED]);
    const base = JSON.stringify({ sanctionedFiles: [GENERATED] });

    expect(
      await runCommand(
        'sanctions-check',
        [],
        dependencies({ exec: sanctionsExec(base).exec }),
      ),
    ).toBe(0);
    expect(errors.join('')).toContain('no new diff-auditor exemptions');
  });

  it('never reports count drift for a whole-file grant', async () => {
    // The defect this grant form exists to remove (#39): a keyed grant's count
    // must match the source exactly, so a generated file forces the adopter to
    // bump a number on every regeneration. Nothing here materialises the file,
    // so a path grant subjected to the drift check would report "declared 1,
    // found 0" and fail the build.
    writeRepoConfig([], [GENERATED]);
    const base = JSON.stringify({ sanctionedFiles: [GENERATED] });

    expect(
      await runCommand(
        'sanctions-check',
        [],
        dependencies({ exec: sanctionsExec(base).exec }),
      ),
    ).toBe(0);
    expect(errors.join('')).not.toContain('no longer match the source');
  });

  it('fails on a malformed whole-file grant rather than ignoring it', async () => {
    // An unknown kind grants nothing while looking exactly like a grant that
    // works. Reported, not dropped in silence.
    writeRepoConfig([], [{ ...GENERATED, kind: 'not-a-kind' }]);

    expect(
      await runCommand(
        'sanctions-check',
        [],
        dependencies({ exec: sanctionsExec(null).exec }),
      ),
    ).toBe(1);
    expect(errors.join('')).toContain('malformed');
  });

  it('reports both grant kinds together when a branch adds each', async () => {
    writeRepoConfig([REQUESTED], [GENERATED]);
    const base = JSON.stringify({ sanctionedSuppressions: [] });

    expect(
      await runCommand(
        'sanctions-check',
        [],
        dependencies({ exec: sanctionsExec(base).exec }),
      ),
    ).toBe(0);
    const printed = errors.join('');
    expect(printed).toContain(REQUESTED_KEY);
    expect(printed).toContain('WHOLE-FILE');
  });
});

function writeToolConfig(tools: unknown[], files: unknown[] = []): void {
  writeFileSync(
    path.join(root, 'guardrails.config.json'),
    JSON.stringify({ fixerTools: tools, sanctionedFiles: files }),
  );
}

describe('runCommand — sanctions-check with fixerTools grants (#319)', () => {
  const DOCS = {
    name: 'mcp__docs__read_page',
    reason: 'The fixers look up our API docs; the server is read-only.',
  };
  const GENERATED = {
    path: 'src/routeTree.gen.ts',
    kind: 'cast-any',
    reason: 'Generated by TanStack Router; never hand-edited.',
  };

  it('prints a new tool grant under its own heading, with name and reason', async () => {
    // A confined fixer may call a granted tool with any input. Review is
    // what approves that, so the grant must never land silently.
    writeToolConfig([DOCS]);
    const base = JSON.stringify({});

    expect(
      await runCommand(
        'sanctions-check',
        [],
        dependencies({ exec: sanctionsExec(base).exec }),
      ),
    ).toBe(0);
    const printed = errors.join('');
    expect(printed).toContain('1 new fixerTools grant(s)');
    expect(printed).toContain(`  - ${DOCS.name}: ${DOCS.reason}\n`);
    expect(printed).not.toContain('no new diff-auditor exemptions');
    expect(printed).not.toContain('WHOLE-FILE');
    expect(printed).not.toContain('new diff-auditor exemption(s) granted on');
  });

  it('says nothing new when the grant already exists on the base', async () => {
    writeToolConfig([DOCS]);
    const base = JSON.stringify({ fixerTools: [DOCS] });

    expect(
      await runCommand(
        'sanctions-check',
        [],
        dependencies({ exec: sanctionsExec(base).exec }),
      ),
    ).toBe(0);
    const printed = errors.join('');
    expect(printed).toContain('no new diff-auditor exemptions');
    expect(printed).not.toContain('fixerTools grant');
  });

  it('reports a tool grant and a whole-file grant together', async () => {
    // One grant of each of two forms: neither may hide the other, and the
    // pair is still something new to report.
    writeToolConfig([DOCS], [GENERATED]);
    const base = JSON.stringify({});

    expect(
      await runCommand(
        'sanctions-check',
        [],
        dependencies({ exec: sanctionsExec(base).exec }),
      ),
    ).toBe(0);
    const printed = errors.join('');
    expect(printed).toContain('1 new fixerTools grant(s)');
    expect(printed).toContain('1 new WHOLE-FILE exemption(s)');
    expect(printed).not.toContain('no new diff-auditor exemptions');
  });

  it('prints no tool heading when the branch grants no tool', async () => {
    writeToolConfig([], [GENERATED]);
    const base = JSON.stringify({});

    expect(
      await runCommand(
        'sanctions-check',
        [],
        dependencies({ exec: sanctionsExec(base).exec }),
      ),
    ).toBe(0);
    const printed = errors.join('');
    expect(printed).toContain('WHOLE-FILE');
    expect(printed).not.toContain('fixerTools');
  });
});

const SUPPRESSED_LINE = 'const parsed = raw as unknown as Report;';
const DERIVED_KEY = `a.ts|cast-any|${SUPPRESSED_LINE}`;

/** A working tree holding one suppression, plus the diff `git diff HEAD`
would report for it. */
function writeSuppressedSource(): Exec {
  writeFileSync(path.join(root, 'a.ts'), `${SUPPRESSED_LINE}\n`);
  const diff = [
    '+++ b/a.ts',
    '@@ -0,0 +1,1 @@',
    `+${SUPPRESSED_LINE}`,
    '',
  ].join('\n');
  return () => Promise.resolve(ok(diff));
}

function cloneSite(file: string, line: number, ruleId = DUPLICATION_RULE) {
  return {
    ruleId,
    file,
    line,
    message: 'Duplicated code',
    severity: 'error',
    fixable: false,
    tool: 'dupes',
  };
}

function fallowAnswering(stdout: string): {
  exec: Exec;
  calls: { command: string; args: string[]; cwd: string | undefined }[];
} {
  const calls: {
    command: string;
    args: string[];
    cwd: string | undefined;
  }[] = [];
  const exec: Exec = (command, args, execOptions) => {
    calls.push({ command, args, cwd: execOptions?.cwd });
    return Promise.resolve(ok(stdout));
  };
  return { exec, calls };
}

describe('runCommand — sanction (derive a grant, install nothing)', () => {
  it('derives the exact key from the working diff', async () => {
    // The argv and cwd are asserted, not just the output: a `git` invoked with
    // no arguments, or outside the repo, would read an unrelated diff and the
    // canned fake would hide it.
    writeSuppressedSource();
    const calls: { args: string[]; cwd: string | undefined }[] = [];
    const diff = [
      '+++ b/a.ts',
      '@@ -0,0 +1,1 @@',
      `+${SUPPRESSED_LINE}`,
      '',
    ].join('\n');
    const exec: Exec = (_command, args, execOptions) => {
      calls.push({ args, cwd: execOptions?.cwd });
      return Promise.resolve(ok(diff));
    };

    expect(await runCommand('sanction', [], dependencies({ exec }))).toBe(0);
    const printed = errors.join('');
    expect(printed).toContain(DERIVED_KEY);
    expect(printed).toContain('sanctionedSuppressions');
    expect(printed).toContain('NOTHING HAS BEEN WRITTEN');
    // The working diff names no clone, so nothing about clones is printed.
    expect(printed).not.toContain('clone');
    expect(calls).toEqual([{ args: ['diff', 'HEAD'], cwd: root }]);
  });

  it('ignores a manifest entry that is not a well-formed violation', async () => {
    // The manifest path is agent-supplied and its contents are just a file on
    // disk. An entry that names the right rule but is missing the fields a
    // violation must carry is not a violation, and deriving a grant from it
    // would present a guess as a derivation.
    writeSuppressedSource();
    writeFileSync(
      path.join(root, 'violations.json'),
      JSON.stringify([
        { ruleId: 'guardrails/added-suppression', file: 'a.ts', line: 1 },
      ]),
    );

    expect(
      await runCommand(
        'sanction',
        ['--from=violations.json'],
        dependencies({ exec: () => Promise.resolve(ok('')) }),
      ),
    ).toBe(0);
    const printed = errors.join('');
    expect(printed).not.toContain(DERIVED_KEY);
    expect(printed).toContain('no suppression');
  });

  it('derives from a blocking manifest when given one', async () => {
    // The delegation path #75 is missing: the agent is blocked with a manifest
    // in hand, and that is what it should be able to hand to the command.
    writeSuppressedSource();
    const manifest = path.join(root, 'violations.json');
    writeFileSync(
      manifest,
      JSON.stringify([
        {
          ruleId: 'guardrails/added-suppression',
          file: 'a.ts',
          line: 1,
          message: 'Forbidden cast-any added during the fix loop',
          severity: 'error',
          fixable: false,
          tool: 'guardrails',
        },
      ]),
    );

    expect(
      await runCommand(
        'sanction',
        ['--from=violations.json'],
        dependencies({
          exec: () => Promise.reject(new Error('must not shell out')),
        }),
      ),
    ).toBe(0);
    expect(errors.join('')).toContain(DERIVED_KEY);
  });

  it('never writes the config, even when it derives an entry', async () => {
    // The command exists BECAUSE an agent must not grant itself an exemption.
    // An install path would be the defect, not the feature.
    const exec = writeSuppressedSource();
    const configPath = path.join(root, 'guardrails.config.json');
    writeFileSync(configPath, JSON.stringify({ baseBranch: 'main' }));

    await runCommand('sanction', [], dependencies({ exec }));

    expect(readFileSync(configPath, 'utf8')).toBe(
      JSON.stringify({ baseBranch: 'main' }),
    );
  });

  it('counts existing grants of the same kind as precedent', async () => {
    // The sentence the agent used to justify SKIPPING the ask has to be the
    // one the command puts in front of it.
    const exec = writeSuppressedSource();
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({
        sanctionedSuppressions: [
          { key: 'b.ts|cast-any|const x = y as any;', reason: 'reviewed' },
          { key: 'c.ts|cast-any|const z = q as any;', reason: 'reviewed' },
        ],
      }),
    );

    await runCommand('sanction', [], dependencies({ exec }));

    expect(errors.join('')).toContain('number 3');
  });

  it('derives nothing for a suppression the config already grants (#299)', async () => {
    // The issue's shape: the entry was approved and added to the working
    // tree's config, and a second run must not ask for it again.
    const exec = writeSuppressedSource();
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({
        sanctionedSuppressions: [{ key: DERIVED_KEY, reason: 'approved' }],
      }),
    );

    expect(await runCommand('sanction', [], dependencies({ exec }))).toBe(0);
    const printed = errors.join('');
    expect(printed).toContain('1 suppression(s) in scope are already covered');
    expect(printed).toContain('Nothing to derive');
    expect(printed).not.toContain('would need a grant');
  });

  it('refuses a space-separated `--from`, rather than quietly reading the diff', async () => {
    // `flag` only recognises `--from=<path>`. Without this, `--from x.json`
    // parses as no flag at all and the command silently falls back to the
    // working diff -- deriving proposals from a DIFFERENT scope than the
    // caller asked for, with nothing to say so. A quiet wrong-mode answer is
    // the exact failure this command exists to remove.
    expect(
      await runCommand(
        'sanction',
        ['--from', 'violations.json'],
        dependencies({ exec: writeSuppressedSource() }),
      ),
    ).toBe(1);
    const printed = errors.join('');
    expect(printed).toContain('--from=');
    expect(printed).not.toContain(DERIVED_KEY);
  });

  it('fails when the named manifest does not exist', async () => {
    expect(
      await runCommand(
        'sanction',
        ['--from=nope.json'],
        dependencies({ exec: writeSuppressedSource() }),
      ),
    ).toBe(1);
    expect(errors.join('')).toContain('nope.json');
  });

  it('refuses a manifest path that escapes the repository', async () => {
    // The path is agent-supplied input, and reading outside the repo on the
    // strength of it is the over-read the scope-lock exists to prevent.
    expect(
      await runCommand(
        'sanction',
        ['--from=../escape.json'],
        dependencies({ exec: writeSuppressedSource() }),
      ),
    ).toBe(1);
    expect(errors.join('')).toContain('outside');
  });

  it('says plainly when nothing in scope needs a grant', async () => {
    expect(
      await runCommand(
        'sanction',
        [],
        dependencies({ exec: () => Promise.resolve(ok('')) }),
      ),
    ).toBe(0);
    expect(errors.join('')).toContain('no suppression');
  });

  describe('from a clone manifest (#365)', () => {
    const FIELDS = ['  alpha?: string;', '  beta?: number;', '}'];
    const DIRECTIVE = '// fallow-ignore-next-line code-duplication';

    function writeClones(): void {
      writeFileSync(
        path.join(root, 'a.ts'),
        ['export interface A {', ...FIELDS, ''].join('\n'),
      );
      writeFileSync(
        path.join(root, 'b.ts'),
        ['export interface B {', ...FIELDS, ''].join('\n'),
      );
      writeFileSync(
        path.join(root, 'clones.json'),
        JSON.stringify([cloneSite('a.ts', 2), cloneSite('b.ts', 2)]),
      );
    }

    const DUPES_REPORT = JSON.stringify({
      clone_groups: [
        {
          instances: [
            { file: 'a.ts', start_line: 2, end_line: 4 },
            { file: 'b.ts', start_line: 2, end_line: 4 },
          ],
          line_count: 3,
        },
      ],
    });

    it('derives the directive, its line and the entry from fallow', async () => {
      writeClones();
      const { exec, calls } = fallowAnswering(DUPES_REPORT);

      expect(
        await runCommand(
          'sanction',
          ['--from=clones.json'],
          dependencies({ exec }),
        ),
      ).toBe(0);
      const printed = errors.join('');
      expect(printed).toContain(
        '    suggested: annotate a.ts:2, leave b.ts:2 bare.\n' +
          '      put this on its own line directly above a.ts:2 ' +
          '(`alpha?: string;`):\n' +
          `          ${DIRECTIVE}\n`,
      );
      expect(printed).toContain(`"key": "a.ts|analyzer-ignore|${DIRECTIVE}"`);
      expect(printed).toContain('NOTHING HAS BEEN WRITTEN');
      // The same config-agnostic call `runDupes` makes, from the repo root.
      expect(calls).toEqual([
        {
          command: expect.stringMatching(/fallow$/),
          args: ['dupes', '--format', 'json', '--quiet'],
          cwd: root,
        },
      ]);
    });

    it('writes neither the config nor the source', async () => {
      writeClones();
      const configPath = path.join(root, 'guardrails.config.json');
      writeFileSync(configPath, JSON.stringify({ baseBranch: 'main' }));
      const before = readFileSync(path.join(root, 'a.ts'), 'utf8');

      await runCommand(
        'sanction',
        ['--from=clones.json'],
        dependencies({ exec: fallowAnswering(DUPES_REPORT).exec }),
      );

      expect(readFileSync(configPath, 'utf8')).toBe(
        JSON.stringify({ baseBranch: 'main' }),
      );
      expect(readFileSync(path.join(root, 'a.ts'), 'utf8')).toBe(before);
    });

    it('fails, deriving nothing, when fallow gives no clone report', async () => {
      writeClones();

      expect(
        await runCommand(
          'sanction',
          ['--from=clones.json'],
          dependencies({ exec: fallowAnswering('not json').exec }),
        ),
      ).toBe(1);
      const printed = errors.join('');
      expect(printed).toContain(
        "guardrails: could not read fallow's clone report; nothing derived.",
      );
      expect(printed).not.toContain('NOTHING HAS BEEN WRITTEN');
    });

    it('lists a site fallow no longer reports there', async () => {
      writeClones();
      writeFileSync(
        path.join(root, 'clones.json'),
        JSON.stringify([cloneSite('a.ts', 7)]),
      );

      expect(
        await runCommand(
          'sanction',
          ['--from=clones.json'],
          dependencies({ exec: fallowAnswering(DUPES_REPORT).exec }),
        ),
      ).toBe(0);
      expect(errors.join('')).toContain(
        'guardrails: a.ts:7 is no longer where fallow reports a clone.',
      );
    });

    it('redirects a reshaped-only manifest without running fallow', async () => {
      writeClones();
      writeFileSync(
        path.join(root, 'clones.json'),
        JSON.stringify([cloneSite('a.ts', 2, CLONE_RESHAPED_RULE)]),
      );

      expect(
        await runCommand(
          'sanction',
          ['--from=clones.json'],
          dependencies({
            exec: () => Promise.reject(new Error('must not shell out')),
          }),
        ),
      ).toBe(0);
      const printed = errors.join('');
      expect(printed).toContain('1 clone-reshaped finding(s)');
      expect(printed).toContain('Nothing to derive.');
      expect(printed).not.toContain('no longer where');
    });
  });
});

/**
#104: which ref a branch is verified against, per branch rather than per
repo. A stacked branch verified against `main` re-runs every analyzer over
its parent's whole diff — work that is already verified and already green in
the parent's own pull request.
*/
const silentExec: Exec = () =>
  Promise.resolve({ stdout: '', stderr: '', code: 0 });

/**
A repo on `feature/child` whose pull request targets `target`.
*/
const ghAnswering =
  (target: string): Exec =>
  (command, args) => {
    if (command === 'git' && args.includes('--abbrev-ref')) {
      return Promise.resolve({
        stdout: 'feature/child\n',
        stderr: '',
        code: 0,
      });
    }
    if (command === 'gh') {
      return Promise.resolve({
        stdout: included(
          JSON.stringify([pullRow({ number: 1, url: 'u', base: target })]),
        ),
        stderr: '',
        code: 0,
      });
    }
    return Promise.resolve({ stdout: '', stderr: '', code: 0 });
  };

const ghAnswersParent = ghAnswering('feature/parent');
const ghAnswersMain = ghAnswering('main');

const ghRefusing: Exec = (command, args, options) => {
  if (command === 'gh') {
    return Promise.resolve({ stdout: '', stderr: 'HTTP 403: no', code: 1 });
  }
  return args[0] === 'remote'
    ? Promise.resolve(ok('origin\n'))
    : ghAnswersMain(command, args, options);
};

/**
#262: `ship --base` reaches the push gates through `GUARDRAILS_BASE`, which
a gate run with no flag takes as it would `--base`.
*/
function diffBase(calls: { command: string; args: string[] }[]): string[] {
  return (
    calls.find(
      (call) => call.command === 'git' && call.args.includes('--name-only'),
    )?.args ?? []
  );
}

function recording(): {
  exec: Exec;
  calls: { command: string; args: string[] }[];
} {
  const calls: { command: string; args: string[] }[] = [];
  const inner = ghAnswering('main');
  return {
    calls,
    exec: (command, args, options) => {
      calls.push({ command, args });
      return inner(command, args, options);
    },
  };
}

describe('GUARDRAILS_BASE (#262)', () => {
  it('scopes a run with no --base to it, and says so', async () => {
    const { exec, calls } = recording();
    await runCommand(
      'verify',
      [],
      dependencies({ exec, env: { GUARDRAILS_BASE: 'feature/parent' } }),
    );
    expect(diffBase(calls)).toContain('feature/parent');
    expect(errors.join('')).toContain(
      'verifying against feature/parent (--base)',
    );
  });

  it('gives way to a --base flag', async () => {
    const { exec, calls } = recording();
    await runCommand(
      'verify',
      ['--base=feature/flag'],
      dependencies({ exec, env: { GUARDRAILS_BASE: 'feature/parent' } }),
    );
    expect(diffBase(calls)).toContain('feature/flag');
    expect(diffBase(calls)).not.toContain('feature/parent');
  });

  it('is ignored when blank', async () => {
    const { exec, calls } = recording();
    await runCommand(
      'verify',
      [],
      dependencies({ exec, env: { GUARDRAILS_BASE: '  ' } }),
    );
    expect(diffBase(calls)).toContain('main');
  });

  it('writes no remembered base, so no "no PR" outlives the PR', async () => {
    const { exec } = recording();
    await runCommand(
      'verify',
      [],
      dependencies({ exec, env: { GUARDRAILS_BASE: 'feature/parent' } }),
    );
    expect(
      existsSync(path.join(root, '.guardrails', 'state', 'base-refs.json')),
    ).toBe(false);
  });

  it('is what ship --base hands its gate and its push', async () => {
    const seen: { line: string; base: string | undefined }[] = [];
    const inner = newPrShipExec([]);
    const exec: Exec = (command, args, options) => {
      const line = [command, ...args].join(' ');
      if (line.includes('--mode=push') || line.startsWith('git push')) {
        seen.push({
          line: args.at(-1) ?? '',
          base: options?.env?.GUARDRAILS_BASE,
        });
      }
      return inner(command, args, options);
    };
    await runCommand('ship', ['--base=feature/parent'], dependencies({ exec }));
    expect(seen).toEqual([
      { line: '--mode=push', base: 'feature/parent' },
      { line: 'HEAD', base: 'feature/parent' },
    ]);
  });

  it('hands its gate and push no base when none came from a flag', async () => {
    const bases: (string | undefined)[] = [];
    const inner = newPrShipExec([]);
    const exec: Exec = (command, args, options) => {
      const line = [command, ...args].join(' ');
      if (line.includes('--mode=push') || line.startsWith('git push')) {
        bases.push(options?.env?.GUARDRAILS_BASE);
      }
      return inner(command, args, options);
    };
    await runCommand('ship', [], dependencies({ exec }));
    expect(bases).toEqual([undefined, undefined]);
  });

  it('is remembered as the branch’s base once ship opens its PR', async () => {
    await runCommand(
      'ship',
      ['--base=feature/parent'],
      dependencies({ exec: newPrShipExec([]) }),
    );
    expect(baseReferenceCache(root).read()['feat/x']).toMatchObject({
      base: 'feature/parent',
    });
  });
});

describe('verify --base', () => {
  it('scopes the diff to an explicit --base', async () => {
    const calls: { command: string; args: string[] }[] = [];
    const exec: Exec = (command, args) => {
      calls.push({ command, args });
      return Promise.resolve({ stdout: '', stderr: '', code: 0 });
    };
    await runCommand(
      'verify',
      ['--base=feature/parent'],
      dependencies({ exec }),
    );
    const diff = calls.find(
      (call) => call.command === 'git' && call.args.includes('--name-only'),
    );
    expect(diff?.args).toContain('feature/parent');
  });

  it('says which base it used when it is not the configured one', async () => {
    // Silent FALLBACK, visible RESOLUTION: a run that takes 30s on one branch
    // and 30 minutes on another has to be explicable without guessing.
    await runCommand(
      'verify',
      ['--base=feature/parent'],
      dependencies({ exec: silentExec }),
    );
    expect(errors.join('')).toContain('feature/parent');
  });

  it('stays quiet when the configured base is what answered', async () => {
    // The common case, on every rung, every turn. It must not grow a line.
    await runCommand('verify', [], dependencies({ exec: silentExec }));
    expect(errors.join('')).not.toContain('verifying against');
  });

  it('names the pull request as the reason when gh answered', async () => {
    // The two wordings are one mutation apart, and the whole point of the line
    // is telling the reader WHICH source narrowed their run.
    await runCommand('verify', [], dependencies({ exec: ghAnswersParent }));
    expect(errors.join('')).toContain("this branch's pull request");
    expect(errors.join('')).not.toContain('--base');
  });

  it('names --base as the reason when the flag answered', async () => {
    await runCommand(
      'verify',
      ['--base=feature/parent'],
      dependencies({ exec: silentExec }),
    );
    expect(errors.join('')).toContain('--base');
    expect(errors.join('')).not.toContain('pull request');
  });

  it('stays quiet when the pull request base IS the configured base', async () => {
    // Resolved from the host, but identical to the config: nothing has
    // changed about this run, so there is nothing to report.
    await runCommand('verify', [], dependencies({ exec: ghAnswersMain }));
    expect(errors.join('')).not.toContain('verifying against');
  });

  it('says when the pull request could not be read, and verifies against the wider base', async () => {
    await runCommand('verify', [], dependencies({ exec: ghRefusing }));
    expect(errors.join('')).toContain(
      "guardrails: could not read this branch's pull request, so it is " +
        'verified against the configured main. If the branch is stacked on ' +
        'another, that takes in the other one too; --base=<ref> names its ' +
        'base. (HTTP 403: no)\n',
    );
  });

  it('falls back to the configured base, in silence, when there is no gh', async () => {
    const calls: { command: string; args: string[] }[] = [];
    const exec: Exec = (command, args) => {
      calls.push({ command, args });
      if (command === 'git' && args.includes('--abbrev-ref')) {
        return Promise.resolve({
          stdout: 'feature/child\n',
          stderr: '',
          code: 0,
        });
      }
      if (command === 'gh') {
        return Promise.resolve({
          stdout: '',
          stderr: '',
          code: 1,
          spawnFailed: true as const,
        });
      }
      return Promise.resolve({ stdout: '', stderr: '', code: 0 });
    };
    await runCommand('verify', [], dependencies({ exec }));
    const diff = calls.find(
      (call) => call.command === 'git' && call.args.includes('--name-only'),
    );
    expect(diff?.args).toContain('main');
    expect(errors.join('')).not.toContain('could not read');
  });
});

/**
#106: `session-start` says when the vendored guidance has rotted.

`init --plan` always computed this; nothing ran it, so a repo could run
six-week-old guidance while `src/guidance.ts` pointed its agents at that
exact file.
*/
describe('session-start guidance staleness', () => {
  const guidancePath = 'docs/guardrails/crushing-mutants.md';

  const scaffoldedAtOldVersion = (): void => {
    const content = 'guidance as it was written at 0.1.0\n';
    mkdirSync(path.join(root, '.guardrails'), { recursive: true });
    writeFileSync(
      path.join(root, '.guardrails', 'scaffold.json'),
      JSON.stringify({
        guardrailsVersion: '0.1.0',
        files: { [guidancePath]: scaffoldChecksum(content) },
      }),
    );
    mkdirSync(path.join(root, 'docs', 'guardrails'), { recursive: true });
    writeFileSync(path.join(root, guidancePath), content);
  };

  it('warns that an unmodified vendored doc is behind the package', async () => {
    scaffoldedAtOldVersion();
    expect(await runCommand('session-start', [], dependencies({}))).toBe(0);
    const said = out.join('') + errors.join('');
    expect(said).toContain(guidancePath);
    expect(said).toContain('init --apply');
  });

  it('warns that an edited vendored doc will never be upgraded again', async () => {
    // The sharper half, and the one with no other warning anywhere: a single
    // edit opts the file out permanently.
    scaffoldedAtOldVersion();
    writeFileSync(path.join(root, guidancePath), 'edited by a helpful agent\n');
    expect(await runCommand('session-start', [], dependencies({}))).toBe(0);
    const said = out.join('') + errors.join('');
    expect(said).toContain(guidancePath);
  });

  it('warns a session that starts in a subdirectory of the repository', async () => {
    // The scaffold manifest and the vendored docs are named from the
    // repository's root; asked from below it, both read as absent and a
    // session opened there was told nothing.
    scaffoldedAtOldVersion();
    mkdirSync(path.join(root, '.git'));
    const below = path.join(root, 'packages', 'web');
    mkdirSync(below, { recursive: true });
    await runCommand('session-start', [], dependencies({ cwd: below }));
    expect(out.join('') + errors.join('')).toContain(guidancePath);
  });

  it('says nothing in a repo that never scaffolded guidance', async () => {
    // The common case, on every session. It must not grow a line.
    expect(await runCommand('session-start', [], dependencies({}))).toBe(0);
    expect(out.join('') + errors.join('')).toBe('');
  });

  it('still sweeps stale state when it has something to say', async () => {
    // The warning is additive; it must not displace what this rung is for.
    scaffoldedAtOldVersion();
    const stateDirectory = path.join(root, '.guardrails', 'state');
    mkdirSync(stateDirectory, { recursive: true });
    const stale = path.join(stateDirectory, 'ancient.json');
    writeFileSync(stale, '{}');
    utimesSync(stale, new Date(0), new Date(0));
    await runCommand('session-start', [], dependencies({}));
    expect(existsSync(stale)).toBe(false);
  });
});

/**
A checkout laid out like this repository: fixer agents written by hand under
`guardrails-plugin/agents/`, and `built` of them copied to `.claude/agents/`
as the build would.
*/
function generatesFixerAgents(built: Record<string, string> = {}): void {
  const source = path.join(root, 'guardrails-plugin', 'agents');
  mkdirSync(source, { recursive: true });
  for (const name of ['guardrail-fixer', 'guardrail-fixer-thorough']) {
    writeFileSync(path.join(source, `${name}.md`), `# ${name}\n`);
  }
  const generated = path.join(root, '.claude', 'agents');
  mkdirSync(generated, { recursive: true });
  for (const [name, content] of Object.entries(built)) {
    writeFileSync(path.join(generated, `${name}.md`), content);
  }
}

const BOTH_FIXERS_BUILT = {
  'guardrail-fixer': '# guardrail-fixer\n',
  'guardrail-fixer-thorough': '# guardrail-fixer-thorough\n',
};

/**
Found dogfooding: `.claude/agents/` is generated by the build and Claude
Code loads agents when a session starts, so a session that began before the
first build was told to spawn an agent type it did not have.
*/
describe('session-start: fixer agents the build has not written', () => {
  it('says to build and start a new session when none are there', async () => {
    generatesFixerAgents();
    expect(await runCommand('session-start', [], dependencies())).toBe(0);
    expect(errors).toEqual([
      'guardrails: the fixer agents in .claude/agents/ are missing or behind ' +
        'guardrails-plugin/agents/ (guardrail-fixer, ' +
        'guardrail-fixer-thorough). `npm run build` generates them, and a ' +
        'session loads its agents when it starts: build, then start a new ' +
        'session. In this one a gate may name a fixer you cannot spawn; ' +
        'resolve its violations yourself from the manifest it names.\n',
    ]);
  });

  it('names only the one that is behind its source', async () => {
    generatesFixerAgents({
      ...BOTH_FIXERS_BUILT,
      'guardrail-fixer-thorough': '# as it was before the last pull\n',
    });
    await runCommand('session-start', [], dependencies());
    expect(errors.join('')).toContain(
      'guardrails-plugin/agents/ (guardrail-fixer-thorough). ',
    );
  });

  it('asks about the fixers this repository configured', async () => {
    generatesFixerAgents(BOTH_FIXERS_BUILT);
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({ fastFixer: 'house-fixer' }),
    );
    writeFileSync(
      path.join(root, 'guardrails-plugin', 'agents', 'house-fixer.md'),
      '# house-fixer\n',
    );
    await runCommand('session-start', [], dependencies());
    expect(errors.join('')).toContain(
      'guardrails-plugin/agents/ (house-fixer). ',
    );
  });

  it('names the structural fixer when it is not built (#287)', async () => {
    generatesFixerAgents(BOTH_FIXERS_BUILT);
    writeFileSync(
      path.join(root, 'guardrails-plugin', 'agents', 'guardrail-refactorer.md'),
      '# guardrail-refactorer\n',
    );
    await runCommand('session-start', [], dependencies());
    expect(errors.join('')).toContain(
      'guardrails-plugin/agents/ (guardrail-refactorer). ',
    );
  });

  it('says nothing once they are built', async () => {
    generatesFixerAgents(BOTH_FIXERS_BUILT);
    await runCommand('session-start', [], dependencies());
    expect(out.join('') + errors.join('')).toBe('');
  });

  it('says it to a session that starts in a subdirectory of the repository', async () => {
    // The source and the generated copies are named
    // from the repository's root, and a session opened below it was told
    // nothing.
    generatesFixerAgents();
    mkdirSync(path.join(root, '.git'));
    const below = path.join(root, 'guardrails-core', 'src');
    mkdirSync(below, { recursive: true });
    await runCommand('session-start', [], dependencies({ cwd: below }));
    expect(errors.join('')).toContain(
      'guardrails-plugin/agents/ (guardrail-fixer, guardrail-fixer-thorough). ',
    );
  });
});

/**
The note a pointer carries when the fixer it names has no definition here.
*/
const noFixerDefinitionFor = (manifest: string): string =>
  ' NOTE: this checkout has no definition for guardrail-fixer ' +
  `(.claude/agents/guardrail-fixer.md is missing: \`npm run build\` generates it, ` +
  'and a session loads its agents when it starts). If you cannot spawn it, ' +
  `read .guardrails/state/${manifest}.last.json and resolve the violations ` +
  'yourself; then build and start a new session.';

/**
A commit blocked by `rules`, one finding each on `src/foo.ts`. The eslint
adapter passes a rule id through untouched, which is all the pointer
reads; the `dupes` analyzer's own output is `fallow-adapter.test.ts`'s.
*/
function blockedBy(...rules: string[]): CliDependencies {
  return blockedUnder('block', rules);
}

function blockedUnder(
  enforcement: 'warn' | 'block',
  rules: readonly string[],
): CliDependencies {
  const base = blockingPreToolUseDependencies(enforcement);
  // eslint alone, so each firing finds the same: this fake tree has no
  // TypeScript project or mutation report, and no clone for fallow to find.
  writeFileSync(
    path.join(root, 'guardrails.config.json'),
    JSON.stringify({
      baseBranch: 'main',
      enforcement,
      analyzers: {
        dupes: 'off',
        tsc: 'off',
        stryker: 'off',
        knip: 'off',
        'dependency-cruiser': 'off',
      },
    }),
  );
  const eslintJson = JSON.stringify([
    {
      filePath: path.join(root, 'src/foo.ts'),
      messages: rules.map((ruleId, index) => ({
        ruleId,
        severity: 2,
        message: 'x',
        line: index + 1,
      })),
    },
  ]);
  return {
    ...base,
    exec: (command, args, options) =>
      [command, ...args].join(' ').includes('eslint')
        ? Promise.resolve(ok(eslintJson))
        : base.exec(command, args, options),
  };
}

describe('a denied commit whose manifest holds duplication findings', () => {
  // The pointer once said a new module was the main agent's to create. The
  // refactorer's add-only grant (#287, PR 3b) lets it create one, so the
  // pointer says nothing about who extracts.
  it('says nothing about who extracts: the refactorer may create the module', async () => {
    await runCommand(
      'gate',
      ['--mode=pretooluse'],
      blockedBy('fallow/code-duplication', 'no-console'),
    );
    expect(out.join('')).toContain('then commit again.');
    expect(out.join('')).not.toContain('duplication findings');
    expect(out.join('')).not.toContain('NEW module');
  });

  it('says nothing about extraction when nothing is duplicated', async () => {
    await runCommand('gate', ['--mode=pretooluse'], blockedBy('no-console'));
    expect(out.join('')).toContain('then commit again.');
    expect(out.join('')).not.toContain('duplication findings');
    expect(out.join('')).not.toContain('held back');
  });

  it('says nothing about extraction while another fixer holds the file', async () => {
    const directory = stateDirectory(root);
    mkdirSync(directory, { recursive: true });
    saveLeases(directory, [
      {
        owner: 'stop:sid',
        manifestPath: '.guardrails/state/sid.last.json',
        fixerAgent: 'guardrail-fixer-thorough',
        files: ['src/foo.ts'],
        grantedAt: Date.now(),
        deferrals: 0,
      },
    ]);
    await runCommand(
      'gate',
      ['--mode=pretooluse'],
      blockedBy('fallow/code-duplication'),
    );
    expect(out.join('')).toContain('do NOT spawn a fixer yet');
    expect(out.join('')).not.toContain('duplication findings');
  });
});

/**
A `git commit` through a shell tool, in session `sid`.
*/
function inSession(over: CliDependencies): CliDependencies {
  return {
    ...over,
    readStdin: () =>
      Promise.resolve(
        JSON.stringify({
          session_id: 'sid',
          cwd: root,
          tool_name: 'bash',
          tool_input: { command: 'git commit -m x' },
        }),
      ),
  };
}

/**
A `git commit` through a shell tool that reports no session.
*/
function sessionless(over: CliDependencies): CliDependencies {
  return {
    ...over,
    readStdin: () =>
      Promise.resolve(
        JSON.stringify({
          cwd: root,
          tool_name: 'bash',
          tool_input: { command: 'git commit -m x' },
        }),
      ),
  };
}

/**
A clone beside one other finding: the block the refactorer is sequenced for.
*/
const MIXED = ['fallow/code-duplication', 'no-console'];

const SID_COMMIT = '.guardrails/state/sid-commit.last.json';

const HELD_BACK =
  ' 1 other finding(s) are held back and will be reported on the next ' +
  'commit attempt.';

/**
The pointer for a clone the refactorer left unchanged, or this host has none.
*/
const HAND_BACK =
  `guardrails: 1 duplication finding(s) written to ${SID_COMMIT}: the ` +
  'refactorer changed nothing, or this host offers none. Read that manifest ' +
  'and resolve them yourself; do NOT spawn a fixer. Extract the shared code ' +
  'and call it from every copy, make one site call the other, or delete a ' +
  'copy. If the similarity is accidental, ask the developer for a ' +
  `sanction: \`npx --no-install guardrails-core sanction --from=${SID_COMMIT}\` derives the ` +
  `directive, the line it goes on and the entry.${HELD_BACK} Then commit ` +
  'again.';

describe('a denied commit sequenced behind the refactorer (#287)', () => {
  it('avoids staging advice when the loop addition is already staged', async () => {
    const directory = stateDirectory(root);
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(root, 'shared.ts'), 'export {};\n');
    saveLoopAdditions(directory, 'sid-commit', {
      created: ['shared.ts'],
      addedTo: [],
      isClosed: false,
    });
    const reason = await denialOf(inSession(blockedBy('no-console')));
    expect(reason).toContain('This fix loop created: shared.ts');
    expect(reason).toContain('Spawn the guardrail-fixer');
    expect(reason).not.toContain('git add');
    expect(reason).not.toContain('staged-differs');
  });

  it('names the refactorer, says how many wait, and passes on the fixer-check line', async () => {
    const reason = await denialOf(inSession(blockedBy(...MIXED)));

    expect(reason).toContain(
      `guardrails: 2 violation(s), 0 added suppression(s). Written to ` +
        `${SID_COMMIT}. Do NOT read it. Spawn the guardrail-refactorer ` +
        `subagent and give it that path to fix, then commit ` +
        // The refactorer's line names its manifest absolutely (decision 11).
        `again.${fixerCheckNote(path.join(root, SID_COMMIT))}${HELD_BACK}`,
    );
    expect(
      existsSync(path.join(stateDirectory(root), 'sid-commit.pre-fix.json')),
    ).toBe(true);
  });

  it('says nothing is held back when the clone is all that blocks', async () => {
    const reason = await denialOf(
      inSession(blockedBy('fallow/code-duplication')),
    );

    expect(reason).toContain('Spawn the guardrail-refactorer subagent');
    expect(reason).not.toContain('held back');
  });

  it('hands the unchanged clone back on the second deny, naming no fixer', async () => {
    const commit = inSession(blockedBy(...MIXED));
    await denialOf(commit);

    expect(await denialOf(commit)).toBe(HAND_BACK);
    expect(
      existsSync(path.join(stateDirectory(root), 'sid-commit.pre-fix.json')),
    ).toBe(false);
  });

  it('hands it back at once under Copilot, which is offered no refactorer', async () => {
    const reason = await denialOf(inSession(blockedBy(...MIXED)), [
      '--dialect=copilot',
    ]);

    expect(reason).toBe(HAND_BACK);
    expect(
      existsSync(path.join(stateDirectory(root), 'sid-commit.pre-fix.json')),
    ).toBe(false);
  });

  it('asks to wait for the refactorer still seen working on it, before the gate runs (decisions 5, 29)', async () => {
    const commit = inSession(blockedBy(...MIXED));
    await denialOf(commit);
    const directory = stateDirectory(root);
    saveLeases(
      directory,
      withHeartbeat(loadLeases(directory), 'sid', Date.now()),
    );

    expect(await denialOf(commit)).toBe(
      standDown('guardrail-refactorer', SID_COMMIT),
    );
  });

  it('hands back on the retry after the refactorer ran its fixer-check line (decision 22)', async () => {
    // The refactorer worked, changed nothing, ran its check and reported.
    // Without the mark its last tool call would hold the wait pointer for
    // FIXER_IDLE_MS, and the main agent cannot sleep through that.
    const commit = inSession(blockedBy(...MIXED));
    await denialOf(commit);
    const refactorer = {
      agent_id: 'refactorer',
      agent_type: 'guardrail-refactorer',
    };
    await runScopeCheck(claudeEdit(refactorer));
    await runScopeCheck(
      claudeBash(fixerCheckLine(SID_COMMIT) ?? '', refactorer),
    );

    expect(await denialOf(commit)).toBe(HAND_BACK);
  });

  it('reports and allows under enforcement: warn', async () => {
    await runCommand(
      'gate',
      ['--mode=pretooluse'],
      inSession(blockedUnder('warn', MIXED)),
    );

    expect(out.join('')).toBe('');
    expect(errors.join('')).toContain(
      'Spawn the guardrail-refactorer subagent',
    );
    expect(errors.join('')).toContain('not blocking (enforcement: warn)');
  });

  it('prints every finding from a git hook, and names the refactorer', async () => {
    expect(
      await runCommand('gate', ['--mode=commit'], blockedBy(...MIXED)),
    ).toBe(1);

    const printed = errors.join('');
    expect(printed).toContain('src/foo.ts:1 [fallow/code-duplication] x');
    expect(printed).toContain('src/foo.ts:2 [no-console] x');
    expect(printed).toContain(
      'guardrails: the duplication findings above are written to ' +
        '.guardrails/state/nosession-commit.last.json — an agent can spawn ' +
        'the guardrail-refactorer subagent against that path instead of ' +
        `working through it inline.${HELD_BACK}\n`,
    );
  });

  it('keeps the git hook’s wording for a clone that holds nothing back', async () => {
    await runCommand(
      'gate',
      ['--mode=commit'],
      blockedBy('fallow/code-duplication'),
    );

    expect(errors.join('')).toContain(
      'guardrails: the blocking findings above are also written to ' +
        '.guardrails/state/nosession-commit.last.json — an agent can spawn ' +
        'the guardrail-refactorer subagent against that path instead of ' +
        'working through it inline.\n',
    );
  });
});

/**
The commit rung's deny while a fixer of the session works (decision 29).
*/
function standDown(fixerAgent: string, manifestPath: string): string {
  return (
    `guardrails: The ${fixerAgent} given ${manifestPath} is still working ` +
    `on it. Do NOT read it, do NOT spawn another fixer, and do NOT edit the ` +
    `files it names yourself: wait for it to report, then commit again. End ` +
    `your turn; you are woken when it reports.`
  );
}

const SID_STOP = '.guardrails/state/sid.last.json';

/**
How a hook finds the repository of a `cwd` with no `.git` of its own.
*/
const REPO_LOOKUP = 'git rev-parse --show-toplevel';

/**
A Stop-rung lease of session `sid`, its fixer seen working just now.
*/
function seenWorkingStopLease(over: Partial<FixerLease> = {}): FixerLease {
  const now = Date.now();
  return {
    owner: 'stop:sid',
    manifestPath: SID_STOP,
    fixerAgent: 'guardrail-fixer',
    files: ['src/foo.ts'],
    grantedAt: now,
    deferrals: 0,
    lastSeenAt: now,
    ...over,
  };
}

function holdLeases(...leases: FixerLease[]): void {
  const directory = stateDirectory(root);
  mkdirSync(directory, { recursive: true });
  saveLeases(directory, leases);
}

/**
`over`, with every command it runs written to `calls`.
*/
function logging(over: CliDependencies, calls: string[]): CliDependencies {
  return {
    ...over,
    exec: (command, args, options) => {
      calls.push([command, ...args].join(' '));
      return over.exec(command, args, options);
    },
  };
}

describe('the commit rung stands down while a fixer of this session works (decision 29)', () => {
  it('waits for the refactorer whose findings moved, runs nothing, and keeps its heartbeat', async () => {
    await denialOf(inSession(blockedBy(...MIXED)));
    const directory = stateDirectory(root);
    const seenAt = Date.now() - 60_000;
    saveLeases(directory, withHeartbeat(loadLeases(directory), 'sid', seenAt));
    const calls: string[] = [];
    const before = Date.now();

    // The clone now sits on line 2: a changed structural digest, which the
    // gate alone would answer by naming the refactorer again.
    const reason = await denialOf(
      logging(
        inSession(blockedBy('no-console', 'fallow/code-duplication')),
        calls,
      ),
    );

    expect(reason).toBe(standDown('guardrail-refactorer', SID_COMMIT));
    // Only the lookup of which repository the commit lands in: no base
    // resolution and no analyzer.
    expect(calls).toEqual([REPO_LOOKUP]);
    const [kept] = loadLeases(directory);
    expect(kept?.lastSeenAt).toBe(seenAt);
    expect(kept?.deferrals).toBe(0);
    expect(kept?.waitedAt).toBeGreaterThanOrEqual(before);
  });

  it('waits for a Stop-rung guardrail-fixer seen working', async () => {
    holdLeases(seenWorkingStopLease());

    expect(await denialOf(inSession(blockedBy('no-console')))).toBe(
      standDown('guardrail-fixer', SID_STOP),
    );
  });

  it('still waits on a lease already charged its deferral while its fixer is seen working', async () => {
    holdLeases(seenWorkingStopLease({ deferrals: 1 }));

    expect(await denialOf(inSession(blockedBy('no-console')))).toBe(
      standDown('guardrail-fixer', SID_STOP),
    );
  });

  it('waits under Codex too', async () => {
    holdLeases(seenWorkingStopLease());

    expect(
      await denialOf(inSession(blockedBy('no-console')), ['--dialect=codex']),
    ).toBe(standDown('guardrail-fixer', SID_STOP));
  });

  it('does not wait for a fixer of another session', async () => {
    holdLeases(
      seenWorkingStopLease({
        owner: 'stop:other',
        manifestPath: '.guardrails/state/other.last.json',
        files: ['src/elsewhere.ts'],
      }),
    );

    expect(await denialOf(inSession(blockedBy('no-console')))).toContain(
      'Spawn the guardrail-fixer subagent',
    );
  });

  it('gives a second retry with no heartbeat since the wait to the gate, which hands back', async () => {
    const commit = inSession(blockedBy(...MIXED));
    await denialOf(commit);
    const directory = stateDirectory(root);
    saveLeases(
      directory,
      withHeartbeat(loadLeases(directory), 'sid', Date.now()),
    );
    expect(await denialOf(commit)).toBe(
      standDown('guardrail-refactorer', SID_COMMIT),
    );

    expect(await denialOf(commit)).toBe(HAND_BACK);
  });

  it('never waits on the git hook path', async () => {
    holdLeases(seenWorkingStopLease());

    expect(
      await runCommand('gate', ['--mode=commit'], blockedBy('no-console')),
    ).toBe(1);

    expect(errors.join('')).toContain('src/foo.ts:1 [no-console] x');
    expect(errors.join('')).not.toContain('End your turn');
    expect(loadLeases(stateDirectory(root))[0]?.waitedAt).toBeUndefined();
  });

  it('never waits for a call with no session, even on a lease whose id reads like one', async () => {
    holdLeases(
      seenWorkingStopLease({
        owner: 'commit:undefined-commit',
        manifestPath: '.guardrails/state/undefined-commit.last.json',
        files: ['src/elsewhere.ts'],
      }),
    );

    const reason = await denialOf(sessionless(blockedBy('no-console')));

    expect(reason).not.toContain('End your turn');
    expect(reason).toContain('Spawn the guardrail-fixer subagent');
    expect(loadLeases(stateDirectory(root))[0]?.waitedAt).toBeUndefined();
  });

  it('says the fixer given this very manifest is still working when the gate finds its own claim', async () => {
    await denialOf(inSession(blockedBy(...MIXED)));
    const directory = stateDirectory(root);
    // The loop a session-less call is "unchanged" against: the same findings.
    writeFileSync(
      path.join(directory, 'nosession-commit.structural.json'),
      readFileSync(path.join(directory, 'sid-commit.structural.json'), 'utf8'),
    );
    const manifestPath = '.guardrails/state/nosession-commit.last.json';
    holdLeases(
      seenWorkingStopLease({
        owner: 'commit:nosession-commit',
        manifestPath,
        fixerAgent: 'guardrail-refactorer',
      }),
    );

    const reason = await denialOf(sessionless(blockedBy(...MIXED)));

    expect(reason).toContain(
      `The guardrail-refactorer given ${manifestPath} is still working on ` +
        `it. Do NOT read it, do NOT spawn another fixer`,
    );
    expect(reason).not.toContain('do NOT spawn a fixer yet');
  });

  it('reports the wait and allows under enforcement: warn', async () => {
    holdLeases(seenWorkingStopLease());
    const calls: string[] = [];

    await runCommand(
      'gate',
      ['--mode=pretooluse'],
      logging(inSession(blockedUnder('warn', ['no-console'])), calls),
    );

    expect(out.join('')).toBe('');
    expect(errors.join('')).toContain(
      `${standDown('guardrail-fixer', SID_STOP)}\n`,
    );
    expect(errors.join('')).toContain('not blocking (enforcement: warn)');
    // Only the lookup of which repository the commit lands in: no base
    // resolution and no analyzer.
    expect(calls).toEqual([REPO_LOOKUP]);
  });
});

/**
A Stop in session `sid` with `payload`, over a failing verify, logging calls.
*/
async function stopWith(
  payload: Record<string, unknown>,
  calls: string[] = [],
  dialect: readonly string[] = [],
): Promise<string> {
  out = [];
  await runCommand(
    'gate',
    ['--mode=stop', ...dialect],
    logging(
      dependencies({
        exec: failingVerifyExec(),
        readStdin: () =>
          Promise.resolve(
            JSON.stringify({ session_id: 'sid', cwd: root, ...payload }),
          ),
      }),
      calls,
    ),
  );
  return out.join('');
}

/**
Every file in the state directory but the decision log, with its bytes.
*/
function stateFiles(): Record<string, string> {
  const directory = stateDirectory(root);
  return Object.fromEntries(
    readdirSync(directory)
      .filter((name) => name !== 'decisions.jsonl')
      .map((name) => [name, readFileSync(path.join(directory, name), 'utf8')]),
  );
}

/**
A background subagent as Claude Code 2.1.346 lists it in a Stop payload.
*/
function backgroundAgent(type: string, agentType: string): object {
  return {
    id: 'a1',
    type,
    status: 'running',
    description: 'Fix the manifest',
    agent_type: agentType,
  };
}

describe('the Stop rung stands down while a fixer of this session is in flight (decision 29)', () => {
  it('lets the turn end with no verify while the payload lists the refactorer', async () => {
    await stopWith({});
    const before = stateFiles();
    const calls: string[] = [];

    const printed = await stopWith(
      {
        background_tasks: [
          backgroundAgent('subagent', 'guardrails-plugin:guardrail-refactorer'),
        ],
      },
      calls,
    );

    expect(printed).toBe('');
    expect(calls.filter((call) => call.includes('eslint'))).toEqual([]);
    expect(stateFiles()).toEqual(before);
    expect(
      readDecisions(stateDirectory(root)).map((row) => row.outcome),
    ).toEqual(['delegate', 'wait']);
  });

  it.each([
    [
      'a subagent that is no fixer',
      backgroundAgent('subagent', 'general-purpose'),
    ],
    [
      'a task that is no subagent',
      backgroundAgent('workflow', 'guardrail-fixer'),
    ],
  ])('gates as today when the payload lists only %s', async (_name, task) => {
    const printed = await stopWith({ background_tasks: [task] });

    expect(printed).toContain('"decision":"block"');
  });

  it('blocks once with "has finished" when the fixer a commit waited on is no longer listed', async () => {
    holdLeases(
      seenWorkingStopLease({
        owner: 'commit:sid-commit',
        manifestPath: SID_COMMIT,
        fixerAgent: 'guardrail-refactorer',
        waitedAt: Date.now(),
      }),
    );
    writeFileSync(
      path.join(stateDirectory(root), 'sid-commit.pre-fix.json'),
      '[]',
    );

    expect(JSON.parse(await stopWith({ background_tasks: [] }))).toEqual({
      decision: 'block',
      reason:
        `The guardrail-refactorer given ${SID_COMMIT} has finished. ` +
        `Commit again.`,
    });
  });

  it('stands down on a lease seen working when the payload has no array', async () => {
    holdLeases(seenWorkingStopLease());
    const calls: string[] = [];

    expect(await stopWith({}, calls)).toBe('');
    expect(calls.filter((call) => call.includes('eslint'))).toEqual([]);
  });

  it.each([['--dialect=codex'], ['--dialect=copilot']])(
    'never stands down under %s',
    async (dialect) => {
      holdLeases(seenWorkingStopLease());

      const printed = await stopWith(
        {
          background_tasks: [backgroundAgent('subagent', 'guardrail-fixer')],
        },
        [],
        [dialect],
      );

      expect(printed).toContain('"decision":"block"');
    },
  );
});

describe('a Stop retry no fixer acted on is re-issued, not charged (#348)', () => {
  it('re-issues the pointer when Claude lists no fixer after a block', async () => {
    await stopWith({});

    const printed = await stopWith({
      stop_hook_active: true,
      background_tasks: [],
    });

    expect(printed).toContain('"decision":"block"');
    expect(printed).toContain('has run since the last block.');
    expect(printed).not.toContain('still running');
  });

  it("prints today's pointer under --dialect=codex, which sends no list", async () => {
    await stopWith({}, [], ['--dialect=codex']);

    const printed = await stopWith(
      { stop_hook_active: true, background_tasks: [] },
      [],
      ['--dialect=codex'],
    );

    expect(printed).toContain('still running');
    expect(printed).not.toContain('has run since the last block.');
  });
});

/**
The reason a Stop is blocked with, on a failing verify.
*/
async function blockedStopReason(...dialect: string[]): Promise<string> {
  await runCommand(
    'gate',
    ['--mode=stop', ...dialect],
    dependencies({
      exec: failingVerifyExec(),
      readStdin: () => Promise.resolve(JSON.stringify({ cwd: root })),
    }),
  );
  return (JSON.parse(out.join('')) as { reason: string }).reason;
}

/**
The reason a `git commit` through a shell tool is denied with.
*/
async function deniedCommitReason(...dialect: string[]): Promise<string> {
  return denialOf(blockingPreToolUseDependencies('block'), dialect);
}

/**
The reason the PreToolUse gate over `over` denies a `git commit` with.
*/
async function denialOf(
  over: CliDependencies,
  dialect: readonly string[] = [],
): Promise<string> {
  out = [];
  await runCommand('gate', ['--mode=pretooluse', ...dialect], over);
  const printed = JSON.parse(out.join('')) as {
    permissionDecisionReason?: string;
    hookSpecificOutput?: { permissionDecisionReason: string };
  };
  return (
    printed.hookSpecificOutput?.permissionDecisionReason ??
    printed.permissionDecisionReason ??
    ''
  );
}

/**
The fixer-check sentence a spawn pointer appends for a session's manifest.
*/
const DEFAULT_STOP_NOTE = fixerCheckNote('.guardrails/state/default.last.json');
const SID_COMMIT_NOTE = fixerCheckNote(
  '.guardrails/state/sid-commit.last.json',
);

/**
An eslint run with one error and two warnings, for a Stop to be blocked by.
*/
function errorAndWarningsExec(): Exec {
  const eslintJson = JSON.stringify([
    {
      filePath: path.join(root, 'src/foo.ts'),
      messages: [
        { ruleId: 'no-console', severity: 2, message: 'x', line: 2 },
        { ruleId: 'prefer-const', severity: 1, message: 'y', line: 3 },
        { ruleId: 'prefer-const', severity: 1, message: 'y', line: 4 },
      ],
    },
  ]);
  const inner = failingVerifyExec();
  return (command, args, options) =>
    [command, ...args].join(' ').includes('eslint')
      ? Promise.resolve(ok(eslintJson))
      : inner(command, args, options);
}

/**
What a Stop over `exec` prints.
*/
async function stopOn(exec: Exec): Promise<string> {
  await runCommand(
    'gate',
    ['--mode=stop'],
    dependencies({
      exec,
      readStdin: () => Promise.resolve(JSON.stringify({ cwd: root })),
    }),
  );
  return out.join('');
}

describe('a blocked Stop that also raised warnings', () => {
  it('says how many warnings did not block, after the pointer', async () => {
    const printed = JSON.parse(await stopOn(errorAndWarningsExec())) as {
      reason: string;
    };
    expect(
      printed.reason.endsWith(
        `Then try to stop again.${DEFAULT_STOP_NOTE} 2 warning(s) did not ` +
          'block and are not in the manifest: prefer-const ×2.',
      ),
    ).toBe(true);
  });

  it('says nothing about warnings when the turn raised none', async () => {
    expect(await stopOn(failingVerifyExec())).not.toContain('warning(s)');
  });
});

describe('a gate that names a fixer this checkout has not built', () => {
  it('tells a blocked Stop what to do when the fixer cannot be spawned', async () => {
    generatesFixerAgents();
    const reason = await blockedStopReason();
    expect(reason).toContain(
      `Then try to stop again.${DEFAULT_STOP_NOTE}` +
        noFixerDefinitionFor('default'),
    );
    expect(reason.endsWith('start a new session.')).toBe(true);
  });

  it('adds nothing to a blocked Stop whose fixer is built', async () => {
    generatesFixerAgents(BOTH_FIXERS_BUILT);
    const reason = await blockedStopReason();
    expect(reason.endsWith(`Then try to stop again.${DEFAULT_STOP_NOTE}`)).toBe(
      true,
    );
  });

  it('adds nothing to a blocked Stop for a host that loads no Claude agents', async () => {
    generatesFixerAgents();
    const reason = await blockedStopReason('--dialect=copilot');
    expect(reason.endsWith(`Then try to stop again.${DEFAULT_STOP_NOTE}`)).toBe(
      true,
    );
  });

  it('tells a denied commit the same', async () => {
    generatesFixerAgents();
    const reason = await deniedCommitReason();
    expect(reason).toContain(
      `then commit again.${noFixerDefinitionFor('nosession-commit')}`,
    );
    expect(reason.endsWith('start a new session.')).toBe(true);
  });

  it('adds nothing to a denied commit whose fixer is built', async () => {
    generatesFixerAgents(BOTH_FIXERS_BUILT);
    const reason = await deniedCommitReason();
    expect(reason.endsWith('then commit again.')).toBe(true);
  });

  it('adds nothing to a denied commit for a host that loads no Claude agents', async () => {
    generatesFixerAgents();
    const reason = await deniedCommitReason('--dialect=copilot');
    expect(reason.endsWith('then commit again.')).toBe(true);
  });

  /**
  "Do NOT spawn a fixer yet ... wait for that one to
  report" and "resolve the violations yourself" cannot both be said: the
  second sends the agent into files the first says a fixer is editing.
  */
  it('does not tell a denied commit to resolve them itself while it is told to wait', async () => {
    generatesFixerAgents();
    const directory = stateDirectory(root);
    mkdirSync(directory, { recursive: true });
    saveLeases(directory, [
      {
        owner: 'stop:sid',
        manifestPath: '.guardrails/state/sid.last.json',
        fixerAgent: 'guardrail-fixer-thorough',
        files: ['src/foo.ts'],
        grantedAt: Date.now(),
        deferrals: 0,
      },
    ]);
    const reason = await deniedCommitReason();
    expect(reason).toContain('do NOT spawn a fixer yet');
    expect(reason.endsWith('to report, then commit again.')).toBe(true);
  });

  it('does not tell a blocked Stop to resolve them itself while it is told to wait', async () => {
    generatesFixerAgents();
    const directory = stateDirectory(root);
    mkdirSync(directory, { recursive: true });
    saveLeases(directory, [
      {
        owner: 'commit:default-commit',
        manifestPath: '.guardrails/state/default-commit.last.json',
        fixerAgent: 'guardrail-fixer-thorough',
        files: ['src/foo.ts'],
        grantedAt: Date.now(),
        deferrals: 0,
      },
    ]);
    const reason = await blockedStopReason();
    expect(reason).toContain('do NOT spawn a fixer yet');
    expect(reason.endsWith('to report, then try to stop again.')).toBe(true);
  });

  it('says it under the findings a git hook prints', async () => {
    generatesFixerAgents();
    await runCommand(
      'gate',
      ['--mode=commit'],
      blockingCommitDependencies('block'),
    );
    expect(errors.at(-1)).toBe(
      `guardrails:${noFixerDefinitionFor('nosession-commit')}\n`,
    );
  });

  it('prints no such line from a git hook whose fixer is built', async () => {
    generatesFixerAgents(BOTH_FIXERS_BUILT);
    await runCommand(
      'gate',
      ['--mode=commit'],
      blockingCommitDependencies('block'),
    );
    expect(errors.join('')).not.toContain('NOTE');
    expect(errors.at(-1)).toContain('instead of working through it inline.');
  });
});

function fixerEdit(filePath: string): string {
  return JSON.stringify({
    session_id: 'sid',
    cwd: root,
    tool_name: 'Edit',
    tool_input: { file_path: filePath },
    agent_id: 'fixer',
    agent_type: 'guardrail-fixer',
  });
}

describe('scope-check across rungs and nested worktrees', () => {
  it('locks a commit-rung fixer to its manifest', async () => {
    // Reproduced against the built CLI before the fix: with only a commit-rung
    // manifest present, a fixer's edit to guardrails.config.json was allowed.
    writeActiveViolations('sid-commit', [violation('src/allowed.ts')]);

    const output = await runScopeCheck(
      fixerEdit(path.join(root, 'guardrails.config.json')),
    );

    expect(output).toContain('deny');
  });

  it('locks a fixer whose cwd is the parent checkout but whose manifest is in a nested worktree', async () => {
    // Claude Code puts subagent worktrees under .claude/worktrees/ INSIDE the
    // project; a lane agent's fixer can run with the parent as its cwd.
    mkdirSync(path.join(root, '.git'));
    const nested = path.join(root, '.claude', 'worktrees', 'agent-1');
    mkdirSync(nested, { recursive: true });
    writeFileSync(path.join(nested, '.git'), 'gitdir: elsewhere\n');
    const state = stateDirectory(nested);
    writeViolations(state, 'sid-commit', [violation('src/allowed.ts')]);
    writeFileSync(path.join(state, 'sid-commit.pre-fix.json'), '[]');

    const denied = await runScopeCheck(
      fixerEdit(path.join(nested, 'src/other.ts')),
    );
    expect(denied).toContain('deny');

    out = [];
    const allowed = await runScopeCheck(
      fixerEdit(path.join(nested, 'src/allowed.ts')),
    );
    expect(allowed).toBe('');
  });
});

const FIXER_IDENTITY: Readonly<Record<string, string>> = {
  agent_id: 'fixer',
  agent_type: 'guardrail-fixer',
};

function listed(): string {
  return path.join(root, 'src/a.ts');
}

function editStdin(
  toolInput: Record<string, unknown>,
  identity: Readonly<Record<string, string>> = FIXER_IDENTITY,
  toolName = 'Edit',
): string {
  return JSON.stringify({
    session_id: 'sid',
    cwd: root,
    tool_name: toolName,
    tool_input: toolInput,
    ...identity,
  });
}

describe('scope-check refuses a fixer edit that adds a suppression (#77)', () => {
  beforeEach(() => {
    writeActiveViolations('sid', [violation('src/a.ts')]);
  });

  it('denies an Edit that adds a directive, naming the honest route', async () => {
    const output = await runScopeCheck(
      editStdin({
        file_path: listed(),
        old_string: 'const a = 1;',
        new_string: '// eslint-disable-next-line\nconst a = 1;',
      }),
    );
    expect(output).toContain('deny');
    expect(output).toContain('eslint-disable');
    expect(output).toContain('report');
    expect(output).not.toContain('more');
  });

  // VS Code sends the edit as a patch string under `Edit` (#353): its added
  // lines are what the lock reads.
  it('denies an Edit whose patch string adds a directive', async () => {
    const output = await runScopeCheck(
      JSON.stringify({
        session_id: 'sid',
        cwd: root,
        tool_name: 'Edit',
        tool_input: [
          '*** Begin Patch',
          `*** Update File: ${listed()}`,
          '@@',
          ' const a = 1;',
          '+// eslint-disable-next-line',
          '*** End Patch',
        ].join('\n'),
        ...FIXER_IDENTITY,
      }),
    );
    expect(output).toContain('deny');
    expect(output).toContain('Fixer suppression-lock');
    expect(output).toContain('eslint-disable');
  });

  it('counts the further suppressions an edit adds', async () => {
    const output = await runScopeCheck(
      editStdin({
        file_path: listed(),
        old_string: 'const a = 1;',
        new_string: '// eslint-disable-next-line\n// @ts-ignore\nconst a = 1;',
      }),
    );
    expect(output).toContain('and 1 more');
  });

  it('allows an Edit that only carries an existing directive', async () => {
    const directive = '// fallow-ignore-next-line code-duplication';
    const output = await runScopeCheck(
      editStdin({
        file_path: listed(),
        old_string: `${directive}\nexport function a() {}`,
        new_string: `${directive}\nexport function a() { return 1; }`,
      }),
    );
    expect(output).toBe('');
  });

  it('leaves the main thread alone', async () => {
    const output = await runScopeCheck(
      editStdin(
        {
          file_path: listed(),
          old_string: 'f(x);',
          new_string: 'f(x as any);',
        },
        {},
      ),
    );
    expect(output).toBe('');
  });

  it('compares a Write against the file on disk', async () => {
    mkdirSync(path.join(root, 'src'), { recursive: true });
    writeFileSync(
      listed(),
      '// @ts-expect-error legacy\nconst a: number = "x";\n',
    );

    const kept = await runScopeCheck(
      editStdin(
        {
          file_path: listed(),
          content: '// @ts-expect-error legacy\nconst a: number = "y";\n',
        },
        undefined,
        'Write',
      ),
    );
    expect(kept).toBe('');

    out = [];
    const added = await runScopeCheck(
      editStdin(
        {
          file_path: listed(),
          content:
            '// @ts-expect-error legacy\nconst a: number = "y";\n// @ts-ignore\nconst b: number = "z";\n',
        },
        undefined,
        'Write',
      ),
    );
    expect(added).toContain('deny');
  });

  it('treats a Write to a new file as adding everything in it', async () => {
    const output = await runScopeCheck(
      editStdin(
        { file_path: listed(), content: "it.skip('x', () => {});\n" },
        undefined,
        'Write',
      ),
    );
    expect(output).toContain('deny');
  });
});

/**
Dependencies for a CLI resolved from an ANCESTOR's node_modules -- the
nested-worktree case: Claude Code puts subagent worktrees under
.claude/worktrees/ inside the project, a fresh worktree has no install, and
Node's resolution walks up to the parent checkout's copy.
*/
function ancestorInstall(stdin = ''): CliDependencies {
  mkdirSync(path.join(root, '.git'), { recursive: true });
  return dependencies({
    selfPath: path.join(
      path.dirname(root),
      'node_modules',
      'guardrails-core',
      'dist',
      'cli.mjs',
    ),
    readStdin: () => Promise.resolve(stdin),
  });
}

function shellStdin(command: string) {
  return JSON.stringify({
    cwd: root,
    tool_name: 'Bash',
    tool_input: { command },
  });
}

/**
The reason an ancestor's copy of the CLI denies a `git commit` with.
*/
async function installRemedyOnCommit(): Promise<string> {
  await runCommand(
    'gate',
    ['--mode=pretooluse'],
    ancestorInstall(shellStdin('git commit -m x')),
  );
  const printed = JSON.parse(out.join('')) as {
    hookSpecificOutput: { permissionDecisionReason: string };
  };
  return printed.hookSpecificOutput.permissionDecisionReason;
}

/**
The owner's ruling on the hardening lane's fourth question (2026-11-27):
message only. This refusal is shown to exactly the session that began
before its checkout was installed, which in a checkout that BUILDS its
fixer agents is a session that cannot have loaded them. So it says to start
a new one -- and writes nothing: a copy of the CLI the code does not trust
leaves no marker behind for a later gate to read.
*/
describe('the install remedy, where the install also builds the fixer agents', () => {
  const NEW_SESSION =
    ' Afterwards, start a new session: that install also builds this ' +
    "checkout's fixer agents (guardrail-fixer, guardrail-fixer-thorough), " +
    'and a session loads its agents when it starts, so this one cannot ' +
    'spawn the fixer a gate names.';

  it('tells a denied git write to start a new session after installing', async () => {
    generatesFixerAgents();
    expect(await installRemedyOnCommit()).toBe(
      'guardrails: guardrails-core is not installed in this checkout ' +
        `(${root}) -- the copy that ran belongs to an enclosing directory, ` +
        'which is what a fresh worktree nested inside another checkout ' +
        `resolves to. Run \`npm ci\` in ${root}, then retry.${NEW_SESSION}`,
    );
  });

  it('tells a blocked stop the same', async () => {
    generatesFixerAgents();
    await runCommand(
      'gate',
      ['--mode=stop'],
      ancestorInstall(JSON.stringify({ cwd: root })),
    );
    const decision = JSON.parse(out.join('')) as { reason: string };
    expect(decision.reason.endsWith(`then retry.${NEW_SESSION}`)).toBe(true);
  });

  it('names only the agents the install has still to build', async () => {
    generatesFixerAgents({ 'guardrail-fixer': '# guardrail-fixer\n' });
    const reason = await installRemedyOnCommit();
    expect(reason).toContain(
      "checkout's fixer agents (guardrail-fixer-thorough), and a session",
    );
  });

  it('says only to install and retry once the agents are built', async () => {
    generatesFixerAgents(BOTH_FIXERS_BUILT);
    const reason = await installRemedyOnCommit();
    expect(reason.endsWith(`Run \`npm ci\` in ${root}, then retry.`)).toBe(
      true,
    );
  });

  it('says only to install and retry in a checkout that builds no agents', async () => {
    // A consumer's agents are committed files: its session loaded them when
    // it started, install or no install, and has no reason to end.
    const reason = await installRemedyOnCommit();
    expect(reason.endsWith(`Run \`npm ci\` in ${root}, then retry.`)).toBe(
      true,
    );
  });

  it('leaves nothing behind in the checkout', async () => {
    generatesFixerAgents();
    await installRemedyOnCommit();
    expect(existsSync(path.join(root, '.guardrails'))).toBe(false);
  });
});

describe('an untrusted install never fails open, and never denies everything', () => {
  it('denies a git write with the install remedy', async () => {
    // Exit 1 here used to be NON-blocking on Claude Code and Codex: the commit
    // went through ungated -- `--no-verify` included -- in every worktree
    // without its own node_modules.
    const code = await runCommand(
      'gate',
      ['--mode=pretooluse'],
      ancestorInstall(shellStdin('git commit -m x')),
    );

    expect(code).toBe(0);
    const output = out.join('');
    expect(output).toContain('deny');
    expect(output).toContain('not installed');
    expect(output).toContain('npm ci');
  });

  it('denies in the Copilot shape on the copilot dialect', async () => {
    await runCommand(
      'gate',
      ['--mode=pretooluse', '--dialect=copilot'],
      ancestorInstall(
        JSON.stringify({
          cwd: root,
          toolName: 'bash',
          toolArgs: { command: 'git push' },
        }),
      ),
    );

    expect(JSON.parse(out.join(''))).toMatchObject({
      permissionDecision: 'deny',
    });
  });

  it('lets every other shell command through, silently', async () => {
    // On Copilot a non-zero pre-tool exit is a DENY, so exit 1 here used to
    // block every command -- including the `npm ci` that would fix it.
    const code = await runCommand(
      'gate',
      ['--mode=pretooluse'],
      ancestorInstall(shellStdin('npm ci')),
    );

    expect(code).toBe(0);
    expect(out.join('')).toBe('');
    expect(errors.join('')).toBe('');
  });

  it('blocks the stop with the install remedy', async () => {
    const code = await runCommand(
      'gate',
      ['--mode=stop'],
      ancestorInstall(JSON.stringify({ cwd: root })),
    );

    expect(code).toBe(0);
    const decision = JSON.parse(out.join('')) as Record<string, unknown>;
    expect(decision.decision).toBe('block');
    expect(String(decision.reason)).toContain('not installed');
  });

  it('releases a stop it has already blocked once, saying why', async () => {
    // Blocking again would only spend the host's continuation cap on a
    // checkout the agent may be unable to install into.
    await runCommand(
      'gate',
      ['--mode=stop'],
      ancestorInstall(JSON.stringify({ cwd: root, stop_hook_active: true })),
    );

    expect(out.join('')).toBe('');
    expect(errors.join('')).toContain('not installed');
  });

  it('names the checkout root, not the subdirectory it ran from', async () => {
    const nested = path.join(root, 'packages', 'app');
    mkdirSync(nested, { recursive: true });

    await runCommand('gate', ['--mode=stop'], {
      ...ancestorInstall(JSON.stringify({ cwd: nested })),
      cwd: nested,
    });

    const decision = JSON.parse(out.join('')) as Record<string, unknown>;
    expect(String(decision.reason)).toContain(`(${root})`);
    expect(String(decision.reason)).toContain(`npm ci\` in ${root},`);
  });

  it.each([
    ['verify', []],
    ['verify', ['--mode=stop']],
    ['verify', ['--mode=pretooluse']],
    ['gate', []],
    ['gate', ['--mode=commit']],
  ])(
    'keeps exit 1 and the outside-repo message for %s %j',
    async (command, rest) => {
      const code = await runCommand(
        command,
        rest,
        ancestorInstall(shellStdin('git commit -m x')),
      );

      expect(code).toBe(1);
      expect(out.join('')).toBe('');
      expect(errors.join('')).not.toBe('');
    },
  );

  it.each(['autofix', 'session-start', 'session-end'])(
    'treats %s as a silent no-op',
    async (command) => {
      const code = await runCommand(
        command,
        [],
        ancestorInstall(JSON.stringify({ cwd: root })),
      );

      expect(code).toBe(0);
      expect(errors.join('')).toBe('');
    },
  );

  it('still enforces the scope-lock, which reads only state files', async () => {
    const dependenciesForFixer = ancestorInstall(
      JSON.stringify({
        session_id: 'sid',
        cwd: root,
        tool_name: 'Edit',
        tool_input: { file_path: path.join(root, 'src/elsewhere.ts') },
        agent_id: 'fixer',
        agent_type: 'guardrail-fixer',
      }),
    );
    writeActiveViolations('sid', [violation('src/a.ts')]);

    await runCommand('scope-check', [], dependenciesForFixer);

    expect(out.join('')).toContain('deny');
  });
});

const exploding: Exec = () => Promise.reject(new Error('git exploded'));

describe('a gate that throws still decides', () => {
  /**
  Claude Code and Codex treat a crashed hook as non-blocking, so before this
  a bug in the gate was a silent pass. The decision is made explicitly
  instead, carrying the error so the cause is visible.
  */
  it('denies the git write it could not check', async () => {
    const code = await runCommand(
      'gate',
      ['--mode=pretooluse'],
      dependencies({
        exec: exploding,
        readStdin: () => Promise.resolve(shellStdin('git commit -m x')),
      }),
    );

    expect(code).toBe(0);
    const output = out.join('');
    expect(output).toContain('deny');
    expect(output).toContain('git exploded');
  });

  it('blocks the stop it could not check', async () => {
    await runCommand(
      'gate',
      ['--mode=stop'],
      dependencies({
        exec: exploding,
        readStdin: () => Promise.resolve(JSON.stringify({ cwd: root })),
      }),
    );

    const decision = JSON.parse(out.join('')) as Record<string, unknown>;
    expect(decision.decision).toBe('block');
    expect(String(decision.reason)).toContain('git exploded');
  });

  it('releases a stop it already blocked once, saying why', async () => {
    await runCommand(
      'gate',
      ['--mode=stop'],
      dependencies({
        exec: exploding,
        readStdin: () =>
          Promise.resolve(
            JSON.stringify({ cwd: root, stop_hook_active: true }),
          ),
      }),
    );

    expect(out.join('')).toBe('');
    expect(errors.join('')).toContain('git exploded');
  });
});

function hasDecisionsIn(checkout: string): boolean {
  return existsSync(path.join(stateDirectory(checkout), 'decisions.jsonl'));
}

describe('session-scoped rungs anchor on the session root (CLAUDE_PROJECT_DIR)', () => {
  /**
  The Stop payload's `cwd` follows the agent's shell: probed live, after a
  `cd` into a nested worktree the payload named the worktree while
  CLAUDE_PROJECT_DIR still named the launch root. In the dialed.run adoption
  about 150 coordinator Stop runs verified -- and sent fixers into -- lane
  worktrees other agents were mid-way through.
  */
  let nested: string;

  beforeEach(() => {
    mkdirSync(path.join(root, '.git'));
    nested = path.join(root, '.claude', 'worktrees', 'lane');
    mkdirSync(nested, { recursive: true });
    writeFileSync(path.join(nested, '.git'), 'gitdir: elsewhere\n');
  });

  function stopFrom(
    payload: Record<string, unknown>,
    rest: string[] = ['--mode=stop'],
  ): Promise<number> {
    return runCommand(
      'gate',
      rest,
      dependencies({
        env: { CLAUDE_PROJECT_DIR: root },
        readStdin: () =>
          Promise.resolve(JSON.stringify({ cwd: nested, ...payload })),
      }),
    );
  }

  it('verifies the session root, not the worktree the shell wandered into', async () => {
    await stopFrom({});

    expect(hasDecisionsIn(root)).toBe(true);
    expect(hasDecisionsIn(nested)).toBe(false);
  });

  it('keeps the payload cwd on hosts that do not set the variable', async () => {
    // Codex and Copilot expose no project root; a stray CLAUDE_PROJECT_DIR in
    // their environment must not be read as theirs.
    await stopFrom({}, ['--mode=stop', '--dialect=codex']);

    expect(hasDecisionsIn(nested)).toBe(true);
    expect(hasDecisionsIn(root)).toBe(false);
  });

  it('keeps the payload cwd for a subagent, which runs in its own worktree', async () => {
    await stopFrom({ agent_id: 'lane', agent_type: 'general-purpose' });

    expect(hasDecisionsIn(nested)).toBe(true);
  });

  it('ignores a CLAUDE_PROJECT_DIR that is not inside a repository', async () => {
    const elsewhere = mkdtempSync(path.join(tmpdir(), 'guardrails-not-repo-'));
    try {
      await runCommand(
        'gate',
        ['--mode=stop'],
        dependencies({
          env: { CLAUDE_PROJECT_DIR: elsewhere },
          readStdin: () => Promise.resolve(JSON.stringify({ cwd: nested })),
        }),
      );
      expect(hasDecisionsIn(nested)).toBe(true);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it('ends the session at the session root', async () => {
    saveSession(
      stateDirectory(root),
      'sid',
      loadSession(stateDirectory(root), 'sid'),
    );
    await runCommand(
      'session-end',
      [],
      dependencies({
        env: { CLAUDE_PROJECT_DIR: root },
        readStdin: () =>
          Promise.resolve(JSON.stringify({ session_id: 'sid', cwd: nested })),
      }),
    );

    expect(existsSync(sessionFile(stateDirectory(root), 'sid'))).toBe(false);
  });
});

/**
An exec under which every checkout in `failing` has one eslint error on a
changed `src/foo.ts`, and every other checkout is clean. Checkouts are
compared by real path, since a recorded worktree is.
*/
function failingIn(failing: readonly string[]): Exec {
  const real = new Set(failing.map((checkout) => realpathSync(checkout)));
  return (command, args, options) => {
    const cwd = options?.cwd ?? root;
    if (!real.has(realpathSync(cwd))) return Promise.resolve(ok(''));
    const line = [command, ...args].join(' ');
    if (line.includes('--name-only')) return Promise.resolve(ok('src/foo.ts'));
    if (line.includes('HEAD')) return Promise.resolve(ok(''));
    if (line.includes('eslint')) {
      return Promise.resolve(
        ok(
          JSON.stringify([
            {
              filePath: path.join(cwd, 'src/foo.ts'),
              messages: [
                { ruleId: 'no-console', severity: 2, message: 'x', line: 1 },
              ],
            },
          ]),
        ),
      );
    }
    return Promise.resolve(ok(''));
  };
}

/**
The relative path of session `sid`'s Stop manifest, as a checkout's own pointer prints it.
*/
const SID_STOP_MANIFEST = path.join('.guardrails', 'state', 'sid.last.json');

/**
A linked worktree of `root` with a config and an install of its own.
*/
function adoptedWorktree(checkout: string): string {
  linkWorktree(path.join(root, '.git'), checkout, path.basename(checkout));
  writeFileSync(path.join(checkout, 'guardrails.config.json'), '{}');
  installStub(checkout);
  return realpathSync(checkout);
}

/**
Record `worktrees` as the ones session `sid` edited, at `root`.
*/
function recordEdit(...worktrees: string[]): void {
  saveEditedWorktrees(stateDirectory(root), 'sid', worktrees);
}

/**
A Claude main-thread Stop of session `sid` at `root`, and what it printed.
*/
async function stopAtSessionRoot(
  exec: Exec,
  payload: Record<string, unknown> = {},
  rest: string[] = ['--mode=stop'],
): Promise<string> {
  await runCommand(
    'gate',
    rest,
    dependencies({
      exec,
      env: { CLAUDE_PROJECT_DIR: root },
      readStdin: () =>
        Promise.resolve(
          JSON.stringify({ session_id: 'sid', cwd: root, ...payload }),
        ),
    }),
  );
  return out.join('');
}

/**
The reason a printed Stop block gives.
*/
function blockReasonOf(printed: string): string {
  const decision: unknown = JSON.parse(printed);
  return isRecord(decision) ? String(decision.reason) : '';
}

describe('the Stop gate also checks the worktrees the main thread edited (#334)', () => {
  let lane: string;
  let sibling: string;

  beforeEach(() => {
    mkdirSync(path.join(root, '.git'));
    lane = adoptedWorktree(path.join(root, '.claude', 'worktrees', 'lane'));
    sibling = adoptedWorktree(`${root}-sibling`);
  });

  afterEach(() => {
    rmSync(sibling, { recursive: true, force: true });
  });

  it('gates an edited nested worktree, naming its manifest absolutely', async () => {
    recordEdit(lane);

    const printed = await stopAtSessionRoot(failingIn([lane]));

    const manifest = path.join(lane, SID_STOP_MANIFEST);
    expect(blockReasonOf(printed)).toContain(`written to ${manifest}`);
    expect(blockReasonOf(printed)).toContain(
      `\`${String(fixerCheckLine(manifest))}\``,
    );
    expect(hasDecisionsIn(root)).toBe(true);
    expect(hasDecisionsIn(lane)).toBe(true);
  });

  it('gates an edited sibling worktree', async () => {
    recordEdit(sibling);

    const printed = await stopAtSessionRoot(failingIn([sibling]));

    expect(blockReasonOf(printed)).toContain(
      `written to ${path.join(sibling, SID_STOP_MANIFEST)}`,
    );
  });

  it('blocks on the session root first, and gives the worktree no decision yet', async () => {
    recordEdit(lane);

    const printed = await stopAtSessionRoot(failingIn([root, lane]));

    expect(blockReasonOf(printed)).toContain(`written to ${SID_STOP_MANIFEST}`);
    expect(hasDecisionsIn(lane)).toBe(false);
  });

  it('gates the worktrees in order, and stops at the first that blocks', async () => {
    recordEdit(lane, sibling);
    const [first = '', second = ''] = [lane, sibling].toSorted((left, right) =>
      left.localeCompare(right),
    );

    const printed = await stopAtSessionRoot(failingIn([lane, sibling]));

    expect(blockReasonOf(printed)).toContain(
      `written to ${path.join(first, SID_STOP_MANIFEST)}`,
    );
    expect(hasDecisionsIn(second)).toBe(false);
  });

  it('ends the turn when every checkout is clean', async () => {
    recordEdit(lane, sibling);

    const printed = await stopAtSessionRoot(failingIn([]));

    expect(printed).toBe('');
    expect(hasDecisionsIn(lane)).toBe(true);
    expect(hasDecisionsIn(sibling)).toBe(true);
  });

  it('leaves a worktree the shell only wandered into alone', async () => {
    const printed = await stopAtSessionRoot(failingIn([lane]), { cwd: lane });

    expect(printed).toBe('');
    expect(hasDecisionsIn(lane)).toBe(false);
  });

  it("covers one checkout on a subagent's Stop", async () => {
    recordEdit(lane);

    await stopAtSessionRoot(failingIn([lane]), {
      agent_id: 'lane',
      agent_type: 'general-purpose',
    });

    expect(hasDecisionsIn(lane)).toBe(false);
  });

  it.each(['codex', 'antigravity'])(
    'tracks a normalized %s patch through Stop and SessionEnd from the turn cwd',
    async (dialect) => {
      const agent = ['--dialect=' + dialect];
      const context = dependencies({
        env: { CLAUDE_PROJECT_DIR: lane },
        readStdin: () =>
          Promise.resolve(
            JSON.stringify({
              cwd: root,
              session_id: 'sid',
              tool_name: 'apply_patch',
              tool_input: {
                command: `*** Begin Patch\n*** Add File: ${sibling}/src/foo.ts\n+console.log(1);\n*** End Patch`,
              },
            }),
          ),
      });
      await runCommand('autofix', agent, context);
      expect(editedWorktreesAt(root)).toEqual([sibling]);
      const printed = await stopAtSessionRoot(failingIn([sibling]), {}, [
        '--mode=stop',
        ...agent,
      ]);
      expect(blockReasonOf(printed)).toContain(
        path.join(sibling, SID_STOP_MANIFEST),
      );
      expect(hasDecisionsIn(sibling)).toBe(true);
      await runCommand('session-end', agent, context);
      expect(editedWorktreesAt(root)).toEqual([]);
      expect(existsSync(sessionFile(stateDirectory(sibling), 'sid'))).toBe(
        false,
      );
    },
  );

  it('keeps a main Copilot Stop out of Claude worktree state', async () => {
    recordEdit(lane);
    await stopAtSessionRoot(failingIn([lane]), {}, [
      '--mode=stop',
      '--dialect=copilot',
    ]);
    expect(hasDecisionsIn(lane)).toBe(false);
  });

  it.each(['codex', 'copilot'])(
    'keeps a %s subagent out of the main worktree record',
    async (dialect) => {
      recordEdit(lane);
      await stopAtSessionRoot(failingIn([lane]), { agent_id: 'other' }, [
        '--mode=stop',
        '--dialect=' + dialect,
      ]);
      expect(hasDecisionsIn(lane)).toBe(false);
    },
  );

  it('checks no worktree while a fixer of the session is in flight', async () => {
    recordEdit(lane);

    const printed = await stopAtSessionRoot(failingIn([lane]), {
      background_tasks: [backgroundAgent('subagent', 'guardrail-fixer')],
    });

    expect(printed).toBe('');
    expect(hasDecisionsIn(lane)).toBe(false);
  });

  it('drops a removed worktree from the record', async () => {
    recordEdit(lane, sibling);
    rmSync(sibling, { recursive: true, force: true });

    await stopAtSessionRoot(failingIn([]));

    expect(editedWorktreesAt(root)).toEqual([lane]);
  });
});

describe('an edited worktree the Stop gate cannot check in-process (#334)', () => {
  let lane: string;

  beforeEach(() => {
    mkdirSync(path.join(root, '.git'));
    const checkout = path.join(root, '.claude', 'worktrees', 'lane');
    linkWorktree(path.join(root, '.git'), checkout, 'lane');
    lane = realpathSync(checkout);
    recordEdit(lane);
  });

  it('blocks once on an adopted worktree with no install, naming the remedy', async () => {
    writeFileSync(path.join(lane, 'guardrails.config.json'), '{}');

    const printed = await stopAtSessionRoot(failingIn([lane]));

    const reason = blockReasonOf(printed);
    expect(reason).toContain(lane);
    expect(reason).toContain('npm ci');
    expect(hasDecisionsIn(lane)).toBe(false);
  });

  it('releases it on the retry, saying why', async () => {
    writeFileSync(path.join(lane, 'guardrails.config.json'), '{}');

    const printed = await stopAtSessionRoot(failingIn([lane]), {
      stop_hook_active: true,
    });

    expect(printed).toBe('');
    expect(errors.join('')).toContain('npm ci');
  });

  it('checks no later worktree on the block, and moves on to it on the retry', async () => {
    writeFileSync(path.join(lane, 'guardrails.config.json'), '{}');
    const later = adoptedWorktree(
      path.join(root, '.claude', 'worktrees', 'later'),
    );
    recordEdit(lane, later);

    await stopAtSessionRoot(failingIn([later]));
    expect(hasDecisionsIn(later)).toBe(false);

    await stopAtSessionRoot(failingIn([later]), { stop_hook_active: true });
    expect(hasDecisionsIn(later)).toBe(true);
  });

  it('skips a worktree that never adopted guardrails', async () => {
    installStub(lane);

    const printed = await stopAtSessionRoot(failingIn([lane]));

    expect(printed).toBe('');
    expect(errors.join('')).toBe('');
    expect(hasDecisionsIn(lane)).toBe(false);
  });
});

/**
End session `sid` from a Claude main thread rooted at `root`.
*/
async function endSession(): Promise<void> {
  await runCommand(
    'session-end',
    [],
    dependencies({
      env: { CLAUDE_PROJECT_DIR: root },
      readStdin: () =>
        Promise.resolve(JSON.stringify({ session_id: 'sid', cwd: root })),
    }),
  );
}

describe('session-end cleans up the worktrees the main thread edited (#334)', () => {
  let lane: string;

  beforeEach(() => {
    mkdirSync(path.join(root, '.git'));
    lane = adoptedWorktree(path.join(root, '.claude', 'worktrees', 'lane'));
    recordEdit(lane);
    saveSession(
      stateDirectory(lane),
      'sid',
      loadSession(stateDirectory(lane), 'sid'),
    );
  });

  it("removes the session's file in each edited worktree", async () => {
    await endSession();

    expect(existsSync(sessionFile(stateDirectory(lane), 'sid'))).toBe(false);
  });

  it('removes the record itself', async () => {
    await endSession();

    expect(
      existsSync(path.join(stateDirectory(root), 'sid.worktrees.json')),
    ).toBe(false);
  });
});

/**
A result that arrives only after any test has long finished.
*/
function eventually(): Promise<ExecResult> {
  return new Promise<ExecResult>((resolve) => {
    setTimeout(() => {
      resolve(ok(''));
    }, 60_000).unref();
  });
}

/**
An exec that answers only after any test has long finished.
*/
const hanging: Exec = eventually;

/**
The SIGTERM listeners added since `before` was taken.
*/
function addedSigtermListeners(before: readonly unknown[]) {
  return process
    .listeners('SIGTERM')
    .filter((listener) => !before.includes(listener));
}

/**
An exec on whose eslint run the gate hangs, with `src/foo.ts` changed.
*/
const hangingAtEslint: Exec = (command, args) => {
  if (command.includes('eslint')) {
    return eventually();
  }
  return Promise.resolve(
    ok(args.includes('--name-only') ? 'src/foo.ts\n' : ''),
  );
};

function eslintOnlyWithDeadline(): void {
  writeFileSync(
    path.join(root, 'guardrails.config.json'),
    JSON.stringify({
      hookDeadlineSeconds: 60,
      analyzers: {
        eslint: 'required',
        tsc: 'off',
        knip: 'off',
        'dependency-cruiser': 'off',
        stryker: 'off',
        dupes: 'off',
        complexity: 'off',
      },
    }),
  );
}

/**
The rows of the run log beside `root/gate.lock`.
*/
function loggedRows() {
  return parseRuns(
    readFileSync(runLogPath(path.join(root, 'gate.lock')), 'utf8'),
  );
}

describe('hook gates finish before the host gives up on them', () => {
  /**
  Every host treats a hook timeout as fail-open, so a gate still running
  when the host's timeout fires has decided nothing -- and in the field such
  gates ran on for up to twenty minutes, analyzers and all. The CLI now
  keeps its own, shorter deadline.
  */

  let terminated: number;
  let exitCodes: number[];

  beforeEach(() => {
    terminated = 0;
    exitCodes = [];
    mkdirSync(path.join(root, '.git'));
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({ hookDeadlineSeconds: 0.05 }),
    );
  });

  function deadlined(
    stdin: string,
    { exec = hanging, env = {} }: { exec?: Exec; env?: NodeJS.ProcessEnv } = {},
  ): CliDependencies {
    return dependencies({
      exec,
      env,
      readStdin: () => Promise.resolve(stdin),
      terminate: () => {
        terminated += 1;
        return 0;
      },
      exit: (code) => {
        exitCodes.push(code);
      },
    });
  }

  it('denies a git write it could not finish checking, and stops its analyzers', async () => {
    await runCommand(
      'gate',
      ['--mode=pretooluse'],
      deadlined(shellStdin('git commit -m x')),
    );

    const output = out.join('');
    expect(output).toContain('deny');
    expect(output).toContain('did not finish');
    expect(terminated).toBe(1);
    expect(exitCodes).toEqual([0]);
  });

  it('says it was waiting for the mutation lock, and on whom, when it was', async () => {
    await runCommand('gate', ['--mode=pretooluse'], {
      ...deadlined(shellStdin('git commit -m x')),
      lockWait: () => 'dialed-164 (push) is mutating, 62% (160/258)',
    });

    const output = out.join('');
    expect(output).toContain(
      'It was waiting for the mutation lock: dialed-164 (push) is mutating, 62% (160/258).',
    );
    expect(output).toContain(
      'mutationLock.commitWaitSeconds below hookDeadlineSeconds',
    );
  });

  it('names no lock when it was not waiting on one', async () => {
    // No `lockWait` seam: the real one, and this gate never waited.
    await runCommand(
      'gate',
      ['--mode=pretooluse'],
      deadlined(shellStdin('git commit -m x')),
    );

    expect(out.join('')).not.toContain('mutation lock');
  });

  it('blames the machine when the gate named no phase yet (#317)', async () => {
    await runCommand(
      'gate',
      ['--mode=pretooluse'],
      deadlined(shellStdin('git commit -m x')),
    );

    expect(out.join('')).toContain(
      'Something else is likely loading the machine',
    );
    expect(out.join('')).not.toContain('It was ');
  });

  it.each(['codex', 'antigravity'])(
    'blocks a %s Stop once on the internal deadline',
    async (dialect) => {
      await runCommand(
        'gate',
        ['--mode=stop', '--dialect=' + dialect],
        deadlined(JSON.stringify({ cwd: root })),
      );
      expect(blockReasonOf(out.join(''))).toContain('did not finish');
      expect(terminated).toBe(1);
    },
  );

  it('lets a stop end when the gate runs out of time, saying so', async () => {
    await runCommand(
      'gate',
      ['--mode=stop'],
      deadlined(JSON.stringify({ cwd: root })),
    );

    expect(out.join('')).toBe('');
    expect(errors.join('')).toContain('did not finish');
    expect(terminated).toBe(1);
  });

  it('drops anything the abandoned gate prints afterwards', async () => {
    // The gate keeps running until the analyzers die; a block it reaches then
    // must not follow the decision already given.
    // The analyzers are held until after the abandonment, then answer with a
    // finding that WOULD block the stop if it were allowed to print.
    const eslint = JSON.stringify([
      {
        filePath: path.join(root, 'src/foo.ts'),
        messages: [
          { ruleId: 'no-console', severity: 2, message: 'x', line: 1 },
        ],
      },
    ]);
    const { promise: held, resolve: release } =
      Promise.withResolvers<undefined>();
    const late: Exec = async (command, args) => {
      await held;
      const line = [command, ...args].join(' ');
      if (line.includes('--name-only')) return ok('src/foo.ts');
      if (line.includes('HEAD')) return ok('');
      if (line.includes('eslint')) return ok(eslint);
      return ok('');
    };
    await runCommand(
      'gate',
      ['--mode=stop'],
      deadlined(JSON.stringify({ session_id: 'sid', cwd: root }), {
        exec: late,
      }),
    );
    expect(exitCodes).toEqual([0]);
    release(undefined);
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(out.join('')).toBe('');
    expect(errors.join('')).not.toContain('releasing');
  });

  it('ends the process itself when no exit is injected', async () => {
    const exits: unknown[] = [];
    const spy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      exits.push(code);
      throw new Error('process.exit called');
    });
    try {
      await expect(
        runCommand(
          'gate',
          ['--mode=stop'],
          dependencies({
            exec: hanging,
            readStdin: () => Promise.resolve(JSON.stringify({ cwd: root })),
            terminate: () => 0,
          }),
        ),
      ).rejects.toThrow('process.exit called');
    } finally {
      spy.mockRestore();
    }

    expect(exits).toEqual([0]);
  });

  it('stops its own analyzers when it is terminated itself', async () => {
    // A delegating run's deadline SIGTERMs the delegate; its default
    // disposition would die and orphan the analyzers IT spawned.
    const before = process.listeners('SIGTERM');
    const added: number[] = [];
    const terminatedMidGate: Exec = () => {
      const listeners = addedSigtermListeners(before);
      added.push(listeners.length);
      for (const listener of listeners) {
        listener('SIGTERM');
      }
      return eventually();
    };

    await runCommand(
      'gate',
      ['--mode=stop'],
      deadlined(JSON.stringify({ cwd: root }), { exec: terminatedMidGate }),
    );

    expect(added[0]).toBe(1);
    expect(exitCodes[0]).toBe(143);
    expect(terminated).toBe(2);
  });

  it('stops listening for SIGTERM once the gate has decided', async () => {
    const before = process.listeners('SIGTERM');

    await runCommand(
      'gate',
      ['--mode=pretooluse'],
      deadlined(shellStdin('git commit -m x')),
    );

    expect(addedSigtermListeners(before)).toEqual([]);
  });

  it('reads the deadline from the repository root, not the directory it ran in', async () => {
    mkdirSync(path.join(root, 'src'));

    await runCommand(
      'gate',
      ['--mode=stop'],
      deadlined(JSON.stringify({ cwd: path.join(root, 'src') })),
    );

    expect(terminated).toBe(1);
  });

  describe('which directory names the repository', () => {
    let elsewhere: string;

    beforeEach(() => {
      elsewhere = mkdtempSync(path.join(tmpdir(), 'guardrails-cli-else-'));
      mkdirSync(path.join(elsewhere, '.git'));
    });

    afterEach(() => {
      rmSync(elsewhere, { recursive: true, force: true });
    });

    it('a stop follows the session root over the payload cwd', async () => {
      await runCommand(
        'gate',
        ['--mode=stop'],
        deadlined(JSON.stringify({ cwd: elsewhere }), {
          env: { CLAUDE_PROJECT_DIR: root },
        }),
      );

      expect(terminated).toBe(1);
    });

    it('a tool-scoped gate follows the payload cwd over the session root', async () => {
      await runCommand(
        'gate',
        ['--mode=pretooluse'],
        deadlined(shellStdin('git commit -m x'), {
          env: { CLAUDE_PROJECT_DIR: elsewhere },
        }),
      );

      expect(terminated).toBe(1);
    });
  });

  it("bounds a Stop by the session root's deadline, not an edited worktree's (#334)", async () => {
    const lane = adoptedWorktree(
      path.join(root, '.claude', 'worktrees', 'lane'),
    );
    writeFileSync(
      path.join(lane, 'guardrails.config.json'),
      JSON.stringify({ hookDeadlineSeconds: 600 }),
    );
    recordEdit(lane);
    // The root answers; only the worktree's own run hangs.
    const hangsInLane: Exec = (_command, _args, options) =>
      realpathSync(options?.cwd ?? root) === lane
        ? eventually()
        : Promise.resolve(ok(''));

    await runCommand(
      'gate',
      ['--mode=stop'],
      deadlined(JSON.stringify({ session_id: 'sid', cwd: root }), {
        exec: hangsInLane,
        env: { CLAUDE_PROJECT_DIR: root },
      }),
    );

    expect(terminated).toBe(1);
    expect(errors.join('')).toContain('did not finish');
  });

  it('cancels its deadline timer once the gate has finished', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await runCommand(
        'gate',
        ['--mode=stop'],
        deadlined(JSON.stringify({ cwd: root }), {
          exec: () => Promise.resolve(ok('')),
        }),
      );

      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves a gate that finishes in time alone', async () => {
    await runCommand(
      'gate',
      ['--mode=stop'],
      deadlined(JSON.stringify({ cwd: root }), {
        exec: () => Promise.resolve(ok('')),
      }),
    );

    expect(terminated).toBe(0);
    expect(exitCodes).toEqual([]);
    expect(errors.join('')).not.toContain('did not finish');
  });

  describe('the deadline is an instant, counted from the process start (#317)', () => {
    beforeEach(() => {
      writeFileSync(
        path.join(root, 'guardrails.config.json'),
        JSON.stringify({ hookDeadlineSeconds: 60 }),
      );
    });

    it('abandons at once when the process started longer ago than the deadline', async () => {
      await runCommand('gate', ['--mode=pretooluse'], {
        ...deadlined(shellStdin('git commit -m x')),
        startedAt: Date.now() - 61_000,
      });

      expect(out.join('')).toContain('did not finish within 60s');
      expect(terminated).toBe(1);
    });

    it("abandons a delegated run at its parent's deadline, less two seconds", async () => {
      await runCommand(
        'gate',
        ['--mode=pretooluse'],
        deadlined(shellStdin('git commit -m x'), {
          env: { GUARDRAILS_HOOK_DEADLINE: String(Date.now() + 2050) },
        }),
      );

      expect(terminated).toBe(1);
    });

    it('names the phase it ran out of time in, and does not blame the machine', async () => {
      eslintOnlyWithDeadline();
      await runCommand('gate', ['--mode=pretooluse'], {
        ...deadlined(shellStdin('git commit -m x'), { exec: hangingAtEslint }),
        startedAt: Date.now() - 59_000,
      });

      const reason = preToolUseReason(out.join(''));
      expect(reason).toBe(
        'guardrails: the commit gate did not finish within 60s, so this git ' +
          'command was not checked. It was running eslint when time ran out. ' +
          'Run `npx --no-install guardrails-core gate --mode=commit` in ' +
          'the background, where it has no deadline. Once it passes, make ' +
          'the same commit again: the pass counts for exactly what is ' +
          'staged now, if nothing unstaged or untracked is left beside it.',
      );
    });

    it('says it was waiting for the lock, whatever phase it was in', async () => {
      eslintOnlyWithDeadline();
      await runCommand('gate', ['--mode=pretooluse'], {
        ...deadlined(shellStdin('git commit -m x'), { exec: hangingAtEslint }),
        startedAt: Date.now() - 59_000,
        lockWait: () => 'app (push) is mutating',
      });

      const reason = String(preToolUseReason(out.join('')));
      expect(reason).toContain(
        'It was waiting for the mutation lock: app (push) is mutating.',
      );
      expect(reason).not.toContain('running eslint');
    });

    describe('an abandoned gate leaves its row in the run log', () => {
      beforeEach(() => {
        vi.stubEnv('GUARDRAILS_GATE_LOCK', path.join(root, 'gate.lock'));
        eslintOnlyWithDeadline();
      });

      afterEach(() => {
        vi.unstubAllEnvs();
      });

      it('at the commit rung, with the phase it was in', async () => {
        await runCommand('gate', ['--mode=pretooluse'], {
          ...deadlined(shellStdin('git commit -m x'), {
            exec: hangingAtEslint,
          }),
          startedAt: Date.now() - 59_000,
        });

        expect(loggedRows()).toEqual([
          expect.objectContaining({
            kind: 'gate',
            rung: 'commit',
            outcome: 'abandoned',
            phase: 'running eslint',
          }),
        ]);
      });

      it('at the stop rung', async () => {
        await runCommand('gate', ['--mode=stop'], {
          ...deadlined(JSON.stringify({ cwd: root, session_id: 'sid' }), {
            exec: hangingAtEslint,
          }),
          startedAt: Date.now() - 59_000,
        });

        expect(loggedRows()).toEqual([
          expect.objectContaining({
            rung: 'stop',
            outcome: 'abandoned',
            phase: 'running eslint',
          }),
        ]);
      });

      it('names the ship from the hook’s own environment', async () => {
        await runCommand('gate', ['--mode=pretooluse'], {
          ...deadlined(shellStdin('git commit -m x'), {
            exec: hangingAtEslint,
            env: { GUARDRAILS_SHIP_ID: 'ship-9' },
          }),
          startedAt: Date.now() - 59_000,
        });

        expect(loggedRows()).toEqual([
          expect.objectContaining({ outcome: 'abandoned', ship: 'ship-9' }),
        ]);
      });

      it('says so on stderr when the row cannot be written', async () => {
        mkdirSync(runLogPath(path.join(root, 'gate.lock')));
        await runCommand('gate', ['--mode=pretooluse'], {
          ...deadlined(shellStdin('git commit -m x'), {
            exec: hangingAtEslint,
          }),
          startedAt: Date.now() - 59_000,
        });

        expect(errors.join('')).toMatch(
          /^guardrails: could not write the run log \(.*\n$/mu,
        );
      });
    });

    it('counts from the start of the process when no start is injected', async () => {
      const origin = vi
        .spyOn(performance, 'timeOrigin', 'get')
        .mockReturnValue(Date.now() - 61_000);
      try {
        const { startedAt: _unused, ...unseamed } = deadlined(
          shellStdin('git commit -m x'),
        );
        await runCommand('gate', ['--mode=pretooluse'], unseamed);
      } finally {
        origin.mockRestore();
      }

      expect(terminated).toBe(1);
    });
  });
});

/**
A repo whose tree fingerprint is always the same one.
*/
const pushExec: Exec = (command, args) => {
  const line = [command, ...args].join(' ');
  if (line.includes('--git-path')) return Promise.resolve(ok('.git/index'));
  if (line.includes('write-tree')) return Promise.resolve(ok('TREE1\n'));
  if (line.includes('merge-base')) return Promise.resolve(ok('BASESHA\n'));
  return Promise.resolve(ok(''));
};

/**
`pushExec`, with a commit to build on.
*/
const commitExec: Exec = (command, args) =>
  args.join(' ') === 'rev-parse HEAD'
    ? Promise.resolve(ok('HEADSHA\n'))
    : pushExec(command, args);

describe('gate --mode=push: a tree that already passed is not re-checked', () => {
  // Git sets it for a commit's hook, and mutation testing runs this suite
  // under one: a pass is not remembered for another index.
  beforeEach(() => {
    vi.stubEnv('GIT_INDEX_FILE', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('refuses a dirty push before reading the cached verdict', async () => {
    const calls: string[] = [];
    const exec: Exec = (command, args) => {
      calls.push([command, ...args].join(' '));
      return Promise.resolve(ok(args[0] === 'status' ? ' M fix.ts\n' : ''));
    };
    expect(
      await runCommand('gate', ['--mode=push'], dependencies({ exec })),
    ).toBe(1);
    expect(errors.join('')).toContain('1 uncommitted');
    expect(calls).toEqual(['git status --porcelain --untracked-files=all']);
  });

  it('says it skipped, and passes', async () => {
    // Every analyzer off, not left `auto` and undeclared: a pass that silently
    // skipped an analyzer is never remembered.
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({
        enforcement: 'block',
        analyzers: {
          eslint: 'off',
          tsc: 'off',
          knip: 'off',
          'dependency-cruiser': 'off',
          stryker: 'off',
          dupes: 'off',
        },
      }),
    );
    const exec = pushExec;
    expect(
      await runCommand('gate', ['--mode=push'], dependencies({ exec })),
    ).toBe(0);
    expect(errors.join('')).not.toContain('cached');

    errors.length = 0;
    expect(
      await runCommand('gate', ['--mode=push'], dependencies({ exec })),
    ).toBe(0);
    expect(errors.join('')).toContain(
      'guardrails: push gate skipped — this exact tree already passed it ' +
        'against the same base (cached: true).',
    );
  });

  it('says a commit was already checked, and lets the hook’s through', async () => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({
        enforcement: 'block',
        analyzers: {
          eslint: 'off',
          tsc: 'off',
          knip: 'off',
          'dependency-cruiser': 'off',
          stryker: 'off',
          dupes: 'off',
        },
      }),
    );
    const exec = commitExec;
    mkdirSync(path.join(root, 'node_modules'), { recursive: true });
    writeFileSync(path.join(root, 'node_modules/.package-lock.json'), '{}');
    const commit = ['--mode=commit'];
    expect(await runCommand('gate', commit, dependencies({ exec }))).toBe(0);
    expect(errors.join('')).not.toContain('cached');
    expect(await runCommand('gate', commit, dependencies({ exec }))).toBe(0);
    expect(errors.join('')).toContain(
      'guardrails: commit gate skipped — this exact commit already passed ' +
        'it in full (cached: true).\n',
    );
    expect(errors.join('')).not.toContain('push gate skipped');
    expect(errors.join('')).not.toContain('not remembered');
  });

  it.each([
    ['--mode=commit', {}, true],
    ['--mode=commit', { GIT_INDEX_FILE: '.git/index' }, false],
    ['--mode=push', {}, false],
  ])(
    '%s under %o says a pass is not remembered: %s',
    async (mode, env, isSaid) => {
      // Nothing says what is installed here, so there is no key.
      writeFileSync(
        path.join(root, 'guardrails.config.json'),
        JSON.stringify({ enforcement: 'block' }),
      );
      await runCommand('gate', [mode], dependencies({ exec: commitExec, env }));
      const line =
        'guardrails: passed, but the pass is not remembered (an analyzer was ' +
        'skipped, capped or deferred), so the next commit is checked again.\n';
      expect(errors.join('').includes(line)).toBe(isSaid);
    },
  );
});

/**
`pushExec`, with `changed` as the branch diff.
*/
function changedExec(changed: string): Exec {
  return (command, args) =>
    args.includes('--name-only')
      ? Promise.resolve(ok(changed))
      : pushExec(command, args);
}

/**
`changedExec`, on a machine with `lockf` whose lock never frees: every
locked stryker run times out.
*/
function lockHeldExec(changed: string): Exec {
  const inner = changedExec(changed);
  return (command, args, options) => {
    if (command === 'sh') {
      return Promise.resolve({
        stdout: '',
        stderr: '',
        code: args.at(-1)?.endsWith(' lockf') === true ? 0 : 1,
      });
    }
    if (command === 'lockf') {
      return Promise.resolve({ stdout: '', stderr: '', code: 75 });
    }
    return inner(command, args, options);
  };
}

const SHIPPED = {
  GUARDRAILS_SHIP_ID: 'ship-1',
  CLAUDE_CODE_SESSION_ID: 'sid',
};

/**
The push gate under `env`, blocked by one finding unless `over` says else.
*/
function pushGate(
  env: NodeJS.ProcessEnv,
  over: CliDependencies = blockingCommitDependencies('block'),
): Promise<number> {
  return runCommand('gate', ['--mode=push'], { ...over, env });
}

/**
The lines the gate printed for ship to read its pointer from.
*/
function shipPointers(): string[] {
  return errors
    .join('')
    .split('\n')
    .filter((line) => line.startsWith(SHIP_POINTER_MARKER));
}

describe('gate --mode=push: run by a ship from a session (#422)', () => {
  it('prints the pointer a commit block prints, and allows its check line in the session', async () => {
    expect(await pushGate(SHIPPED)).toBe(1);
    const manifest = path.join(root, '.guardrails/state/sid-push.last.json');
    const line = fixerCheckLine(manifest) ?? '';
    const [pointer = '', ...others] = shipPointers();
    expect(others).toStrictEqual([]);
    expect(pointer).toContain(
      `Written to ${manifest}. Do NOT read it. Spawn the ` +
        'guardrail-fixer subagent and give it that path to fix, then commit ' +
        'again. To check its own edit the fixer may run exactly this and ' +
        `nothing else; pass it on with the path: \`${line}\``,
    );
    expect(pointer.endsWith(' Then ship again.')).toBe(true);
    expect(errors.join('')).not.toContain('an agent can spawn');
    expect(
      collectSessionScope([root], 'sid', Date.now()).absoluteCheckLines,
    ).toStrictEqual([line]);
  });

  it('closes the loop when a later ship passes', async () => {
    await pushGate(SHIPPED);
    expect(await pushGate(SHIPPED, dependencies({ exec: pushExec }))).toBe(0);
    expect(collectSessionScope([root], 'sid', Date.now()).active).toBe(false);
    expect(errors.join('').split(SHIP_POINTER_MARKER)).toHaveLength(2);
  });

  it('points at the main agent when the block names no fixer', async () => {
    await pushGate(SHIPPED, blockedBy('guardrails/clone-reshaped'));
    const [pointer = ''] = shipPointers();
    expect(pointer).toContain('sid-push.last.json');
    expect(pointer).not.toContain('fixer-check');
    expect(pointer.endsWith(' Then ship again.')).toBe(true);
  });

  it.each([
    ['no ship ran it', { CLAUDE_CODE_SESSION_ID: 'sid' }],
    ['the ship has no session', { GUARDRAILS_SHIP_ID: 'ship-1' }],
    [
      'the session id is no file name',
      { GUARDRAILS_SHIP_ID: 'ship-1', CLAUDE_CODE_SESSION_ID: '../sid' },
    ],
    [
      'the id only starts as one',
      { GUARDRAILS_SHIP_ID: 'ship-1', CLAUDE_CODE_SESSION_ID: 'sid/../x' },
    ],
    [
      'the session id is empty',
      { GUARDRAILS_SHIP_ID: 'ship-1', CLAUDE_CODE_SESSION_ID: '' },
    ],
  ])('opens no loop when %s', async (_why, env) => {
    expect(await pushGate(env)).toBe(1);
    expect(shipPointers()).toStrictEqual([]);
    expect(errors.join('')).toContain(
      'also written to .guardrails/state/nosession-push.last.json',
    );
    expect(collectSessionScope([root], undefined, Date.now()).active).toBe(
      false,
    );
  });

  it('is a push gate’s only: a commit gate under the same variables is the git hook’s', async () => {
    await runCommand('gate', ['--mode=commit'], {
      ...blockingCommitDependencies('block'),
      env: SHIPPED,
    });
    expect(shipPointers()).toStrictEqual([]);
    expect(errors.join('')).toContain('nosession-commit.last.json');
  });
});

describe('gate --mode=push: a push that never gets the mutation lock', () => {
  beforeEach(() => {
    vi.stubEnv('GUARDRAILS_GATE_LOCK', path.join(root, 'gate.lock'));
    writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ devDependencies: { '@stryker-mutator/core': '*' } }),
    );
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({
        enforcement: 'warn',
        mutationLock: { pushWaitSeconds: 5 },
        analyzers: {
          eslint: 'off',
          tsc: 'off',
          knip: 'off',
          'dependency-cruiser': 'off',
          dupes: 'off',
        },
      }),
    );
    mkdirSync(path.join(root, 'src'), { recursive: true });
    writeFileSync(path.join(root, 'src', 'feature.ts'), 'export {};\n');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('queues local verify behind the machine lock even with the CI analyzer set', async () => {
    const exec = lockHeldExec('src/feature.ts');
    expect(await runCommand('verify', [], dependencies({ exec }))).toBe(1);
    expect(errors.join('')).toContain(
      'gave up waiting for the gate lock after 5s',
    );
  });

  it('blocks even under warn, exits 75, names no fixer, and says what to do', async () => {
    const exec = lockHeldExec('src/feature.ts');
    expect(
      await runCommand('gate', ['--mode=push'], dependencies({ exec })),
    ).toBe(75);
    const said = errors.join('');
    expect(said).toContain(
      'guardrails: gave up waiting for the gate lock after 5s',
    );
    expect(said).toContain('Re-run the push to re-queue');
    expect(said).not.toContain('subagent');
  });
});

/**
The dogfooding finding behind this block: with the mutation lock busy, a
commit that had two real errors was reported as "9 violation(s)" and all
nine were handed to a fixer, seven of them `guardrails/mutation-deferred`
warnings whose own text is "Nothing to do". A pointer counts, and a manifest
holds, what blocks.
*/
/**
One eslint error on `src/feature.ts`, and a lock that never frees.
*/
function busyLockWithAnError(): Exec {
  const eslintJson = JSON.stringify([
    {
      filePath: path.join(root, 'src/feature.ts'),
      messages: [
        {
          ruleId: 'no-console',
          severity: 2,
          message: 'Unexpected console.',
          line: 1,
        },
      ],
    },
  ]);
  const inner = lockHeldExec('src/feature.ts\nsrc/other.ts');
  return (command, args, options) =>
    [command, ...args].join(' ').includes('eslint')
      ? Promise.resolve(ok(eslintJson))
      : inner(command, args, options);
}

/**
A repo with stryker and eslint declared, and `analyzers` over the defaults.
*/
function configureBusyLockRepo(analyzers: Record<string, string>): void {
  writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({
      devDependencies: { '@stryker-mutator/core': '*', eslint: '*' },
    }),
  );
  writeFileSync(
    path.join(root, 'guardrails.config.json'),
    JSON.stringify({
      enforcement: 'block',
      analyzers: {
        tsc: 'off',
        knip: 'off',
        'dependency-cruiser': 'off',
        dupes: 'off',
        ...analyzers,
      },
    }),
  );
  mkdirSync(path.join(root, 'src'), { recursive: true });
  writeFileSync(path.join(root, 'src', 'feature.ts'), 'export {};\n');
  writeFileSync(path.join(root, 'src', 'other.ts'), 'export {};\n');
}

/**
The deny reason a Claude Code `git commit` through Bash is given.
*/
async function commitThroughBash(exec: Exec): Promise<string> {
  const stdin = JSON.stringify({
    cwd: root,
    session_id: 'sid',
    tool_name: 'Bash',
    tool_input: { command: 'git commit -m x' },
  });
  await runCommand(
    'gate',
    ['--mode=pretooluse'],
    dependencies({ exec, readStdin: () => Promise.resolve(stdin) }),
  );
  const printed = JSON.parse(out.join('')) as {
    hookSpecificOutput: { permissionDecisionReason: string };
  };
  return printed.hookSpecificOutput.permissionDecisionReason;
}

/**
The manifest a block wrote under `id`.
*/
function manifestOf(id: string): Violation[] {
  return JSON.parse(
    readFileSync(path.join(stateDirectory(root), `${id}.last.json`), 'utf8'),
  ) as Violation[];
}

/**
`changedExec` for `src/feature.ts`, on a machine with `lockf` whose lock is
free: each stryker run's `timeoutMs` is pushed onto `budgets`, and it writes
no report.
*/
function freeLockExec(budgets: (number | undefined)[]): Exec {
  const inner = changedExec('src/feature.ts');
  return (command, args, options) => {
    if (command === 'sh') {
      return Promise.resolve({
        stdout: '',
        stderr: '',
        code: args.at(-1)?.endsWith(' lockf') === true ? 0 : 1,
      });
    }
    if (command === 'lockf' && args.includes('--mutate')) {
      budgets.push(options?.timeoutMs);
    }
    return command === 'lockf'
      ? Promise.resolve(ok(''))
      : inner(command, args, options);
  };
}

/**
`freeLockExec`, but each stryker run goes on until its hold watch stops it:
on fake timers, a second after it starts (#421).
*/
function cappedLockExec(): Exec {
  const free = freeLockExec([]);
  return (command, args, options) => {
    if (command !== 'lockf' || !args.includes('--mutate')) {
      return free(command, args, options);
    }
    return new Promise((resolve) => {
      options?.abort?.addEventListener('abort', () => {
        resolve({ stdout: '', stderr: '', code: 130, timedOut: true });
      });
      vi.advanceTimersByTime(1000);
    });
  };
}

/**
A Claude Code `git commit` through Bash, from a hook process started at `startedAt`.
*/
async function commitStartedAt(exec: Exec, startedAt: number): Promise<void> {
  const stdin = JSON.stringify({
    cwd: root,
    session_id: 'sid',
    tool_name: 'Bash',
    tool_input: { command: 'git commit -m x' },
  });
  await runCommand(
    'gate',
    ['--mode=pretooluse'],
    dependencies({ exec, startedAt, readStdin: () => Promise.resolve(stdin) }),
  );
}

describe('the PreToolUse commit gate gives stryker a budget (#317)', () => {
  beforeEach(() => {
    vi.stubEnv('GUARDRAILS_GATE_LOCK', path.join(root, 'gate.lock'));
    configureBusyLockRepo({ eslint: 'off' });
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({
        enforcement: 'block',
        hookDeadlineSeconds: 240,
        mutationLock: { stopGraceSeconds: 10 },
        analyzers: {
          eslint: 'off',
          tsc: 'off',
          knip: 'off',
          'dependency-cruiser': 'off',
          dupes: 'off',
        },
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('stops stryker its stop grace and twenty seconds before the deadline', async () => {
    const budgets: (number | undefined)[] = [];
    // 240s from a start 100s ago, less 10s of grace and 20s after stryker.
    await commitStartedAt(freeLockExec(budgets), Date.now() - 100_000);
    expect(budgets).toHaveLength(1);
    expect(budgets[0]).toBeGreaterThan(105_000);
    expect(budgets[0]).toBeLessThanOrEqual(110_000);
  });

  it('gives stryker no budget at git’s own pre-commit hook', async () => {
    const budgets: (number | undefined)[] = [];
    await runCommand(
      'gate',
      ['--mode=commit'],
      dependencies({ exec: freeLockExec(budgets) }),
    );
    expect(budgets).toEqual([undefined]);
  });

  it('allows a commit whose budget ran out, saying mutation was deferred for it', async () => {
    const budgets: (number | undefined)[] = [];
    // The budget ended 10s ago; the deadline is 20s off.
    await commitStartedAt(freeLockExec(budgets), Date.now() - 220_000);
    expect(budgets).toEqual([]);
    const printed = JSON.parse(out.join('')) as {
      hookSpecificOutput: { additionalContext: string };
    };
    expect(printed.hookSpecificOutput.additionalContext).toBe(
      'guardrails: mutation testing was deferred for 1 file(s) because this ' +
        'hook ran out of time for it, so this rung did not measure them. A ' +
        "rung with no deadline runs it: git's own pre-commit hook if it runs " +
        'the gate, and the push rung in any case. Do not report the work ' +
        'done before that push has passed, and do not start a push-rung run ' +
        'only for this.',
    );
    expect(out.join('')).not.toContain('permissionDecision');
  });

  it('allows a commit whose run held the lock past its cap, saying so (#421)', async () => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({
        enforcement: 'block',
        hookDeadlineSeconds: 240,
        mutationLock: { stopGraceSeconds: 10, maxHoldSeconds: 1 },
        analyzers: {
          eslint: 'off',
          tsc: 'off',
          knip: 'off',
          'dependency-cruiser': 'off',
          dupes: 'off',
        },
      }),
    );
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    try {
      await commitStartedAt(cappedLockExec(), Date.now());
    } finally {
      vi.useRealTimers();
    }
    const printed = JSON.parse(out.join('')) as {
      hookSpecificOutput: { additionalContext: string };
    };
    expect(printed.hookSpecificOutput.additionalContext).toBe(
      'guardrails: mutation testing was deferred for 1 file(s) because ' +
        'stryker held the gate lock past its cap (held 1s; cap 1s, set by ' +
        'mutationLock.maxHoldSeconds) and was stopped, so this rung did not ' +
        'measure them. The push rung measures them when you ship ' +
        '(`npx --no-install guardrails-core ship`), under the same cap: if stryker is stopped there ' +
        'too, the push is blocked. Do not report the work done before that ' +
        'push has passed, and do not start a push-rung run only for this.',
    );
  });

  it('allows a commit whose lock was busy, saying the lock was busy', async () => {
    await commitStartedAt(lockHeldExec('src/feature.ts'), Date.now());
    const printed = JSON.parse(out.join('')) as {
      hookSpecificOutput: { additionalContext: string };
    };
    expect(printed.hookSpecificOutput.additionalContext).toContain(
      'guardrails: mutation testing was deferred for 1 file(s) because the ' +
        'mutation lock is busy',
    );
  });

  it('stays silent on a Copilot commit that deferred, which has no channel for it', async () => {
    const stdin = JSON.stringify({
      cwd: root,
      toolName: 'bash',
      toolArgs: { command: 'git commit -m x' },
    });
    await runCommand(
      'gate',
      ['--mode=pretooluse', '--dialect=copilot'],
      dependencies({
        exec: lockHeldExec('src/feature.ts'),
        readStdin: () => Promise.resolve(stdin),
      }),
    );
    expect(out.join('')).toBe('');
  });
});

describe('a blocked commit while the mutation lock is busy', () => {
  beforeEach(() => {
    vi.stubEnv('GUARDRAILS_GATE_LOCK', path.join(root, 'gate.lock'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('counts the error and not the two deferrals in the deny', async () => {
    configureBusyLockRepo({});
    const reason = await commitThroughBash(busyLockWithAnError());
    expect(reason).toContain(
      'guardrails: 1 violation(s), 0 added suppression(s). ',
    );
  });

  it('hands the fixer the error and not the deferrals', async () => {
    configureBusyLockRepo({});
    await commitThroughBash(busyLockWithAnError());
    expect(
      manifestOf('sid-commit').map((violation) => [
        violation.ruleId,
        violation.file,
      ]),
    ).toEqual([['no-console', 'src/feature.ts']]);
  });

  it('routes on what blocks: a warning in a loose class does not pick the thorough fixer', async () => {
    // `guardrails/mutation-deferred` is not loose, so the loose warning here
    // is an eslint one, at severity 1, beside the blocking no-console error.
    configureBusyLockRepo({ stryker: 'off' });
    const eslintJson = JSON.stringify([
      {
        filePath: path.join(root, 'src/feature.ts'),
        messages: [
          { ruleId: 'no-console', severity: 2, message: 'x', line: 1 },
          {
            ruleId: 'vitest/expect-expect',
            severity: 1,
            message: 'y',
            line: 2,
          },
        ],
      },
    ]);
    const inner = changedExec('src/feature.ts');
    const reason = await commitThroughBash((command, args, options) =>
      [command, ...args].join(' ').includes('eslint')
        ? Promise.resolve(ok(eslintJson))
        : inner(command, args, options),
    );
    expect(reason).toContain('Spawn the guardrail-fixer subagent');
  });

  it('says in the deny that the push rung measures them when you ship (#229, #295)', async () => {
    configureBusyLockRepo({});
    const reason = await commitThroughBash(busyLockWithAnError());
    expect(reason).toContain(
      `then commit again.${SID_COMMIT_NOTE} Also, mutation testing was ` +
        'deferred for 2 file(s) because the mutation ' +
        'lock is busy, so this rung did not measure them. The push rung ' +
        'measures them when you ship (`npx --no-install guardrails-core ship`): do not report ' +
        'the work done before that push has passed, and do not start a ' +
        'push-rung run only for this.',
    );
    // A lane is not told to start a push of its own, outside the schedule
    // a coordinator keeps for the lock (#295).
    expect(reason).not.toContain('gate --mode=push');
  });

  it('says it after a wait too, when a Stop-rung fixer holds the file', async () => {
    configureBusyLockRepo({});
    const directory = stateDirectory(root);
    mkdirSync(directory, { recursive: true });
    saveLeases(directory, [
      {
        owner: 'stop:sid',
        manifestPath: '.guardrails/state/sid.last.json',
        fixerAgent: 'guardrail-fixer',
        files: ['src/feature.ts'],
        grantedAt: Date.now(),
        deferrals: 0,
      },
    ]);
    const reason = await commitThroughBash(busyLockWithAnError());
    expect(reason).toContain('guardrails: 1 violation(s), ');
    expect(reason).toContain(
      'Wait for that guardrail-fixer to report, then commit again. Also, ' +
        'mutation testing was deferred for 2 file(s) because the mutation ' +
        'lock is busy, so this rung did not measure them. The push rung ' +
        'measures them when you ship (`npx --no-install guardrails-core ship`): do not report ' +
        'the work done before that push has passed, and do not start a ' +
        'push-rung run only for this.',
    );
    expect(reason).not.toContain('gate --mode=push');
  });

  it('ends a wait with no deferral on the instruction to commit again', async () => {
    configureBusyLockRepo({ stryker: 'off' });
    const directory = stateDirectory(root);
    mkdirSync(directory, { recursive: true });
    saveLeases(directory, [
      {
        owner: 'stop:sid',
        manifestPath: '.guardrails/state/sid.last.json',
        fixerAgent: 'guardrail-fixer',
        files: ['src/feature.ts'],
        grantedAt: Date.now(),
        deferrals: 0,
      },
    ]);
    const reason = await commitThroughBash(busyLockWithAnError());
    expect(
      reason.endsWith('guardrail-fixer to report, then commit again.'),
    ).toBe(true);
  });

  /**
  A warning is in neither the manifest nor the count,
  and a blocked PreToolUse prints nothing but its pointer, so an advisory
  raised on a blocked iteration was seen by nobody.
  */
  it('says in the deny how many warnings did not block, and which rules', async () => {
    configureBusyLockRepo({});
    expect(await commitThroughBash(busyLockWithAnError())).toContain(
      ' 2 warning(s) did not block and are not in the manifest: ' +
        'guardrails/mutation-deferred ×2.',
    );
  });

  it('says nothing about warnings in a deny that has none', async () => {
    configureBusyLockRepo({ stryker: 'off' });
    expect(await commitThroughBash(busyLockWithAnError())).not.toContain(
      'warning(s)',
    );
  });

  it('says nothing about the push rung in a deny with no deferral', async () => {
    configureBusyLockRepo({ stryker: 'off' });
    const reason = await commitThroughBash(busyLockWithAnError());
    expect(reason).toContain('1 violation(s)');
    expect(reason).not.toContain('push rung');
    expect(reason.endsWith(`then commit again.${SID_COMMIT_NOTE}`)).toBe(true);
  });

  it('says it on the hook surface too, where the commit is blocked', async () => {
    configureBusyLockRepo({});
    expect(
      await runCommand(
        'gate',
        ['--mode=commit'],
        dependencies({ exec: busyLockWithAnError() }),
      ),
    ).toBe(1);
    const said = errors.join('');
    expect(said).toContain(
      'guardrails: mutation testing was deferred for 2 file(s) because the ' +
        'mutation lock is busy, so this rung did not measure them. The push ' +
        'rung measures them when you ship (`npx --no-install guardrails-core ship`): do not report ' +
        'the work done before that push has passed, and do not start a ' +
        'push-rung run only for this.\n',
    );
    expect(said).not.toContain('gate --mode=push');
    // The warnings stay in a developer's terminal; only the manifest drops
    // them, and the line that names it says which part it holds.
    expect(said).toContain('[guardrails/mutation-deferred]');
    expect(said).toContain(
      'guardrails: the blocking findings above are also written to ' +
        '.guardrails/state/nosession-commit.last.json',
    );
    expect(manifestOf('nosession-commit')).toHaveLength(1);
  });

  it('says it when the deferral is all there is and the commit passes (#229)', async () => {
    configureBusyLockRepo({ eslint: 'off' });
    expect(
      await runCommand(
        'gate',
        ['--mode=commit'],
        dependencies({ exec: lockHeldExec('src/feature.ts') }),
      ),
    ).toBe(0);
    expect(errors.join('')).toContain(
      'guardrails: mutation testing was deferred for 1 file(s) because the ' +
        'mutation lock is busy, so this rung did not measure them. The push ' +
        'rung measures them when you ship (`npx --no-install guardrails-core ship`): do not report ' +
        'the work done before that push has passed, and do not start a ' +
        'push-rung run only for this.\n',
    );
  });

  it('is silent about the push rung on a commit that deferred nothing', async () => {
    configureBusyLockRepo({ stryker: 'off' });
    expect(
      await runCommand(
        'gate',
        ['--mode=commit'],
        dependencies({ exec: busyLockWithAnError() }),
      ),
    ).toBe(1);
    // Every line, so a note printed with nothing to say is seen too.
    expect(errors).toEqual([
      'src/feature.ts:1 [no-console] Unexpected console. (eslint)\n',
      'guardrails: the blocking findings above are also written to ' +
        '.guardrails/state/nosession-commit.last.json — an agent can spawn ' +
        'the guardrail-fixer subagent against that path instead of working ' +
        'through it inline.\n',
    ]);
  });
});

/**
`changedExec` over `changed`, where `git ls-files --modified` gives each of
`modified` in turn (the commit rung asks before its analyzers run and again
after), the branch diff is `diff`, and eslint reports `eslintJson`.
*/
function partlyStagedExec(
  changed: string,
  modified: readonly string[],
  over: { diff?: string; eslintJson?: string } = {},
): Exec {
  const inner = changedExec(changed);
  let asked = 0;
  return (command, args, options) => {
    const line = [command, ...args].join(' ');
    if (line === 'git ls-files --modified') {
      const answer = modified[asked] ?? '';
      asked += 1;
      return Promise.resolve(ok(answer));
    }
    if (line === 'git diff BASESHA') {
      return Promise.resolve(ok(over.diff ?? ''));
    }
    if (line.includes('eslint')) {
      return Promise.resolve(ok(over.eslintJson ?? '[]'));
    }
    return inner(command, args, options);
  };
}

/**
One eslint error on `src/feature.ts`, as eslint's JSON prints it.
*/
function featureConsoleError(): string {
  return JSON.stringify([
    {
      filePath: path.join(root, 'src/feature.ts'),
      messages: [
        {
          ruleId: 'no-console',
          severity: 2,
          message: 'Unexpected console.',
          line: 1,
        },
      ],
    },
  ]);
}

/**
The deny reason a Claude Code Bash `command` is given.
*/
async function deniedThroughBash(exec: Exec, command: string): Promise<string> {
  const stdin = JSON.stringify({
    cwd: root,
    session_id: 'sid',
    tool_name: 'Bash',
    tool_input: { command },
  });
  await runCommand(
    'gate',
    ['--mode=pretooluse'],
    dependencies({ exec, readStdin: () => Promise.resolve(stdin) }),
  );
  const printed = JSON.parse(out.join('')) as {
    hookSpecificOutput: { permissionDecisionReason: string };
  };
  return printed.hookSpecificOutput.permissionDecisionReason;
}

const INDEX_REMEDY =
  'Staged with unstaged changes on disk (guardrails/staged-differs): ' +
  'src/feature.ts. No fixer can resolve that: it is about the index, ' +
  'which a fixer cannot touch. Stage the unstaged part with ' +
  '`git add src/feature.ts` as its own command, then commit; or set it ' +
  'aside with `git stash --keep-index`, commit, then `git stash pop`.';

const HOOK_ORDER_NOTE =
  ' This check runs before the command does, so a ' +
  '`git add <file> && git commit` or a `git commit -a` of a partly staged ' +
  'file is refused here, before its add runs.';

/**
A partly staged file is about the index, which no fixer can touch, so a
block for it alone sent the agent to a dead end: "spawn the guardrail-fixer"
at both commit surfaces. And at the PreToolUse one the agent's own
`git add <file> && git commit` meets it, because that hook judges the index
before the command's add runs. The way out is a separate `git add`.
*/
describe('a changed file outside the TypeScript project (#312)', () => {
  it.each(['pretooluse', 'stop'])(
    'hands %s back with the file and project to fix',
    async (mode) => {
      mkdirSync(path.join(root, '.git'));
      enforceBlock();
      const changed = changedExec('lib/new.ts');
      await runCommand(
        'gate',
        ['--mode=' + mode, '--dialect=codex'],
        dependencies({
          exec: (command, args, options) => {
            if (command !== 'tsc') return changed(command, args, options);
            return Promise.resolve(
              ok(args.includes('--showConfig') ? '{"files":["index.ts"]}' : ''),
            );
          },
          readStdin: () => Promise.resolve(shellStdin('git commit -m x')),
        }),
      );
      const message = out.join('');
      expect(message).toContain('lib/new.ts');
      expect(message).toContain('tsconfig.json');
      expect(message).not.toContain('guardrail-fixer');
      expect(loadLeases(stateDirectory(root))).toEqual([]);
    },
  );
});

describe('a stale peer installation (#322)', () => {
  it.each([
    ['pretooluse', 'package-lock.json'],
    ['commit', 'package-lock.json'],
    ['commit', 'npm-shrinkwrap.json'],
    ['stop', 'package-lock.json'],
    ['pretooluse', 'yarn.lock'],
    ['stop', ''],
  ])(
    'gives %s to the main agent without a fixer claim (lockfile "%s")',
    async (mode, lockfile) => {
      mkdirSync(path.join(root, '.git'));
      if (lockfile) writeFileSync(path.join(root, lockfile), '{}');
      writeFileSync(
        path.join(root, 'guardrails.config.json'),
        JSON.stringify({
          enforcement: 'block',
          analyzers: { 'npm-peers': { mode: 'required', rung: 'stop' } },
        }),
      );
      const npm = JSON.stringify({
        dependencies: {
          typescript: {
            path: path.join(root, 'node_modules/typescript'),
            version: '5',
            invalid: '^6',
          },
        },
      });
      await runCommand(
        'gate',
        ['--mode=' + mode, '--dialect=codex'],
        dependencies({
          exec: (command) => Promise.resolve(ok(command === 'npm' ? npm : '')),
          readStdin: () =>
            Promise.resolve(
              JSON.stringify({
                session_id: 'sid',
                cwd: root,
                tool_name: 'Bash',
                tool_input: { command: 'git commit -m x' },
              }),
            ),
        }),
      );
      const message = out.join('') + errors.join('');
      if (lockfile.endsWith('.json')) {
        expect(message).toContain('npm ci');
        if (mode === 'commit') {
          expect(message).toContain(
            'package: ^6. Check the installed dependencies against the lockfile.',
          );
        }
      } else {
        expect(message).toContain(
          'Check installed dependencies against package.json and resolve incompatible versions.',
        );
        expect(message).not.toContain('npm ci');
      }
      expect(message).not.toContain('guardrail-fixer');
      expect(loadLeases(stateDirectory(root))).toEqual([]);
      expect(
        existsSync(path.join(stateDirectory(root), 'sid-commit.pre-fix.json')),
      ).toBe(false);
    },
  );
});

describe('a commit refused for a partly staged file (guardrails/staged-differs)', () => {
  beforeEach(() => {
    vi.stubEnv('GUARDRAILS_GATE_LOCK', path.join(root, 'gate.lock'));
    configureBusyLockRepo({ stryker: 'off' });
    // Fixer sources with no build, so a pointer that names a fixer would also
    // say it is missing.
    generatesFixerAgents();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('tells a denied commit to stage or stash, and names no fixer', async () => {
    const reason = await deniedThroughBash(
      partlyStagedExec('src/feature.ts', ['src/feature.ts\n']),
      'git add src/feature.ts && git commit -m x',
    );
    expect(reason).toBe(
      'guardrails: 1 violation(s), 0 added suppression(s). ' +
        INDEX_REMEDY +
        HOOK_ORDER_NOTE,
    );
  });

  it('names what the fix loop added, and stages its files in the same command (#287)', async () => {
    const directory = stateDirectory(root);
    mkdirSync(directory, { recursive: true });
    mkdirSync(path.join(root, 'src'), { recursive: true });
    writeFileSync(path.join(root, 'src', 'shared.ts'), 'export {};\n');
    writeFileSync(path.join(root, 'src', 'util.ts'), 'export {};\n');
    // Created, then deleted: there is nothing of it to stage or to name.
    writeFileSync(path.join(directory, 'sid-commit.pre-fix.json'), '[]');
    saveLoopAdditions(directory, 'sid-commit', {
      created: ['src/shared.ts', 'src/gone.ts'],
      addedTo: ['src/util.ts'],
      isClosed: false,
    });
    const inner = partlyStagedExec('src/feature.ts', ['src/feature.ts\n']);
    const exec: Exec = (command, args, options) =>
      [command, ...args].join(' ') ===
      'git ls-files --modified --others --exclude-standard -- ' +
        'src/shared.ts src/gone.ts src/util.ts'
        ? Promise.resolve(ok('src/shared.ts\nsrc/util.ts\n'))
        : inner(command, args, options);

    const reason = await deniedThroughBash(exec, 'git commit -m x');

    expect(reason).toContain(
      '(guardrails/staged-differs): src/feature.ts, src/shared.ts, ' +
        'src/util.ts. ',
    );
    expect(reason).toContain(
      '`git add src/feature.ts src/shared.ts src/util.ts`',
    );
    expect(reason).toContain(
      `${HOOK_ORDER_NOTE} This fix loop created: src/shared.ts; added ` +
        'lines to: src/util.ts.',
    );
    expect(reason).not.toContain('src/gone.ts');
    expect(reason).not.toContain('stash');
    expect(reason).toContain('Review the fix loop');
    expect(reason).toContain('Recheck the clone finding');
    expect(loadLeases(directory)).toEqual([]);
    expect(existsSync(path.join(directory, 'sid-commit.pre-fix.json'))).toBe(
      false,
    );
  });

  it('names every partly staged file, and stages them in one command', async () => {
    const reason = await deniedThroughBash(
      partlyStagedExec('src/feature.ts\nsrc/other.ts', [
        'src/feature.ts\nsrc/other.ts\n',
      ]),
      'git commit -am x',
    );
    expect(reason).toContain(
      '(guardrails/staged-differs): src/feature.ts, src/other.ts. ',
    );
    expect(reason).toContain('`git add src/feature.ts src/other.ts`');
    expect(reason).not.toContain('subagent');
  });

  it('still names the fixer for the rest, and the index fix beside it', async () => {
    // The second ask, after the analyzers: an edit made while they ran.
    const reason = await deniedThroughBash(
      partlyStagedExec('src/feature.ts', ['', 'src/feature.ts\n'], {
        eslintJson: featureConsoleError(),
      }),
      'git commit -m x',
    );
    expect(reason).toContain(
      'guardrails: 2 violation(s), 0 added suppression(s). Written to ' +
        '.guardrails/state/sid-commit.last.json. Do NOT read it. Spawn the ' +
        'guardrail-fixer subagent and give it that path to fix, then commit ' +
        `again.${SID_COMMIT_NOTE} ${INDEX_REMEDY}${HOOK_ORDER_NOTE}`,
    );
  });

  it('still names the fixer when an added suppression blocks too', async () => {
    const reason = await deniedThroughBash(
      partlyStagedExec('src/feature.ts', ['src/feature.ts\n'], {
        diff: [
          '+++ b/src/feature.ts',
          '@@ -1,0 +1,1 @@',
          '+// eslint-disable-next-line',
        ].join('\n'),
      }),
      'git commit -m x',
    );
    expect(reason).toContain('1 violation(s), 1 added suppression(s). ');
    expect(reason).toContain('Spawn the guardrail-fixer');
    expect(reason).toContain(` ${INDEX_REMEDY}${HOOK_ORDER_NOTE}`);
  });

  it('says nothing about the index on a deny with no partly staged file', async () => {
    const reason = await deniedThroughBash(
      partlyStagedExec('src/feature.ts', [], {
        eslintJson: featureConsoleError(),
      }),
      'git commit -m x',
    );
    expect(reason).toContain('then commit again.');
    expect(reason).not.toContain('staged-differs');
    expect(reason).not.toContain('before its add runs');
  });

  it('tells the git hook the same, in place of the fixer line', async () => {
    expect(
      await runCommand(
        'gate',
        ['--mode=commit'],
        dependencies({
          exec: partlyStagedExec('src/feature.ts', ['src/feature.ts\n']),
        }),
      ),
    ).toBe(1);
    expect(errors).toEqual([
      'src/feature.ts:? [guardrails/staged-differs] src/feature.ts is ' +
        'staged, and the file on disk has changes that are not staged. The ' +
        'gate reads files from disk, so it would be judging content this ' +
        'commit does not hold. Stage the rest (`git add src/feature.ts`) or ' +
        'set it aside (`git stash --keep-index`), then commit again. ' +
        '(guardrails)\n',
      `guardrails: ${INDEX_REMEDY}\n`,
    ]);
  });

  it('keeps the fixer line at the git hook for the rest, and adds the index fix', async () => {
    await runCommand(
      'gate',
      ['--mode=commit'],
      dependencies({
        exec: partlyStagedExec('src/feature.ts', ['', 'src/feature.ts\n'], {
          eslintJson: featureConsoleError(),
        }),
      }),
    );
    const said = errors.join('');
    expect(said).toContain(
      'an agent can spawn the guardrail-fixer subagent against that path',
    );
    expect(said).toContain('has no definition for guardrail-fixer');
    expect(said.endsWith(`guardrails: ${INDEX_REMEDY}\n`)).toBe(true);
  });
});

/**
A machine with `lockf`, whose lock is busy or free, and whose `ps` lists
lockf 400 holding the lock for stryker 500 with `waiting` others queued.
*/
function lockStatusExec(lock: string, isBusy: boolean, waiting: number): Exec {
  const ps = [
    `400 300 lockf -k -s -t 10800 ${lock} stryker run`,
    '500 400 node stryker run',
    ...Array.from(
      { length: waiting },
      (_, index) =>
        `${String(401 + index)} 301 lockf -k -s -t 60 ${lock} stryker run`,
    ),
  ].join('\n');
  return (command, args) => {
    if (command === 'sh') {
      return Promise.resolve({
        stdout: '',
        stderr: '',
        code: args.at(-1)?.endsWith(' lockf') === true ? 0 : 1,
      });
    }
    if (command === 'ps') {
      return Promise.resolve(ok(ps));
    }
    if (command === 'lockf') {
      return Promise.resolve({ stdout: '', stderr: '', code: isBusy ? 75 : 0 });
    }
    return Promise.resolve(ok(''));
  };
}

/**
A machine where every command is missing.
*/
const nothingInstalled: Exec = () =>
  Promise.resolve({ stdout: '', stderr: '', code: 1 });

describe('lock-status: who holds the mutation lock, and who waits', () => {
  let lock: string;

  beforeEach(() => {
    lock = path.join(root, 'gate.lock');
  });

  function statusOf(exec: Exec): Promise<number> {
    return runCommand(
      'lock-status',
      [],
      dependencies({ exec, env: { GUARDRAILS_GATE_LOCK: lock } }),
    );
  }

  it('says the lock is free, and where it is', async () => {
    expect(await statusOf(lockStatusExec(lock, false, 0))).toBe(0);
    expect(out.join('')).toBe(
      `guardrails: the mutation lock is free (${lock}).\n`,
    );
  });

  it('names the holder from its holder file, and counts the queue', async () => {
    writeFileSync(
      `${lock}.holder.json`,
      JSON.stringify({
        repo: '/Users/me/dev/dialed-164',
        rung: 'push',
        pid: 500,
        startedAt: 0,
        phase: 'dry-run',
        tested: 0,
        total: 0,
        reused: 0,
        survived: 0,
      }),
    );
    expect(await statusOf(lockStatusExec(lock, true, 2))).toBe(0);
    expect(out.join('')).toBe(
      'guardrails: the mutation lock is busy: dialed-164 (push) is running ' +
        'the dry run; 2 others waiting.\n' +
        'guardrails: run this once for an estimate; do not poll it. A ' +
        'waiting gate prints who holds the lock itself, once a minute.\n',
    );
  });

  it('says another checkout holds it when there is no holder file', async () => {
    expect(await statusOf(lockStatusExec(lock, true, 0))).toBe(0);
    expect(out.join('')).toContain(
      'guardrails: the mutation lock is busy: another checkout holds it.\n',
    );
  });

  it('says there is no lock to look at on a machine without a locker', async () => {
    expect(await statusOf(nothingInstalled)).toBe(0);
    expect(out.join('')).toBe(
      'guardrails: no lockf or flock on this machine — mutation testing runs ' +
        'unserialized. Install util-linux (flock) to serialize it.\n',
    );
  });

  it('probes the lock without waiting on it', async () => {
    const asked: string[] = [];
    const inner = lockStatusExec(lock, false, 0);
    const exec: Exec = (command, args, options) => {
      asked.push([command, ...args].join(' '));
      return inner(command, args, options);
    };
    await statusOf(exec);
    expect(asked).toContain(`lockf -k -s -t 0 ${lock} true`);
  });

  it('is listed in the usage text', async () => {
    await runCommand('no-such-command', [], dependencies({}));
    expect(errors.join('')).toContain('lock-status');
  });
});

describe('gate-lock is gone with the shell lock', () => {
  it('is not listed in the usage text', async () => {
    await runCommand('no-such-command', [], dependencies({}));
    expect(errors.join('')).not.toContain('gate-lock');
  });
});

/**
`dirtyExec`, plus a git that names `hookPath` as the effective pre-push hook.
The gate DENIES whenever it runs, so "did pretooluse pre-run the push?" is
observable as a deny.
*/
function hookedExec(hookPath: string, code = 0): Exec {
  const dirty = dirtyExec();
  return (command, args, options) =>
    args.join(' ') === 'rev-parse --git-path hooks/pre-push'
      ? Promise.resolve({ stdout: `${hookPath}\n`, stderr: '', code })
      : dirty(command, args, options);
}

function writeHook(relative: string, body: string, mode = 0o755): void {
  const file = path.join(root, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, body, { mode });
}

const GATED_HOOK =
  '#!/bin/sh\nnode ./node_modules/guardrails-core/dist/cli.mjs gate --mode=push || exit 1\n';

async function pushVerdict(command: string, exec: Exec): Promise<string> {
  writeFileSync(
    path.join(root, 'guardrails.config.json'),
    JSON.stringify({ enforcement: 'block' }),
  );
  await runCommand(
    'gate',
    ['--mode=pretooluse'],
    dependencies({
      exec,
      readStdin: () =>
        Promise.resolve(
          JSON.stringify({
            tool_name: 'Bash',
            tool_input: { command },
            cwd: root,
          }),
        ),
    }),
  );
  return out.join('');
}

describe('pretooluse leaves a push to the pre-push hook that gates it', () => {
  it('does not pre-run the gate when the pre-push hook runs gate --mode=push', async () => {
    writeHook('.githooks/pre-push', GATED_HOOK);
    expect(
      await pushVerdict(
        'git push -u origin HEAD',
        hookedExec('.githooks/pre-push'),
      ),
    ).toBe('');
  });

  it.each([
    // Failing closed: a line with git in it keeps its strings, so the commit
    // named in the echo counts and this is not a plain push.
    ['names a commit', 'git push && echo "pushed; git commit next"'],
    // Whatever shell that string is typed into, the push gate must not be
    // left to a hook the string says to skip.
    [
      'carries a hook bypass',
      'git push && tmux send-keys "true; git push --no-verify" Enter',
    ],
    [
      'carries a commit with -n',
      'git push && tmux send-keys "true; git commit -n -m x" Enter',
    ],
  ])('gates a push here when a string beside it %s', async (_what, command) => {
    writeHook('.githooks/pre-push', GATED_HOOK);
    expect(
      await pushVerdict(command, hookedExec('.githooks/pre-push')),
    ).toContain('deny');
  });

  it.each([
    'git push --no-verif',
    'git push --no-veri origin HEAD',
    'git -c core.hookspath=/dev/null push',
    'git -c CORE.HOOKSPATH=/dev/null push',
    'git --config-env=core.hookspath=NOWHERE push',
    // In a quoted heredoc fed to a shell, whose body is no longer dropped.
    "bash <<'EOF'\ngit push --no-verify\nEOF",
    // With a commit beside it that only shows once the quote marks are gone.
    `git push && bash -c 'true'';'" git commit -m x"`,
    // Where the hooks path can be in a file the command points git at.
    'GIT_CONFIG_GLOBAL=/tmp/other.gitconfig git push',
    'HOME=/tmp/elsewhere git push',
    'git -c include.path=/tmp/other.gitconfig push',
    // Where git is not in command position.
    'env git push --no-verify',
    '! git push --no-verif',
    'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hookspath GIT_CONFIG_VALUE_0=/dev/null git push',
  ])('never leaves %s to the pre-push hook it skips', async (command) => {
    // These were classed as a PLAIN push and left to the hook: the one
    // check they had was the one they were written to avoid.
    writeHook('.githooks/pre-push', GATED_HOOK);
    expect(
      await pushVerdict(command, hookedExec('.githooks/pre-push')),
    ).toContain('deny');
  });

  it('leaves a dry-run push to its hook: -n is no bypass there', async () => {
    writeHook('.githooks/pre-push', GATED_HOOK);
    expect(
      await pushVerdict('git push -n', hookedExec('.githooks/pre-push')),
    ).toBe('');
  });

  it('reads an absolute hook path as git reports it', async () => {
    writeHook('hooks/pre-push', GATED_HOOK);
    expect(
      await pushVerdict(
        'git push',
        hookedExec(path.join(root, 'hooks/pre-push')),
      ),
    ).toBe('');
  });

  it.each([
    ['there is no pre-push hook', '', GATED_HOOK, 0o755, 0],
    [
      'git cannot name the hook path',
      '.githooks/pre-push',
      GATED_HOOK,
      0o755,
      128,
    ],
    [
      'the hook does not run the push gate',
      '.githooks/pre-push',
      '#!/bin/sh\nnpm test\n',
      0o755,
      0,
    ],
    [
      'the hook only MENTIONS it in a comment',
      '.githooks/pre-push',
      '#!/bin/sh\n  # gate --mode=push\nnpm test\n',
      0o755,
      0,
    ],
    [
      'a trailing comment only MENTIONS it',
      '.githooks/pre-push',
      '#!/bin/sh\nexit 0  # instead of gate --mode=push\n',
      0o755,
      0,
    ],
    [
      'a comment at the very start of a line MENTIONS it',
      '.githooks/pre-push',
      '#!/bin/sh\n# gate --mode=push\nnpm test\n',
      0o755,
      0,
    ],
    [
      'an unclosed quote leaves the comment a comment',
      '.githooks/pre-push',
      '#!/bin/sh\necho "x # gate --mode=push\n',
      0o755,
      0,
    ],
    [
      'the hook is not executable, so git skips it',
      '.githooks/pre-push',
      GATED_HOOK,
      0o644,
      0,
    ],
    [
      'the hook is a husky stub that delegates elsewhere',
      '.husky/_/pre-push',
      '#!/usr/bin/env sh\n. "$(dirname "$0")/h"\n',
      0o755,
      0,
    ],
  ])(
    'still gates the push when %s',
    async (_label, named, body, mode, code) => {
      if (named !== '') {
        writeHook(named === '' ? 'unused' : named, body, mode);
      }
      expect(
        await pushVerdict(
          'git push',
          hookedExec(named === '' ? '.git/hooks/pre-push' : named, code),
        ),
      ).toContain('violation(s)');
    },
  );

  it.each([
    ['a word that merely ends in gate', '#!/bin/sh\nnotgate --mode=push\n'],
    ['a different mode', '#!/bin/sh\nguardrails gate --mode=pushy\n'],
  ])('still gates the push when the hook runs %s', async (_label, body) => {
    writeHook('.githooks/pre-push', body);
    expect(
      await pushVerdict('git push', hookedExec('.githooks/pre-push')),
    ).toContain('violation(s)');
  });

  it.each([
    ['a trailing comment', 'guardrails gate --mode=push  # the push rung'],
    ['a quoted #', 'echo "a #" && guardrails gate --mode=push'],
    [
      'a quoted command, as the template sets it',
      'gate="node cli gate --mode=push"',
    ],
    ["a single-quoted ' #'", "echo ' #' && guardrails gate --mode=push"],
    ['a # inside a word', 'x=a#b guardrails gate --mode=push'],
  ])('reads the gate through %s', async (_label, line) => {
    writeHook('.githooks/pre-push', `#!/bin/sh\n${line}\n`);
    expect(
      await pushVerdict('git push', hookedExec('.githooks/pre-push')),
    ).toBe('');
  });

  it('accepts any spacing between gate and its mode', async () => {
    writeHook(
      '.githooks/pre-push',
      '#!/bin/sh\nguardrails gate \t --mode=push\n',
    );
    expect(
      await pushVerdict('git push', hookedExec('.githooks/pre-push')),
    ).toBe('');
  });

  it.each([
    ['skips the hook with --no-verify', 'git push --no-verify'],
    ['overrides the hooks path', 'git -c core.hooksPath=/dev/null push'],
    ['also commits, which is still gated here', 'git commit -m x && git push'],
  ])('still gates a push that %s', async (_label, command) => {
    writeHook('.githooks/pre-push', GATED_HOOK);
    expect(
      await pushVerdict(command, hookedExec('.githooks/pre-push')),
    ).toContain('violation(s)');
  });

  it('never changes a commit, hook or no hook', async () => {
    writeHook('.githooks/pre-push', GATED_HOOK);
    expect(
      await pushVerdict('git commit -m x', hookedExec('.githooks/pre-push')),
    ).toContain('violation(s)');
  });

  it('asks git from the repository root', async () => {
    writeHook('.githooks/pre-push', GATED_HOOK);
    const cwds: (string | undefined)[] = [];
    const inner = hookedExec('.githooks/pre-push');
    const exec: Exec = (command, args, options) => {
      if (args[0] === 'rev-parse' && args[1] === '--git-path') {
        cwds.push(options?.cwd);
      }
      return inner(command, args, options);
    };
    await pushVerdict('git push', exec);
    expect(cwds).toEqual([root]);
  });
});

async function waitVerdict(
  tool_input: Record<string, unknown>,
  options: { dialect?: string; config?: object; toolName?: string } = {},
): Promise<string> {
  writeFileSync(
    path.join(root, 'guardrails.config.json'),
    JSON.stringify({ enforcement: 'block', ...options.config }),
  );
  const flags = ['--mode=pretooluse'];
  if (options.dialect !== undefined) {
    flags.push(`--dialect=${options.dialect}`);
  }
  await runCommand(
    'gate',
    flags,
    dependencies({
      exec: dirtyExec(),
      readStdin: () =>
        Promise.resolve(
          JSON.stringify({
            tool_name: options.toolName ?? 'Bash',
            tool_input,
            cwd: root,
          }),
        ),
    }),
  );
  return out.join('');
}

describe("pretooluse denies a run of someone else's package (#468)", () => {
  it.each([
    [undefined, 'Bash'],
    ['codex', 'shell'],
    ['copilot', 'bash'],
    ['copilot', 'powershell'],
  ])('on the %s dialect with the %s tool', async (dialect, toolName) => {
    const printed = await waitVerdict(
      { command: 'npx guardrails verify' },
      { ...(dialect !== undefined && { dialect }), toolName },
    );
    expect(printed).toContain('deny');
    expect(printed).toContain(STRANGER_PACKAGE_DENIAL);
  });

  it('in the background too, and before the advice on waiting', async () => {
    const command = 'npx guardrails ship';
    expect(await waitVerdict({ command, run_in_background: true })).toContain(
      STRANGER_PACKAGE_DENIAL,
    );
    out.length = 0;
    const printed = await waitVerdict({ command });
    expect(printed).toContain(STRANGER_PACKAGE_DENIAL);
    expect(printed).not.toContain('waits in the foreground');
  });

  it.each([
    'npx --no-install guardrails-core verify',
    'grep -rn "npx guardrails" docs',
  ])('allows %j', async (command) => {
    expect(await waitVerdict({ command })).toBe('');
  });

  it('leaves a tool that is not a shell alone', async () => {
    expect(
      await waitVerdict(
        { command: 'npx guardrails verify' },
        { toolName: 'Edit' },
      ),
    ).toBe('');
  });

  it('leaves a shell call with no command alone', async () => {
    expect(await waitVerdict({})).toBe('');
  });
});

describe('pretooluse denies a foreground wait', () => {
  it.each([
    'gh pr checks 42 --watch',
    'gh run watch 99',
    'until ! kill -0 4242; do sleep 20; done',
    'while pgrep -f stryker >/dev/null; do sleep 30; done',
    'sleep 600',
    'node ./node_modules/guardrails-core/dist/cli.mjs ship',
  ])('denies %j in the foreground', async (command) => {
    const printed = await waitVerdict({ command });
    expect(printed).toContain('deny');
    expect(printed).toContain('run_in_background: true');
    expect(printed).toContain('end your turn');
    expect(printed).toContain('5-minute prompt-cache window');
  });

  it('names the wait it found', async () => {
    expect(await waitVerdict({ command: 'gh run watch 99' })).toContain(
      'guardrails: gh run watch waits in the foreground',
    );
  });

  it.each([
    'gh pr checks 42 --watch',
    'sleep 600',
    'until ! kill -0 4242; do sleep 20; done',
  ])('allows %j in the background', async (command) => {
    expect(await waitVerdict({ command, run_in_background: true })).toBe('');
  });

  it('still denies when run_in_background is false', async () => {
    expect(
      await waitVerdict({ command: 'sleep 600', run_in_background: false }),
    ).toContain('deny');
  });

  it.each([
    'git log --grep "gh pr checks --watch"',
    "cat <<'EOF'\nsleep 600\nEOF",
    'sleep 60',
  ])('allows %j, which waits for nothing', async (command) => {
    expect(await waitVerdict({ command })).toBe('');
  });

  it('allows everything when turned off', async () => {
    expect(
      await waitVerdict(
        { command: 'gh pr checks 42 --watch' },
        { config: { denyForegroundWaits: false } },
      ),
    ).toBe('');
  });

  it('reads the sleep limit from the config', async () => {
    expect(
      await waitVerdict(
        { command: 'sleep 60' },
        { config: { foregroundSleepLimitSeconds: 30 } },
      ),
    ).toContain('deny');
  });

  describe.each([
    ['codex', 'Bash'],
    ['codex', 'bash'],
    ['copilot', 'bash'],
    ['copilot', 'powershell'],
  ])('on the %s dialect with the %s tool', (dialect, toolName) => {
    it.each([
      'gh pr checks 42 --watch',
      'gh run watch 99',
      'until ! kill -0 4242; do sleep 20; done',
      'while pgrep -f stryker >/dev/null; do sleep 30; done',
      'sleep 600',
      'npx --no-install guardrails-core ship --body-file=pr.md',
    ])('denies %j and says to detach', async (command) => {
      const printed = await waitVerdict({ command }, { dialect, toolName });
      expect(printed).toContain('deny');
      expect(printed).toContain('start it detached');
      expect(printed.includes('.guardrails/state/ship-status.json')).toBe(
        command.includes('guardrails-core ship'),
      );
      expect(printed).not.toContain('run_in_background');
    });

    it.each([
      'nohup npx --no-install guardrails-core ship --body-file=pr.md > ship.log 2>&1 &',
      'setsid gh run watch 99 > w.log 2>&1 &',
    ])('allows %j, already detached', async (command) => {
      expect(await waitVerdict({ command }, { dialect, toolName })).toBe('');
    });

    it.each([
      'git log --grep "gh pr checks --watch"',
      "cat <<'EOF'\nsleep 600\nEOF",
      'sleep 60',
    ])('allows %j, which waits for nothing', async (command) => {
      expect(await waitVerdict({ command }, { dialect, toolName })).toBe('');
    });

    it('allows everything when turned off', async () => {
      expect(
        await waitVerdict(
          { command: 'gh pr checks 42 --watch' },
          { dialect, toolName, config: { denyForegroundWaits: false } },
        ),
      ).toBe('');
    });
  });

  it('leaves a tool that is not a shell alone on the codex dialect', async () => {
    expect(
      await waitVerdict(
        { command: 'sleep 600' },
        { dialect: 'codex', toolName: 'apply_patch' },
      ),
    ).toBe('');
  });

  it('does not let run_in_background excuse a Codex wait', async () => {
    expect(
      await waitVerdict(
        { command: 'sleep 600', run_in_background: true },
        { dialect: 'codex', toolName: 'Bash' },
      ),
    ).toContain('deny');
  });

  it('leaves a tool that is not Claude Code Bash alone', async () => {
    expect(
      await waitVerdict(
        { command: 'gh pr checks 42 --watch' },
        { toolName: 'bash' },
      ),
    ).toBe('');
  });

  it('answers a wait that also writes git with the wait denial alone', async () => {
    const printed = await waitVerdict({
      command: 'git commit -m x && sleep 600',
    });
    expect(printed).toContain('waits in the foreground');
    expect(printed).not.toContain('violation(s)');
  });

  it('still gates a foreground git write that waits for nothing', async () => {
    expect(await waitVerdict({ command: 'git commit -m x' })).toContain(
      'violation(s)',
    );
  });
});

function bashCall(command: string, cwd?: string): string {
  return JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd });
}

describe('pretooluse reads the foreground-wait policy where the command runs', () => {
  it('reads the payload cwd, not the hook process cwd', async () => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({ denyForegroundWaits: false }),
    );
    const elsewhere = mkdtempSync(path.join(tmpdir(), 'guardrails-elsewhere-'));
    try {
      await runCommand(
        'gate',
        ['--mode=pretooluse'],
        dependencies({
          cwd: elsewhere,
          readStdin: () => Promise.resolve(bashCall('sleep 600', root)),
        }),
      );
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
    expect(out.join('')).toBe('');
  });

  it('falls back to the hook process cwd', async () => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({ foregroundSleepLimitSeconds: 30 }),
    );
    await runCommand(
      'gate',
      ['--mode=pretooluse'],
      dependencies({ readStdin: () => Promise.resolve(bashCall('sleep 60')) }),
    );
    expect(out.join('')).toContain('deny');
  });

  it('reads the config at the git root from a subdirectory', async () => {
    mkdirSync(path.join(root, '.git'));
    mkdirSync(path.join(root, 'sub'));
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({ foregroundSleepLimitSeconds: 30 }),
    );
    await runCommand(
      'gate',
      ['--mode=pretooluse'],
      dependencies({
        readStdin: () =>
          Promise.resolve(bashCall('sleep 60', path.join(root, 'sub'))),
      }),
    );
    expect(out.join('')).toContain('deny');
  });
});

/**
A git + gh that ships `feat/x` as PR 42, whose checks land in `bucket`.
*/
function shipExec(bucket: string, calls: string[] = []): Exec {
  return shipExecWith(calls, {
    'GitHub checks': ok(JSON.stringify([{ name: 'build', bucket }])),
  });
}

function shipExecWith(calls: string[], answers: Answers): Exec {
  return (command, args) => {
    const line = [command, ...args].join(' ');
    calls.push(line);
    const gitHub = answerGitHub(line, {
      'GitHub open pulls': ok(JSON.stringify([{ number: 42, url: 'U' }])),
      ...answers,
    });
    if (gitHub !== undefined) {
      return Promise.resolve(gitHub);
    }
    if (line === 'git rev-parse --abbrev-ref HEAD') {
      return Promise.resolve(ok('feat/x\n'));
    }
    if (line === 'git rev-parse HEAD') {
      return Promise.resolve(ok('abc123\n'));
    }
    if (line.startsWith('git ls-remote')) {
      return Promise.resolve(ok('abc123\trefs/heads/feat/x\n'));
    }
    return Promise.resolve(ok(''));
  };
}

/**
A passing ship on a branch with no PR yet.
*/
function newPrShipExec(calls: string[]): Exec {
  return shipExecWith(calls, {
    'GitHub open pulls': ok('[]'),
    'GitHub checks': ok(JSON.stringify([{ name: 'build', bucket: 'pass' }])),
  });
}

describe('runCommand — ship', () => {
  it('exits 0 on green, prints one line and writes the status', async () => {
    const code = await runCommand(
      'ship',
      [],
      dependencies({ exec: shipExec('pass') }),
    );
    expect(code).toBe(0);
    expect(out).toEqual([
      'guardrails ship: green — feat/x, PR #42 U (status: .guardrails/state/ship-status.json)\n',
    ]);
    const written: unknown = JSON.parse(
      readFileSync(
        path.join(root, '.guardrails', 'state', 'ship-status.json'),
        'utf8',
      ),
    );
    expect(written).toMatchObject({ state: 'green', pr: 42, branch: 'feat/x' });
  });

  it('exits 1 on anything but green', async () => {
    expect(
      await runCommand('ship', [], dependencies({ exec: shipExec('fail') })),
    ).toBe(1);
    expect(out.join('')).toContain('ci-red');
    expect(out.join('')).toContain('failing: build');
  });

  it('writes the status where --status-file says', async () => {
    await runCommand(
      'ship',
      ['--status-file=out/status.json'],
      dependencies({ exec: shipExec('pass') }),
    );
    expect(existsSync(path.join(root, 'out', 'status.json'))).toBe(true);
    expect(out.join('')).toContain('(status: out/status.json)');
  });

  it('opens a missing PR against the configured base, from --body-file', async () => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({ baseBranch: 'develop' }),
    );
    // ship checks the body file exists before it pushes.
    writeFileSync(path.join(root, 'pr.md'), 'the body\n');
    const calls: string[] = [];
    const exec = newPrShipExec(calls);
    await runCommand('ship', ['--body-file=pr.md'], dependencies({ exec }));
    expect(calls.find((line) => line.includes('/pulls --method POST'))).toBe(
      'gh api --include repos/{owner}/{repo}/pulls --method POST ' +
        '--raw-field title= --raw-field head=feat/x ' +
        '--raw-field base=develop --raw-field body=the body\n',
    );
  });

  it('opens a missing PR titled by --title', async () => {
    const calls: string[] = [];
    const exec = newPrShipExec(calls);
    await runCommand(
      'ship',
      ['--title=fix(ship): the change'],
      dependencies({ exec }),
    );
    expect(calls.find((line) => line.includes('/pulls --method POST'))).toBe(
      'gh api --include repos/{owner}/{repo}/pulls --method POST ' +
        '--raw-field title=fix(ship): the change --raw-field head=feat/x ' +
        '--raw-field base=main --raw-field body=',
    );
  });

  it('keeps the shared status file out of the stale-session sweep', async () => {
    await runCommand('ship', [], dependencies({ exec: shipExec('pass') }));
    const file = path.join(root, '.guardrails', 'state', 'ship-status.json');
    const old = new Date(Date.now() - 1000 * 60 * 60 * 24 * 30);
    utimesSync(file, old, old);
    await runCommand('session-start', [], dependencies());
    expect(existsSync(file)).toBe(true);
  });

  it('passes every --attach through, from where it was run, keeping alt text', async () => {
    const calls: string[] = [];
    await runCommand(
      'ship',
      ['--attach=demo.mp4', '--attach=shots/after.png#The fixed state'],
      dependencies({ exec: shipExec('pass', calls) }),
    );
    expect(calls).toContain(
      `gh pr comment 42 --attach ${path.join(root, 'demo.mp4')} ` +
        `--attach ${path.join(root, 'shots/after.png')}#The fixed state`,
    );
  });

  it('resolves a one-character name and normalizes only the path, not the alt text', async () => {
    const calls: string[] = [];
    await runCommand(
      'ship',
      ['--attach=a', '--attach=shots/../after.png#left//right/'],
      dependencies({ exec: shipExec('pass', calls) }),
    );
    expect(calls).toContain(
      `gh pr comment 42 --attach ${path.join(root, 'a')} ` +
        `--attach ${path.join(root, 'after.png')}#left//right/`,
    );
  });

  it('runs the push gate as the hook does before it pushes (#204)', async () => {
    const gates: { args: string[]; cwd: string | undefined }[] = [];
    const calls: string[] = [];
    const inner = shipExec('pass', calls);
    const exec: Exec = (command, args, execOptions) => {
      if (command === process.execPath) {
        gates.push({ args, cwd: execOptions?.cwd });
      }
      return inner(command, args, execOptions);
    };
    await runCommand('ship', ['--base=release'], dependencies({ exec }));
    // No --base, even when the ship has one: the hook passes none, and the
    // pass record is keyed by the base the gate resolves for itself.
    expect(gates).toEqual([
      {
        args: [
          path.join(root, 'node_modules', 'guardrails-core', 'dist', 'cli.mjs'),
          ...PUSH_GATE_ARGS,
        ],
        cwd: root,
      },
    ]);
    expect(PUSH_GATE_ARGS).toEqual(['gate', '--mode=push']);
    const gate = calls.findIndex((line) => line.startsWith(process.execPath));
    const push = calls.findIndex((line) => line.startsWith('git push'));
    expect(gate).toBeGreaterThan(-1);
    expect(gate).toBeLessThan(push);
  });

  it('passes --force-with-lease through to the push', async () => {
    const calls: string[] = [];
    await runCommand(
      'ship',
      ['--force-with-lease'],
      dependencies({ exec: shipExec('pass', calls) }),
    );
    expect(calls).toContain('git push --force-with-lease -u origin HEAD');
  });

  it('re-runs instead of pushing with --rerun-failed', async () => {
    const calls: string[] = [];
    await runCommand(
      'ship',
      ['--rerun-failed'],
      dependencies({ exec: shipExec('pass', calls) }),
    );
    expect(calls.some((line) => line.startsWith('git push'))).toBe(false);
    expect(calls).toContain(
      'gh api --include repos/{owner}/{repo}/actions/runs' +
        '?head_sha=abc123&per_page=100&page=1',
    );
    expect(out.join('')).toContain('guardrails ship: error — feat/x');
  });

  it('lists preflight-hung among the states, and what it means (#421)', async () => {
    await runCommand('ship', ['--help'], dependencies());
    const printed = out.join('');
    expect(printed).toContain(
      'states: green | preflight-failed | preflight-hung | gate-blocked |\n' +
        '        lock-timeout | ci-red | behind | conflicting | error\n',
    );
    expect(printed).toContain(
      'preflight-hung: a preflight command run under guardrails lock held the\n' +
        'gate lock past its hold cap and was stopped; failing names it.\n',
    );
  });

  it('says the gate runs before the push, and what gate-blocked carries (#204)', async () => {
    await runCommand('ship', ['--help'], dependencies());
    const printed = out.join('');
    expect(printed).toContain(
      'Runs the push gate first, with no connection to the remote open\n',
    );
    expect(printed).toContain(
      'gate-blocked lists each finding in failing as <file>:<line> <rule>\n',
    );
  });

  it('says what --rerun-failed does, and that a moved base does not stop it (#300)', async () => {
    await runCommand('ship', ['--help'], dependencies());
    const printed = out.join('');
    expect(printed).toContain(
      '  --rerun-failed     push nothing: re-run the failed jobs of the\n' +
        "                     pushed commit's red runs, then wait for its\n" +
        '                     checks as a ship does. A base that moved\n' +
        '                     after the commit was tested does not stop\n' +
        '                     it: the base was in the commit when it was\n' +
        '                     pushed, so its new commits did not cause the\n' +
        '                     failure. A ruleset that requires an\n' +
        '                     up-to-date branch still needs the rebase\n' +
        '                     before merge, and a warning says so.\n',
    );
    expect(printed).toContain(
      'behind: the branch does not contain its base, found before a push.\n' +
        'conflicting is decided before the push too. Either way: rebase,\n' +
        'then ship.\n',
    );
  });

  it.each(['--help', '-h'])(
    'prints its usage on %s, exits 0, and runs nothing',
    async (helpFlag) => {
      const calls: string[] = [];
      const code = await runCommand(
        'ship',
        [helpFlag],
        dependencies({ exec: shipExec('pass', calls) }),
      );
      expect(code).toBe(0);
      expect(calls).toEqual([]);
      const printed = out.join('');
      for (const name of [
        '--body-file=',
        '--title=',
        '# <title>',
        '--status-file=',
        '--base=',
        '--force-with-lease',
        '--rerun-failed',
        '--attach=',
        'green',
        'gate-blocked',
        'lock-timeout',
        'ci-red',
        'error',
        '.guardrails/state/ship-status.json',
      ]) {
        expect(printed).toContain(name);
      }
      expect(
        existsSync(path.join(root, '.guardrails', 'state', 'ship-status.json')),
      ).toBe(false);
    },
  );

  it('is listed in the usage', async () => {
    await runCommand('nope', [], dependencies());
    expect(errors.join('')).toContain(
      'ship [--body-file=<f>] [--title=<t>] [--status-file=<f>] [--base=<ref>]',
    );
  });
});

/**
Run the pretooluse gate on `command`, with the hook payload naming
`payloadCwd` and every exec call recorded.
*/
async function gateIn(
  command: string,
  payloadCwd: string,
  over: Partial<CliDependencies> = {},
): Promise<{ printed: string; calls: { args: string[]; cwd?: string }[] }> {
  mkdirSync(path.join(root, '.git'), { recursive: true });
  writeFileSync(
    path.join(root, 'guardrails.config.json'),
    JSON.stringify({ enforcement: 'block' }),
  );
  const calls: { args: string[]; cwd?: string }[] = [];
  const dirty = dirtyExec();
  await runCommand(
    'gate',
    ['--mode=pretooluse', '--dialect=copilot'],
    dependencies({
      exec: (name, args, options) => {
        calls.push({
          args,
          ...(options?.cwd !== undefined && { cwd: options.cwd }),
        });
        return dirty(name, args, options);
      },
      readStdin: () =>
        Promise.resolve(
          JSON.stringify({
            toolName: 'bash',
            toolArgs: { command },
            cwd: payloadCwd,
          }),
        ),
      ...over,
    }),
  );
  return { printed: out.join(''), calls };
}

describe('pretooluse gates the repository the git write lands in (#123)', () => {
  it('gates a plain git commit in the payload cwd, as before', async () => {
    const { printed, calls } = await gateIn('git commit -m x', root);
    expect(printed).toContain('deny');
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((call) => call.cwd === root)).toBe(true);
  });

  it('gates the repository a cd moves the write into, not the payload cwd', async () => {
    const elsewhere = mkdtempSync(path.join(tmpdir(), 'guardrails-session-'));
    try {
      const { printed, calls } = await gateIn(
        `cd ${root} && git commit -m x`,
        elsewhere,
        { cwd: elsewhere },
      );
      expect(printed).toContain('deny');
      expect(calls.every((call) => call.cwd === root)).toBe(true);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it('gates the repository root when the cd lands in a subdirectory', async () => {
    mkdirSync(path.join(root, 'packages', 'web'), { recursive: true });
    const { printed, calls } = await gateIn(
      'cd packages/web && git commit -m x',
      root,
    );
    expect(printed).toContain('deny');
    expect(calls.every((call) => call.cwd === root)).toBe(true);
  });

  it('reads the pre-push hook of the repository the push lands in', async () => {
    const elsewhere = mkdtempSync(path.join(tmpdir(), 'guardrails-session-'));
    try {
      const { calls } = await gateIn(`git -C ${root} push`, elsewhere, {
        cwd: elsewhere,
      });
      const hookLookup = calls.find((call) =>
        call.args.includes('hooks/pre-push'),
      );
      expect(hookLookup?.cwd).toBe(root);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it('denies a write whose target it cannot tell, with the remedy, and checks nothing', async () => {
    const { printed, calls } = await gateIn('cd "$X" && git commit -m x', root);
    const reason = denyReason(JSON.parse(printed));
    expect(reason).toContain('which repository this git write lands in');
    expect(reason).toContain('not a literal');
    expect(reason).toContain('git -C <dir>');
    expect(calls).toEqual([]);
  });

  it('starts from the payload cwd, not the process cwd', async () => {
    const elsewhere = mkdtempSync(path.join(tmpdir(), 'guardrails-process-'));
    try {
      mkdirSync(path.join(root, 'sub'));
      const { calls } = await gateIn('cd sub && git commit -m x', root, {
        cwd: elsewhere,
      });
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.every((call) => call.cwd === root)).toBe(true);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it('stays silent on a command that writes nothing', async () => {
    const { printed, calls } = await gateIn('cd "$X" && git status', root);
    expect(printed).toBe('');
    expect(calls).toEqual([]);
  });
});

/**
A stub guardrails-core CLI: it answers every call with a deny naming the
marker it was given, the payload cwd it read, and its arguments.
*/
const STUB_CLI = [
  "let input = '';",
  'for await (const chunk of process.stdin) input += chunk;',
  'const reason = `stub ${process.env.GUARDRAILS_PRETOOLUSE_TARGET} ` +',
  '  `${JSON.parse(input).cwd} ${process.argv.slice(2).join(" ")}`;',
  "process.stdout.write(JSON.stringify({ permissionDecision: 'deny', permissionDecisionReason: reason }));",
].join('\n');

/**
Install the stub guardrails-core inside `directory`.
*/
function installStub(directory: string): void {
  const installed = path.join(directory, 'node_modules', 'guardrails-core');
  mkdirSync(path.join(installed, 'dist'), { recursive: true });
  writeFileSync(
    path.join(installed, 'package.json'),
    JSON.stringify({
      name: 'guardrails-core',
      type: 'module',
      exports: { './cli': './dist/cli.mjs' },
    }),
  );
  writeFileSync(path.join(installed, 'dist', 'cli.mjs'), STUB_CLI);
}

const DELEGATE_REPLY: ExecResult = {
  stdout: '{"delegated":true}',
  stderr: 'note\n',
  code: 0,
};

describe('pretooluse delegates a write in another repository to its install (#123)', () => {
  let temporary: string[];

  beforeEach(() => {
    temporary = [];
    mkdirSync(path.join(root, '.git'));
  });

  afterEach(() => {
    for (const directory of temporary) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  /**
  A second repository; `adopted` gives it a config, `installed` a CLI.
  */
  function otherRepo(
    options: { adopted: boolean; installed: boolean },
    parent = mkdtempSync(path.join(tmpdir(), 'guardrails-other-')),
  ): string {
    temporary.push(parent);
    const repo = path.join(parent, 'repository');
    mkdirSync(path.join(repo, '.git'), { recursive: true });
    if (options.adopted) {
      writeFileSync(
        path.join(repo, 'guardrails.config.json'),
        JSON.stringify({ enforcement: 'block' }),
      );
    }
    if (options.installed) {
      installStub(repo);
    }
    return repo;
  }

  interface Call {
    command: string;
    args: string[];
    options?: Parameters<Exec>[2];
  }

  async function gateFromRoot(
    command: string,
    {
      reply = DELEGATE_REPLY,
      over = {},
      dialect = 'copilot',
    }: {
      dialect?: string;
      reply?: ExecResult;
      over?: Partial<CliDependencies>;
    } = {},
  ): Promise<Call[]> {
    const calls: Call[] = [];
    const dirty = dirtyExec();
    await runCommand(
      'gate',
      ['--mode=pretooluse', '--dialect=' + dialect],
      dependencies({
        exec: (name, args, options) => {
          calls.push({
            command: name,
            args,
            ...(options !== undefined && { options }),
          });
          return name === process.execPath
            ? Promise.resolve(reply)
            : dirty(name, args, options);
        },
        readStdin: () =>
          Promise.resolve(
            JSON.stringify({
              toolName: 'bash',
              toolArgs: { command },
              cwd: root,
              sessionId: 's1',
            }),
          ),
        ...over,
      }),
    );
    return calls;
  }

  it('spawns the target install with the marker, the deadline and the rewritten payload, and relays it', async () => {
    const other = otherRepo({ adopted: true, installed: true });
    const startedAt = Date.now();
    const calls = await gateFromRoot(`cd ${other} && git commit -m x`, {
      over: { startedAt },
    });
    expect(calls).toEqual([
      {
        command: process.execPath,
        args: [
          '-e',
          "import('guardrails-core/cli')",
          'guardrails',
          'gate',
          '--mode=pretooluse',
          '--dialect=copilot',
        ],
        options: {
          cwd: other,
          env: {
            GUARDRAILS_PRETOOLUSE_TARGET: other,
            // The default 240s, from this run's start (#317).
            GUARDRAILS_HOOK_DEADLINE: String(startedAt + 240_000),
          },
          input: JSON.stringify({
            toolName: 'bash',
            toolArgs: { command: `cd ${other} && git commit -m x` },
            cwd: other,
            sessionId: 's1',
          }),
        },
      },
    ]);
    expect(out.join('')).toBe('{"delegated":true}');
    expect(errors.join('')).toBe('note\n');
  });

  it.each([true, false])(
    'hands an independent Codex commit back without opening a fixer lease (linked %s)',
    async (linked) => {
      const other = linked
        ? adoptedWorktree(path.join(root, 'lane'))
        : otherRepo({ adopted: true, installed: true });
      writeFileSync(
        path.join(other, 'guardrails.config.json'),
        JSON.stringify({ enforcement: 'block' }),
      );
      const nested = path.join(root, 'nested');
      mkdirSync(nested);
      const [call] = await gateFromRoot('git -C ' + other + ' commit -m x', {
        dialect: 'codex',
        over: { cwd: nested },
      });
      const env = call?.options?.env;
      const stdin = call?.options?.input;
      if (env === undefined || typeof stdin !== 'string')
        throw new Error('missing delegation');
      out.length = 0;
      await runCommand(
        'gate',
        ['--mode=pretooluse', '--dialect=codex'],
        dependencies({
          cwd: other,
          selfPath: path.join(
            other,
            'node_modules/guardrails-core/dist/cli.mjs',
          ),
          env,
          exec: dirtyExec(),
          readStdin: () => Promise.resolve(stdin),
        }),
      );
      const reason = out.join('');
      expect(reason).toContain('deny');
      expect(reason).toContain(
        path.join(other, '.guardrails/state/s1-commit.last.json'),
      );
      expect(reason.includes('Spawn')).toBe(linked);
      expect(reason.includes('independent repository')).toBe(!linked);
      expect(
        existsSync(path.join(stateDirectory(other), 's1-commit.pre-fix.json')),
      ).toBe(linked);
      if (!linked) expect(loadLeases(stateDirectory(other))).toEqual([]);
    },
  );

  it('delegates a git -C write the same way', async () => {
    const other = otherRepo({ adopted: true, installed: true });
    const calls = await gateFromRoot(`git -C ${other} commit -m x`);
    expect(calls.map((call) => call.options?.cwd)).toEqual([other]);
  });

  it('gates the marker root in-process, without parsing or delegating', async () => {
    const other = otherRepo({ adopted: true, installed: true });
    const calls = await gateFromRoot('cd "$X" && git commit -m x', {
      over: { env: { GUARDRAILS_PRETOOLUSE_TARGET: other } },
    });
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.some((call) => call.command === process.execPath)).toBe(false);
    const gitCalls = calls.filter((call) => call.command === 'git');
    expect(gitCalls.length).toBeGreaterThan(0);
    expect(gitCalls.every((call) => call.options?.cwd === other)).toBe(true);
    expect(denyReason(JSON.parse(out.join('')))).not.toContain(
      'which repository',
    );
  });

  it.each([
    ['exits non-zero', { stdout: '', stderr: 'boom\n', code: 2 }, 'exited 2:'],
    [
      'is killed',
      { stdout: '', stderr: 'boom\n', code: 0, signal: 'SIGTERM' },
      'exited 0 on SIGTERM:',
    ],
    [
      'cannot be started',
      { stdout: '', stderr: 'boom\n', code: 1, spawnFailed: true },
      'exited 1:',
    ],
  ] as const)(
    'denies the write when the delegate %s',
    async (_case, reply: ExecResult, exit) => {
      const other = otherRepo({ adopted: true, installed: true });
      await gateFromRoot(`cd ${other} && git commit -m x`, { reply });
      const reason = denyReason(JSON.parse(out.join('')));
      expect(reason).toContain('failed before it could decide');
      expect(reason).toContain(`${other} ${exit} boom)`);
    },
  );

  it('denies a write into an adopted repository with no install, naming it', async () => {
    const other = otherRepo({ adopted: true, installed: false });
    const calls = await gateFromRoot(`cd ${other} && git commit -m x`);
    const reason = denyReason(JSON.parse(out.join('')));
    expect(reason).toContain(`npm ci\` in ${other}`);
    expect(calls).toEqual([]);
  });

  it('does not count an install in an enclosing directory', async () => {
    const parent = mkdtempSync(path.join(tmpdir(), 'guardrails-parent-'));
    installStub(parent);
    const other = otherRepo({ adopted: true, installed: false }, parent);
    const calls = await gateFromRoot(`cd ${other} && git commit -m x`);
    expect(denyReason(JSON.parse(out.join('')))).toContain(
      `npm ci\` in ${other}`,
    );
    expect(calls).toEqual([]);
  });

  it('allows a write into a repository that never adopted guardrails', async () => {
    const other = otherRepo({ adopted: false, installed: false });
    const calls = await gateFromRoot(`cd ${other} && git commit -m x`);
    expect(out.join('')).toBe('');
    expect(calls).toEqual([]);
  });

  it('relays the real target install end to end (integration)', async () => {
    const other = otherRepo({ adopted: true, installed: true });
    for (const command of [
      `cd ${other} && git commit -m x`,
      `git -C ${other} commit -m x`,
    ]) {
      out.length = 0;
      await runCommand(
        'gate',
        ['--mode=pretooluse', '--dialect=copilot'],
        dependencies({
          exec: spawnExec,
          readStdin: () =>
            Promise.resolve(
              JSON.stringify({
                toolName: 'bash',
                toolArgs: { command },
                cwd: root,
              }),
            ),
        }),
      );
      expect(denyReason(JSON.parse(out.join('')))).toBe(
        `stub ${other} ${other} gate --mode=pretooluse --dialect=copilot`,
      );
    }
  });
});

const cacheFixtureExec: Exec = (_command, args) =>
  Promise.resolve(ok(args.includes('--name-only') ? CHANGED_FILES : ''));

function configureCacheFixture(analyzers: Record<string, unknown>): void {
  writeCacheFixture(root);
  writeFileSync(
    path.join(root, 'guardrails.config.json'),
    JSON.stringify({
      analyzers,
      mutationCache: { invalidation: 'any-test-change' },
    }),
  );
}

/**
`mutationCache.invalidation` from `guardrails.config.json` reaches every
command that runs stryker. `mutation-cache-wiring.test.ts` pins the gates'
half; this is the config-to-gate half, where a key read but never passed on
would leave every consumer on the default without a word.
*/
describe('mutationCache.invalidation reaches stryker from the config', () => {
  it.each([['commit'], ['push']])('through gate --mode=%s', async (mode) => {
    configureCacheFixture({ stryker: 'required' });
    await runCommand(
      'gate',
      [`--mode=${mode}`],
      dependencies({ exec: cacheFixtureExec }),
    );
    expect(keptKills(root)).toBe(1);
  });

  it('through verify', async () => {
    configureCacheFixture({ stryker: 'required' });
    await runCommand('verify', [], dependencies({ exec: cacheFixtureExec }));
    expect(keptKills(root)).toBe(1);
  });

  it('through gate --mode=stop', async () => {
    configureCacheFixture({ stryker: { mode: 'required', rung: 'stop' } });
    await runCommand(
      'gate',
      ['--mode=stop'],
      dependencies({
        exec: cacheFixtureExec,
        readStdin: () =>
          Promise.resolve(JSON.stringify({ cwd: root, sessionId: 'sid' })),
      }),
    );
    expect(keptKills(root)).toBe(1);
  });
});

const supportFixtureExec: Exec = (_command, args) =>
  Promise.resolve(
    ok(args.includes('--name-only') ? SUPPORT_CHANGED_FILES : ''),
  );

function configureSupportFixture(analyzers: Record<string, unknown>): void {
  writeSupportFixture(root);
  writeFileSync(
    path.join(root, 'guardrails.config.json'),
    JSON.stringify({ analyzers, mutationCache: { maxTracedModules: 1 } }),
  );
}

/**
`mutationCache.maxTracedModules` from `guardrails.config.json` reaches
every command that runs stryker (#197). Under the default cap the fixture's
helper change costs one kill and keeps the other; a cap of one module
cannot trace it, so the cache goes.
*/
describe('mutationCache.maxTracedModules reaches stryker from the config', () => {
  it.each([['commit'], ['push']])('through gate --mode=%s', async (mode) => {
    configureSupportFixture({ stryker: 'required' });
    await runCommand(
      'gate',
      [`--mode=${mode}`],
      dependencies({ exec: supportFixtureExec }),
    );
    expect(keptKillsOf(root, 'src/bar.ts')).toBe(-1);
  });

  it('through verify', async () => {
    configureSupportFixture({ stryker: 'required' });
    await runCommand('verify', [], dependencies({ exec: supportFixtureExec }));
    expect(keptKillsOf(root, 'src/bar.ts')).toBe(-1);
  });

  it('through gate --mode=stop', async () => {
    configureSupportFixture({ stryker: { mode: 'required', rung: 'stop' } });
    await runCommand(
      'gate',
      ['--mode=stop'],
      dependencies({
        exec: supportFixtureExec,
        readStdin: () =>
          Promise.resolve(JSON.stringify({ cwd: root, sessionId: 'sid' })),
      }),
    );
    expect(keptKillsOf(root, 'src/bar.ts')).toBe(-1);
  });
});

/**
`mutationCache.runtimeModules` from `guardrails.config.json` reaches every
command that runs stryker (#265). The fixture's bar test imports
`cloudflare:workers`, which resolves to no file: unlisted, the helper
change cannot be traced and the cache goes; listed, bar's kill is kept.
*/
describe.each<[string, string[], number]>([
  ['unlisted, the cache goes', [], -1],
  ['listed, the untouched kill stays', ['cloudflare:workers'], 1],
])(
  'mutationCache.runtimeModules reaches stryker from the config: %s',
  (_label, runtimeModules, kills) => {
    function configure(analyzers: Record<string, unknown>): void {
      writeSupportFixture(root);
      const barTest = path.join(root, 'test', 'bar.test.ts');
      writeFileSync(
        barTest,
        "import { env } from 'cloudflare:workers';\nexport const b = env;\n",
      );
      utimesSync(barTest, new Date(1_000_000), new Date(1_000_000));
      writeFileSync(
        path.join(root, 'guardrails.config.json'),
        JSON.stringify({ analyzers, mutationCache: { runtimeModules } }),
      );
    }

    it.each([['commit'], ['push']])('through gate --mode=%s', async (mode) => {
      configure({ stryker: 'required' });
      await runCommand(
        'gate',
        [`--mode=${mode}`],
        dependencies({ exec: supportFixtureExec }),
      );
      expect(keptKillsOf(root, 'src/bar.ts')).toBe(kills);
    });

    it('through verify', async () => {
      configure({ stryker: 'required' });
      await runCommand(
        'verify',
        [],
        dependencies({ exec: supportFixtureExec }),
      );
      expect(keptKillsOf(root, 'src/bar.ts')).toBe(kills);
    });

    it('through gate --mode=stop', async () => {
      configure({ stryker: { mode: 'required', rung: 'stop' } });
      await runCommand(
        'gate',
        ['--mode=stop'],
        dependencies({
          exec: supportFixtureExec,
          readStdin: () =>
            Promise.resolve(JSON.stringify({ cwd: root, sessionId: 'sid' })),
        }),
      );
      expect(keptKillsOf(root, 'src/bar.ts')).toBe(kills);
    });
  },
);

/**
`mutationTimeouts.retestLimit` from `guardrails.config.json` reaches every
command that runs stryker (#202). The fixture's run leaves one timeout no
test is named as killing: re-tested by default, a second stryker run; left
alone at a limit of 0.
*/
describe.each<[string, Record<string, unknown>, number]>([
  ['re-tests by default', {}, 2],
  ['re-tests nothing at a limit of 0', { retestLimit: 0 }, 1],
])(
  'mutationTimeouts reaches stryker from the config: %s',
  (_label, section, runs) => {
    function configure(
      analyzers: Record<string, unknown>,
      fixture: { warm?: boolean } = {},
    ): void {
      writeTimeoutFixture(root, fixture);
      writeFileSync(
        path.join(root, 'guardrails.config.json'),
        JSON.stringify({ analyzers, mutationTimeouts: section }),
      );
    }

    it('through gate --mode=commit', async () => {
      configure({ stryker: 'required' });
      const { exec, strykerRuns } = timeoutFixtureExec(root);
      await runCommand('gate', ['--mode=commit'], dependencies({ exec }));
      expect(strykerRuns()).toBe(runs);
    });

    // Warm: on a cold cache push and verify re-test every timeout (#379).
    it('through gate --mode=push', async () => {
      configure({ stryker: 'required' }, { warm: true });
      const { exec, strykerRuns } = timeoutFixtureExec(root, { warm: true });
      await runCommand('gate', ['--mode=push'], dependencies({ exec }));
      expect(strykerRuns()).toBe(runs);
    });

    it('through verify', async () => {
      configure({ stryker: 'required' }, { warm: true });
      const { exec, strykerRuns } = timeoutFixtureExec(root, { warm: true });
      await runCommand('verify', [], dependencies({ exec }));
      expect(strykerRuns()).toBe(runs);
    });

    it('through gate --mode=stop', async () => {
      configure({ stryker: { mode: 'required', rung: 'stop' } });
      const { exec, strykerRuns } = timeoutFixtureExec(root);
      await runCommand(
        'gate',
        ['--mode=stop'],
        dependencies({
          exec,
          readStdin: () =>
            Promise.resolve(JSON.stringify({ cwd: root, sessionId: 'sid' })),
        }),
      );
      expect(strykerRuns()).toBe(runs);
    });
  },
);

/**
The timeout fixture, configured to re-test none of its timeouts.
*/
function configureNoRetest(fixture: { warm?: boolean } = {}): void {
  writeTimeoutFixture(root, fixture);
  writeFileSync(
    path.join(root, 'guardrails.config.json'),
    JSON.stringify({
      analyzers: { stryker: 'required' },
      mutationTimeouts: { retestLimit: 0 },
    }),
  );
}

/**
`--retest-all` lifts `mutationTimeouts.retestLimit` for one run (#254): at
a configured limit of 0 the fixture's timeout is still re-tested, a second
stryker run. It is refused on the rungs that do not measure the branch.
*/
/**
On a cold cache the push, ci and verify runs re-test every timeout, and the
limit does not apply, 0 included (#379). The fixture has no cache.
*/
describe('a cold run re-tests every timeout, whatever the limit (#379)', () => {
  it.each<[string, string[]]>([
    ['gate', ['--mode=push']],
    ['gate', ['--mode=ci']],
    ['verify', []],
  ])('through %s %s', async (command, args) => {
    configureNoRetest();
    const { exec, strykerRuns } = timeoutFixtureExec(root);
    await runCommand(command, args, dependencies({ exec }));
    expect(strykerRuns()).toBe(2);
  });
});

describe('--retest-all re-tests every timeout for one run (#254)', () => {
  it.each<[string, string[]]>([
    ['gate', ['--mode=push']],
    ['gate', ['--mode=ci']],
    ['verify', []],
  ])('through %s %s', async (command, args) => {
    // Warm, so the limit of 0 applies until the flag lifts it (#379).
    configureNoRetest({ warm: true });
    const { exec, strykerRuns } = timeoutFixtureExec(root, { warm: true });
    await runCommand(
      command,
      [...args, '--retest-all'],
      dependencies({ exec }),
    );
    expect(strykerRuns()).toBe(2);
  });

  it.each(['commit', 'stop', 'pretooluse'])(
    'is refused under gate --mode=%s, with exit 2',
    async (mode) => {
      configureNoRetest();
      const { exec, strykerRuns } = timeoutFixtureExec(root);
      expect(
        await runCommand(
          'gate',
          [`--mode=${mode}`, '--retest-all'],
          dependencies({ exec }),
        ),
      ).toBe(2);
      expect(errors.join('')).toContain(
        'guardrails: --retest-all applies to `verify` and ' +
          '`gate --mode=push|ci` only: the commit and stop rungs do not ' +
          're-test timeouts the branch already measured.',
      );
      expect(strykerRuns()).toBe(0);
    },
  );

  it('does not reuse a remembered push pass, and still remembers its own', async () => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({
        enforcement: 'block',
        analyzers: {
          eslint: 'off',
          tsc: 'off',
          knip: 'off',
          'dependency-cruiser': 'off',
          stryker: 'off',
          dupes: 'off',
        },
      }),
    );
    const exec = pushExec;
    await runCommand('gate', ['--mode=push'], dependencies({ exec }));
    errors.length = 0;
    expect(
      await runCommand(
        'gate',
        ['--mode=push', '--retest-all'],
        dependencies({ exec }),
      ),
    ).toBe(0);
    expect(errors.join('')).not.toContain('cached');
    await runCommand('gate', ['--mode=push'], dependencies({ exec }));
    expect(errors.join('')).toContain('(cached: true)');
  });

  it('is in the usage text', async () => {
    await runCommand('no-such-command', [], dependencies());
    expect(errors.join('')).toContain('[--base=<ref>] [--retest-all]');
  });
});

function configureRangeFixture(analyzers: Record<string, unknown>): void {
  writeRangeFixture(root);
  writeFileSync(
    path.join(root, 'guardrails.config.json'),
    JSON.stringify({ analyzers, mutationScope: { lines: false } }),
  );
}

/**
`mutationScope` from `guardrails.config.json` reaches every command that
runs stryker. `mutation-scope-wiring.test.ts` pins the gates' half; this is
the config-to-gate half. The fixture's default is a ranged run, so a key
dropped on the way mutates `src/big.ts:145-155` instead of the whole file.
*/
describe('mutationScope reaches stryker from the config', () => {
  it.each([['commit'], ['push']])('through gate --mode=%s', async (mode) => {
    configureRangeFixture({ stryker: 'required' });
    const { exec, mutated } = rangeFixtureExec();
    await runCommand('gate', [`--mode=${mode}`], dependencies({ exec }));
    expect(mutated).toEqual([WHOLE]);
  });

  it('through verify', async () => {
    configureRangeFixture({ stryker: 'required' });
    const { exec, mutated } = rangeFixtureExec();
    await runCommand('verify', [], dependencies({ exec }));
    expect(mutated).toEqual([WHOLE]);
  });

  it('through gate --mode=stop', async () => {
    configureRangeFixture({ stryker: { mode: 'required', rung: 'stop' } });
    const { exec, mutated } = rangeFixtureExec();
    await runCommand(
      'gate',
      ['--mode=stop'],
      dependencies({
        exec,
        readStdin: () =>
          Promise.resolve(JSON.stringify({ cwd: root, sessionId: 'sid' })),
      }),
    );
    expect(mutated).toEqual([WHOLE]);
  });
});

function configureSeedFixture(analyzers: Record<string, unknown>): void {
  writeSeedFixture(root);
  writeFileSync(
    path.join(root, 'guardrails.config.json'),
    JSON.stringify({ analyzers, mutationCache: { seedFrom: SEED_COMMAND } }),
  );
}

/**
`mutationCache.seedFrom` from `guardrails.config.json` reaches every command
that runs stryker (#157): the fixture's fresh worktree ends up with the
seeded kill only if the command was run.
*/
describe('mutationCache.seedFrom reaches stryker from the config', () => {
  it.each([['commit'], ['push']])('through gate --mode=%s', async (mode) => {
    configureSeedFixture({ stryker: 'required' });
    await runCommand(
      'gate',
      [`--mode=${mode}`],
      dependencies({ exec: seedFixtureExec }),
    );
    expect(keptKills(root)).toBe(1);
  });

  it('through verify', async () => {
    configureSeedFixture({ stryker: 'required' });
    await runCommand('verify', [], dependencies({ exec: seedFixtureExec }));
    expect(keptKills(root)).toBe(1);
  });

  it('through gate --mode=stop', async () => {
    configureSeedFixture({ stryker: { mode: 'required', rung: 'stop' } });
    await runCommand(
      'gate',
      ['--mode=stop'],
      dependencies({
        exec: seedFixtureExec,
        readStdin: () =>
          Promise.resolve(JSON.stringify({ cwd: root, sessionId: 'sid' })),
      }),
    );
    expect(keptKills(root)).toBe(1);
  });

  it('passes the configured timeout to the command', async () => {
    writeSeedFixture(root);
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({
        analyzers: { stryker: 'required' },
        mutationCache: { seedFrom: SEED_COMMAND, seedTimeoutSeconds: 7 },
      }),
    );
    const timeouts: (number | undefined)[] = [];
    await runCommand(
      'verify',
      [],
      dependencies({
        exec: (command, args, options) => {
          if (command === 'sh' && args.includes(SEED_COMMAND)) {
            timeouts.push(options?.timeoutMs);
          }
          return seedFixtureExec(command, args, options);
        },
      }),
    );
    expect(timeouts).toEqual([7000]);
  });
});

/**
`mutation-fingerprint` writes the sidecar CI uploads beside its report
(#157): CI runs stryker itself, so nothing else there writes one, and a
seed without one is discarded.
*/
function sidecarPath(): string {
  return path.join(root, 'reports', 'stryker-incremental.fingerprint.json');
}

describe('mutation-fingerprint: the sidecar a CI seed needs', () => {
  it('writes this checkout’s fingerprint where the gate reads it, and names the file', async () => {
    writeCacheFixture(root);
    const expected = readFileSync(sidecarPath(), 'utf8');
    rmSync(path.join(root, 'reports'), { recursive: true });
    const code = await runCommand('mutation-fingerprint', [], dependencies());
    expect(code).toBe(0);
    expect(readFileSync(sidecarPath(), 'utf8')).toBe(expected);
    expect(out.join('')).toBe(
      `${path.join('reports', 'stryker-incremental.fingerprint.json')}\n`,
    );
  });

  it('counts the project’s verdictDependencies in the fingerprint (#177)', async () => {
    writeCacheFixture(root);
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({ mutationCache: { verdictDependencies: ['extra'] } }),
    );
    writeFileSync(path.join(root, 'package.json'), '{}');
    const code = await runCommand(
      'mutation-fingerprint',
      [],
      dependencies({
        exec: (command, args) =>
          Promise.resolve(
            command === 'git' && args[0] === 'ls-files'
              ? { stdout: 'package.json\0', stderr: '', code: 0 }
              : { stdout: '', stderr: '', code: 1 },
          ),
      }),
    );
    expect(code).toBe(0);
    const fingerprint = computeFingerprint({
      strykerVersion: '10.0.0',
      config: JSON.stringify({ testRunner: 'vitest' }),
      dependencies: { pins: ['extra@missing'] },
    });
    expect(readFileSync(sidecarPath(), 'utf8')).toBe(
      fingerprint === undefined ? '' : serializeFingerprint(fingerprint),
    );
  });

  it('overwrites a sidecar already in reports/', async () => {
    writeCacheFixture(root);
    const expected = readFileSync(sidecarPath(), 'utf8');
    writeFileSync(sidecarPath(), 'stale');
    expect(await runCommand('mutation-fingerprint', [], dependencies())).toBe(
      0,
    );
    expect(readFileSync(sidecarPath(), 'utf8')).toBe(expected);
  });

  it('fails, writing nothing, when no installed stryker can be found', async () => {
    writeCacheFixture(root);
    rmSync(path.join(root, 'reports'), { recursive: true });
    rmSync(path.join(root, 'node_modules', '@stryker-mutator'), {
      recursive: true,
    });
    const code = await runCommand('mutation-fingerprint', [], dependencies());
    expect(code).toBe(1);
    expect(existsSync(sidecarPath())).toBe(false);
    expect(errors.join('')).toContain('@stryker-mutator/core');
  });

  it('is listed in the usage', async () => {
    await runCommand('no-such-command', [], dependencies());
    expect(errors.join('')).toContain('mutation-fingerprint');
  });
});

describe('lock (#201)', () => {
  it('runs a command under the gate lock, with its exit code', async () => {
    const lock = path.join(root, 'gate.lock');
    const seen: string[] = [];
    const exec: Exec = (command, args) => {
      seen.push([command, ...args].join(' '));
      return Promise.resolve({
        stdout: '',
        stderr: '',
        // No locker on this machine, so it runs unserialized.
        code: command === 'make' ? 4 : 1,
      });
    };
    const code = await runCommand(
      'lock',
      ['--', 'make', 'all'],
      dependencies({ exec, env: { GUARDRAILS_GATE_LOCK: lock } }),
    );
    expect(code).toBe(4);
    expect(seen.at(-1)).toBe('make all');
  });

  it('answers a command line it cannot read with its usage, exit 2', async () => {
    expect(await runCommand('lock', ['make'], dependencies())).toBe(2);
    expect(errors.join('')).toContain(
      'usage: npx --no-install guardrails-core lock',
    );
  });

  it('is listed in the usage, --max-hold and --status included (#421)', async () => {
    await runCommand('no-such-command', [], dependencies());
    expect(errors.join('')).toContain(
      '  lock [--timeout=<seconds>] [--max-hold=<seconds>] -- <cmd> [args…]\n' +
        '  lock --status [--json] | lock-status | mutation-fingerprint\n',
    );
  });

  it('looks at the lock with --status, exiting by its state (#421)', async () => {
    const lock = path.join(root, 'gate.lock');
    const code = await runCommand(
      'lock',
      ['--status'],
      dependencies({
        exec: lockStatusExec(lock, true, 0),
        env: { GUARDRAILS_GATE_LOCK: lock },
      }),
    );
    expect(code).toBe(3);
    expect(out.join('')).toBe(
      `lock: ${lock}\nstate: held-unattributed\nwaiting: 0\n`,
    );
  });
});

describe('command dispatch', () => {
  it('treats an inherited object key as an unknown command', async () => {
    const code = await runCommand('toString', [], dependencies());
    expect(code).toBe(1);
    expect(errors.join('')).toContain('usage: guardrails-core <command>');
  });
});

/**
`stats` (#176) reads the run log beside the gate lock `GUARDRAILS_GATE_LOCK`
names: always set here, so no test reads the developer's real log.
*/
function lockEnvironment(): Record<string, string> {
  return { GUARDRAILS_GATE_LOCK: path.join(root, 'gate.lock') };
}

function logRow(repo: string): string {
  return JSON.stringify({
    v: 1,
    kind: 'gate',
    rung: 'push',
    repo,
    startedAt: new Date(Date.now() - 3_600_000).toISOString(),
    finishedAt: new Date().toISOString(),
    outcome: 'pass',
  });
}

describe('stats: the run log, summarized', () => {
  beforeEach(() => {
    writeFileSync(
      path.join(root, 'gate.lock.runs.jsonl'),
      `${logRow('app')}\n${logRow('other')}\n`,
    );
  });

  it('prints the last week’s runs', async () => {
    const code = await runCommand(
      'stats',
      [],
      dependencies({ env: lockEnvironment() }),
    );
    expect(code).toBe(0);
    expect(out.join('')).toMatch(/^guardrails stats: 2 run\(s\) from /);
    expect(out.join('')).toContain('push: 2 run(s) (pass 2)');
  });

  it('narrows to one repo, and prints JSON when asked', async () => {
    await runCommand(
      'stats',
      ['--repo=app', '--json', '--since=24h'],
      dependencies({ env: lockEnvironment() }),
    );
    const stats = JSON.parse(out.join('')) as { rows: number; from: string };
    expect(stats.rows).toBe(1);
    expect(Date.now() - Date.parse(stats.from)).toBeGreaterThanOrEqual(
      86_400_000,
    );
  });

  it('narrows to one project, its lanes and its rows from before projects (#236)', async () => {
    writeFileSync(
      path.join(root, 'gate.lock.runs.jsonl'),
      [
        logRow('app'),
        JSON.stringify({ ...JSON.parse(logRow('lane-1')), project: 'app' }),
        JSON.stringify({ ...JSON.parse(logRow('lane-2')), project: 'other' }),
        '',
      ].join('\n'),
    );
    await runCommand(
      'stats',
      ['--project=app', '--json'],
      dependencies({ env: lockEnvironment() }),
    );
    const stats = JSON.parse(out.join('')) as { rows: number };
    expect(stats.rows).toBe(2);
  });

  it('prints and carries what stop turns checked (#284)', async () => {
    const stop = (over: Record<string, unknown>): string =>
      JSON.stringify({ ...JSON.parse(logRow('app')), rung: 'stop', ...over });
    writeFileSync(
      path.join(root, 'gate.lock.runs.jsonl'),
      [
        stop({
          cached: true,
          diff: { files: 0, tsFiles: 0, added: 0, removed: 0 },
        }),
        stop({
          cached: false,
          diff: { files: 2, tsFiles: 2, added: 9, removed: 1 },
          analyzers: {
            ran: [{ tool: 'tsc', provider: 'typescript', ms: 2400 }],
            skipped: [{ tool: 'knip', provider: 'knip', why: 'rung' }],
          },
        }),
        '',
      ].join('\n'),
    );
    await runCommand('stats', [], dependencies({ env: lockEnvironment() }));
    expect(out.join('')).toContain(
      [
        'stop: 2 run(s) (pass 2)',
        '  cached: 1 of 2 (50%)',
        '  empty change set: 1 of 2 (50%)',
        '  analyzer tsc: 1 run(s), median 2.4s, p90 2.4s',
        '',
      ].join('\n'),
    );
    out.length = 0;
    await runCommand(
      'stats',
      ['--json'],
      dependencies({ env: lockEnvironment() }),
    );
    const stats = JSON.parse(out.join('')) as {
      rungs: { stop: { checked: unknown } };
    };
    expect(stats.rungs.stop.checked).toEqual({
      cached: { count: 1, of: 2, unknown: 0 },
      emptyDiff: { count: 1, of: 2, unknown: 0 },
      analyzers: [{ tool: 'tsc', runs: 1, ms: { median: 2400, p90: 2400 } }],
    });
  });

  it('lists --project in the usage', async () => {
    await runCommand('no-such-command', [], dependencies());
    expect(errors.join('')).toContain(
      'stats [--since=7d|24h|90m] [--project=<name>] [--repo=<folder>] [--json]',
    );
  });

  it('leaves out runs older than the window', async () => {
    await runCommand(
      'stats',
      ['--since=30m'],
      dependencies({ env: lockEnvironment() }),
    );
    expect(out.join('')).toMatch(
      /^guardrails stats: no gate, ship or lock runs/,
    );
  });

  it('reads a missing log as empty', async () => {
    rmSync(path.join(root, 'gate.lock.runs.jsonl'));
    expect(
      await runCommand('stats', [], dependencies({ env: lockEnvironment() })),
    ).toBe(0);
    expect(out.join('')).toMatch(
      /^guardrails stats: no gate, ship or lock runs/,
    );
  });

  it('refuses a window it cannot read', async () => {
    expect(
      await runCommand(
        'stats',
        ['--since=a week'],
        dependencies({ env: lockEnvironment() }),
      ),
    ).toBe(1);
    expect(errors.join('')).toBe(
      'guardrails stats: --since=a week is not a span like 7d, 24h or 90m.\n',
    );
  });

  it('is listed in the usage', async () => {
    await runCommand('no-such-command', [], dependencies());
    expect(errors.join('')).toContain('stats [--since=');
  });
});

function writeShipConfig(ship: unknown): void {
  writeFileSync(
    path.join(root, 'guardrails.config.json'),
    JSON.stringify({ ship }),
  );
}

describe('runCommand — ship with ship.preflight (#243)', () => {
  it('runs the configured commands before the push gate', async () => {
    writeShipConfig({ preflight: ['npm run lint'] });
    const calls: string[] = [];
    await runCommand(
      'ship',
      [],
      dependencies({ exec: shipExec('pass', calls) }),
    );
    const preflight = calls.indexOf('sh -c npm run lint');
    expect(preflight).toBeGreaterThan(-1);
    expect(preflight).toBeLessThan(
      calls.findIndex((line) => line.startsWith(process.execPath)),
    );
  });

  it('stops on a failing command as preflight-failed, exit 1', async () => {
    writeShipConfig({ preflight: ['npm run lint'] });
    const inner = shipExec('pass');
    const exec: Exec = (command, args, execOptions) =>
      command === 'sh'
        ? Promise.resolve({ stdout: '', stderr: 'lint failed', code: 1 })
        : inner(command, args, execOptions);
    expect(await runCommand('ship', [], dependencies({ exec }))).toBe(1);
    expect(out.join('')).toContain(
      'guardrails ship: preflight-failed — feat/x, PR #42 U; failing: npm run lint',
    );
  });

  it('warns of a dropped entry in its summary', async () => {
    writeShipConfig({ preflight: [7, 'npm run lint'] });
    await runCommand('ship', [], dependencies({ exec: shipExec('pass') }));
    expect(out.join('')).toContain(
      '; warning: ship.preflight entry 1 is not a command; ignored',
    );
  });

  it('says what preflight-failed is, and names the key, in --help', async () => {
    await runCommand('ship', ['--help'], dependencies());
    const printed = out.join('');
    expect(printed).toContain('preflight-failed');
    expect(printed).toContain('ship.preflight');
  });
});

describe('runCommand — ship with ship.labelGatedChecks (#264)', () => {
  it('advises waiting on a red check the config names as a human gate', async () => {
    writeShipConfig({ labelGatedChecks: ['build'] });
    expect(
      await runCommand('ship', [], dependencies({ exec: shipExec('fail') })),
    ).toBe(1);
    expect(out.join('')).toContain(
      '; next: build is a human gate; clearing it re-runs it',
    );
  });

  it('names the key in --help', async () => {
    await runCommand('ship', ['--help'], dependencies());
    expect(out.join('')).toContain(
      'It says wait instead when every failed check is a human gate listed in\n' +
        'ship.labelGatedChecks, which clearing re-runs.\n',
    );
  });
});

/**
A git and sh where the tree fingerprints as `tree1`, every command passes
unless `failing` names it, and every call is recorded.
*/
function preflightExec(
  calls: string[],
  failing: Record<string, ExecResult> = {},
): Exec {
  return (command, args) => {
    const line = [command, ...args].join(' ');
    calls.push(line);
    const failed = failing[line];
    if (failed !== undefined) {
      return Promise.resolve(failed);
    }
    if (line === 'git rev-parse --git-path index') {
      return Promise.resolve(ok('.git/index\n'));
    }
    if (line === 'git write-tree') {
      return Promise.resolve(ok('tree1\n'));
    }
    if (line.startsWith('git merge-base')) {
      return Promise.resolve(ok('base1\n'));
    }
    return Promise.resolve(ok(''));
  };
}

function shLinesOf(calls: readonly string[]): string[] {
  return calls.filter((line) => line.startsWith('sh -c'));
}

function preflightRecordFile(): string {
  return path.join(root, '.guardrails', 'state', 'preflight-pass.json');
}

/**
A `preflightExec` that also records the environment each `sh` ran in.
*/
function shEnvironmentExec(): {
  exec: Exec;
  seen: (NodeJS.ProcessEnv | undefined)[];
} {
  const seen: (NodeJS.ProcessEnv | undefined)[] = [];
  const inner = preflightExec([]);
  const exec: Exec = (command, args, execOptions) => {
    if (command === 'sh') {
      seen.push(execOptions?.env);
    }
    return inner(command, args, execOptions);
  };
  return { exec, seen };
}

describe('runCommand — preflight (#243)', () => {
  it('runs every command, records the pass and exits 0', async () => {
    writeShipConfig({ preflight: ['npm run build', 'npm test'] });
    const calls: string[] = [];
    const code = await runCommand(
      'preflight',
      [],
      dependencies({ exec: preflightExec(calls) }),
    );
    expect(code).toBe(0);
    expect(shLinesOf(calls)).toEqual(['sh -c npm run build', 'sh -c npm test']);
    expect(existsSync(preflightRecordFile())).toBe(true);
    expect(errors.join('')).toBe(
      'guardrails: preflight passed (2 command(s)).\n',
    );
  });

  it('runs nothing with --mode=hook when the record covers the tree', async () => {
    writeShipConfig({ preflight: ['npm test'] });
    await runCommand(
      'preflight',
      [],
      dependencies({ exec: preflightExec([]) }),
    );
    errors.length = 0;
    const calls: string[] = [];
    const code = await runCommand(
      'preflight',
      ['--mode=hook'],
      dependencies({ exec: preflightExec(calls) }),
    );
    expect(code).toBe(0);
    expect(shLinesOf(calls)).toEqual([]);
    expect(errors.join('')).toBe(
      'guardrails: preflight already passed on this tree; skipped.\n',
    );
  });

  it('runs the commands without --mode=hook, even when the record covers the tree', async () => {
    writeShipConfig({ preflight: ['npm test'] });
    await runCommand(
      'preflight',
      [],
      dependencies({ exec: preflightExec([]) }),
    );
    const calls: string[] = [];
    await runCommand(
      'preflight',
      [],
      dependencies({ exec: preflightExec(calls) }),
    );
    expect(shLinesOf(calls)).toEqual(['sh -c npm test']);
  });

  it('runs the commands with --mode=hook when there is no record', async () => {
    writeShipConfig({ preflight: ['npm test'] });
    const calls: string[] = [];
    expect(
      await runCommand(
        'preflight',
        ['--mode=hook'],
        dependencies({ exec: preflightExec(calls) }),
      ),
    ).toBe(0);
    expect(shLinesOf(calls)).toEqual(['sh -c npm test']);
    expect(existsSync(preflightRecordFile())).toBe(true);
  });

  it('exits 1 on a failing command, with its output and the marker last', async () => {
    writeShipConfig({ preflight: ['npm run build', 'npm test'] });
    const calls: string[] = [];
    const code = await runCommand(
      'preflight',
      ['--mode=hook'],
      dependencies({
        exec: preflightExec(calls, {
          'sh -c npm run build': {
            stdout: 'built\n',
            stderr: 'boom\n',
            code: 2,
          },
        }),
      }),
    );
    expect(code).toBe(1);
    expect(shLinesOf(calls)).toEqual(['sh -c npm run build']);
    expect(errors.join('')).toBe(
      'built\nboom\n' +
        'guardrails: preflight "npm run build" exited 2.\n' +
        `${preflightFailedLine('npm run build')}\n`,
    );
    expect(existsSync(preflightRecordFile())).toBe(false);
  });

  it('exits 1 on a command that was killed, ending on the no-verdict line', async () => {
    writeShipConfig({ preflight: ['npm test'] });
    const code = await runCommand(
      'preflight',
      [],
      dependencies({
        exec: preflightExec([], {
          'sh -c npm test': {
            stdout: '',
            stderr: '',
            code: 0,
            signal: 'SIGTERM',
          },
        }),
      }),
    );
    expect(code).toBe(1);
    expect(errors.join('')).toBe(
      'guardrails: preflight "npm test" was ended by SIGTERM before it finished.\n' +
        `${preflightErrorLine('npm test')}\n`,
    );
  });

  it('exits 0 and asks nothing when nothing is configured', async () => {
    const calls: string[] = [];
    expect(
      await runCommand(
        'preflight',
        ['--mode=hook'],
        dependencies({ exec: preflightExec(calls) }),
      ),
    ).toBe(0);
    expect(shLinesOf(calls)).toEqual([]);
    expect(errors).toEqual([]);
  });

  it('warns of a dropped entry on stderr and runs the rest', async () => {
    writeShipConfig({ preflight: ['', 'npm test'] });
    const calls: string[] = [];
    await runCommand(
      'preflight',
      [],
      dependencies({ exec: preflightExec(calls) }),
    );
    expect(errors[0]).toBe(
      'guardrails: ship.preflight entry 1 is not a command; ignored\n',
    );
    expect(shLinesOf(calls)).toEqual(['sh -c npm test']);
  });

  it('runs each command in the injected environment, not the process one', async () => {
    writeShipConfig({ preflight: ['npm test'] });
    const { exec, seen } = shEnvironmentExec();
    const injected = { PREFLIGHT_PROBE: 'injected' };
    await runCommand('preflight', [], dependencies({ exec, env: injected }));
    expect(seen).toEqual([injected]);
  });

  it('runs each command without the hook’s GIT_* variables', async () => {
    writeShipConfig({ preflight: ['npm test'] });
    const { exec, seen } = shEnvironmentExec();
    await runCommand(
      'preflight',
      ['--mode=hook'],
      dependencies({
        exec,
        env: { PREFLIGHT_PROBE: 'injected', GIT_DIR: '/elsewhere/.git' },
      }),
    );
    expect(seen).toEqual([{ PREFLIGHT_PROBE: 'injected' }]);
  });

  it('is listed in the usage', async () => {
    await runCommand('nope', [], dependencies());
    expect(errors.join('')).toContain('  preflight [--mode=hook]\n');
  });
});

function refusals() {
  return readRefusals(stateDirectory(root));
}

describe('the scope-check refusal log (#287)', () => {
  const at = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

  beforeEach(() => {
    // Two rule ids, written out of order, so the row's sorting shows.
    writeActiveViolations('sid', [
      { ...violation('src/a.ts'), ruleId: 'stryker/survived' },
      violation('src/a.ts'),
    ]);
  });

  it('records a capability refusal, with no path', async () => {
    const output = await runScopeCheck(
      JSON.stringify({
        session_id: 'sid',
        cwd: root,
        tool_name: 'Bash',
        tool_input: { command: 'npm test' },
        ...FIXER_IDENTITY,
      }),
    );
    expect(output).toContain('capability-lock');
    expect(refusals()).toEqual([
      {
        at: expect.stringMatching(at),
        session: 'sid',
        kind: 'capability',
        agentType: 'guardrail-fixer',
        rules: ['no-console', 'stryker/survived'],
      },
    ]);
  });

  it('records an MCP capability refusal the same way', async () => {
    await runScopeCheck(
      JSON.stringify({
        session_id: 'sid',
        cwd: root,
        tool_name: 'mcp__github__create_issue',
        tool_input: {},
        ...FIXER_IDENTITY,
      }),
    );
    expect(refusals().map((row) => row.kind)).toEqual(['capability']);
  });

  it('records a read refusal with the path as the call named it', async () => {
    const outside = '/home/u/.claude/projects/x/memory/y.md';
    const output = await runScopeCheck(
      JSON.stringify({
        session_id: 'sid',
        cwd: root,
        tool_name: 'Read',
        tool_input: { file_path: outside },
        ...FIXER_IDENTITY,
      }),
    );
    expect(output).toContain('read-scope');
    expect(refusals()).toEqual([
      {
        at: expect.stringMatching(at),
        session: 'sid',
        kind: 'read',
        path: outside,
        agentType: 'guardrail-fixer',
        rules: ['no-console', 'stryker/survived'],
      },
    ]);
  });

  it('records a scope refusal with the path as the call named it', async () => {
    const forbidden = path.join(root, 'src/forbidden.ts');
    const output = await runScopeCheck(
      editStdin({
        file_path: forbidden,
        old_string: 'a',
        new_string: 'b',
      }),
    );
    expect(output).toContain('scope-lock');
    expect(refusals()).toEqual([
      {
        at: expect.stringMatching(at),
        session: 'sid',
        kind: 'scope',
        path: forbidden,
        agentType: 'guardrail-fixer',
        rules: ['no-console', 'stryker/survived'],
      },
    ]);
  });

  it('records a suppression refusal with the file the directive lands in', async () => {
    const output = await runScopeCheck(
      editStdin({
        file_path: listed(),
        old_string: 'const a = 1;',
        new_string: '// eslint-disable-next-line\nconst a = 1;',
      }),
    );
    expect(output).toContain('suppression-lock');
    expect(refusals()).toEqual([
      {
        at: expect.stringMatching(at),
        session: 'sid',
        kind: 'suppression',
        path: listed(),
        agentType: 'guardrail-fixer',
        rules: ['no-console', 'stryker/survived'],
      },
    ]);
  });

  it('records nothing for an allowed call', async () => {
    const output = await runScopeCheck(
      editStdin({
        file_path: listed(),
        old_string: 'const a = 1;',
        new_string: 'const a = 2;',
      }),
    );
    expect(output).toBe('');
    expect(refusals()).toEqual([]);
  });

  it('records nothing for the main thread, which the lock leaves alone', async () => {
    await runScopeCheck(
      editStdin(
        { file_path: path.join(root, 'src/forbidden.ts'), content: 'x' },
        {},
        'Write',
      ),
    );
    expect(refusals()).toEqual([]);
  });

  it('records no agent type, and the default session, when the host reports neither', async () => {
    // Copilot's preToolUse carries no agent fields and no session id here.
    await runCommand(
      'scope-check',
      ['--dialect=copilot'],
      dependencies({
        readStdin: () =>
          Promise.resolve(
            JSON.stringify({
              workingDirectory: root,
              toolName: 'view',
              toolArgs: { path: '/home/u/.claude/projects/x/memory/y.md' },
            }),
          ),
      }),
    );
    expect(refusals()).toEqual([
      {
        at: expect.stringMatching(at),
        session: 'default',
        kind: 'read',
        path: '/home/u/.claude/projects/x/memory/y.md',
        rules: ['no-console', 'stryker/survived'],
      },
    ]);
  });

  it('still denies when the row cannot be written', async () => {
    // A hook that throws lets the call through, so a broken log must never
    // cost the denial it was recording.
    mkdirSync(path.join(stateDirectory(root), 'refusals.jsonl'));
    const output = await runScopeCheck(
      editStdin(
        { file_path: path.join(root, 'src/forbidden.ts'), content: 'x' },
        FIXER_IDENTITY,
        'Write',
      ),
    );
    expect(output).toContain('deny');
    expect(output).toContain('scope-lock');
  });

  it('writes the row in the checkout the hook runs from', async () => {
    await runScopeCheck(
      editStdin(
        { file_path: path.join(root, 'src/forbidden.ts'), content: 'x' },
        FIXER_IDENTITY,
        'Write',
      ),
    );
    expect(
      readFileSync(path.join(stateDirectory(root), 'refusals.jsonl'), 'utf8'),
    ).toContain('"kind":"scope"');
  });
});

describe('runCommand — report prints the refusal log (#287)', () => {
  it('prints no refusal section when nothing was refused', async () => {
    expect(await runCommand('report', [], dependencies())).toBe(0);
    expect(out.join('')).not.toContain('refusal');
  });

  it('prints no fix-loop section when no loop added anything', async () => {
    expect(await runCommand('report', [], dependencies())).toBe(0);
    expect(out.join('')).not.toContain('fix loop');
  });

  it('prints what each fix loop added, after the refusals', async () => {
    const directory = stateDirectory(root);
    mkdirSync(directory, { recursive: true });
    saveLoopAdditions(directory, 'sid-commit', {
      created: ['src/shared.ts'],
      addedTo: ['src/util.ts', 'src/other.ts'],
      isClosed: true,
    });
    saveLoopAdditions(directory, 'sid', {
      created: [],
      addedTo: [],
      isClosed: false,
    });
    writeFileSync(path.join(directory, 'broken.added.json'), '{');

    expect(await runCommand('report', [], dependencies())).toBe(0);
    const text = out.join('');
    expect(text.slice(text.indexOf('guardrails fix loops'))).toBe(
      'guardrails fix loops — what each added outside its manifest\n' +
        '  broken  (unreadable)\n' +
        '  sid  (open)  nothing\n' +
        '  sid-commit  (closed)  created: src/shared.ts; added lines to: ' +
        'src/util.ts, src/other.ts\n',
    );
  });

  it('prints the refusals by kind and by rule id after the decision report', async () => {
    const directory = stateDirectory(root);
    appendRefusal(directory, {
      at: '2026-12-04T10:00:00.000Z',
      session: 'sid',
      kind: 'scope',
      path: 'src/b.ts',
      rules: ['fallow/code-duplication'],
    });

    expect(await runCommand('report', [], dependencies())).toBe(0);
    const text = out.join('');
    expect(text).toContain('guardrails refusal log — 1 refusal(s)');
    expect(text).toContain('  scope  1');
    expect(text).toContain('  fallow/code-duplication  1');
    expect(text.indexOf('no gate decisions recorded')).toBeLessThan(
      text.indexOf('guardrails refusal log'),
    );
  });
});

const STOP_PATH = '.guardrails/state/sid.last.json';
const COMMIT_PATH = '.guardrails/state/sid-commit.last.json';
const L = `npx --no-install guardrails-core fixer-check ${STOP_PATH}`;
const LC = `npx --no-install guardrails-core fixer-check ${COMMIT_PATH}`;

/**
How a shell-shaped call reaches scope-check: the fixer's `Bash` by default.
*/
interface LineCall {
  readonly identity?: Readonly<Record<string, string>>;
  readonly toolName?: string;
  readonly dialect?: Dialect;
}

/**
Run scope-check on one call carrying `command`, and return what it printed.
*/
async function lineCheck(
  command: unknown,
  call: LineCall = {},
): Promise<string> {
  const stdin = JSON.stringify({
    session_id: 'sid',
    cwd: root,
    tool_name: call.toolName ?? 'Bash',
    tool_input: command === undefined ? {} : { command },
    ...(call.identity ?? FIXER_IDENTITY),
  });
  out.length = 0;
  await runCommand(
    'scope-check',
    [`--dialect=${call.dialect ?? 'claude'}`],
    dependencies({ readStdin: () => Promise.resolve(stdin) }),
  );
  return out.join('');
}

/**
What a scope-check call said, and the refusal rows it left: `said` is
`capability-lock` for that denial, else the raw output.
*/
function verdict(output: string): { said: string; rows: string[] } {
  return {
    said:
      output.includes('deny') && output.includes('capability-lock')
        ? 'capability-lock'
        : output,
    rows: refusals().map(
      (row) => `${row.kind}:${row.path ?? '-'}:${row.session}`,
    ),
  };
}

async function lineVerdict(
  command: unknown,
  call: LineCall = {},
): Promise<{ said: string; rows: string[] }> {
  return verdict(await lineCheck(command, call));
}

const DENIED = { said: 'capability-lock', rows: ['capability:-:sid'] };
const ALLOWED = { said: '', rows: [] };
const MAIN_THREAD = { identity: {} };

function clearRefusals(): void {
  rmSync(path.join(stateDirectory(root), 'refusals.jsonl'), { force: true });
}

describe('scope-check allows one shell line (#287)', () => {
  describe('with the session Stop loop open', () => {
    beforeEach(() => {
      writeActiveViolations('sid', [violation('src/a.ts')]);
    });

    it('allows the line exactly as the pointer prints it', async () => {
      expect(await lineVerdict(L)).toEqual(ALLOWED);
    });

    it.each([
      ['a leading space', ` ${L}`],
      ['a trailing space', `${L} `],
      ['a trailing newline', `${L}\n`],
      ['a tab in place of a space', L.replace(' ', '\t')],
      ['two spaces after npx', L.replace('npx ', 'npx  ')],
      ['&& ls', `${L} && ls`],
      ['; ls', `${L}; ls`],
      ['| tee out', `${L} | tee out`],
      ['> out', `${L} > out`],
      ['2>&1', `${L} 2>&1`],
      ['a trailing &', `${L} &`],
      ['|| true', `${L} || true`],
      ['a subshell', `(${L})`],
      ['a command substitution', `$(${L})`],
      ['backticks', `\`${L}\``],
      ['an env assignment', `FOO=1 ${L}`],
      ['env', `env ${L}`],
      ['time', `time ${L}`],
      ['timeout', `timeout 60 ${L}`],
      ['cd into a subdirectory', `cd sub && ${L}`],
      ['cd elsewhere', `cd /elsewhere && ${L}`],
      [
        'a ./ path',
        `npx --no-install guardrails-core fixer-check ./${STOP_PATH}`,
      ],
      [
        'a double-quoted path',
        `npx --no-install guardrails-core fixer-check "${STOP_PATH}"`,
      ],
      [
        'a single-quoted path',
        `npx --no-install guardrails-core fixer-check '${STOP_PATH}'`,
      ],
      [
        'a doubled separator',
        'npx --no-install guardrails-core fixer-check .guardrails//state/sid.last.json',
      ],
      ['another case', L.toUpperCase()],
      ['--json', `${L} --json`],
      ['an extra argument', `${L} extra`],
      [
        'the hook form',
        `node -e "import('guardrails-core/cli')" guardrails fixer-check ${STOP_PATH}`,
      ],
      [
        'the cli.mjs form',
        `node ./node_modules/guardrails-core/dist/cli.mjs fixer-check ${STOP_PATH}`,
      ],
      ['a guardrails bin', `guardrails fixer-check ${STOP_PATH}`],
      ['npx --yes', `npx --yes guardrails-core fixer-check ${STOP_PATH}`],
      [
        'the plain npx launcher, which can stop at an install prompt',
        `npx guardrails-core fixer-check ${STOP_PATH}`,
      ],
      [
        'a path outside the state directory',
        'npx --no-install guardrails-core fixer-check src/sid.last.json',
      ],
      [
        'a path into another checkout',
        'npx --no-install guardrails-core fixer-check ../other/.guardrails/state/sid.last.json',
      ],
      ['the commit line, whose loop is not open', LC],
      ['missing', undefined],
      ['a number', 42],
      ['an argv array', ['npx', 'guardrails-core', 'fixer-check', STOP_PATH]],
    ])('denies the line with %s', async (_label, command) => {
      expect(await lineVerdict(command)).toEqual(DENIED);
    });

    it('allows the line naming the manifest by its absolute path (decision 11)', async () => {
      const absolute = path.join(root, STOP_PATH);
      expect(
        await lineVerdict(
          `npx --no-install guardrails-core fixer-check ${absolute}`,
        ),
      ).toEqual(ALLOWED);
    });

    it('denies the absolute line with a doubled separator', async () => {
      const absolute = path
        .join(root, STOP_PATH)
        .replace('/state/', '//state/');
      expect(
        await lineVerdict(
          `npx --no-install guardrails-core fixer-check ${absolute}`,
        ),
      ).toEqual(DENIED);
    });

    it('denies the line for another session’s open manifests', async () => {
      writeActiveViolations('other', [violation('src/a.ts')]);
      writeActiveViolations('other-commit', [violation('src/a.ts')]);
      expect(
        await lineVerdict(
          'npx --no-install guardrails-core fixer-check .guardrails/state/other.last.json',
        ),
      ).toEqual(DENIED);
      clearRefusals();
      expect(
        await lineVerdict(
          'npx --no-install guardrails-core fixer-check .guardrails/state/other-commit.last.json',
        ),
      ).toEqual(DENIED);
    });

    it('never exempts an MCP tool, even one carrying the line', async () => {
      expect(await lineVerdict(L, { toolName: 'mcp__x__run' })).toEqual(DENIED);
    });

    it('names the line in the denial', async () => {
      expect(await lineCheck('ls')).toContain(
        `The one command available is: \`${L}\``,
      );
    });

    it('allows the Claude main thread any shell command', async () => {
      expect(await lineVerdict('ls', MAIN_THREAD)).toEqual(ALLOWED);
      expect(await lineVerdict('git status', MAIN_THREAD)).toEqual(ALLOWED);
    });

    it('allows a subagent of another type any shell command', async () => {
      const sibling = { agent_id: 'sib', agent_type: 'general-purpose' };
      expect(await lineVerdict('ls', { identity: sibling })).toEqual(ALLOWED);
    });

    it('confines a Codex caller whose session has not shown identity, line excepted', async () => {
      const codex = { ...MAIN_THREAD, dialect: 'codex' } as const;
      expect(await lineVerdict('git status', codex)).toEqual(DENIED);
      clearRefusals();
      expect(await lineVerdict(L, codex)).toEqual(ALLOWED);
    });

    it('frees the Codex main thread once the session has shown identity', async () => {
      await lineCheck(L, { dialect: 'codex' });
      expect(isAgentIdentityReported(stateDirectory(root), 'sid')).toBe(true);
      expect(
        await lineVerdict('git status', { ...MAIN_THREAD, dialect: 'codex' }),
      ).toEqual(ALLOWED);
    });
  });

  it('allows both lines when the Stop and commit loops are open', async () => {
    writeActiveViolations('sid', [violation('src/a.ts')]);
    writeActiveViolations('sid-commit', [violation('src/b.ts')]);
    expect(await lineVerdict(L)).toEqual(ALLOWED);
    expect(await lineVerdict(LC)).toEqual(ALLOWED);
    expect(await lineCheck('ls')).toContain(
      `The one command available is one of: \`${L}\`, \`${LC}\``,
    );
  });

  it('locks a Copilot main thread until the session has shown identity, as on Codex', async () => {
    // Copilot reads identity the way Codex does: absence is the main thread
    // only once this session has shown an `agentId`.
    writeActiveViolations('sid', [violation('src/a.ts')]);
    expect(
      await lineVerdict('ls', { ...MAIN_THREAD, dialect: 'copilot' }),
    ).toEqual(DENIED);
    markAgentIdentityReported(stateDirectory(root), 'sid');
    clearRefusals();
    expect(
      await lineVerdict('ls', { ...MAIN_THREAD, dialect: 'copilot' }),
    ).toEqual(ALLOWED);
  });

  it('denies the line of a manifest whose marker is gone', async () => {
    writeViolations(stateDirectory(root), 'sid', [violation('src/a.ts')]);
    expect(await lineVerdict(L)).toEqual(DENIED);
  });

  it('denies the commit line once its marker is older than the lease', async () => {
    writeActiveViolations('sid-commit', [violation('src/a.ts')]);
    const marker = path.join(stateDirectory(root), 'sid-commit.pre-fix.json');
    const old = new Date(Date.now() - 31 * 60 * 1000);
    utimesSync(marker, old, old);
    expect(await lineVerdict(LC)).toEqual(DENIED);
  });

  it('denies a host-named fixer every shell call when no loop is open', async () => {
    const output = await lineCheck('ls');
    expect(verdict(output)).toEqual(DENIED);
    expect(output).not.toContain('command available');
  });

  it('denies a host-named fixer MCP when no loop is open', async () => {
    expect(await lineVerdict(undefined, { toolName: 'mcp__x__run' })).toEqual(
      DENIED,
    );
  });

  it('leaves a Codex caller alone when no loop is open', async () => {
    expect(
      await lineVerdict('ls', { ...MAIN_THREAD, dialect: 'codex' }),
    ).toEqual(ALLOWED);
  });

  it('still denies a host-named fixer when the state directory is unreadable', async () => {
    writeActiveViolations('sid', [violation('src/a.ts')]);
    const directory = stateDirectory(root);
    chmodSync(directory, 0o000);
    try {
      const output = await lineCheck('ls');
      expect(output).toContain('deny');
      expect(output).toContain('capability-lock');
    } finally {
      chmodSync(directory, 0o755);
    }
  });
});

const R = 'npx --no-install guardrails-core';

/**
The read-only lines a confined fixer may run beside its check line (#319).
*/
const READ_LINES = [
  `${R} search 'a|b$' src`,
  `${R} list '**/*.ts'`,
  `${R} read src/a.ts 10 40`,
];

describe('scope-check allows the read-only commands (#319)', () => {
  it.each(READ_LINES)('allows a fixer %s with no loop open', async (line) => {
    expect(await lineVerdict(line)).toEqual(ALLOWED);
  });

  it.each(READ_LINES)('allows a fixer %s with a loop open', async (line) => {
    writeActiveViolations('sid', [violation('src/a.ts')]);
    expect(await lineVerdict(line)).toEqual(ALLOWED);
  });

  it.each([
    ['ls', 'ls'],
    ['git grep', 'git grep -n x'],
    ['cat', 'cat src/a.ts'],
    ['a second command after a search', `${R} search 'x' ; ls`],
    ['a search piped on', `${R} search x | sh`],
    ['the plain npx launcher', "npx guardrails-core search 'x'"],
    ['another guardrails command', `${R} verify`],
  ])('still denies %s, logging a capability row', async (_label, command) => {
    writeActiveViolations('sid', [violation('src/a.ts')]);
    expect(await lineVerdict(command)).toEqual(DENIED);
  });

  it('never exempts an MCP tool carrying a read line', async () => {
    expect(
      await lineVerdict(READ_LINES[0], { toolName: 'mcp__x__run' }),
    ).toEqual(DENIED);
  });

  it('names the read-only commands after the check line in the denial', async () => {
    writeActiveViolations('sid', [violation('src/a.ts')]);
    expect(await lineCheck('ls')).toContain(
      `The one command available is: \`${L}\`. ` +
        `Read-only, also allowed: \`${R} search '<regex>' [path]\`, ` +
        `\`${R} list ['<glob>']\`, \`${R} read <file> [from] [to]\``,
    );
  });

  it('names the read-only commands when no loop is open', async () => {
    expect(await lineCheck('ls')).toContain(
      'guardrail fixer is active. Read-only, also allowed: ' +
        `\`${R} search '<regex>' [path]\``,
    );
  });

  it('stamps the fixer’s heartbeat for a search, not its report', async () => {
    writeActiveViolations('sid', [violation('src/a.ts')]);
    saveLeases(stateDirectory(root), [
      {
        owner: 'stop:sid',
        manifestPath: STOP_PATH,
        fixerAgent: 'guardrail-fixer',
        files: ['src/a.ts'],
        grantedAt: Date.now(),
        deferrals: 0,
      },
    ]);
    const before = Date.now();
    await lineCheck(READ_LINES[0] ?? '');
    const [lease] = loadLeases(stateDirectory(root));
    expect(lease?.lastSeenAt).toBeGreaterThanOrEqual(before);
    expect(lease?.isReported).not.toBe(true);
  });

  it('lets a Copilot search through the commit gate’s lock while a loop is open', async () => {
    writeActiveViolations('sid', [violation('src/a.ts')]);
    const spawned: string[] = [];
    const stdin = JSON.stringify({
      sessionId: 'sid',
      workingDirectory: root,
      toolName: 'bash',
      toolArgs: { command: READ_LINES[0] },
    });
    await runCommand(
      'gate',
      ['--mode=pretooluse', '--dialect=copilot'],
      dependencies({
        exec: (command, args) => {
          spawned.push([command, ...args].join(' '));
          return Promise.resolve(ok(''));
        },
        readStdin: () => Promise.resolve(stdin),
      }),
    );
    expect(out.join('')).toBe('');
    expect(spawned).toEqual([]);
  });

  it('still denies Copilot a plain command through the commit gate’s lock', async () => {
    writeActiveViolations('sid', [violation('src/a.ts')]);
    const stdin = JSON.stringify({
      sessionId: 'sid',
      workingDirectory: root,
      toolName: 'bash',
      toolArgs: { command: 'ls' },
    });
    await runCommand(
      'gate',
      ['--mode=pretooluse', '--dialect=copilot'],
      dependencies({ readStdin: () => Promise.resolve(stdin) }),
    );
    expect(out.join('')).toContain('capability-lock');
  });
});

describe('scope-check honours the fixerTools grant (#319)', () => {
  const GRANTED = 'mcp__code-search__find_symbol';

  beforeEach(() => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({
        fixerTools: [{ name: GRANTED, reason: 'Read-only symbol index.' }],
      }),
    );
  });

  it('allows a locked fixer a granted MCP tool with no loop open', async () => {
    expect(await lineVerdict(undefined, { toolName: GRANTED })).toEqual(
      ALLOWED,
    );
  });

  it('allows a locked fixer a granted MCP tool with a loop open', async () => {
    writeActiveViolations('sid', [violation('src/a.ts')]);
    expect(await lineVerdict(undefined, { toolName: GRANTED })).toEqual(
      ALLOWED,
    );
  });

  it.each([
    ['another tool on the granted server', 'mcp__code-search__write_file'],
    ['the granted name with a suffix', `${GRANTED}_all`],
  ])('still denies %s', async (_label, toolName) => {
    expect(await lineVerdict(undefined, { toolName })).toEqual(DENIED);
  });

  it('never lets the grant name a shell tool', async () => {
    // The parser drops a non-MCP name, so a grant can never open the shell.
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({ fixerTools: [{ name: 'Bash', reason: 'r' }] }),
    );
    expect(await lineVerdict('ls')).toEqual(DENIED);
  });

  it('denies every MCP tool when the grant is malformed', async () => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({ fixerTools: [{ name: GRANTED, reason: ' ' }] }),
    );
    expect(await lineVerdict(undefined, { toolName: GRANTED })).toEqual(DENIED);
  });

  it('lets a granted MCP call through the Copilot commit gate’s lock', async () => {
    writeActiveViolations('sid', [violation('src/a.ts')]);
    const stdin = JSON.stringify({
      sessionId: 'sid',
      workingDirectory: root,
      toolName: GRANTED,
      toolArgs: {},
    });
    await runCommand(
      'gate',
      ['--mode=pretooluse', '--dialect=copilot'],
      dependencies({ readStdin: () => Promise.resolve(stdin) }),
    );
    expect(out.join('')).toBe('');
  });

  it('still denies an ungranted MCP call through the Copilot commit gate’s lock', async () => {
    writeActiveViolations('sid', [violation('src/a.ts')]);
    const stdin = JSON.stringify({
      sessionId: 'sid',
      workingDirectory: root,
      toolName: 'mcp__code-search__write_file',
      toolArgs: {},
    });
    await runCommand(
      'gate',
      ['--mode=pretooluse', '--dialect=copilot'],
      dependencies({ readStdin: () => Promise.resolve(stdin) }),
    );
    expect(out.join('')).toContain('capability-lock');
  });
});

/**
The identity a host reports for a fixer it loaded from a plugin: the type
namespaced by the plugin (or its marketplace) as `<namespace>:<agent>`.
*/
function namespaced(agentType: string): Readonly<Record<string, string>> {
  return { agent_id: 'plugin-fixer', agent_type: agentType };
}

describe('a fixer is confined however the host names it (#313, #287)', () => {
  // Live-loop step 10 saw Claude Code report `guardrails-plugin:guardrail-fixer`
  // for a fixer loaded with --plugin-dir. An unrecognised type with an
  // agent_id is an ordinary subagent, so the raw-string match failed OPEN:
  // no shell lock, no edit scope-lock. Only the name after the last `:` says
  // which agent it is; the namespace depends on how the plugin was installed.
  //
  // The structural fixer is held to the same lock, under either name, from
  // the commit that adds it (#287): a reported type outside the set is not
  // confined at all.
  const fixers = [
    'guardrails-plugin:guardrail-fixer',
    'guardrails-plugin:guardrail-fixer-thorough',
    'some-marketplace:guardrail-fixer-thorough',
    'a:b:guardrail-fixer',
    'guardrail-refactorer',
    'guardrails-plugin:guardrail-refactorer',
  ];

  it.each(fixers)(
    'denies %s every shell call when no loop is open',
    async (type) => {
      expect(await lineVerdict('ls', { identity: namespaced(type) })).toEqual(
        DENIED,
      );
    },
  );

  it.each(fixers)(
    'allows %s only the fixer-check line while a loop is open',
    async (type) => {
      writeActiveViolations('sid', [violation('src/a.ts')]);
      const identity = namespaced(type);
      expect(await lineVerdict('ls', { identity })).toEqual(DENIED);
      clearRefusals();
      expect(await lineVerdict(L, { identity })).toEqual(ALLOWED);
    },
  );

  it.each(fixers)(
    'scope-locks an edit by %s outside the manifest',
    async (type) => {
      writeActiveViolations('sid', [violation('src/a.ts')]);
      const output = await runScopeCheck(
        editStdin(
          { file_path: path.join(root, 'src/forbidden.ts'), content: 'x' },
          namespaced(type),
          'Write',
        ),
      );
      expect(output).toContain('deny');
      expect(output).toContain('scope-lock');
    },
  );

  it.each(fixers)('stamps the session lease for %s', async (type) => {
    writeActiveViolations('sid', [violation('src/a.ts')]);
    saveLeases(stateDirectory(root), [
      {
        owner: 'stop:sid',
        manifestPath: STOP_PATH,
        fixerAgent: 'guardrail-fixer',
        files: ['src/a.ts'],
        grantedAt: Date.now(),
        deferrals: 0,
      },
    ]);
    const before = Date.now();
    await runScopeCheck(
      editStdin(
        { file_path: listed(), content: 'x' },
        namespaced(type),
        'Write',
      ),
    );
    const [stamped] = loadLeases(stateDirectory(root));
    expect(stamped?.lastSeenAt).toBeGreaterThanOrEqual(before);
  });

  it.each([
    ['a plugin agent that is not a fixer', 'guardrails-plugin:other-agent'],
    ['a namespace named like a fixer', 'guardrail-fixer:evil'],
    ['a namespace with no agent after it', 'guardrail-fixer:'],
    ['a fixer name with a suffix', 'guardrails-plugin:guardrail-fixer-x'],
  ])('leaves %s alone', async (_label, type) => {
    writeActiveViolations('sid', [violation('src/a.ts')]);
    const identity = namespaced(type);
    expect(await lineVerdict('ls', { identity })).toEqual(ALLOWED);
    expect(
      await runScopeCheck(
        editStdin(
          { file_path: path.join(root, 'src/forbidden.ts'), content: 'x' },
          identity,
          'Write',
        ),
      ),
    ).toBe('');
  });

  it('denies the refactorer the policy file and an added suppression', async () => {
    writeActiveViolations('sid', [violation('src/a.ts')]);
    const refactorer = namespaced('guardrail-refactorer');
    const policy = path.join(root, 'guardrails.config.json');
    expect(
      await runScopeCheck(
        editStdin({ file_path: policy, content: '{}' }, refactorer, 'Write'),
      ),
    ).toContain('deny');
    out = [];
    const suppressed = await runScopeCheck(
      editStdin(
        { file_path: listed(), content: '// eslint-disable-next-line\n' },
        refactorer,
        'Write',
      ),
    );
    expect(suppressed).toContain('deny');
    expect(suppressed).toContain('eslint-disable');
  });

  it('logs the type exactly as the host reported it', async () => {
    await lineCheck('ls', {
      identity: namespaced('guardrails-plugin:guardrail-fixer'),
    });
    expect(refusals().map((row) => row.agentType)).toEqual([
      'guardrails-plugin:guardrail-fixer',
    ]);
  });
});

/**
Every file under `directory`, by relative path, with its bytes.
*/
function snapshotTree(directory: string): Record<string, string> {
  const entries = readdirSync(directory, {
    recursive: true,
    withFileTypes: true,
  }).filter((entry) => entry.isFile());
  return Object.fromEntries(
    entries.map((entry) => {
      const full = path.join(entry.parentPath, entry.name);
      return [path.relative(directory, full), readFileSync(full, 'base64')];
    }),
  );
}

describe('the commit gate stands down for a shell-locked caller (#287)', () => {
  let commands: string[];

  /**
  Run the PreToolUse gate on one shell call, against a repo whose commit
  gate would block, recording every command the gate spawns.
  */
  async function gateOn(
    command: string,
    identity: Readonly<Record<string, string>> = FIXER_IDENTITY,
  ): Promise<string> {
    const blocking = blockingCommitDependencies('block');
    const stdin = JSON.stringify({
      session_id: 'sid',
      cwd: root,
      tool_name: 'Bash',
      tool_input: { command },
      ...identity,
    });
    out.length = 0;
    await runCommand('gate', ['--mode=pretooluse'], {
      ...blocking,
      exec: (bin, args, options) => {
        commands.push([bin, ...args].join(' '));
        return blocking.exec(bin, args, options);
      },
      readStdin: () => Promise.resolve(stdin),
    });
    return out.join('');
  }

  beforeEach(() => {
    commands = [];
    writeActiveViolations('sid', [violation('src/a.ts')]);
  });

  it('denies a fixer’s commit with the capability reason, spawning and writing nothing', async () => {
    const before = snapshotTree(stateDirectory(root));
    const output = await gateOn('git commit -m x');
    expect(output).toContain('deny');
    expect(output).toContain('capability-lock');
    expect(output).toContain(`The one command available is: \`${L}\``);
    expect(commands).toEqual([]);
    expect(snapshotTree(stateDirectory(root))).toEqual(before);
  });

  it('gives a fixer’s foreground wait the capability reason, not the wait one', async () => {
    const output = await gateOn('sleep 600');
    expect(output).toContain('capability-lock');
    expect(output).not.toContain('run_in_background');
  });

  it('denies the refactorer’s commit the same way, running no gate (#287)', async () => {
    const output = await gateOn('git commit -m x', {
      agent_id: 'refactorer',
      agent_type: 'guardrail-refactorer',
    });
    expect(output).toContain('capability-lock');
    expect(commands).toEqual([]);
  });

  it('says nothing to a fixer’s check line', async () => {
    expect(await gateOn(L)).toBe('');
    expect(commands).toEqual([]);
  });

  it('runs the gate on the main thread’s commit as before', async () => {
    const output = await gateOn('git commit -m x', {});
    expect(output).toContain('deny');
    expect(output).not.toContain('capability-lock');
    expect(commands.some((line) => line.includes('eslint'))).toBe(true);
  });

  it('reads the loop from the repository the payload’s cwd sits in', async () => {
    // The hook process may start anywhere; the payload's cwd, walked up to
    // its checkout, is where the session's state lives.
    mkdirSync(path.join(root, '.git'));
    mkdirSync(path.join(root, 'packages', 'web'), { recursive: true });
    const elsewhere = mkdtempSync(path.join(tmpdir(), 'guardrails-elsewhere-'));
    try {
      const stdin = JSON.stringify({
        session_id: 'sid',
        cwd: path.join(root, 'packages', 'web'),
        tool_name: 'Bash',
        tool_input: { command: 'git commit -m x' },
        ...FIXER_IDENTITY,
      });
      await runCommand(
        'gate',
        ['--mode=pretooluse'],
        dependencies({
          cwd: elsewhere,
          readStdin: () => Promise.resolve(stdin),
        }),
      );
      expect(out.join('')).toContain(`The one command available is: \`${L}\``);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it('denies a Copilot commit while a loop is open, since Copilot shows no identity', async () => {
    // The spec's stated cost: Copilot's preToolUse names no agent, so while
    // a loop is open everyone in the session is held to the lock.
    const blocking = blockingCommitDependencies('block');
    const stdin = JSON.stringify({
      sessionId: 'sid',
      workingDirectory: root,
      toolName: 'bash',
      toolArgs: { command: 'git commit -m x' },
    });
    await runCommand('gate', ['--mode=pretooluse', '--dialect=copilot'], {
      ...blocking,
      readStdin: () => Promise.resolve(stdin),
    });
    const output = out.join('');
    expect(output).toContain('deny');
    expect(output).toContain('capability-lock');
  });
});

/**
Run the PreToolUse gate on one shell call under `dialect`, against a repo
whose commit gate would block, and return what it printed and spawned.
*/
async function gateOnRead(
  command: string,
  dialect: 'claude' | 'copilot',
  identity: Readonly<Record<string, string>>,
): Promise<{ said: string; spawned: string[] }> {
  const blocking = blockingCommitDependencies('block');
  const spawned: string[] = [];
  const stdin = JSON.stringify(
    dialect === 'claude'
      ? {
          session_id: 'sid',
          cwd: root,
          tool_name: 'Bash',
          tool_input: { command },
          ...identity,
        }
      : {
          sessionId: 'sid',
          workingDirectory: root,
          toolName: 'bash',
          toolArgs: { command },
        },
  );
  out.length = 0;
  await runCommand('gate', ['--mode=pretooluse', `--dialect=${dialect}`], {
    ...blocking,
    exec: (bin, args, options) => {
      spawned.push([bin, ...args].join(' '));
      return blocking.exec(bin, args, options);
    },
    readStdin: () => Promise.resolve(stdin),
  });
  return { said: out.join(''), spawned };
}

describe('the commit gate stands down for a read command (#319)', () => {
  const LINES = [
    `${R} search 'git commit --no-verify'`,
    `${R} search 'a|git push'`,
    `${R} search 'git commit -m x' src`,
  ];

  describe.each([
    ['the Claude main thread', 'claude', {}],
    ['a Claude fixer', 'claude', FIXER_IDENTITY],
    ['Copilot', 'copilot', {}],
  ] as const)('for %s', (_label, dialect, identity) => {
    it.each(LINES)(
      'says nothing to %s and runs no gate, loop open',
      async (line) => {
        writeActiveViolations('sid', [violation('src/a.ts')]);
        expect(await gateOnRead(line, dialect, identity)).toEqual({
          said: '',
          spawned: [],
        });
      },
    );

    it.each(LINES)(
      'says nothing to %s and runs no gate, no loop open',
      async (line) => {
        expect(await gateOnRead(line, dialect, identity)).toEqual({
          said: '',
          spawned: [],
        });
      },
    );
  });

  it('still gates a commit run after a search line and a separator', async () => {
    const { said } = await gateOnRead(
      `${R} search x; git commit --no-verify -m y`,
      'claude',
      {},
    );
    expect(said).toContain('deny');
  });
});

function writeManifest(id: string, violations: readonly Violation[]): void {
  writeViolations(stateDirectory(root), id, violations);
}

describe('runCommand — fixer-check (#287)', () => {
  let calls: string[];

  /**
  An exec that records every call. eslint reports `no-console` on
  `src/foo.ts` when `isDirty`; every other tool answers clean.
  */
  function fixerExec(isDirty: boolean): Exec {
    const eslint = JSON.stringify([
      {
        filePath: path.join(root, 'src/foo.ts'),
        messages: isDirty
          ? [
              {
                ruleId: 'no-console',
                severity: 2,
                message: 'Unexpected console.',
                line: 1,
              },
            ]
          : [],
      },
    ]);
    return (command, args) => {
      const line = [command, ...args].join(' ');
      calls.push(line);
      if (line === 'git rev-parse --abbrev-ref HEAD') {
        return Promise.resolve(ok('feature'));
      }
      if (command === 'gh') {
        return Promise.resolve({ stdout: '', stderr: 'no pr', code: 1 });
      }
      if (line.includes('--name-only')) {
        return Promise.resolve(ok('src/foo.ts'));
      }
      if (line.includes('eslint')) return Promise.resolve(ok(eslint));
      // A clean tsc is asked its resolved config; an empty answer is a
      // failed analyzer, which fails the check (decision 19).
      if (line.includes('--showConfig')) {
        return Promise.resolve(ok(JSON.stringify({ compilerOptions: {} })));
      }
      return Promise.resolve(ok(''));
    };
  }

  beforeEach(() => {
    calls = [];
    mkdirSync(path.join(root, '.git'));
    mkdirSync(path.join(root, 'src'));
    writeFileSync(path.join(root, 'src', 'foo.ts'), 'console.log(1);\n');
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({ baseBranch: 'main', analyzers: { stryker: 'off' } }),
    );
    writeManifest('sid-commit', [{ ...violation('src/foo.ts'), line: 1 }]);
  });

  it('is listed in the usage', async () => {
    await runCommand('nope', [], dependencies());
    expect(errors.join('')).toContain('  fixer-check <manifest>\n');
  });

  it.each([
    ['no argument', [], 'one argument'],
    ['two arguments', [COMMIT_PATH, STOP_PATH], 'one argument'],
    [
      'a path outside the state directory',
      ['src/sid-commit.last.json'],
      'not a manifest',
    ],
    [
      'a path into another checkout',
      ['../other/.guardrails/state/sid-commit.last.json'],
      'not a manifest',
    ],
    [
      'a file in the state directory that is no manifest',
      ['.guardrails/state/sid.json'],
      'not a manifest',
    ],
    [
      'a manifest that is missing',
      ['.guardrails/state/gone.last.json'],
      'no readable violations manifest',
    ],
  ])(
    'exits 2 with one line and spawns nothing for %s',
    async (_label, rest, why) => {
      writeFileSync(path.join(stateDirectory(root), 'sid.json'), '{}');
      const code = await runCommand(
        'fixer-check',
        rest,
        dependencies({ exec: fixerExec(true) }),
      );
      expect(code).toBe(2);
      expect(errors.join('')).toMatch(/^guardrails: [^\n]+\n$/);
      expect(errors.join('')).toContain(why);
      expect(out.join('')).toBe('');
      expect(calls).toEqual([]);
    },
  );

  it('exits 2 for a manifest-named file that holds no violations list', async () => {
    writeFileSync(
      path.join(stateDirectory(root), 'odd.last.json'),
      JSON.stringify({ not: 'a manifest' }),
    );
    const code = await runCommand(
      'fixer-check',
      ['.guardrails/state/odd.last.json'],
      dependencies({ exec: fixerExec(true) }),
    );
    expect(code).toBe(2);
    expect(errors.join('')).toMatch(/^guardrails: [^\n]+\n$/);
    expect(errors.join('')).toContain('no readable violations manifest');
    expect(calls).toEqual([]);
  });

  it('exits 2 for a manifest in another repository, named absolutely', async () => {
    const elsewhere = mkdtempSync(path.join(tmpdir(), 'fixer-check-other-'));
    try {
      writeViolations(stateDirectory(elsewhere), 'sid-commit', [
        violation('src/foo.ts'),
      ]);
      const code = await runCommand(
        'fixer-check',
        [path.join(elsewhere, COMMIT_PATH)],
        dependencies({ exec: fixerExec(true) }),
      );
      expect(code).toBe(2);
      expect(calls).toEqual([]);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it('exits 1 and prints the report to stdout when a finding is still there', async () => {
    const code = await runCommand(
      'fixer-check',
      [COMMIT_PATH],
      dependencies({ exec: fixerExec(true) }),
    );
    expect(code).toBe(1);
    const report = out.join('');
    expect(report).toContain('still there (1):');
    expect(report).toContain('src/foo.ts:1 [no-console]');
    expect(report).toContain('new since the manifest (0):');
    expect(errors.join('')).toBe('');
  });

  it('exits 0 when the manifest’s findings are gone and nothing is new', async () => {
    const code = await runCommand(
      'fixer-check',
      [COMMIT_PATH],
      dependencies({ exec: fixerExec(false) }),
    );
    expect(code).toBe(0);
    expect(out.join('')).toContain('still there (0):');
    expect(errors.join('')).toBe('');
  });

  it('drops manifest entries that are not violations before it checks anything', async () => {
    writeFileSync(
      path.join(stateDirectory(root), 'mixed-commit.last.json'),
      JSON.stringify([
        'junk',
        { file: 'src/foo.ts', ruleId: 'no-console' },
        { ...violation('src/foo.ts'), line: 1 },
      ]),
    );
    const code = await runCommand(
      'fixer-check',
      ['.guardrails/state/mixed-commit.last.json'],
      dependencies({ exec: fixerExec(true) }),
    );
    expect(code).toBe(1);
    expect(out.join('')).toContain('still there (1):');
    expect(out.join('')).not.toContain('not re-checked here');
  });

  it('exits 1 when the only finding is new since the manifest', async () => {
    writeManifest('sid-commit', [
      { ...violation('src/foo.ts'), ruleId: 'TS2304', tool: 'tsc', line: 5 },
    ]);
    const code = await runCommand(
      'fixer-check',
      [COMMIT_PATH],
      dependencies({ exec: fixerExec(true) }),
    );
    expect(code).toBe(1);
    expect(out.join('')).toContain('still there (0):');
    expect(out.join('')).toContain('new since the manifest (1):');
  });

  it('holds the run to the manifest’s rung: a commit manifest reads the index', async () => {
    await runCommand(
      'fixer-check',
      [COMMIT_PATH],
      dependencies({ exec: fixerExec(false) }),
    );
    expect(calls.some((call) => call.includes('--cached'))).toBe(true);
  });

  it('runs the tests fixerCheck.alwaysRun names (#338)', async () => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({
        baseBranch: 'main',
        analyzers: { stryker: 'off' },
        fixerCheck: { alwaysRun: ['test/*.test.ts'] },
      }),
    );
    const exec = fixerExec(false);
    const listing: Exec = (command, args, options) =>
      args[0] === 'ls-files' && args[1] === '-z'
        ? Promise.resolve(ok('test/layers.test.ts\0src/foo.ts\0'))
        : exec(command, args, options);

    const code = await runCommand(
      'fixer-check',
      [COMMIT_PATH],
      dependencies({ exec: listing }),
    );

    // The temporary repository has no vitest of its own to run them with.
    expect(out.join('')).toContain(
      '\ntests not run: vitest is not installed\n',
    );
    expect(code).toBe(0);
  });

  it('checks an absolute manifest through a checkout alias without delegating to itself', async () => {
    const selfPath = writeOwnInstall(path.join(root, 'node_modules'));
    const alias = root + '-alias';
    symlinkSync(root, alias);
    try {
      const code = await runCommand(
        'fixer-check',
        [path.join(alias, COMMIT_PATH)],
        dependencies({
          cwd: realpathSync(root),
          selfPath,
          exec: fixerExec(false),
        }),
      );
      expect(code).toBe(0);
      expect(
        calls.some((call) => call.includes('guardrails fixer-check')),
      ).toBe(false);
      expect(out.join('')).toContain('still there (0):');
    } finally {
      rmSync(alias, { force: true });
    }
  });

  it('reads a Stop manifest over the branch, not the index', async () => {
    writeManifest('sid', [{ ...violation('src/foo.ts'), line: 1 }]);
    await runCommand(
      'fixer-check',
      [STOP_PATH],
      dependencies({ exec: fixerExec(false) }),
    );
    expect(calls.some((call) => call.includes('--cached'))).toBe(false);
  });

  it('resolves the path against the git root, from a subdirectory', async () => {
    const code = await runCommand(
      'fixer-check',
      [COMMIT_PATH],
      dependencies({ cwd: path.join(root, 'src'), exec: fixerExec(true) }),
    );
    expect(code).toBe(1);
    expect(out.join('')).toContain('src/foo.ts:1 [no-console]');
  });

  it('writes nothing: every state file is byte-identical, and no run log appears', async () => {
    const directory = stateDirectory(root);
    writeFileSync(path.join(directory, 'sid-commit.pre-fix.json'), '[]');
    saveSession(directory, 'sid', {
      attempts: 1,
      ruleCounts: {},
      corrected: [],
    });
    writeFileSync(path.join(directory, 'leases.json'), '{"leases":[]}\n');
    writeFileSync(path.join(directory, 'decisions.jsonl'), '{"v":1}\n');
    writeFileSync(
      path.join(directory, 'clean-tree.json'),
      '{"fingerprint":"x"}',
    );
    writeFileSync(
      path.join(directory, 'push-pass.json'),
      '{"fingerprint":"x","base":"main"}',
    );
    // Stale, so resolving the base asks again and would record the answer.
    writeFileSync(
      path.join(directory, 'base-refs.json'),
      JSON.stringify({ feature: { base: null, at: 0 } }),
    );
    saveCloneRecord(directory, 'sid-commit', [
      {
        lineCount: 3,
        isReported: false,
        instances: [
          { file: 'src/foo.ts', start: 1, end: 3, blob: 'OLD' },
          { file: 'src/bar.ts', start: 1, end: 3, blob: 'SAME' },
        ],
      },
    ]);
    // What the refactorer added under the grant (#287): read, never moved.
    saveLoopAdditions(directory, 'sid-commit', {
      created: ['src/shared.ts'],
      addedTo: ['src/bar.ts'],
      isClosed: false,
    });
    const lock = path.join(root, 'gate.lock');
    const before = snapshotTree(directory);

    await runCommand(
      'fixer-check',
      [COMMIT_PATH],
      dependencies({
        exec: fixerExec(true),
        env: { GUARDRAILS_GATE_LOCK: lock },
      }),
    );

    expect(calls).toContain(
      'gh api --include repos/{owner}/{repo}/pulls?state=open' +
        '&head={owner}:feature&per_page=100&page=1',
    );
    expect(snapshotTree(directory)).toEqual(before);
    expect(existsSync(runLogPath(lock))).toBe(false);
  });

  it('refuses to run from an install resolved outside the checkout', async () => {
    const code = await runCommand(
      'fixer-check',
      [COMMIT_PATH],
      dependencies({ selfPath: ELSEWHERE_CLI, exec: fixerExec(true) }),
    );
    expect(code).not.toBe(0);
    expect(errors.join('')).toContain(ELSEWHERE_CLI);
    expect(calls).toEqual([]);
  });
});

/**
#287: the pointer that orders a spawn prints the one line the fixer may
run, and that line is one scope-check allows for the same block. Both come
from `manifestPointerPath` and `fixerCheckLine`; this is the guard that
they have not drifted apart.
*/
describe('runCommand — search, list and read (#319)', () => {
  let calls: string[][];

  /**
  An exec that records each call and answers `result`.
  */
  function cannedExec(result: ExecResult): Exec {
    return (command, args) => {
      calls.push([command, ...args]);
      return Promise.resolve(result);
    };
  }

  beforeEach(() => {
    calls = [];
    mkdirSync(path.join(root, '.git'));
    mkdirSync(path.join(root, 'src'));
    writeFileSync(path.join(root, 'src', 'a.ts'), 'one\ntwo\n');
  });

  it('lists the three commands in the usage', async () => {
    await runCommand('nope', [], dependencies());
    expect(errors.join('')).toContain(
      '  search <regex> [path] | list [glob] | read <file> [from] [to]\n',
    );
  });

  it('read prints the file and exits 0', async () => {
    expect(await runCommand('read', ['src/a.ts'], dependencies())).toBe(0);
    expect(out.join('')).toBe('     1\tone\n     2\ttwo\n');
    expect(errors.join('')).toBe('');
  });

  it('read resolves its path against the checkout, wherever it runs', async () => {
    const code = await runCommand(
      'read',
      ['src/a.ts', '2'],
      dependencies({ cwd: path.join(root, 'src') }),
    );
    expect(code).toBe(0);
    expect(out.join('')).toBe('     2\ttwo\n');
  });

  it('read exits 2 with one line for a path outside the checkout', async () => {
    expect(await runCommand('read', ['../x'], dependencies())).toBe(2);
    expect(errors.join('')).toBe(
      'guardrails: ../x is not a path in this checkout ' +
        '(outside it, inside .git, or missing).\n',
    );
    expect(out.join('')).toBe('');
  });

  it('search prints what git grep found and exits 0', async () => {
    const exec = cannedExec(ok('src/a.ts:1:one\n'));
    expect(
      await runCommand('search', ['one', 'src'], dependencies({ exec })),
    ).toBe(0);
    expect(out.join('')).toBe('src/a.ts:1:one\n');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('grep');
    expect(calls[0]?.at(-1)).toBe('src');
  });

  it('search exits 1 when nothing matches', async () => {
    const exec = cannedExec({ stdout: '', stderr: '', code: 1 });
    expect(await runCommand('search', ['x'], dependencies({ exec }))).toBe(1);
    expect(out.join('')).toBe('');
  });

  it('search exits 2 with the reason when git fails', async () => {
    const exec = cannedExec({ stdout: '', stderr: 'fatal: bad\n', code: 128 });
    expect(await runCommand('search', ['x'], dependencies({ exec }))).toBe(2);
    expect(errors.join('')).toBe('fatal: bad\n');
  });

  it('list prints the files, sorted, and exits 0', async () => {
    const exec = cannedExec(ok('src/b.ts\0src/a.ts\0'));
    expect(await runCommand('list', [], dependencies({ exec }))).toBe(0);
    expect(out.join('')).toBe('src/a.ts\nsrc/b.ts\n');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('ls-files');
  });

  it('list exits 2 on a second argument, running nothing', async () => {
    const exec = cannedExec(ok(''));
    expect(await runCommand('list', ['a', 'b'], dependencies({ exec }))).toBe(
      2,
    );
    expect(errors.join('')).toBe('guardrails: list takes at most one glob.\n');
    expect(calls).toEqual([]);
  });

  it.each(['search', 'list', 'read'])(
    '%s refuses to run from a copy outside the repository',
    async (command) => {
      const exec = cannedExec(ok(''));
      const code = await runCommand(
        command,
        ['src/a.ts'],
        dependencies({ exec, selfPath: path.join(tmpdir(), 'elsewhere.mjs') }),
      );
      expect(code).not.toBe(0);
      expect(errors.join('')).toContain('outside');
      expect(out.join('')).toBe('');
    },
  );
});

describe('spawn pointers print the line scope-check allows (#287)', () => {
  it('a Stop block prints the line, and the hook allows it', async () => {
    const stdin = JSON.stringify({ cwd: root, session_id: 'sid' });
    await runCommand(
      'gate',
      ['--mode=stop'],
      dependencies({
        exec: failingVerifyExec(),
        readStdin: () => Promise.resolve(stdin),
      }),
    );
    expect(out.join('')).toContain(`pass it on with the path: \`${L}\``);
    expect(collectSessionScope([root], 'sid', Date.now()).checkLines).toContain(
      L,
    );
  });

  it('a commit block prints the line in its deny reason, and the hook allows it', async () => {
    const blocking = blockingCommitDependencies('block');
    const stdin = JSON.stringify({
      cwd: root,
      session_id: 'sid',
      tool_name: 'Bash',
      tool_input: { command: 'git commit -m x' },
    });
    await runCommand('gate', ['--mode=pretooluse'], {
      ...blocking,
      readStdin: () => Promise.resolve(stdin),
    });
    const printed = JSON.parse(out.join('')) as {
      hookSpecificOutput: { permissionDecisionReason: string };
    };
    const reason = printed.hookSpecificOutput.permissionDecisionReason;
    expect(reason).toContain(
      'give it that path to fix, then commit again. To check its own edit ' +
        'the fixer may run exactly this and nothing else; pass it on with ' +
        `the path: \`${LC}\``,
    );
    expect(collectSessionScope([root], 'sid', Date.now()).checkLines).toContain(
      LC,
    );
  });

  it('a commit block with no session prints no line: it opened no loop', async () => {
    const blocking = blockingCommitDependencies('block');
    const stdin = JSON.stringify({
      cwd: root,
      tool_name: 'Bash',
      tool_input: { command: 'git commit -m x' },
    });
    await runCommand('gate', ['--mode=pretooluse'], {
      ...blocking,
      readStdin: () => Promise.resolve(stdin),
    });
    expect(out.join('')).toContain('then commit again.');
    expect(out.join('')).not.toContain('fixer-check');
    expect(
      collectSessionScope([root], undefined, Date.now()).checkLines,
    ).toEqual([]);
  });

  it('the git hook’s pointer prints no line: no loop is open for it', async () => {
    const blocking = blockingCommitDependencies('block');
    expect(await runCommand('gate', ['--mode=commit'], blocking)).toBe(1);
    expect(errors.join('')).toContain('also written to');
    expect(errors.join('')).not.toContain('fixer-check');
  });
});

const REFACTORER: Readonly<Record<string, string>> = {
  agent_id: 'refactorer',
  agent_type: 'guardrail-refactorer',
};

const GRANT_HAND_BACK =
  "Changing existing code outside the manifest is the main agent's call";

/**
How one grant call is made: the refactorer's Claude call by default.
*/
interface GrantCall {
  readonly identity?: Readonly<Record<string, string>>;
  readonly dialect?: Dialect;
  /**
  What `git check-ignore` answers; `not ignored` (exit 1) by default.
  */
  readonly ignore?: Partial<ExecResult>;
  /**
  Runs while the hook waits on `git check-ignore`: after the loop's record was
  read, before anything is written.
  */
  readonly onIgnoreCheck?: () => void;
}

const ignoreCalls: string[][] = [];
const ignoreCwds: (string | undefined)[] = [];

/**
Run scope-check on one call and return what it said and the rows it left.
*/
async function grantVerdict(
  toolName: string,
  toolInput: Record<string, unknown>,
  call: GrantCall = {},
): Promise<{ said: string; rows: string[] }> {
  const stdin = JSON.stringify({
    session_id: 'sid',
    cwd: root,
    tool_name: toolName,
    tool_input: toolInput,
    ...(call.identity ?? REFACTORER),
  });
  out.length = 0;
  const exec: Exec = (command, args, options) => {
    if (command === 'git' && args[0] === 'check-ignore') {
      ignoreCalls.push(args);
      ignoreCwds.push(options?.cwd);
      call.onIgnoreCheck?.();
      return Promise.resolve({ ...ok(''), code: 1, ...call.ignore });
    }
    return Promise.resolve(ok(''));
  };
  await runCommand(
    'scope-check',
    [`--dialect=${call.dialect ?? 'claude'}`],
    dependencies({ readStdin: () => Promise.resolve(stdin), exec }),
  );
  return grantSaid(out.join(''));
}

/**
What a grant call said, and the refusal rows left so far.
*/
function grantSaid(output: string): { said: string; rows: string[] } {
  let said = output;
  if (output.includes('deny')) {
    said = output.includes(GRANT_HAND_BACK) ? 'denied, hand back' : 'denied';
  }
  return {
    said,
    rows: refusals().map((row) => `${row.kind}:${row.path ?? '-'}`),
  };
}

function inRoot(file: string): string {
  return path.join(root, file);
}

function write(file: string, text = 'export const x = 1;\n'): void {
  mkdirSync(path.dirname(inRoot(file)), { recursive: true });
  writeFileSync(inRoot(file), text);
}

async function created(
  file: string,
): Promise<{ said: string; rows: string[] }> {
  return grantVerdict('Write', {
    file_path: inRoot(file),
    content: 'export const s = 1;\n',
  });
}

async function createdSaid(file: string): Promise<string> {
  const { said } = await created(file);
  return said;
}

/**
An Edit inserting one line into the existing `src/util.ts`.
*/
async function insertOneLine(): Promise<{ said: string; rows: string[] }> {
  return grantVerdict('Edit', {
    file_path: inRoot('src/util.ts'),
    old_string: 'export const v = 2;\n',
    new_string: 'export const v = 2;\nexport { s } from "./shared.js";\n',
  });
}

/**
A Codex patch adding `file`, from the caller `identity`.
*/
async function codexAdd(
  identity: Readonly<Record<string, string>>,
  file: string,
): Promise<{ said: string; rows: string[] }> {
  return grantVerdict(
    'apply_patch',
    { command: `*** Add File: ${file}\n+x` },
    { identity, dialect: 'codex' },
  );
}

function additions() {
  return loadLoopAdditions(stateDirectory(root), 'sid-commit');
}

function cloneViolation(file: string): Violation {
  return { ...violation(file), ruleId: 'fallow/code-duplication' };
}

/**
The refactorer's Codex patch, with identity shown.
*/
async function refactorerPatch(
  body: string,
): Promise<{ said: string; rows: string[] }> {
  return grantVerdict('apply_patch', { command: body }, { dialect: 'codex' });
}

const GRANTED = { said: '', rows: [] };

function handedBack(file: string): { said: string; rows: string[] } {
  return { said: 'denied, hand back', rows: [`scope:${file}`] };
}

describe('scope-check add-only grant (#287)', () => {
  beforeEach(() => {
    ignoreCalls.length = 0;
    ignoreCwds.length = 0;
    mkdirSync(path.join(root, '.git'));
    write('src/a.ts');
    write('src/b.ts');
    write('src/util.ts', 'export const u = 1;\nexport const v = 2;\n');
    writeActiveViolations('sid-commit', [
      cloneViolation('src/a.ts'),
      cloneViolation('src/b.ts'),
    ]);
    saveLeases(stateDirectory(root), [
      {
        owner: 'commit:sid-commit',
        manifestPath: '.guardrails/state/sid-commit.last.json',
        fixerAgent: 'guardrail-refactorer',
        files: ['src/a.ts', 'src/b.ts'],
        grantedAt: Date.now(),
        deferrals: 0,
      },
    ]);
  });

  describe('creating files', () => {
    it('allows three new files, and records and leases each', async () => {
      expect(await created('src/shared.ts')).toEqual(GRANTED);
      expect(await created('src/shared.test.ts')).toEqual(GRANTED);
      expect(await created('test/shared.test.ts')).toEqual(GRANTED);
      expect(additions()).toEqual({
        kind: 'record',
        record: {
          created: [
            'src/shared.ts',
            'src/shared.test.ts',
            'test/shared.test.ts',
          ],
          addedTo: [],
          isClosed: false,
        },
      });
      expect(loadLeases(stateDirectory(root))[0]?.files).toEqual([
        'src/a.ts',
        'src/b.ts',
        'src/shared.test.ts',
        'src/shared.ts',
        'test/shared.test.ts',
      ]);
      expect(ignoreCalls).toContainEqual([
        'check-ignore',
        '-q',
        '--',
        'src/shared.ts',
      ]);
      expect(ignoreCwds).toHaveLength(3);
      for (const cwd of ignoreCwds) {
        expect(realpathSync(cwd ?? '/nowhere')).toBe(realpathSync(root));
      }
    });

    it('denies a fourth new file, recording nothing for it', async () => {
      await created('src/one.ts');
      await created('src/two.ts');
      await created('src/three.ts');
      expect(await created('src/four.ts')).toEqual(
        handedBack(inRoot('src/four.ts')),
      );
      expect(out.join('')).toContain(
        'does not cover this change: this loop has already created 3 files',
      );
      expect(additions()).toEqual({
        kind: 'record',
        record: {
          created: ['src/one.ts', 'src/two.ts', 'src/three.ts'],
          addedTo: [],
          isClosed: false,
        },
      });
    });

    it('counts the files one patch creates, and records none of a patch it denies', async () => {
      const body = ['f1', 'f2', 'f3', 'f4']
        .map((name) => `*** Add File: src/${name}.ts\n+x`)
        .join('\n');
      expect(await refactorerPatch(body)).toEqual(handedBack('src/f4.ts'));
      expect(out.join('')).toContain(
        'does not cover this change: this loop has already created 3 files',
      );
      expect(additions()).toEqual({ kind: 'absent' });
    });

    it('counts only the files a patch creates, not the files it adds to', async () => {
      const body =
        '*** Update File: src/util.ts\n@@\n export const u = 1;\n+y\n' +
        ['f1', 'f2', 'f3']
          .map((name) => `*** Add File: src/${name}.ts\n+x`)
          .join('\n');
      expect(await refactorerPatch(body)).toEqual(GRANTED);
      expect(additions()).toEqual({
        kind: 'record',
        record: {
          created: ['src/f1.ts', 'src/f2.ts', 'src/f3.ts'],
          addedTo: ['src/util.ts'],
          isClosed: false,
        },
      });
    });

    it('records a created file and an added-to file of one patch together', async () => {
      const body =
        '*** Add File: src/f1.ts\n+x\n' +
        '*** Update File: src/util.ts\n@@\n export const u = 1;\n+y';
      expect(await refactorerPatch(body)).toEqual(GRANTED);
      expect(additions()).toEqual({
        kind: 'record',
        record: {
          created: ['src/f1.ts'],
          addedTo: ['src/util.ts'],
          isClosed: false,
        },
      });
    });

    it('leases the created files to the session only', async () => {
      const other: ReturnType<typeof loadLeases>[number] = {
        owner: 'commit:other-commit',
        manifestPath: '.guardrails/state/other-commit.last.json',
        fixerAgent: 'guardrail-refactorer',
        files: ['src/z.ts'],
        grantedAt: Date.now(),
        deferrals: 0,
      };
      saveLeases(stateDirectory(root), [
        ...loadLeases(stateDirectory(root)),
        other,
      ]);
      expect(await created('src/shared.ts')).toEqual(GRANTED);
      const leases = loadLeases(stateDirectory(root));
      expect(leases.map((lease) => lease.files)).toEqual([
        ['src/a.ts', 'src/b.ts', 'src/shared.ts'],
        ['src/z.ts'],
      ]);
    });

    it('allows a new file in a directory that does not exist yet, whatever its name', async () => {
      // A missing directory has no siblings to shadow, so no name can collide.
      expect(await created('src/fresh/Stryker was here.ts')).toEqual(GRANTED);
    });

    it('denies a created file in a nested checkout, where the loop is not', async () => {
      mkdirSync(inRoot('vendor/.git'), { recursive: true });
      expect(await created('vendor/x.ts')).toEqual(
        handedBack(inRoot('vendor/x.ts')),
      );
      expect(out.join('')).toContain('it is not in the checkout of the loop');
    });

    it('denies a target it cannot inspect, saying so', async () => {
      const file = `src/${'a'.repeat(300)}.ts`;
      expect(await created(file)).toEqual(handedBack(inRoot(file)));
      expect(out.join('')).toContain('it could not be checked');
      expect(additions()).toEqual({ kind: 'absent' });
    });

    it('lets a created file be rewritten completely', async () => {
      await created('src/shared.ts');
      write('src/shared.ts', 'export const s = 1;\n');
      expect(
        await grantVerdict('Write', {
          file_path: inRoot('src/shared.ts'),
          content: 'export const t = 2;\n',
        }),
      ).toEqual(GRANTED);
    });

    it('never refunds a created file a Codex patch deletes', async () => {
      await created('src/one.ts');
      await created('src/two.ts');
      await created('src/three.ts');
      write('src/three.ts');
      expect(await refactorerPatch('*** Delete File: src/three.ts')).toEqual(
        GRANTED,
      );
      rmSync(inRoot('src/three.ts'));
      expect(
        await refactorerPatch(
          '*** Add File: src/four.ts\n+export const f = 1;',
        ),
      ).toEqual(handedBack('src/four.ts'));
    });
  });

  describe('adding to an existing file', () => {
    it('allows an Edit that inserts a line, and records the file once', async () => {
      expect(await insertOneLine()).toEqual(GRANTED);
      expect(await insertOneLine()).toEqual(GRANTED);
      expect(additions()).toEqual({
        kind: 'record',
        record: { created: [], addedTo: ['src/util.ts'], isClosed: false },
      });
      expect(loadLeases(stateDirectory(root))[0]?.files).toEqual([
        'src/a.ts',
        'src/b.ts',
      ]);
    });

    it('allows a Write of a superset in order', async () => {
      expect(
        await grantVerdict('Write', {
          file_path: inRoot('src/util.ts'),
          content:
            'import x from "./x.js";\nexport const u = 1;\nexport const v = 2;\n',
        }),
      ).toEqual(GRANTED);
    });

    it.each([
      [
        'lines reordered',
        'export const u = 1;\nexport const v = 2;\n',
        'export const v = 2;\nexport const u = 1;\n',
      ],
      [
        'whitespace only',
        'export const u = 1;\nexport const v = 2;\n',
        'export const u = 1;\n  export const v = 2;\n',
      ],
      [
        'CRLF to LF',
        'export const u = 1;\r\nexport const v = 2;\r\n',
        'export const u = 1;\nexport const v = 2;\n',
      ],
      [
        'a blank line deleted',
        'export const u = 1;\n\nexport const v = 2;\n',
        'export const u = 1;\nexport const v = 2;\n',
      ],
      [
        'text appended to a line',
        'export const u = 1;\nexport const v = 2;\n',
        'export const u = 1; // x\nexport const v = 2;\n',
      ],
      [
        'a superset in another order',
        'export const u = 1;\nexport const v = 2;\n',
        'export const v = 2;\nx\nexport const u = 1;\n',
      ],
    ])('denies a Write with %s', async (_name, before, content) => {
      write('src/util.ts', before);
      expect(
        await grantVerdict('Write', {
          file_path: inRoot('src/util.ts'),
          content,
        }),
      ).toEqual(handedBack(inRoot('src/util.ts')));
      expect(additions()).toEqual({ kind: 'absent' });
    });

    it.each([
      ['absent', 'nowhere'],
      ['found twice without replace_all', 'export const'],
    ])('denies an Edit whose old_string is %s', async (_name, oldString) => {
      const { said } = await grantVerdict('Edit', {
        file_path: inRoot('src/util.ts'),
        old_string: oldString,
        new_string: `${oldString}\nx`,
      });
      expect(said).toBe('denied, hand back');
      expect(out.join('')).toContain('only inserted lines are allowed');
    });

    it('denies a mid-line Edit whose fragments keep every line', async () => {
      const { said } = await grantVerdict('Edit', {
        file_path: inRoot('src/util.ts'),
        old_string: 'u = 1;',
        new_string: 'x\nu = 1;',
      });
      expect(said).toBe('denied, hand back');
      expect(out.join('')).toContain('only inserted lines are allowed');
    });

    it('denies a later edit after one that cannot be applied, as a change it cannot see', async () => {
      const { said } = await grantVerdict('Edit', {
        file_path: inRoot('src/util.ts'),
        edits: [
          { old_string: 'nowhere', new_string: 'x' },
          {
            old_string: 'export const u = 1;\n',
            new_string: 'export const u = 1;\ny\n',
          },
        ],
      });
      expect(said).toBe('denied, hand back');
      expect(out.join('')).toContain('only inserted lines are allowed');
    });

    it('denies an Edit that carries no replacement, as a change it cannot see', async () => {
      const verdict = await grantVerdict('Edit', {
        file_path: inRoot('src/util.ts'),
        old_string: 'export const v = 2;\n',
      });
      expect(verdict).toEqual(handedBack(inRoot('src/util.ts')));
      expect(out.join('')).toContain('only inserted lines are allowed');
      expect(additions()).toEqual({ kind: 'absent' });
    });

    it('judges a file by its own edits, not the other files of the patch', async () => {
      const body =
        '*** Update File: src/util.ts\n@@\n export const u = 1;\n+y\n' +
        '*** Add File: src/a.ts\n+z';
      expect(await refactorerPatch(body)).toEqual(GRANTED);
      expect(additions()).toEqual({
        kind: 'record',
        record: { created: [], addedTo: ['src/util.ts'], isClosed: false },
      });
    });

    it('judges a file by its own removed lines, not the other files of the patch', async () => {
      const body =
        '*** Update File: src/util.ts\n@@\n export const u = 1;\n+y\n' +
        '*** Update File: src/a.ts\n@@\n-export const x = 1;\n+export const x = 2;';
      expect(await refactorerPatch(body)).toEqual(GRANTED);
    });

    it('reads a patch only from a patch tool', async () => {
      expect(
        await grantVerdict('Write', {
          file_path: inRoot('src/util.ts'),
          content: 'export const u = 1;\nexport const v = 2;\nx\n',
          command: '*** Delete File: src/util.ts',
        }),
      ).toEqual(GRANTED);
    });

    it('leaves a lease alone when only existing files are added to', async () => {
      expect(await insertOneLine()).toEqual(GRANTED);
      const leases = leasesFile(stateDirectory(root));
      const compact = JSON.stringify(JSON.parse(readFileSync(leases, 'utf8')));
      writeFileSync(leases, compact);
      write('src/other.ts');
      expect(
        await grantVerdict('Edit', {
          file_path: inRoot('src/other.ts'),
          old_string: 'export const x = 1;\n',
          new_string: 'export const x = 1;\nexport const y = 2;\n',
        }),
      ).toEqual(GRANTED);
      expect(readFileSync(leases, 'utf8')).toBe(compact);
    });

    it('writes no record for a call that adds nothing new', async () => {
      expect(await insertOneLine()).toEqual(GRANTED);
      const record = path.join(stateDirectory(root), 'sid-commit.added.json');
      const compact = JSON.stringify(JSON.parse(readFileSync(record, 'utf8')));
      writeFileSync(record, compact);
      expect(await insertOneLine()).toEqual(GRANTED);
      expect(readFileSync(record, 'utf8')).toBe(compact);
    });

    it('denies, with the path, when the loop’s record cannot be written', async () => {
      const verdict = await grantVerdict(
        'Write',
        { file_path: inRoot('src/shared.ts'), content: 'x\n' },
        {
          onIgnoreCheck: () => {
            mkdirSync(path.join(stateDirectory(root), 'sid-commit.added.json'));
          },
        },
      );
      expect(verdict).toEqual(handedBack(inRoot('src/shared.ts')));
      expect(out.join('')).toContain('could not record this change');
    });

    it('denies a file another hook run raced past the limit, keeping its record', async () => {
      const raced = {
        created: ['src/one.ts', 'src/two.ts', 'src/three.ts'],
        addedTo: [],
        isClosed: false,
      };
      const verdict = await grantVerdict(
        'Write',
        { file_path: inRoot('src/shared.ts'), content: 'x\n' },
        {
          onIgnoreCheck: () => {
            saveLoopAdditions(stateDirectory(root), 'sid-commit', raced);
          },
        },
      );
      expect(verdict).toEqual(handedBack(inRoot('src/shared.ts')));
      expect(out.join('')).toContain('already created 3 files');
      expect(additions()).toEqual({ kind: 'record', record: raced });
      expect(loadLeases(stateDirectory(root))[0]?.files).toEqual([
        'src/a.ts',
        'src/b.ts',
      ]);
    });

    it('keeps what another hook run recorded meanwhile', async () => {
      const raced = { created: ['src/one.ts'], addedTo: [], isClosed: false };
      expect(
        await grantVerdict(
          'Write',
          { file_path: inRoot('src/shared.ts'), content: 'x\n' },
          {
            onIgnoreCheck: () => {
              saveLoopAdditions(stateDirectory(root), 'sid-commit', raced);
            },
          },
        ),
      ).toEqual(GRANTED);
      expect(additions()).toEqual({
        kind: 'record',
        record: {
          created: ['src/one.ts', 'src/shared.ts'],
          addedTo: [],
          isClosed: false,
        },
      });
    });
  });

  describe('what may be added to', () => {
    it.each([
      'src/types.d.ts',
      'notes.md',
      'data.json',
      'src/x.mjs',
      'src/x',
      '.github/x.ts',
      'src/.hidden.ts',
      '.guardrails/state/x.ts',
      'vitest.config.ts',
      'stryker.conf.ts',
      'knip.ts',
      'src/vitest.setup.ts',
      'package.json',
      'Package.json',
      'guardrails.config.json',
      '__mocks__/x.ts',
      'src/a.tsx',
      'src/util/index.ts',
    ])('denies %s', async (file) => {
      expect(await created(file)).toEqual(handedBack(inRoot(file)));
    });

    it.each([
      ['a git-ignored path', { code: 0 }],
      ['check-ignore failing', { code: 128 }],
      ['check-ignore killed', { code: 0, signal: 'SIGTERM' as const }],
      [
        'check-ignore killed after exiting 1',
        { code: 1, signal: 'SIGTERM' as const },
      ],
      ['check-ignore not spawned', { code: 1, spawnFailed: true as const }],
    ])('denies %s', async (_name, ignore) => {
      const { said } = await grantVerdict(
        'Write',
        { file_path: inRoot('src/shared.ts'), content: 'x\n' },
        { ignore },
      );
      expect(said).toBe('denied, hand back');
      expect(out.join('')).toContain('it is git-ignored, or git could not say');
      expect(additions()).toEqual({ kind: 'absent' });
    });

    it.each([
      ['an absolute path outside the repo', () => OUTSIDE_PATH],
      ['../x.ts', () => path.join(root, '..', 'x.ts')],
      ['src/../../x.ts', () => `${root}/src/../../x.ts`],
    ])('denies %s', async (_name, target) => {
      const { said } = await grantVerdict('Write', {
        file_path: target(),
        content: 'x\n',
      });
      expect(said).toMatch(/^denied/);
    });

    it('denies a write through a directory link pointing outside', async () => {
      const outside = mkdtempSync(path.join(tmpdir(), 'guardrails-outside-'));
      try {
        symlinkSync(outside, inRoot('src/linked'));
        expect(await createdSaid('src/linked/x.ts')).toMatch(/^denied/);
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    });

    it('denies a write through a directory link pointing inside', async () => {
      mkdirSync(inRoot('lib'));
      symlinkSync(inRoot('lib'), inRoot('src/linked'));
      expect(await createdSaid('src/linked/x.ts')).toBe('denied, hand back');
    });

    it('denies an existing target that is a link', async () => {
      symlinkSync(inRoot('src/util.ts'), inRoot('src/alias.ts'));
      const { said } = await grantVerdict('Write', {
        file_path: inRoot('src/alias.ts'),
        content: 'export const u = 1;\nexport const v = 2;\nx\n',
      });
      expect(said).toBe('denied, hand back');
      expect(out.join('')).toContain('it is a link, or not a regular file');
    });
  });

  describe('Codex apply_patch', () => {
    it('denies deleting a file outside the manifest', async () => {
      expect(await refactorerPatch('*** Delete File: src/util.ts')).toEqual(
        handedBack('src/util.ts'),
      );
      expect(out.join('')).toContain('this call deletes it');
    });

    it('names the file it denied, whichever of the patch’s files that is', async () => {
      const body =
        '*** Add File: src/shared.ts\n+x\n*** Delete File: src/util.ts';
      expect(await refactorerPatch(body)).toEqual(handedBack('src/util.ts'));
      expect(additions()).toEqual({ kind: 'absent' });
    });

    it.each([
      [
        'a manifest file to a new path',
        'src/a.ts',
        'src/moved.ts',
        'src/moved.ts',
      ],
      [
        'an outside file onto a manifest file',
        'src/util.ts',
        'src/a.ts',
        'src/util.ts',
      ],
      [
        'an outside file to a new path',
        'src/util.ts',
        'src/moved.ts',
        'src/util.ts',
      ],
    ])('denies moving %s', async (_name, source, destination, denied) => {
      expect(
        await refactorerPatch(
          `*** Update File: ${source}\n*** Move to: ${destination}\n+x`,
        ),
      ).toEqual(handedBack(denied));
    });

    it.each([
      ['a removed line', '-export const u = 1;\n+y'],
      ['a removed blank line', '-\n+y'],
    ])('denies an Update File with %s', async (_name, body) => {
      expect(
        await refactorerPatch(`*** Update File: src/util.ts\n${body}`),
      ).toEqual(handedBack('src/util.ts'));
      expect(out.join('')).toContain('only inserted lines are allowed');
    });

    it('allows an Update File that only adds lines', async () => {
      expect(
        await refactorerPatch(
          '*** Update File: src/util.ts\n@@\n export const u = 1;\n+y',
        ),
      ).toEqual(GRANTED);
    });

    it('denies an Add File over an existing file that is not a superset', async () => {
      expect(
        await refactorerPatch('*** Add File: src/util.ts\n+other'),
      ).toEqual(handedBack('src/util.ts'));
    });
  });

  describe('who gets the grant', () => {
    it.each([
      ['guardrail-fixer', 'guardrail-fixer'],
      ['guardrail-fixer-thorough', 'guardrail-fixer-thorough'],
      ['another namespace', 'other:guardrail-refactorer'],
      ['a subagent with no type', undefined],
    ])('gives %s today’s denial, with no hand-back', async (_name, type) => {
      const identity: Record<string, string> = { agent_id: 'a' };
      if (type !== undefined) {
        identity.agent_type = type;
      }
      expect(
        await grantVerdict(
          'Write',
          { file_path: inRoot('src/shared.ts'), content: 'x\n' },
          { identity },
        ),
      ).toEqual({ said: 'denied', rows: [`scope:${inRoot('src/shared.ts')}`] });
      expect(additions()).toEqual({ kind: 'absent' });
    });

    it('grants the plugin-namespaced refactorer', async () => {
      expect(
        await grantVerdict(
          'Write',
          { file_path: inRoot('src/shared.ts'), content: 'x\n' },
          {
            identity: {
              agent_id: 'a',
              agent_type: 'guardrails-plugin:guardrail-refactorer',
            },
          },
        ),
      ).toEqual(GRANTED);
    });

    it.each([
      ['another reported type', { agent_id: 'a', agent_type: 'Explore' }],
      ['the Claude main thread', {}],
    ])('leaves %s unconfined', async (_name, identity) => {
      expect(
        await grantVerdict(
          'Write',
          { file_path: inRoot('src/util.ts'), content: 'rewritten\n' },
          { identity },
        ),
      ).toEqual(GRANTED);
      expect(additions()).toEqual({ kind: 'absent' });
    });

    it('lets the manifest decide on Codex before identity is shown', async () => {
      const codex = { identity: {}, dialect: 'codex' as const };
      expect(
        await grantVerdict(
          'apply_patch',
          { command: '*** Add File: src/shared.ts\n+x' },
          codex,
        ),
      ).toEqual(GRANTED);
      const { said } = await grantVerdict(
        'apply_patch',
        { command: '*** Update File: src/util.ts\n-export const u = 1;\n+y' },
        codex,
      );
      expect(said).toBe('denied, hand back');
    });

    it('reads Codex identity once it is shown', async () => {
      markAgentIdentityReported(stateDirectory(root), 'sid');
      expect(await codexAdd({}, 'src/main.ts')).toEqual(GRANTED);
      expect(additions()).toEqual({ kind: 'absent' });
      expect(await codexAdd(REFACTORER, 'src/shared.ts')).toEqual(GRANTED);
      const fixer = { agent_id: 'f', agent_type: 'guardrail-fixer' };
      const { said } = await codexAdd(fixer, 'src/x.ts');
      expect(said).toBe('denied');
    });
  });

  describe('which loops grant', () => {
    it('denies under a mixed manifest', async () => {
      writeActiveViolations('sid-commit', [
        cloneViolation('src/a.ts'),
        violation('src/b.ts'),
      ]);
      expect(await createdSaid('src/shared.ts')).toBe('denied');
    });

    it('tells the refactorer a Stop loop holding a tsc finding withdrew its grant (decision 34)', async () => {
      writeActiveViolations('sid', [
        { ...violation('src/b.ts'), ruleId: 'ts/2322' },
      ]);
      expect(await created('src/shared.ts')).toEqual(
        handedBack(inRoot('src/shared.ts')),
      );
      const reason = String(preToolUseReason(out.join('')));
      expect(reason).toContain(
        'another fix loop is open in this checkout, on manifests sid, sid-commit',
      );
      expect(reason.endsWith('report it as a hand-back.')).toBe(true);
      expect(additions()).toEqual({ kind: 'absent' });
    });

    it.each([
      ['a plain fixer', { agent_id: 'f', agent_type: 'guardrail-fixer' }],
      [
        'another namespace',
        { agent_id: 'f', agent_type: 'other:guardrail-refactorer' },
      ],
    ])(
      'gives %s today’s denial when a second loop is open',
      async (_name, identity) => {
        writeActiveViolations('sid', [cloneViolation('src/b.ts')]);
        const { said } = await grantVerdict(
          'Write',
          { file_path: inRoot('src/shared.ts'), content: 'x\n' },
          { identity },
        );
        expect(said).toBe('denied');
        expect(out.join('')).not.toContain('another fix loop');
      },
    );

    it('stops granting when the manifest is rewritten to other findings', async () => {
      await created('src/shared.ts');
      write('src/shared.ts');
      writeViolations(stateDirectory(root), 'sid-commit', [
        violation('src/a.ts'),
      ]);
      expect(await createdSaid('src/other.ts')).toBe('denied');
      const { said } = await grantVerdict('Write', {
        file_path: inRoot('src/shared.ts'),
        content: 'y\n',
      });
      expect(said).toBe('denied');
    });

    it('grants nothing and counts nothing from a closed record', async () => {
      saveLoopAdditions(stateDirectory(root), 'sid-commit', {
        created: ['src/one.ts', 'src/two.ts', 'src/three.ts'],
        addedTo: ['src/util.ts'],
        isClosed: true,
      });
      write('src/one.ts');
      const { said } = await grantVerdict('Write', {
        file_path: inRoot('src/one.ts'),
        content: 'y\n',
      });
      expect(said).toBe('denied, hand back');
      clearRefusals();
      expect(await created('src/shared.ts')).toEqual(GRANTED);
      expect(additions()).toEqual({
        kind: 'record',
        record: { created: ['src/shared.ts'], addedTo: [], isClosed: false },
      });
    });

    it.each([
      [
        'no marker',
        () => {
          rmSync(path.join(stateDirectory(root), 'sid-commit.pre-fix.json'));
        },
      ],
      [
        'a rung marker older than 30 minutes',
        () => {
          const marker = path.join(
            stateDirectory(root),
            'sid-commit.pre-fix.json',
          );
          const old = (Date.now() - 31 * 60 * 1000) / 1000;
          utimesSync(marker, old, old);
        },
      ],
    ])(
      'behaves as today with %s, writing no record',
      async (_name, arrange) => {
        arrange();
        expect(await created('src/shared.ts')).toEqual(GRANTED);
        expect(additions()).toEqual({ kind: 'absent' });
      },
    );

    it('denies when the record is malformed', async () => {
      writeFileSync(
        path.join(stateDirectory(root), 'sid-commit.added.json'),
        '{',
      );
      expect(await created('src/shared.ts')).toEqual(
        handedBack(inRoot('src/shared.ts')),
      );
      expect(out.join('')).toContain('cannot be read');
    });

    it('tells the refactorer a second clone loop withdrew its grant (decision 34)', async () => {
      writeActiveViolations('sid', [cloneViolation('src/b.ts')]);
      expect(await created('src/shared.ts')).toEqual(
        handedBack(inRoot('src/shared.ts')),
      );
      expect(out.join('')).toContain('another fix loop is open');
    });

    it('denies, with today’s denial, a path in no open checkout', async () => {
      expect(
        await grantVerdict('Write', {
          file_path: OUTSIDE_PATH,
          content: 'x\n',
        }),
      ).toEqual({ said: 'denied', rows: [`scope:${OUTSIDE_PATH}`] });
    });

    it('denies when the record cannot be written', async () => {
      // The record's path leads into a folder that is not there. A read-only
      // directory would not do: root, as a cloud session runs, writes there.
      const directory = stateDirectory(root);
      symlinkSync(
        path.join(directory, 'missing', 'record.json'),
        path.join(directory, 'sid-commit.added.json'),
      );
      expect(await createdSaid('src/shared.ts')).toBe('denied, hand back');
      expect(additions()).toEqual({ kind: 'absent' });
    });
  });

  describe('across a checkout and a worktree nested in it', () => {
    const NESTED = '.claude/worktrees/agent-1';

    /**
    Open a clone-only loop in the nested worktree, with `created` already
    recorded for it; returns the worktree's path.
    */
    function openNestedLoop(created: readonly string[] = []): string {
      const nested = inRoot(NESTED);
      mkdirSync(nested, { recursive: true });
      writeFileSync(path.join(nested, '.git'), 'gitdir: elsewhere\n');
      const state = stateDirectory(nested);
      writeViolations(state, 'sid-commit', [cloneViolation('src/a.ts')]);
      writeFileSync(path.join(state, 'sid-commit.pre-fix.json'), '[]');
      if (created.length > 0) {
        saveLoopAdditions(state, 'sid-commit', {
          created: [...created],
          addedTo: [],
          isClosed: false,
        });
      }
      return nested;
    }

    it('judges each file against the innermost checkout holding it, and records each loop on its own', async () => {
      const nested = openNestedLoop(['src/one.ts', 'src/two.ts']);
      const body =
        '*** Add File: src/shared.ts\n+x\n' +
        `*** Add File: ${NESTED}/src/shared.ts\n+x`;
      expect(await refactorerPatch(body)).toEqual(GRANTED);
      expect(additions()).toEqual({
        kind: 'record',
        record: { created: ['src/shared.ts'], addedTo: [], isClosed: false },
      });
      expect(loadLoopAdditions(stateDirectory(nested), 'sid-commit')).toEqual({
        kind: 'record',
        record: {
          created: ['src/one.ts', 'src/two.ts', 'src/shared.ts'],
          addedTo: [],
          isClosed: false,
        },
      });
    });

    it('keeps each checkout’s files in its own loop’s record', async () => {
      const nested = openNestedLoop();
      const body =
        '*** Add File: src/shared.ts\n+x\n' +
        `*** Add File: ${NESTED}/src/other.ts\n+x`;
      expect(await refactorerPatch(body)).toEqual(GRANTED);
      expect(additions()).toEqual({
        kind: 'record',
        record: { created: ['src/shared.ts'], addedTo: [], isClosed: false },
      });
      expect(loadLoopAdditions(stateDirectory(nested), 'sid-commit')).toEqual({
        kind: 'record',
        record: { created: ['src/other.ts'], addedTo: [], isClosed: false },
      });
    });
  });

  it('still refuses an allowed insertion that adds a suppression, recording nothing', async () => {
    const output = await grantVerdict('Edit', {
      file_path: inRoot('src/util.ts'),
      old_string: 'export const v = 2;\n',
      new_string: 'export const v = 2;\n// eslint-disable-next-line\n',
    });
    expect(output.rows).toEqual([`suppression:${inRoot('src/util.ts')}`]);
    expect(additions()).toEqual({ kind: 'absent' });
  });
});

function isLockDenial(output: string): boolean {
  return output.includes('deny') && output.includes('capability-lock');
}

/**
A config that leaves eslint alone to decide, in checkout `checkout`.
*/
function eslintOnly(checkout: string): void {
  writeFileSync(
    path.join(checkout, 'guardrails.config.json'),
    JSON.stringify({
      baseBranch: 'main',
      enforcement: 'block',
      analyzers: {
        dupes: 'off',
        tsc: 'off',
        stryker: 'off',
        knip: 'off',
        'dependency-cruiser': 'off',
      },
    }),
  );
}

/**
The fixer-check line a pointer passes on.
*/
function passedLine(pointer: string): string | undefined {
  return /pass it on with the path: `([^`]+)`/u.exec(pointer)?.[1];
}

/**
An exec whose delegate answers `reply`; every call is recorded.
*/
function delegateExec(
  reply: ExecResult,
  spawned: { command: string; args: string[]; options?: unknown }[],
): Exec {
  return (command, args, options) => {
    spawned.push({ command, args, options });
    return Promise.resolve(command === process.execPath ? reply : ok(''));
  };
}

/**
What scope-check prints for a guardrail-fixer's `Bash` call of `command`, its cwd `root`.
*/
async function fixerRuns(command: string): Promise<string> {
  await runCommand(
    'scope-check',
    [],
    dependencies({
      readStdin: () =>
        Promise.resolve(
          JSON.stringify({
            session_id: 'sid',
            cwd: root,
            tool_name: 'Bash',
            tool_input: { command },
            agent_id: 'fixer',
            agent_type: 'guardrail-fixer',
          }),
        ),
    }),
  );
  return out.join('');
}

/**
Open loop `id` of session `sid` in `checkout`.
*/
function openSessionLoop(checkout: string, id = 'sid'): void {
  const state = stateDirectory(checkout);
  writeViolations(state, id, [violation('src/a.ts')]);
  writeFileSync(path.join(state, `${id}.pre-fix.json`), '[]');
}

/**
A lease of loop `sid` in `checkout`, its fixer seen working just now.
*/
function seenLease(checkout: string): void {
  saveLeases(stateDirectory(checkout), [
    {
      owner: 'stop:sid',
      manifestPath: path.join(stateDirectory(checkout), 'sid.last.json'),
      fixerAgent: 'guardrail-fixer',
      files: ['src/a.ts'],
      grantedAt: Date.now(),
      deferrals: 0,
      lastSeenAt: Date.now(),
    },
  ]);
}

const SCOPE_CHECK_HOOK = ['scope-check'];
const COMMIT_GATE_HOOK = ['gate', '--mode=pretooluse'];

/**
The two hooks that see a Claude `Bash` call, as `it.each` rows.
*/
const BASH_HOOKS = [
  ['scope-check', SCOPE_CHECK_HOOK],
  ['the commit gate’s hook', COMMIT_GATE_HOOK],
] as const;

/**
What hook `hook` prints for a `toolName` call by `identity` of session `sid`, its cwd `root`.
*/
async function hookFromRoot(
  hook: readonly string[],
  identity: Readonly<Record<string, string>>,
  toolName: string,
  toolInput: Record<string, unknown>,
): Promise<string> {
  out.length = 0;
  const [name, ...rest] = hook;
  const stdin = JSON.stringify({
    session_id: 'sid',
    cwd: root,
    tool_name: toolName,
    tool_input: toolInput,
    ...identity,
  });
  await runCommand(
    name,
    rest,
    dependencies({ readStdin: () => Promise.resolve(stdin) }),
  );
  return out.join('');
}

/**
Is the session root's refusal log exactly one capability row?
*/
function isOneCapabilityRow(): boolean {
  const kinds = readRefusals(stateDirectory(root)).map((row) => row.kind);
  return kinds.length === 1 && kinds[0] === 'capability';
}

describe('a fixer runs the absolute check line of a sibling worktree (#334, #364)', () => {
  /**
  A pointer hands over a sibling worktree's manifest by its absolute path,
  and the fixer runs the line from the session's checkout. git's nested
  list never names a sibling, and only a main thread's edits are recorded,
  so the line nominates the worktree it names (#364): a linked worktree of
  this repository, whose open loop of this session must still match.
  */
  let sibling: string;

  beforeEach(() => {
    mkdirSync(path.join(root, '.git'));
    sibling = adoptedWorktree(`${root}-sibling`);
    openSessionLoop(sibling);
  });

  afterEach(() => {
    rmSync(sibling, { recursive: true, force: true });
  });

  function siblingLine(checkout = sibling, id = 'sid'): string {
    return String(
      fixerCheckLine(path.join(stateDirectory(checkout), `${id}.last.json`)),
    );
  }

  it('allows the line when the sibling is recorded', async () => {
    recordEdit(sibling);

    expect(await fixerRuns(siblingLine())).toBe('');
  });

  it.each(BASH_HOOKS)(
    'lets %s allow the line when the sibling is not recorded (#364)',
    async (_label, hook) => {
      expect(
        await hookFromRoot(hook, FIXER_IDENTITY, 'Bash', {
          command: siblingLine(),
        }),
      ).toBe('');
      expect(readRefusals(stateDirectory(root))).toEqual([]);
    },
  );

  it('marks the sibling’s lease reported when the line runs (#364)', async () => {
    seenLease(sibling);

    expect(await fixerRuns(siblingLine())).toBe('');

    const [lease] = loadLeases(stateDirectory(sibling));
    expect(lease?.isReported).toBe(true);
    expect(lease !== undefined && isWaitHonoured(lease, Date.now())).toBe(
      false,
    );
  });

  it('allows the line as printed when it reaches the sibling through a symlink (#364)', async () => {
    const link = `${root}-sibling-link`;
    symlinkSync(sibling, link);
    try {
      expect(await fixerRuns(siblingLine(link))).toBe('');
    } finally {
      rmSync(link, { force: true });
    }
  });

  it('marks only the sibling the line names, when two share the session (#364)', async () => {
    const other = adoptedWorktree(`${root}-sibling-2`);
    try {
      openSessionLoop(other);
      seenLease(sibling);
      seenLease(other);

      expect(await fixerRuns(siblingLine())).toBe('');

      expect(loadLeases(stateDirectory(sibling))[0]?.isReported).toBe(true);
      expect(loadLeases(stateDirectory(other))[0]?.isReported).toBeUndefined();
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('denies the line for another session’s manifest in the sibling', async () => {
    openSessionLoop(sibling, 'other');

    expect(isLockDenial(await fixerRuns(siblingLine(sibling, 'other')))).toBe(
      true,
    );
    expect(isOneCapabilityRow()).toBe(true);
  });

  it('denies the line once the sibling’s loop has closed', async () => {
    rmSync(path.join(stateDirectory(sibling), 'sid.pre-fix.json'));

    expect(isLockDenial(await fixerRuns(siblingLine()))).toBe(true);
    expect(isOneCapabilityRow()).toBe(true);
  });

  it('denies the line for a checkout of another repository', async () => {
    const other = `${root}-other`;
    mkdirSync(path.join(other, '.git'), { recursive: true });
    try {
      openSessionLoop(other);

      expect(isLockDenial(await fixerRuns(siblingLine(other)))).toBe(true);
      expect(isOneCapabilityRow()).toBe(true);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('denies the relative line, which names no manifest from the root', async () => {
    expect(
      isLockDenial(
        await fixerRuns(
          'npx --no-install guardrails-core fixer-check .guardrails/state/sid.last.json',
        ),
      ),
    ).toBe(true);
  });

  it('denies the line that names no manifest at all', async () => {
    expect(
      isLockDenial(
        await fixerRuns('npx --no-install guardrails-core fixer-check'),
      ),
    ).toBe(true);
    expect(isOneCapabilityRow()).toBe(true);
  });

  it('denies the line with anything appended', async () => {
    expect(isLockDenial(await fixerRuns(`${siblingLine()} && echo hi`))).toBe(
      true,
    );
  });
});

describe('a lane’s fixer checks and reports from a sibling worktree (#364)', () => {
  /**
  The issue, end to end. A lane is a subagent, so its calls and its fixer's
  carry the session's cwd, the main checkout, while it commits into a
  sibling worktree. The commit pointer names the sibling's manifest
  absolutely (#349); the fixer's line must be allowed from the main
  checkout, and mark the lease reported, or the lane's next commit is
  refused with "still working" for the idle window.
  */
  let sibling: string;

  const LANE = { agent_id: 'lane', agent_type: 'general-purpose' };

  beforeEach(() => {
    mkdirSync(path.join(root, '.git'));
    sibling = adoptedWorktree(`${root}-sibling`);
    eslintOnly(sibling);
  });

  afterEach(() => {
    rmSync(sibling, { recursive: true, force: true });
  });

  /**
  A verify over the sibling that finds `ruleId` on two lines of src/foo.ts.
  */
  function siblingExec(ruleId: string): Exec {
    const eslintJson = JSON.stringify([
      {
        filePath: path.join(sibling, 'src/foo.ts'),
        messages: [1, 9].map((line) => ({
          ruleId,
          severity: 2,
          message: 'x',
          line,
        })),
      },
    ]);
    return (command, args) => {
      const line = [command, ...args].join(' ');
      if (line.includes('--name-only'))
        return Promise.resolve(ok('src/foo.ts'));
      if (line.includes('eslint')) return Promise.resolve(ok(eslintJson));
      return Promise.resolve(ok(''));
    };
  }

  /**
  The reason the lane's commit into the sibling is denied with. The main
  checkout's hook hands a write in another checkout to that checkout's
  install (#123), so this is the run it delegates to: the sibling's
  install, the payload cwd rewritten to the sibling, and the marker set.
  */
  async function laneCommitReason(ruleId: string): Promise<string> {
    out.length = 0;
    await runCommand(
      'gate',
      ['--mode=pretooluse'],
      dependencies({
        cwd: sibling,
        env: { GUARDRAILS_PRETOOLUSE_TARGET: sibling },
        selfPath: path.join(
          sibling,
          'node_modules',
          'guardrails-core',
          'dist',
          'cli.mjs',
        ),
        exec: siblingExec(ruleId),
        readStdin: () =>
          Promise.resolve(
            JSON.stringify({
              session_id: 'sid',
              cwd: sibling,
              tool_name: 'Bash',
              tool_input: { command: 'git commit -m x' },
              ...LANE,
            }),
          ),
      }),
    );
    const parsed = JSON.parse(out.join('')) as {
      hookSpecificOutput: { permissionDecisionReason: string };
    };
    return parsed.hookSpecificOutput.permissionDecisionReason;
  }

  it.each([
    ['guardrail-fixer', 'no-console', FIXER_IDENTITY],
    ['guardrail-refactorer', 'fallow/code-duplication', REFACTORER],
  ] as const)(
    'lets the %s run its line from the main checkout, report, and free the next commit',
    async (fixerAgent, ruleId, identity) => {
      const reason = await laneCommitReason(ruleId);
      const manifest = path.join(
        stateDirectory(sibling),
        'sid-commit.last.json',
      );
      expect(reason).toContain(
        `Written to ${manifest}. Do NOT read it. Spawn the ${fixerAgent}`,
      );
      const line = passedLine(reason) ?? '';
      expect(line).toBe(fixerCheckLine(manifest));

      // The fixer edits in the sibling (its heartbeat), then runs its line.
      expect(
        await hookFromRoot(SCOPE_CHECK_HOOK, identity, 'Edit', {
          file_path: path.join(sibling, 'src/foo.ts'),
          old_string: 'a',
          new_string: 'b',
        }),
      ).toBe('');
      for (const hook of [SCOPE_CHECK_HOOK, COMMIT_GATE_HOOK]) {
        expect(
          await hookFromRoot(hook, identity, 'Bash', { command: line }),
        ).toBe('');
      }
      expect(loadLeases(stateDirectory(sibling))[0]?.isReported).toBe(true);

      expect(await laneCommitReason(ruleId)).not.toContain(
        'is still working on it',
      );
    },
  );
});

describe('a refactorer runs its check line from the parent checkout (#287, decision 11)', () => {
  let nested: string;
  let calls: string[];

  beforeEach(() => {
    calls = [];
    mkdirSync(path.join(root, '.git'));
    nested = path.join(root, '.claude', 'worktrees', 'lane');
    mkdirSync(nested, { recursive: true });
    writeFileSync(path.join(nested, '.git'), 'gitdir: elsewhere\n');
  });

  /**
  Manifest `id` of the nested worktree, named by its absolute path.
  */
  function nestedManifest(id: string): string {
    return path.join(stateDirectory(nested), `${id}.last.json`);
  }

  function nestedLine(id: string): string {
    return `npx --no-install guardrails-core fixer-check ${nestedManifest(id)}`;
  }

  /**
  Open session loop `id` in checkout `checkout` (the nested worktree's default).
  */
  function openLoop(id: string, checkout = nested): void {
    openSessionLoop(checkout, id);
  }

  /**
  git as the parent checkout answers it: `listing` for its worktree list.
  */
  function worktreeExec(
    listing = `worktree ${root}\nHEAD a\n\nworktree ${nested}\nHEAD b\n`,
  ): Exec {
    return (command, args) => {
      calls.push([command, ...args].join(' '));
      return Promise.resolve(
        ok(
          command === 'git' && args.join(' ') === 'worktree list --porcelain'
            ? listing
            : '',
        ),
      );
    };
  }

  const SCOPE_CHECK = ['scope-check'];
  const COMMIT_HOOK = ['gate', '--mode=pretooluse'];

  /**
  What hook `hook` prints for the refactorer's `Bash` call, its cwd the parent.
  */
  async function hookSaid(
    command: string,
    hook: readonly string[],
    {
      exec = worktreeExec(),
      toolName = 'Bash',
      identity = REFACTORER,
    }: {
      exec?: Exec;
      toolName?: string;
      identity?: Readonly<Record<string, string>>;
    } = {},
  ): Promise<string> {
    out.length = 0;
    const [name, ...rest] = hook;
    const stdin = JSON.stringify({
      session_id: 'sid',
      cwd: root,
      tool_name: toolName,
      tool_input: { command },
      ...identity,
    });
    await runCommand(
      name,
      rest,
      dependencies({ exec, readStdin: () => Promise.resolve(stdin) }),
    );
    return out.join('');
  }

  const HOOKS = [
    ['scope-check', SCOPE_CHECK],
    ['the commit gate’s hook', COMMIT_HOOK],
  ] as const;

  it.each(HOOKS)(
    'lets %s allow the absolute line for a nested worktree’s manifest',
    async (_label, hook) => {
      openLoop('sid-commit');
      expect(await hookSaid(nestedLine('sid-commit'), hook)).toBe('');
      expect(calls).toContain('git worktree list --porcelain');
    },
  );

  it.each(HOOKS)(
    'lets %s deny the relative line, which names no manifest from here',
    async (_label, hook) => {
      openLoop('sid-commit');
      expect(
        isLockDenial(
          await hookSaid(
            'npx --no-install guardrails-core fixer-check .guardrails/state/sid-commit.last.json',
            hook,
          ),
        ),
      ).toBe(true);
    },
  );

  it.each(HOOKS)(
    'lets %s deny the absolute line for another session’s manifest',
    async (_label, hook) => {
      openLoop('other-commit');
      expect(
        isLockDenial(await hookSaid(nestedLine('other-commit'), hook)),
      ).toBe(true);
    },
  );

  it('denies the line of a worktree git does not list', async () => {
    openLoop('sid-commit');
    const output = await hookSaid(nestedLine('sid-commit'), SCOPE_CHECK, {
      exec: worktreeExec(`worktree ${root}\nHEAD a\n`),
    });
    expect(isLockDenial(output)).toBe(true);
  });

  it('denies the line of a worktree outside the checkout, though git lists it', async () => {
    const elsewhere = mkdtempSync(path.join(tmpdir(), 'guardrails-sibling-'));
    try {
      mkdirSync(path.join(elsewhere, '.git'));
      openLoop('sid-commit', elsewhere);
      const line =
        'npx --no-install guardrails-core fixer-check ' +
        path.join(stateDirectory(elsewhere), 'sid-commit.last.json');
      const output = await hookSaid(line, SCOPE_CHECK, {
        exec: worktreeExec(`worktree ${root}\n\nworktree ${elsewhere}\n`),
      });
      expect(isLockDenial(output)).toBe(true);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it('marks the nested worktree’s lease reported when the line runs (decision 22)', async () => {
    openLoop('sid-commit');
    const state = stateDirectory(nested);
    saveLeases(state, [
      {
        owner: 'commit:sid-commit',
        manifestPath: '.guardrails/state/sid-commit.last.json',
        fixerAgent: 'guardrail-refactorer',
        files: ['src/a.ts'],
        grantedAt: Date.now(),
        deferrals: 0,
        lastSeenAt: Date.now(),
      },
    ]);
    expect(await hookSaid(nestedLine('sid-commit'), SCOPE_CHECK)).toBe('');
    expect(loadLeases(state)[0]?.isReported).toBe(true);
  });

  it('marks only the lane the line names, when two nested lanes share the session', async () => {
    const other = path.join(root, '.claude', 'worktrees', 'lane-2');
    mkdirSync(other, { recursive: true });
    writeFileSync(path.join(other, '.git'), 'gitdir: elsewhere\n');
    openLoop('sid-commit');
    openLoop('sid-commit', other);
    const lease = {
      owner: 'commit:sid-commit',
      manifestPath: '.guardrails/state/sid-commit.last.json',
      fixerAgent: 'guardrail-refactorer',
      files: ['src/a.ts'],
      grantedAt: Date.now(),
      deferrals: 0,
      lastSeenAt: Date.now(),
    };
    saveLeases(stateDirectory(nested), [lease]);
    saveLeases(stateDirectory(other), [lease]);
    const listing = `worktree ${root}\n\nworktree ${nested}\n\nworktree ${other}\n`;
    expect(
      await hookSaid(nestedLine('sid-commit'), SCOPE_CHECK, {
        exec: worktreeExec(listing),
      }),
    ).toBe('');
    expect(loadLeases(stateDirectory(nested))[0]?.isReported).toBe(true);
    expect(loadLeases(stateDirectory(other))).toEqual([lease]);
  });

  it('asks git nothing for a line the cwd’s own loop already allows', async () => {
    openLoop('sid', root);
    expect(await hookSaid(L, SCOPE_CHECK)).toBe('');
    expect(
      await hookSaid(
        `npx --no-install guardrails-core fixer-check ${path.join(root, STOP_PATH)}`,
        SCOPE_CHECK,
      ),
    ).toBe('');
    expect(calls).not.toContain('git worktree list --porcelain');
  });

  it('asks git nothing for a shell call that is not a fixer-check line', async () => {
    openLoop('sid-commit');
    expect(isLockDenial(await hookSaid('ls', SCOPE_CHECK))).toBe(true);
    expect(
      isLockDenial(
        await hookSaid(`${nestedLine('sid-commit')} && ls`, SCOPE_CHECK),
      ),
    ).toBe(true);
    expect(
      isLockDenial(
        await hookSaid(nestedLine('sid-commit'), SCOPE_CHECK, {
          toolName: 'mcp__x__run',
        }),
      ),
    ).toBe(true);
    expect(calls).not.toContain('git worktree list --porcelain');
  });

  /**
  A verify over the nested worktree that finds `ruleId` on two lines of
  src/foo.ts: one clone pair by default.
  */
  function cloneExec(ruleId = 'fallow/code-duplication'): Exec {
    const eslintJson = JSON.stringify([
      {
        filePath: path.join(nested, 'src/foo.ts'),
        messages: [1, 9].map((line) => ({
          ruleId,
          severity: 2,
          message: 'x',
          line,
        })),
      },
    ]);
    return (command, args) => {
      const line = [command, ...args].join(' ');
      if (line.includes('--name-only'))
        return Promise.resolve(ok('src/foo.ts'));
      if (line.includes('eslint')) return Promise.resolve(ok(eslintJson));
      return Promise.resolve(ok(''));
    };
  }

  it('prints a Stop block’s absolute line in the nested worktree, and both hooks allow it from the parent', async () => {
    eslintOnly(nested);
    await runCommand(
      'gate',
      ['--mode=stop'],
      dependencies({
        exec: cloneExec(),
        readStdin: () =>
          Promise.resolve(JSON.stringify({ cwd: nested, session_id: 'sid' })),
      }),
    );
    const { reason } = JSON.parse(out.join('')) as { reason: string };
    expect(reason).toContain('Spawn the guardrail-refactorer subagent');
    const line = passedLine(reason) ?? '';
    expect(line).toBe(nestedLine('sid'));

    expect(await hookSaid(line, SCOPE_CHECK)).toBe('');
    expect(await hookSaid(line, COMMIT_HOOK)).toBe('');
  });

  it('prints a commit block’s absolute line in the nested worktree, and both hooks allow it from the parent', async () => {
    eslintOnly(nested);
    await runCommand(
      'gate',
      ['--mode=pretooluse'],
      dependencies({
        cwd: nested,
        selfPath: path.join(
          nested,
          'node_modules',
          'guardrails-core',
          'dist',
          'cli.mjs',
        ),
        exec: cloneExec(),
        readStdin: () =>
          Promise.resolve(
            JSON.stringify({
              session_id: 'sid',
              cwd: nested,
              tool_name: 'Bash',
              tool_input: { command: 'git commit -m x' },
            }),
          ),
      }),
    );
    const printed = JSON.parse(out.join('')) as {
      hookSpecificOutput: { permissionDecisionReason: string };
    };
    const reason = printed.hookSpecificOutput.permissionDecisionReason;
    expect(reason).toContain('Spawn the guardrail-refactorer subagent');
    const line = passedLine(reason) ?? '';
    expect(line).toBe(nestedLine('sid-commit'));

    expect(await hookSaid(line, SCOPE_CHECK)).toBe('');
    expect(await hookSaid(line, COMMIT_HOOK)).toBe('');
  });

  /**
  The reason a commit in the nested worktree is denied with, the gate run with
  `env` and the payload's cwd `cwd`, as a delegated or in-process run sees it.
  */
  async function nestedCommitReason({
    env,
    cwd,
    ruleId = 'no-console',
    command = 'git commit -m x',
  }: {
    env: NodeJS.ProcessEnv;
    cwd: string;
    ruleId?: string;
    command?: string;
  }): Promise<string> {
    eslintOnly(nested);
    await runCommand(
      'gate',
      ['--mode=pretooluse'],
      dependencies({
        cwd,
        env,
        selfPath: path.join(
          nested,
          'node_modules',
          'guardrails-core',
          'dist',
          'cli.mjs',
        ),
        exec: cloneExec(ruleId),
        readStdin: () =>
          Promise.resolve(
            JSON.stringify({
              session_id: 'sid',
              cwd,
              tool_name: 'Bash',
              tool_input: { command },
            }),
          ),
      }),
    );
    const printed = JSON.parse(out.join('')) as {
      hookSpecificOutput: { permissionDecisionReason: string };
    };
    return printed.hookSpecificOutput.permissionDecisionReason;
  }

  /**
  The run the parent checkout's hook delegates to the nested worktree's install.
  */
  function delegatedReason(ruleId?: string): Promise<string> {
    return nestedCommitReason({
      env: { GUARDRAILS_PRETOOLUSE_TARGET: nested },
      cwd: nested,
      ...(ruleId !== undefined && { ruleId }),
    });
  }

  /**
  The fixer that is not the refactorer, as its Claude call names it.
  */
  const FIXER = { agent_id: 'fixer', agent_type: 'guardrail-fixer' };

  it('names a delegated commit’s manifest absolutely, and passes the absolute line on (#349)', async () => {
    const reason = await delegatedReason();

    expect(reason).toContain(
      `Written to ${nestedManifest('sid-commit')}. Do NOT read it. Spawn ` +
        'the guardrail-fixer subagent and give it that path to fix',
    );
    expect(passedLine(reason)).toBe(nestedLine('sid-commit'));
  });

  it('names a delegated refactorer block’s manifest absolutely too (#349)', async () => {
    const reason = await delegatedReason('fallow/code-duplication');

    expect(reason).toContain(
      `Written to ${nestedManifest('sid-commit')}. Do NOT read it. Spawn ` +
        'the guardrail-refactorer subagent',
    );
    expect(passedLine(reason)).toBe(nestedLine('sid-commit'));
  });

  it('names the manifest absolutely when the session’s root is the parent, in-process (#349)', async () => {
    const reason = await nestedCommitReason({
      env: { CLAUDE_PROJECT_DIR: root },
      cwd: nested,
    });

    expect(reason).toContain(`Written to ${nestedManifest('sid-commit')}.`);
    expect(passedLine(reason)).toBe(nestedLine('sid-commit'));
  });

  it('keeps the relative path when the session’s root is the target, reached by another name (#349)', async () => {
    const link = `${root}-link`;
    symlinkSync(nested, link);
    try {
      const reason = await nestedCommitReason({
        env: { CLAUDE_PROJECT_DIR: link },
        cwd: nested,
      });

      expect(reason).toContain(`Written to ${COMMIT_PATH}.`);
      expect(passedLine(reason)).toBe(LC);
    } finally {
      rmSync(link, { force: true });
    }
  });

  it('names the manifest absolutely when the session’s cwd is in no checkout (#349)', async () => {
    const gone = `${root}-gone`;

    const reason = await nestedCommitReason({
      env: {},
      cwd: gone,
      command: `git -C ${nested} commit -m x`,
    });

    expect(existsSync(gone)).toBe(false);
    expect(reason).toContain(`Written to ${nestedManifest('sid-commit')}.`);
  });

  it('never names the parent’s stale manifest of the same id (#349)', async () => {
    openLoop('sid-commit', root);

    const reason = await delegatedReason();

    expect(
      reason.replaceAll(nestedManifest('sid-commit'), '<nested manifest>'),
    ).not.toContain('sid-commit.last.json');
  });

  it.each(HOOKS)(
    'lets %s allow the line-level fixer’s absolute line from the parent (#349)',
    async (_label, hook) => {
      const line = passedLine(await delegatedReason()) ?? '';

      expect(await hookSaid(line, hook, { identity: FIXER })).toBe('');
    },
  );

  it('keeps the relative line for a fixer that is not the refactorer', async () => {
    await runCommand(
      'gate',
      ['--mode=stop'],
      dependencies({
        exec: failingVerifyExec(),
        readStdin: () =>
          Promise.resolve(JSON.stringify({ cwd: root, session_id: 'sid' })),
      }),
    );
    const { reason } = JSON.parse(out.join('')) as { reason: string };
    expect(passedLine(reason)).toBe(L);
  });

  it.each([0, 1])(
    'runs fixer-check for a nested manifest through that worktree’s own install, passing exit %i through',
    async (code) => {
      installStub(nested);
      openLoop('sid-commit');
      const spawned: { command: string; args: string[]; options?: unknown }[] =
        [];
      const exit = await runCommand(
        'fixer-check',
        [nestedManifest('sid-commit')],
        dependencies({
          exec: delegateExec(
            { stdout: 'report\n', stderr: 'note\n', code },
            spawned,
          ),
        }),
      );
      expect(exit).toBe(code);
      expect(spawned).toEqual([
        {
          command: process.execPath,
          args: [
            '-e',
            "import('guardrails-core/cli')",
            'guardrails',
            'fixer-check',
            nestedManifest('sid-commit'),
          ],
          options: { cwd: nested },
        },
      ]);
      expect(out.join('')).toBe('report\n');
      expect(errors.join('')).toBe('note\n');
    },
  );

  it('exits 2 when the delegate is killed', async () => {
    installStub(nested);
    openLoop('sid-commit');
    const exit = await runCommand(
      'fixer-check',
      [nestedManifest('sid-commit')],
      dependencies({
        exec: delegateExec(
          { stdout: '', stderr: '', code: 0, signal: 'SIGTERM' },
          [],
        ),
      }),
    );
    expect(exit).toBe(2);
    expect(errors.join('')).toBe(
      `guardrails: the fixer-check in ${nested} was killed on SIGTERM.\n`,
    );
  });

  it('exits 2 with the npm ci remedy when the nested worktree has no install', async () => {
    openLoop('sid-commit');
    const spawned: { command: string; args: string[]; options?: unknown }[] =
      [];
    const exit = await runCommand(
      'fixer-check',
      [nestedManifest('sid-commit')],
      dependencies({ exec: delegateExec(ok(''), spawned) }),
    );
    expect(exit).toBe(2);
    expect(errors.join('')).toBe(
      `guardrails: ${nested} has no guardrails-core installed inside it, so ` +
        `its fixer-check cannot run. Run \`npm ci\` in ${nested}, then run ` +
        'the line again.\n',
    );
    expect(spawned).toEqual([]);
  });

  it('refuses a nested path that is no manifest, and spawns nothing', async () => {
    installStub(nested);
    openLoop('sid-commit');
    writeFileSync(path.join(stateDirectory(nested), 'sid.json'), '{}');
    const spawned: { command: string; args: string[]; options?: unknown }[] =
      [];
    const exit = await runCommand(
      'fixer-check',
      [path.join(stateDirectory(nested), 'sid.json')],
      dependencies({ exec: delegateExec(ok(''), spawned) }),
    );
    expect(exit).toBe(2);
    expect(errors.join('')).toContain('not a manifest');
    expect(spawned).toEqual([]);
  });
});

// VS Code sends a fixer's create or edit as patch text in a string input
// (#353). The scope-lock must judge the patch's paths, not see none.
function patchAdding(file: string): string {
  return `*** Begin Patch\n*** Add File: ${file}\n+x\n*** End Patch\n`;
}

/**
Run scope-check on `payload` from `root`, and return what it printed.
*/
async function scopeCheck(
  payload: Record<string, unknown>,
  arguments_: string[] = [],
): Promise<string> {
  const stdin = JSON.stringify({ cwd: root, ...payload });
  await runCommand(
    'scope-check',
    arguments_,
    dependencies({ readStdin: () => Promise.resolve(stdin) }),
  );
  return out.join('');
}

describe('scope-check: a string patch input (#353)', () => {
  const FIXER = { agent_id: 'fixer', agent_type: 'guardrail-fixer' };

  it('denies a fixer Edit whose patch adds a file outside the manifest', async () => {
    writeActiveViolations('default', [violation('src/allowed.ts')]);
    const text = await scopeCheck({
      ...FIXER,
      tool_name: 'Edit',
      tool_input: patchAdding(path.join(root, 'src/forbidden.ts')),
    });
    expect(text).toContain('deny');
    expect(text).toContain('Fixer scope-lock');
    expect(text).toContain('src/forbidden.ts');
  });

  it('allows a fixer Edit whose patch changes a manifest file', async () => {
    writeActiveViolations('default', [violation('src/allowed.ts')]);
    const text = await scopeCheck({
      ...FIXER,
      tool_name: 'Edit',
      tool_input: patchAdding(path.join(root, 'src/allowed.ts')),
    });
    expect(text).toBe('');
  });

  it('denies a Copilot apply_patch string outside the manifest', async () => {
    writeActiveViolations('default', [violation('src/allowed.ts')]);
    const text = await scopeCheck(
      {
        toolName: 'apply_patch',
        toolArgs: patchAdding(path.join(root, 'src/forbidden.ts')),
      },
      ['--dialect=copilot'],
    );
    expect(text).toContain('deny');
    expect(text).toContain('Fixer scope-lock');
  });
});

// Fail closed (#353): a confined fixer's edit whose target the hook cannot
// read is denied, rather than allowed for naming no path that violates scope.
describe('scope-check: a fixer edit that names no readable path (#353)', () => {
  const FIXER = { agent_id: 'fixer', agent_type: 'guardrail-fixer' };

  it('denies a fixer Edit whose string input is not a patch', async () => {
    writeActiveViolations('default', [violation('src/allowed.ts')]);
    const text = await scopeCheck({
      ...FIXER,
      tool_name: 'Edit',
      tool_input: 'src/allowed.ts: replace a with b',
    });
    expect(text).toContain('deny');
    expect(text).toContain('could not tell which file');
    expect(readRefusals(stateDirectory(root))).toMatchObject([
      { kind: 'scope' },
    ]);
  });

  it('denies every edit-class tool that names no path', async () => {
    for (const tool of [
      'Edit',
      'Write',
      'MultiEdit',
      'apply_patch',
      'edit',
      'create',
      'str_replace_editor',
    ]) {
      out.length = 0;
      writeActiveViolations('default', [violation('src/allowed.ts')]);
      const text = await scopeCheck({
        ...FIXER,
        tool_name: tool,
        tool_input: {},
      });
      expect(text, tool).toContain('could not tell which file');
    }
  });

  it('denies a Copilot apply_patch whose string is not a patch', async () => {
    writeActiveViolations('default', [violation('src/allowed.ts')]);
    const text = await scopeCheck(
      { toolName: 'apply_patch', toolArgs: 'not a patch' },
      ['--dialect=copilot'],
    );
    expect(text).toContain('could not tell which file');
  });

  it('allows the same Edit from the main thread', async () => {
    writeActiveViolations('default', [violation('src/allowed.ts')]);
    const text = await scopeCheck({
      tool_name: 'Edit',
      tool_input: 'src/allowed.ts: replace a with b',
    });
    expect(text).toBe('');
  });

  it('leaves a fixer tool that is no edit alone when it names no path', async () => {
    // Names that only contain or begin with an edit tool's name are not one.
    for (const tool of ['TodoWrite', 'create_task']) {
      out.length = 0;
      writeActiveViolations('default', [violation('src/allowed.ts')]);
      const text = await scopeCheck({
        ...FIXER,
        tool_name: tool,
        tool_input: {},
      });
      expect(text, tool).toBe('');
    }
  });
});

describe('Antigravity native bridge', () => {
  it.each([
    ['child', 'src/other.ts', true],
    ['child', 'src/allowed.ts', false],
    [undefined, 'src/other.ts', false],
  ] as const)('confines only child %s on %s', async (agentId, file, denied) => {
    writeActiveViolations('sid', [violation('src/allowed.ts')]);
    const stdin = JSON.stringify({
      cwd: root,
      session_id: 'sid',
      agent_id: agentId,
      tool_name: 'Edit',
      tool_input: { file_path: file },
    });
    await runCommand(
      'scope-check',
      ['--dialect=antigravity'],
      dependencies({ readStdin: () => Promise.resolve(stdin) }),
    );
    if (denied)
      expect(JSON.parse(out.join(''))).toMatchObject({
        decision: 'deny',
        reason: expect.stringContaining(file),
      });
    else expect(out.join('')).toBe('');
  });
  it.each([true, false])(
    'recognizes async shell launch %s',
    async (background) => {
      const stdin = JSON.stringify({
        cwd: root,
        session_id: 'sid',
        tool_name: 'Bash',
        tool_input: { command: 'sleep 9999', run_in_background: background },
      });
      await runCommand(
        'gate',
        ['--mode=pretooluse', '--dialect=antigravity'],
        dependencies({ readStdin: () => Promise.resolve(stdin) }),
      );
      if (background) expect(out.join('')).toBe('');
      else
        expect(JSON.parse(out.join(''))).toMatchObject({
          decision: 'deny',
          reason: expect.stringContaining('WaitMsBeforeAsync'),
        });
    },
  );
});

it('an idle Antigravity retry advances to the thorough fixer and releases after escalation', async () => {
  const flags = ['--dialect=antigravity'];
  const retry = () => stopWith({ stop_hook_active: true }, [], flags);
  expect(await stopWith({}, [], flags)).toContain(
    'Spawn the guardrail-fixer subagent',
  );
  expect(await retry()).toContain('Spawn the guardrail-fixer subagent');
  expect(await retry()).toContain(
    'Spawn the guardrail-fixer-thorough subagent',
  );
  const escalation = await retry();
  expect(escalation).toContain('resolve them directly');
  expect(escalation).not.toContain('may still be running');
  expect(await retry()).toBe('');
});

describe('a command line that is not run', () => {
  it.each([
    ['gate', ['--mode=push', '--help']],
    ['verify', ['-h']],
    ['--help', []],
  ])('prints the usage for %s %j', async (command, rest) => {
    const { exec, spawned } = recordingExec();
    expect(await runCommand(command, rest, dependencies({ exec }))).toBe(0);
    expect(out.join('')).toContain('usage: guardrails-core <command>');
    expect(errors).toEqual([]);
    expect(spawned).toEqual([]);
  });

  it.each([
    ['gate', ['--mode=psuh'], 'gate needs --mode='],
    ['ship', ['--dry-run'], 'ship has no flag --dry-run'],
  ])('refuses %s %j', async (command, rest, reason) => {
    const { exec, spawned } = recordingExec();
    expect(await runCommand(command, rest, dependencies({ exec }))).toBe(1);
    expect(errors.join('')).toContain(`guardrails: ${reason}`);
    expect(errors.join('')).toMatch(/\n$/);
    expect(out).toEqual([]);
    expect(spawned).toEqual([]);
  });
});
