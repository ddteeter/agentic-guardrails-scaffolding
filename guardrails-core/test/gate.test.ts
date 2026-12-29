import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';

import {
  loadCloneRecord,
  type RecordedGroup,
  saveCloneRecord,
} from '../src/clone-check.js';
import type { Exec, ExecResult } from '../src/exec.js';
import {
  runCommitGate,
  runStopGate,
  stopHookReason,
  type StopGateOptions,
  type StopGateResult,
} from '../src/gate.js';
import type { GateConfig, GateDecision } from '../src/gate-decision.js';
import { packageVersion } from '../src/package-root.js';
import { parseRuns, runLogPath } from '../src/run-log.js';
import { fixerCheckLine } from '../src/fixer-check-line.js';
import { collectManifestScope, collectSessionScope } from '../src/scope.js';
import {
  createSession,
  FIXER_IDLE_MS,
  type FixerLease,
  LEASE_TTL_MS,
} from '../src/state.js';
import type { Violation } from '../src/violation.js';
import {
  leasesFile,
  loadCleanTree,
  loadLeases,
  loadLoopAdditions,
  loadPushPass,
  loadRecurrence,
  loadSession,
  loadStructuralLoop,
  readDecisions,
  readViolations,
  saveLeases,
  saveLoopAdditions,
  saveSession,
  stateDirectory,
} from '../src/state-store.js';
import { withoutGlobalModules } from './without-global-modules.js';

// Some tests here need a repository with no `typescript` to find, which a
// `NODE_PATH` that holds one would defeat.
withoutGlobalModules();

let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'guardrails-gate-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const config: GateConfig = {
  maxAttempts: 3,
  recurThreshold: 3,
  graduationThreshold: 3,
  fastFixer: 'guardrail-fixer',
  thoroughFixer: 'guardrail-fixer-thorough',
};

const ok = (stdout: string): ExecResult => ({ stdout, stderr: '', code: 0 });

/**
Build a fake exec from a matcher over the joined command line.
*/
function makeExec(handler: (line: string) => ExecResult): Exec {
  return (command, args) =>
    Promise.resolve(handler([command, ...args].join(' ')));
}

function options(exec: Exec): StopGateOptions {
  return { repoRoot: root, sessionId: 'sid', baseBranch: 'main', exec, config };
}

function eslintError(): string {
  return JSON.stringify([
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
}

/**
An eslint run that reports one error and, on another file, two warnings.
*/
function eslintErrorAndWarnings(): string {
  return JSON.stringify([
    {
      filePath: path.join(root, 'src/foo.ts'),
      messages: [{ ruleId: 'no-console', severity: 2, message: 'x', line: 2 }],
    },
    {
      filePath: path.join(root, 'src/bar.ts'),
      messages: [
        { ruleId: 'prefer-const', severity: 1, message: 'y', line: 1 },
        { ruleId: 'prefer-const', severity: 1, message: 'y', line: 4 },
      ],
    },
  ]);
}

/**
A Stop gate over two changed files whose eslint run answers `eslintJson`.
*/
function stopOver(eslintJson: () => string): StopGateOptions {
  return options(
    makeExec((line) => {
      if (line.includes('--name-only')) return ok('src/foo.ts\nsrc/bar.ts');
      if (line.includes('eslint')) return ok(eslintJson());
      if (line.includes('--showConfig'))
        return ok(JSON.stringify({ files: ['src/foo.ts', 'src/bar.ts'] }));
      return ok('');
    }),
  );
}

/**
The owner's ruling on the hardening lane's fifth question (2026-11-27): the
Stop rung gets the commit rung's rule. A warning is printed for whoever is
reading; it is not counted in the pointer, not handed to a fixer, and not
tallied as a mistake that keeps recurring.
*/
describe('runStopGate: a pointer counts, and a fixer is handed, what blocks', () => {
  it('counts the error and not the warnings beside it', async () => {
    const { decision } = await runStopGate(stopOver(eslintErrorAndWarnings));

    expect(decision.message).toContain('1 guardrail violation(s) written to ');
    expect(decision.log.violations).toBe(1);
    expect(decision.log.rules).toEqual({ 'no-console': 1 });
  });

  it('writes the error and not the warnings to the manifest', async () => {
    await runStopGate(stopOver(eslintErrorAndWarnings));

    expect(
      readViolations(stateDirectory(root), 'sid').map((violation) => [
        violation.ruleId,
        violation.file,
      ]),
    ).toEqual([['no-console', 'src/foo.ts']]);
  });

  it('claims the file with the error and not the one with only warnings', async () => {
    await runStopGate(stopOver(eslintErrorAndWarnings));

    expect(leases().map((lease) => lease.files)).toEqual([['src/foo.ts']]);
  });

  it('does not tally a warning as a rule that failed this turn', async () => {
    const { decision } = await runStopGate(stopOver(eslintErrorAndWarnings));

    expect(decision.nextSession.ruleCounts).toEqual({ 'no-console': 1 });
  });

  it('routes on what blocks: a loose warning does not pick the thorough fixer', async () => {
    const { decision } = await runStopGate({
      ...stopOver(eslintErrorAndWarnings),
      config: {
        ...config,
        isLoose: (violation) => violation.ruleId === 'prefer-const',
      },
    });

    expect(decision.fixerAgent).toBe('guardrail-fixer');
  });

  it('hands the warnings back to its caller, apart from what blocks', async () => {
    const result = await runStopGate(stopOver(eslintErrorAndWarnings));

    expect(
      result.advisories.map((violation) => [violation.ruleId, violation.line]),
    ).toEqual([
      ['prefer-const', 1],
      ['prefer-const', 4],
    ]);
    expect(result.manifestPath).toBe(
      path.join('.guardrails', 'state', 'sid.last.json'),
    );
    expect(result.waitFor).toBeUndefined();
  });

  it('lets a turn with only warnings end, with nothing in the manifest', async () => {
    const onlyWarnings = (): string =>
      JSON.stringify([
        {
          filePath: path.join(root, 'src/bar.ts'),
          messages: [
            { ruleId: 'prefer-const', severity: 1, message: 'y', line: 1 },
          ],
        },
      ]);
    const { decision } = await runStopGate(stopOver(onlyWarnings));

    expect(decision.outcome).toBe('clean');
    expect(readViolations(stateDirectory(root), 'sid')).toEqual([]);
    expect(decision.log.violations).toBe(0);
  });
});

/**
The absolute path of session `sid`'s Stop manifest in `root`.
*/
function absoluteManifest(): string {
  return path.join(root, '.guardrails', 'state', 'sid.last.json');
}

describe('runStopGate names its manifest by its absolute path on request (#334)', () => {
  /**
  The session root's Stop gate also checks a worktree its main thread
  edited. The pointer is read in the session root, so a path relative to
  the worktree would name the wrong file.
  */
  it('names the absolute manifest, and an absolute fixer-check line', async () => {
    const result = await runStopGate({
      ...stopOver(eslintErrorAndWarnings),
      isPointerAbsolute: true,
    });

    expect(result.manifestPath).toBe(absoluteManifest());
    expect(result.decision.message).toContain(
      `written to ${absoluteManifest()}`,
    );
    expect(result.decision.message).toContain(
      `\`${String(fixerCheckLine(absoluteManifest()))}\``,
    );
  });

  it('names it absolutely while it waits on a fixer, too', async () => {
    const result = await runStopGate({
      ...stopOver(eslintErrorAndWarnings),
      isPointerAbsolute: true,
      fixersInFlight: { listed: ['guardrail-fixer'] },
    });

    expect(result.manifestPath).toBe(absoluteManifest());
  });

  it('names it relative to the checkout without the option', async () => {
    const relative = path.join('.guardrails', 'state', 'sid.last.json');

    const result = await runStopGate(stopOver(eslintErrorAndWarnings));

    expect(result.manifestPath).toBe(relative);
    expect(result.decision.message).toContain(`written to ${relative}`);
    expect(result.decision.message).toContain(
      `\`${String(fixerCheckLine(relative))}\``,
    );
  });
});

describe('runStopGate', () => {
  /**
  #83: the caller, not `decideGate`, writes the decision log — the engine is
  shared with the commit gate and has to stay a pure function over its input.
  This is the write that turns "the gate decided something" into a fact an
  adopter can count later.
  */
  it('appends one decision-log row per firing', async () => {
    const exec = makeExec((line) => {
      if (line.includes('--name-only')) return ok('src/foo.ts');
      if (line.includes('--others')) return ok('');
      if (line.includes('diff') && line.includes('HEAD')) return ok('');
      if (line.includes('eslint')) return ok(eslintError());
      if (line.includes('--showConfig'))
        return ok(JSON.stringify({ files: ['src/foo.ts'] }));
      return ok('');
    });

    await runStopGate(options(exec));
    await runStopGate(options(exec));

    const rows = readDecisions(stateDirectory(root));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      rung: 'stop',
      session: 'sid',
      outcome: 'delegate',
      fixer: 'guardrail-fixer',
      attempt: 1,
      rules: { 'no-console': 1 },
    });
    // A real instant, not a placeholder: the report orders the log by it.
    expect(Date.parse(rows[0]?.at ?? '')).not.toBeNaN();
  });

  it('logs a clean turn too, so the delegation share has a denominator', async () => {
    const exec = makeExec((line) => {
      if (line.includes('--name-only')) return ok('src/foo.ts');
      if (line.includes('--others')) return ok('');
      if (line.includes('--showConfig'))
        return ok(JSON.stringify({ files: ['src/foo.ts'] }));
      return ok('');
    });

    await runStopGate(options(exec));

    expect(
      readDecisions(stateDirectory(root)).map((row) => row.outcome),
    ).toEqual(['clean']);
  });

  it('persists the recurrence tally to disk, not just the session', async () => {
    // Recurrence is the CROSS-session half of the memory: it is what lets a
    // rule that keeps coming back attach a behavioural correction on a later
    // turn. Only the on-disk write carries it there, and the session file --
    // asserted by its neighbours -- does not, so nothing else here notices if
    // that write disappears.
    const exec = makeExec((line) => {
      if (line.includes('--name-only')) return ok('src/foo.ts');
      if (line.includes('--others')) return ok('');
      if (line.includes('diff') && line.includes('HEAD')) return ok('');
      if (line.includes('eslint')) return ok(eslintError());
      if (line.includes('--showConfig'))
        return ok(JSON.stringify({ files: ['src/foo.ts'] }));
      return ok('');
    });

    // recurThreshold is 3: the rule has to fail three separate turns before it
    // is recorded as recurring.
    await runStopGate(options(exec));
    await runStopGate(options(exec));
    await runStopGate(options(exec));

    expect(loadRecurrence(stateDirectory(root))).toHaveProperty('no-console');
  });

  it('delegates on a failing verify: writes manifest + snapshot, persists attempt', async () => {
    const exec = makeExec((line) => {
      if (line.includes('--name-only')) return ok('src/foo.ts');
      if (line.includes('--others')) return ok('');
      if (line.includes('diff') && line.includes('HEAD')) return ok('');
      if (line.includes('eslint')) return ok(eslintError());
      if (line.includes('--showConfig'))
        return ok(JSON.stringify({ files: ['src/foo.ts'] }));
      return ok('');
    });

    const { decision } = await runStopGate(options(exec));

    expect(decision.outcome).toBe('delegate');
    expect(decision.block).toBe(true);
    // Manifest persisted for the fixer to read.
    const directory = stateDirectory(root);
    expect(readViolations(directory, 'sid').map((v) => v.ruleId)).toEqual([
      'no-console',
    ]);
    // Attempt counter persisted.
    expect(loadSession(directory, 'sid').attempts).toBe(1);
  });

  it('tolerates non-string entries in a tampered pre-fix snapshot', async () => {
    // The snapshot baseline is read defensively: a corrupt/tampered
    // `<sid>.pre-fix.json` with non-string elements must be filtered, not crash.
    const directory = stateDirectory(root);
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      path.join(directory, 'sid.pre-fix.json'),
      JSON.stringify([{}, 42, 'src/a.ts|eslint-disable|x']),
    );
    const exec = makeExec(() => ok(''));
    const { decision } = await runStopGate(options(exec));
    expect(decision.outcome).toBe('clean');
  });

  it('audits suppressions in an untracked new file', async () => {
    // The auditor reports only inside an open fix loop; this test is about
    // what the diff CONTAINS, so open one and let it speak.
    writeSnapshot(JSON.stringify([]));
    const source = path.join(root, 'src', 'new.ts');
    mkdirSync(path.dirname(source), { recursive: true });
    writeFileSync(
      source,
      '// eslint-disable-next-line no-console\nconsole.log(1);\n',
    );
    const exec = makeExec((line) => {
      if (line.includes('--name-only')) return ok('');
      if (line.includes('--others')) return ok('src/new.ts');
      if (line.includes('diff') && line.includes('HEAD')) return ok('');
      if (line.includes('eslint')) return ok('[]');
      if (line.includes('--showConfig'))
        return ok(JSON.stringify({ files: ['src/new.ts'] }));
      return ok('');
    });
    const { decision } = await runStopGate(options(exec));
    expect(decision.outcome).toBe('delegate');
    expect(
      readViolations(stateDirectory(root), 'sid').map((v) => v.ruleId),
    ).toContain('guardrails/added-suppression');
  });

  it('falls back to the index for an unborn branch and audits its staged diff', async () => {
    // The auditor reports only inside an open fix loop; this test is about
    // what the diff CONTAINS, so open one and let it speak.
    writeSnapshot(JSON.stringify([]));
    const { exec, calls } = recordingExec((line) => {
      if (line === 'git diff HEAD')
        return { stdout: '', stderr: 'bad revision HEAD', code: 128 };
      if (line === 'git diff --cached') return ok(SNEAKY_DIFF);
      if (line.includes('--name-only') || line.includes('--others'))
        return ok('');
      return ok('');
    });
    const result = await runStopGate(options(exec));
    expect(result.auditFindings.map((finding) => finding.kind)).toEqual([
      'eslint-disable',
    ]);
    expect(calls.map((call) => call.line)).toContain('git diff --cached');
    expect(calls.find((call) => call.line === 'git diff --cached')?.cwd).toBe(
      root,
    );
  });

  it('does not treat a git spawn failure as an unborn-branch revision error', async () => {
    const { exec, calls } = recordingExec((line) => {
      if (line === 'git diff HEAD')
        return {
          stdout: '',
          stderr: 'spawn ENOENT',
          code: 1,
          spawnFailed: true,
        };
      if (line.includes('--name-only') || line.includes('--others'))
        return ok('');
      return ok('');
    });
    await runStopGate(options(exec));
    expect(calls.map((call) => call.line)).not.toContain('git diff --cached');
  });

  it('does not hide a successful HEAD diff behind the unborn fallback', async () => {
    // The auditor reports only inside an open fix loop; this test is about
    // what the diff CONTAINS, so open one and let it speak.
    writeSnapshot(JSON.stringify([]));
    const { exec, calls } = recordingExec((line) => {
      if (line === 'git diff HEAD') return ok(SNEAKY_DIFF);
      if (line.includes('--name-only') || line.includes('--others'))
        return ok('');
      return ok('');
    });
    const result = await runStopGate(options(exec));
    expect(result.auditFindings).toHaveLength(1);
    expect(calls.map((call) => call.line)).not.toContain('git diff --cached');
  });

  it('audits an untracked final line even when the file has no trailing newline', async () => {
    // The auditor reports only inside an open fix loop; this test is about
    // what the diff CONTAINS, so open one and let it speak.
    writeSnapshot(JSON.stringify([]));
    mkdirSync(path.join(root, 'src'), { recursive: true });
    writeFileSync(path.join(root, 'src', 'new.ts'), '// @ts-ignore');
    const exec = makeExec((line) => {
      if (line.includes('--others')) return ok('src/new.ts\n');
      if (line.includes('--name-only')) return ok('');
      return ok('');
    });
    const result = await runStopGate(options(exec));
    expect(result.auditFindings).toHaveLength(1);
    expect(result.auditFindings[0]?.text).toBe('// @ts-ignore');
  });

  it('combines tracked and untracked audit input without dropping either', async () => {
    // The auditor reports only inside an open fix loop; this test is about
    // what the diff CONTAINS, so open one and let it speak.
    writeSnapshot(JSON.stringify([]));
    mkdirSync(path.join(root, 'src'), { recursive: true });
    writeFileSync(path.join(root, 'src', 'new.ts'), '// @ts-ignore\n');
    const exec = makeExec((line) => {
      if (line === 'git diff HEAD') return ok(SNEAKY_DIFF);
      if (line.includes('--others')) return ok('src/new.ts');
      if (line.includes('--name-only')) return ok('');
      return ok('');
    });
    const result = await runStopGate(options(exec));
    expect(
      result.auditFindings
        .map((finding) => finding.kind)
        .toSorted((left, right) => left.localeCompare(right)),
    ).toEqual(['eslint-disable', 'ts-suppress']);
  });

  it('ignores an untracked path that disappears before it can be read', async () => {
    const exec = makeExec((line) => {
      if (line.includes('--others')) return ok('src/disappeared.ts');
      if (line.includes('--name-only')) return ok('');
      return ok('');
    });
    const result = await runStopGate(options(exec));
    expect(result.auditFindings).toEqual([]);
  });

  it('exits clean when verify finds nothing and resets attempts', async () => {
    const exec = makeExec(() => ok(''));
    const { decision } = await runStopGate(options(exec));
    expect(decision.outcome).toBe('clean');
    expect(decision.block).toBe(false);
  });

  it('catches a suppression the fixer added since the pre-fix snapshot', async () => {
    // Cycle 1: verify fails → delegate, snapshot taken.
    const exec1 = makeExec((line) => {
      if (line.includes('--name-only')) return ok('src/foo.ts');
      if (line.includes('--others')) return ok('');
      if (line.includes('diff') && line.includes('HEAD')) return ok('');
      if (line.includes('eslint')) return ok(eslintError());
      return ok('');
    });
    await runStopGate(options(exec1));

    // Cycle 2: verify now passes, but the fixer sneaked in an eslint-disable.
    const sneakyDiff = [
      'diff --git a/src/foo.ts b/src/foo.ts',
      '--- a/src/foo.ts',
      '+++ b/src/foo.ts',
      '@@ -1,1 +1,2 @@',
      '+  // eslint-disable-next-line no-console',
      '   console.log(1);',
    ].join('\n');
    const exec2 = makeExec((line) => {
      if (line.includes('--name-only')) return ok('src/foo.ts');
      if (line.includes('--others')) return ok('');
      if (line.includes('diff') && line.includes('HEAD')) return ok(sneakyDiff);
      if (line.includes('eslint')) return ok(JSON.stringify([]));
      return ok('');
    });
    const { decision, auditFindings } = await runStopGate(options(exec2));

    expect(auditFindings.map((f) => f.kind)).toContain('eslint-disable');
    expect(decision.outcome).toBe('delegate');
    // The audit finding is surfaced as a violation in the manifest.
    const ids = readViolations(stateDirectory(root), 'sid').map(
      (v) => v.ruleId,
    );
    expect(ids).toContain('guardrails/added-suppression');
  });
});

interface RecordedCall {
  line: string;
  cwd: string | undefined;
}

/**
A fake exec that records the cwd each tool was invoked with.
*/
function recordingExec(handler: (line: string) => ExecResult): {
  exec: Exec;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const exec: Exec = (command, args, execOptions) => {
    const line = [command, ...args].join(' ');
    calls.push({ line, cwd: execOptions?.cwd });
    return Promise.resolve(handler(line));
  };
  return { exec, calls };
}

const SNEAKY_DIFF = [
  'diff --git a/src/foo.ts b/src/foo.ts',
  '--- a/src/foo.ts',
  '+++ b/src/foo.ts',
  '@@ -1,1 +1,2 @@',
  '+  // eslint-disable-next-line no-console',
].join('\n');

const SNEAKY_KEY =
  'src/foo.ts|eslint-disable|// eslint-disable-next-line no-console';

/**
Exec that reports a clean verify but a working diff carrying a suppression.
*/
function suppressionExec(): Exec {
  return makeExec((line) => {
    if (line.includes('--name-only') || line.includes('--others'))
      return ok('');
    if (line.includes('diff') && line.includes('HEAD')) return ok(SNEAKY_DIFF);
    return ok('');
  });
}

function writeSnapshot(contents: string): void {
  const directory = stateDirectory(root);
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, 'sid.pre-fix.json'), contents);
}

function snapshotPath(): string {
  return path.join(stateDirectory(root), 'sid.pre-fix.json');
}

/**
The module docstring states the invariant: "at the first delegation of a fix
loop we snapshot the suppressions already present in the working diff; every
subsequent cycle flags only suppressions absent from that baseline -- i.e.
the ones the fixer added". The implementation broke it on exactly the cycle
where no fixer has run, because the findings were computed against a
baseline that did not exist yet. Everything already in the diff -- the main
agent's own deliberate `eslint-disable`, a `.skip`, a `@ts-expect-error` --
was reported as `Fixer added a forbidden ...`, blocked the turn, and asked
for a fixer to be spawned against a manifest naming a change no fixer made.
The retry then passed anyway, because the delegate had by then written the
snapshot that forgave it. One wasted subagent round-trip, and a pointer to
the wrong culprit, per deliberate suppression.
*/
describe('runStopGate — no fixer has run yet', () => {
  it('does not attribute a pre-existing suppression to the fixer', async () => {
    const { decision, auditFindings } = await runStopGate(
      options(suppressionExec()),
    );
    expect(auditFindings).toEqual([]);
    expect(decision.outcome).toBe('clean');
  });

  it('writes no manifest entry blaming a fixer that never ran', async () => {
    await runStopGate(options(suppressionExec()));
    const ids = readViolations(stateDirectory(root), 'sid').map(
      (v) => v.ruleId,
    );
    expect(ids).not.toContain('guardrails/added-suppression');
  });

  it('still blocks on a real violation, and does not add the suppression to it', async () => {
    // The suppression must not become part of the fixer's manifest: it is not
    // the fixer's to answer for, and removing it is not the fix being asked
    // for. The verify violation still blocks the turn.
    const exec = makeExec((line) => {
      if (line.includes('--name-only')) return ok('src/foo.ts');
      if (line.includes('--others')) return ok('');
      if (line.includes('diff') && line.includes('HEAD'))
        return ok(SNEAKY_DIFF);
      if (line.includes('eslint')) return ok(eslintError());
      return ok('');
    });
    const { decision } = await runStopGate(options(exec));
    expect(decision.outcome).toBe('delegate');
    const ids = readViolations(stateDirectory(root), 'sid').map(
      (v) => v.ruleId,
    );
    expect(ids).toContain('no-console');
    expect(ids).not.toContain('guardrails/added-suppression');
  });

  it('baselines that suppression so the loop it just opened never re-flags it', async () => {
    // The delegate above starts the fix loop, so the snapshot must capture what
    // was already there -- otherwise cycle 2 blames the fixer for it instead.
    const exec = makeExec((line) => {
      if (line.includes('--name-only')) return ok('src/foo.ts');
      if (line.includes('--others')) return ok('');
      if (line.includes('diff') && line.includes('HEAD'))
        return ok(SNEAKY_DIFF);
      if (line.includes('eslint')) return ok(eslintError());
      return ok('');
    });
    await runStopGate(options(exec));
    expect(readFileSync(snapshotPath(), 'utf8')).toContain(SNEAKY_KEY);
  });
});

/**
Once a fix loop IS open, the same finding is real and must block -- this is
the behaviour the change above must not cost us.
*/
describe('runStopGate — a fix loop is open', () => {
  it('flags a suppression absent from the baseline', async () => {
    writeSnapshot(JSON.stringify([]));
    const { decision, auditFindings } = await runStopGate(
      options(suppressionExec()),
    );
    expect(auditFindings.map((f) => f.kind)).toContain('eslint-disable');
    expect(decision.outcome).toBe('delegate');
  });

  it('describes when the suppression appeared, not who it guesses added it', async () => {
    // The gate sees a diff, not an author. Inside a fix loop the fixer is the
    // expected editor, but the main agent is unconfined on Claude Code and can
    // edit during a loop too -- so the message states the fact the gate
    // actually has.
    writeSnapshot(JSON.stringify([]));
    await runStopGate(options(suppressionExec()));
    const added = readViolations(stateDirectory(root), 'sid').find(
      (v) => v.ruleId === 'guardrails/added-suppression',
    );
    expect(added?.message).toContain('during the fix loop');
    expect(added?.message).not.toContain('Fixer added');
  });

  it('tells the reader what to do instead of adding the suppression', async () => {
    // Issue #77: naming the catch is not enough. Every recorded instance of
    // this violation was a FIXER reaching for a suppression, and the message it
    // got back said only that it had been caught -- so the message has to carry
    // the remedy (fix or report it) and the fact that an exemption is a
    // developer-approved grant in a file the fixer cannot reach.
    //
    // Issue #75 is the other half of the same sentence: for whoever CAN reach
    // that file, the message names the derivation command and the ask. This is
    // the one blocking class whose legitimate resolution can be a config grant,
    // and it was the one class with no pointer at the next action -- so whether
    // a human got asked was left to the agent's judgment. The pointer, not the
    // judgment, has to carry it.
    writeSnapshot(JSON.stringify([]));
    await runStopGate(options(suppressionExec()));
    const added = readViolations(stateDirectory(root), 'sid').find(
      (v) => v.ruleId === 'guardrails/added-suppression',
    );
    expect(added?.message).toContain('Remove it');
    expect(added?.message).toContain('report');
    expect(added?.message).toContain('guardrails.config.json');
    expect(added?.message).toContain('guardrails sanction');
    expect(added?.message).toContain('ASK the developer');
  });
});

/**
A process stopped part-way: exit 0, empty stdout, and a signal that says so.
*/
function killedBy(signal: NodeJS.Signals): ExecResult {
  return { stdout: '', stderr: '', code: 0, signal };
}

/**
Exec whose every call answers cleanly except the one git call under test.
*/
function execKilling(command: string, signal: NodeJS.Signals): Exec {
  return makeExec((line) => (line === command ? killedBy(signal) : ok('')));
}

/**
A `git diff HEAD` that never finished is the auditor's fail-open (#87).

The auditor's whole job is to notice a suppression that appeared while a
fixer had the manifest, and its only input is this diff. A killed git call
reports exit 0 with empty stdout (see `ExecResult.signal`), so the gate used
to hand `auditDiff` an empty string, get nothing back, and let the turn end
-- byte-for-byte the same as a turn in which nothing was suppressed. "No
changes" and "could not look" must not be the same answer.
*/
describe('runStopGate — the working diff could not be read', () => {
  it('blocks instead of auditing the empty diff a killed `git diff HEAD` leaves', async () => {
    // A fix loop is open, so a readable diff carrying a suppression would be
    // reported; an unreadable one must not read as "the fixer added nothing".
    writeSnapshot(JSON.stringify([]));
    const { decision, auditFindings, advisories, waitFor } = await runStopGate(
      options(execKilling('git diff HEAD', 'SIGTERM')),
    );
    expect(decision.block).toBe(true);
    expect(decision.outcome).toBe('escalate');
    expect(auditFindings).toEqual([]);
    // Nothing was verified, so nothing was set aside and nobody is waited on.
    expect(advisories).toEqual([]);
    expect(waitFor).toBeUndefined();
  });

  it('names the git call, the signal, and what the developer should do', async () => {
    const { decision } = await runStopGate(
      options(execKilling('git diff HEAD', 'SIGTERM')),
    );
    expect(decision.message).toContain('git diff HEAD');
    expect(decision.message).toContain('SIGTERM');
    expect(decision.message).toContain('inspected nothing');
    expect(decision.message).toContain('unaudited');
    expect(decision.message).toContain('An empty diff is not a clean one');
    expect(decision.message).toContain('invocation environment');
    expect(decision.message).toContain('Re-run the gate.');
  });

  it('blocks when the unborn-branch fallback `git diff --cached` is killed', async () => {
    // The fallback reads the index on a repo with no HEAD -- the first commit
    // of an adoption is audited through this call and nothing else.
    const exec = makeExec((line) => {
      if (line === 'git diff HEAD')
        return {
          stdout: '',
          stderr: "fatal: ambiguous argument 'HEAD'",
          code: 128,
        };
      if (line === 'git diff --cached') return killedBy('SIGKILL');
      return ok('');
    });
    const { decision } = await runStopGate(options(exec));
    expect(decision.block).toBe(true);
    expect(decision.message).toContain('git diff --cached');
    expect(decision.message).toContain('SIGKILL');
  });

  it('blocks when the untracked-file listing is killed', async () => {
    // `git diff HEAD` omits untracked files, so a suppression in a brand-new
    // file is visible only through this call: losing it loses that whole half.
    const { decision } = await runStopGate(
      options(
        execKilling('git ls-files --others --exclude-standard', 'SIGINT'),
      ),
    );
    expect(decision.block).toBe(true);
    expect(decision.message).toContain('git ls-files --others');
    expect(decision.message).toContain('SIGINT');
  });

  it('leaves the open fix loop in place rather than closing it on a non-answer', async () => {
    // The clean/escalate path deletes the baseline. Dropping it here would
    // forgive every suppression already in the diff on the next cycle, which
    // is exactly the state a killed call must not be able to manufacture.
    writeSnapshot(JSON.stringify([SNEAKY_KEY]));
    await runStopGate(options(execKilling('git diff HEAD', 'SIGTERM')));
    expect(existsSync(snapshotPath())).toBe(true);
  });

  it('logs the firing, so a turn with no verdict is not missing from the log', async () => {
    // #83 logs EVERY firing, clean included, because the delegation share is a
    // fraction and a log that silently omits an outcome has the wrong
    // denominator. A blocked turn that audited nothing is the one outcome most
    // worth being able to count afterwards.
    await runStopGate(options(execKilling('git diff HEAD', 'SIGTERM')));

    const rows = readDecisions(stateDirectory(root));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      rung: 'stop',
      session: 'sid',
      outcome: 'escalate',
      // Nothing was audited, so there is no violation count to report and no
      // fixer was named -- the row says the gate fired and produced no verdict.
      violations: 0,
      rules: {},
      introduced: 0,
      resolved: 0,
    });
    expect(Date.parse(rows[0]?.at ?? '')).not.toBeNaN();
  });

  it('does not run verify against a diff it could not read', async () => {
    // The block is decided before anything else spawns: there is no verdict to
    // be had this turn, and the remedy named in the message is to re-run the
    // whole gate, not to act on a half-run one.
    const { exec, calls } = recordingExec((line) =>
      line === 'git diff HEAD' ? killedBy('SIGTERM') : ok(''),
    );
    await runStopGate(options(exec));
    expect(calls.map((call) => call.line)).toEqual(['git diff HEAD']);
  });
});

describe('runStopGate mutation-hardening', () => {
  it('classifies an added suppression as NON-fixable', async () => {
    // Kills `fixable: false` -> true. A fixable suppression would be routed to
    // the SILENT autofix class — the gate would quietly accept gate-cheating.
    writeSnapshot(JSON.stringify([]));
    const { decision: _decision } = await runStopGate(
      options(suppressionExec()),
    );
    const violations = readViolations(stateDirectory(root), 'sid');
    const added = violations.filter(
      (v) => v.ruleId === 'guardrails/added-suppression',
    );
    expect(added).toHaveLength(1);
    expect(added.every((v) => !v.fixable)).toBe(true);
  });

  it('does not re-flag a suppression already present in the snapshot', async () => {
    // Kills the baseline `.filter(...)` removal and the readSnapshot
    // array/predicate mutants: all of them empty or invert the baseline, which
    // makes this pre-existing suppression flag as if the fixer had added it.
    writeSnapshot(JSON.stringify([SNEAKY_KEY]));
    const { decision } = await runStopGate(options(suppressionExec()));
    expect(decision.outcome).toBe('clean');
  });

  it('survives a snapshot that is valid JSON but not an array', async () => {
    // Kills the `Array.isArray(parsed) ? ... : []` -> `true` mutant, which
    // would call .filter on a non-array and throw.
    writeSnapshot('{"not":"an array"}');
    const { decision } = await runStopGate(options(suppressionExec()));
    expect(decision.outcome).toBe('delegate');
  });

  it('survives a snapshot that is not valid JSON at all', async () => {
    // Kills the readSnapshot catch-block mutant: an emptied catch returns
    // undefined and the very next `baseline.has(...)` throws.
    writeSnapshot('{ not json');
    const { decision } = await runStopGate(options(suppressionExec()));
    expect(decision.outcome).toBe('delegate');
  });

  it('writes the snapshot on delegate and removes it when the loop ends', async () => {
    // Kills the `outcome === 'delegate'` conditional/equality mutants and the
    // `else { rmSync }` block removal — the baseline must not outlive its loop.
    // Delegation is driven by a VERIFY failure here: a suppression alone no
    // longer delegates, because outside a loop there is no fixer to blame.
    const failing = makeExec((line) => {
      if (line.includes('--name-only')) return ok('src/foo.ts');
      if (line.includes('--others')) return ok('');
      if (line.includes('diff') && line.includes('HEAD'))
        return ok(SNEAKY_DIFF);
      if (line.includes('eslint')) return ok(eslintError());
      return ok('');
    });
    await runStopGate(options(failing));
    expect(existsSync(snapshotPath())).toBe(true);

    const clean = makeExec(() => ok(''));
    await runStopGate(options(clean));
    expect(existsSync(snapshotPath())).toBe(false);
  });

  it('does not overwrite an existing snapshot on a later delegate cycle', async () => {
    // Kills `!hadSnapshot` -> hadSnapshot/true/false: re-snapshotting mid-loop
    // would absorb the fixer's newly-added suppressions into the baseline.
    writeSnapshot(JSON.stringify(['sentinel|kind|text']));
    await runStopGate(options(suppressionExec()));
    expect(readFileSync(snapshotPath(), 'utf8')).toContain('sentinel');
  });

  it('leaves a snapshot written while it ran as it is', async () => {
    const failing = makeExec((line) => {
      if (line.includes('--name-only')) return ok('src/foo.ts');
      if (line.includes('eslint')) {
        writeSnapshot(JSON.stringify(['sentinel|kind|text']));
        return ok(eslintError());
      }
      return ok('');
    });
    const { decision } = await runStopGate(options(failing));
    expect(decision.outcome).toBe('delegate');
    expect(readFileSync(snapshotPath(), 'utf8')).toContain('sentinel');
  });

  it('records real finding keys in the snapshot it writes', async () => {
    // Kills the `(finding) => findingKey(finding)` -> `() => undefined` mutant.
    // The manual-snapshot test above bypasses the WRITE path; this exercises it:
    // cycle 1 delegates (on a verify failure) and snapshots the suppression that
    // is already present, so cycle 2 must not attribute it to the fixer.
    const cycle1 = makeExec((line) => {
      if (line.includes('--name-only')) return ok('src/foo.ts');
      if (line.includes('--others')) return ok('');
      if (line.includes('diff') && line.includes('HEAD'))
        return ok(SNEAKY_DIFF);
      if (line.includes('eslint')) return ok(eslintError());
      return ok('');
    });
    const first = await runStopGate(options(cycle1));
    expect(first.decision.outcome).toBe('delegate');

    const { decision } = await runStopGate(options(suppressionExec()));
    expect(decision.outcome).toBe('clean');
  });

  it('runs the working diff from the repo root', async () => {
    // Kills the `{ cwd: repoRoot }` -> `{}` mutant.
    const { exec, calls } = recordingExec(() => ok(''));
    await runStopGate(options(exec));
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((call) => call.cwd === root)).toBe(true);
  });

  it('forwards the analyzer policy to verify', async () => {
    // Kills the `...(options.analyzers ? {...} : {})` -> `{}` mutant on
    // runStopGate's verifyOptions: with eslint turned off, its command must
    // never be spawned even though the turn touched a TypeScript file.
    const { exec, calls } = recordingExec((line) => {
      return ok(line.includes('--name-only') ? 'src/foo.ts' : '');
    });
    await runStopGate({ ...options(exec), analyzers: { eslint: 'off' } });
    expect(calls.some((call) => call.line.includes('eslint'))).toBe(false);
  });

  it('forwards analyzerRungs so an override can lower an analyzer onto this rung', async () => {
    // Kills the `...(options.analyzerRungs && { analyzerRungs: ... })` -> `{}`
    // (ObjectLiteral), `-> false` (ConditionalExpression) and `||`
    // (LogicalOperator) mutants on runStopGate's verifyOptions: stryker's
    // built-in floor is 'commit', so without the override reaching `runVerify`
    // it would never spawn at the per-turn stop gate at all.
    const { exec, calls } = recordingExec((line) => {
      return ok(line.includes('--name-only') ? 'src/foo.ts' : '');
    });
    await runStopGate({
      ...options(exec),
      analyzers: { stryker: 'required' },
      analyzerRungs: { stryker: 'stop' },
    });
    expect(calls.some((call) => call.line.includes('stryker'))).toBe(true);
  });

  it('forwards retry state so one turn is tallied only once', async () => {
    const failing = makeExec((line) => {
      if (line.includes('--name-only')) return ok('src/foo.ts');
      if (line.includes('--others')) return ok('');
      if (line.includes('eslint')) return ok(eslintError());
      if (line.includes('--showConfig')) return ok('{"compilerOptions":{}}');
      return ok('');
    });
    await runStopGate(options(failing));
    await runStopGate({ ...options(failing), isRetry: true });
    expect(loadSession(stateDirectory(root), 'sid').ruleCounts).toEqual({
      'no-console': 1,
    });
  });
});

describe('runCommitGate mutation-hardening', () => {
  it('falls back to the staged diff when merge-base fails or is empty', async () => {
    // Kills the `mergeBase.code === 0 && sha` conditional/logical mutants: a
    // shallow clone must audit the staged diff, not a bogus `git diff ''`.
    const failing = recordingExec((line) => {
      if (line.startsWith('git merge-base'))
        return { stdout: '', stderr: 'no merge base', code: 1 };
      if (line.includes('--cached')) return ok(SNEAKY_DIFF);
      return ok('');
    });
    const failed = await runCommitGate({
      repoRoot: root,
      baseBranch: 'main',
      config,
      exec: failing.exec,
    });
    expect(failed.findings).toHaveLength(1);
    expect(failing.calls.some((call) => call.line.includes('--cached'))).toBe(
      true,
    );

    // A NON-EMPTY stdout with a non-zero exit must still fall back: kills the
    // `mergeBase.code === 0` -> true mutant, which the empty-sha case alone
    // cannot reach (the `&& sha` half catches that one).
    const noisy = recordingExec((line) => {
      if (line.startsWith('git merge-base'))
        return { stdout: 'not-a-sha\n', stderr: '', code: 1 };
      if (line.includes('--cached')) return ok(SNEAKY_DIFF);
      return ok('');
    });
    const noised = await runCommitGate({
      repoRoot: root,
      baseBranch: 'main',
      config,
      exec: noisy.exec,
    });
    expect(noised.findings).toHaveLength(1);
    // ...and the staged fallback also runs from the repo root (kills its
    // `{ cwd }` -> `{}` mutant, which the merge-base path never exercises).
    const stagedCall = noisy.calls.find((call) =>
      call.line.includes('--cached'),
    );
    expect(stagedCall?.cwd).toBe(root);

    // code 0 but an EMPTY sha must also fall back.
    const empty = recordingExec((line) => {
      if (line.startsWith('git merge-base')) return ok('  \n');
      if (line.includes('--cached')) return ok(SNEAKY_DIFF);
      return ok('');
    });
    const emptied = await runCommitGate({
      repoRoot: root,
      baseBranch: 'main',
      config,
      exec: empty.exec,
    });
    expect(emptied.findings).toHaveLength(1);
  });

  it('runs its git commands from the repo root', async () => {
    const { exec, calls } = recordingExec((line) =>
      ok(line.startsWith('git merge-base') ? 'BASESHA\n' : ''),
    );
    await runCommitGate({ repoRoot: root, baseBranch: 'main', config, exec });
    const gitCalls = calls.filter((call) => call.line.startsWith('git '));
    expect(gitCalls.length).toBeGreaterThan(0);
    expect(gitCalls.every((call) => call.cwd === root)).toBe(true);
  });

  it('forwards resolveBin to verify', async () => {
    // Kills the `...(options.resolveBin ? {...} : {})` -> `{}` mutant.
    const { exec, calls } = recordingExec((line) => {
      if (line.includes('--name-only')) return ok('src/foo.ts');
      if (line.startsWith('git merge-base')) return ok('BASESHA\n');
      return ok('');
    });
    await runCommitGate({
      repoRoot: root,
      baseBranch: 'main',
      config,
      exec,
      resolveBin: (tool) => `/bin/resolved-${tool}`,
    });
    expect(calls.some((call) => call.line.includes('/bin/resolved-'))).toBe(
      true,
    );
  });
});

describe('manifest guidance', () => {
  it('carries the mutation doc path into the manifest the fixer reads', async () => {
    // The fixer reads the manifest into its own context on every surface, so a
    // pointer here reaches it without any per-runtime instruction file.
    const exec = makeExec((line) => {
      if (line.includes('--name-only')) return ok('src/foo.ts');
      if (line.includes('--others')) return ok('');
      if (line.includes('eslint'))
        return ok(
          JSON.stringify([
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
          ]),
        );
      return ok('');
    });
    await runStopGate(options(exec));
    const written = readViolations(stateDirectory(root), 'sid');
    // eslint violations get no guidance key; the manifest stays terse.
    expect(written.every((v) => !Object.hasOwn(v, 'guidance'))).toBe(true);
  });

  it('carries the covering test files into the manifest', async () => {
    // End-to-end for the other half of the fixer-search fix: the fixer is told
    // where the test for the violated file lives, through the one channel it
    // reads. `coveringTests` proves the resolution; this proves the gate
    // actually runs it and the result survives serialisation.
    const violation = await manifestForFoo(
      `import { foo } from '../src/foo.js';\n`,
      { withTypescript: true },
    );
    expect(violation?.relatedTests).toEqual(['test/unrelated-name.test.ts']);
  });

  it('finds a covering test that imports through a tsconfig alias', async () => {
    // #120: the regex lookup this replaced gave an alias-importing repo no
    // relatedTests at all.
    const violation = await manifestForFoo(`import { foo } from '@/foo';\n`, {
      withTypescript: true,
    });
    expect(violation?.relatedTests).toEqual(['test/unrelated-name.test.ts']);
  });

  it('blocks with no relatedTests, rather than failing, without TypeScript', async () => {
    const violation = await manifestForFoo(
      `import { foo } from '../src/foo.js';\n`,
      { withTypescript: false },
    );
    expect(violation).toBeDefined();
    expect(violation).not.toHaveProperty('relatedTests');
  });
});

/**
Block on one violation in `src/foo.ts`, with `testText` as the only test
file, and return what the manifest says about `src/foo.ts`.
*/
async function manifestForFoo(
  testText: string,
  { withTypescript }: { withTypescript: boolean },
): Promise<Violation | undefined> {
  mkdirSync(path.join(root, 'src'), { recursive: true });
  mkdirSync(path.join(root, 'test'), { recursive: true });
  writeFileSync(path.join(root, 'src', 'foo.ts'), 'export const foo = 1;\n');
  writeFileSync(
    path.join(root, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        module: 'esnext',
        moduleResolution: 'bundler',
        paths: { '@/*': ['./src/*'] },
      },
    }),
  );
  writeFileSync(path.join(root, 'test', 'unrelated-name.test.ts'), testText);
  if (withTypescript) {
    // The consumer shape: TypeScript installed in the repo being gated,
    // which is where the gate loads it from.
    mkdirSync(path.join(root, 'node_modules'), { recursive: true });
    symlinkSync(
      path.dirname(
        createRequire(import.meta.url).resolve('typescript/package.json'),
      ),
      path.join(root, 'node_modules', 'typescript'),
    );
  }
  const exec = makeExec((line) => {
    if (line.includes('--name-only')) return ok('src/foo.ts');
    if (line.includes('--others')) return ok('');
    if (line.includes('eslint'))
      return ok(
        JSON.stringify([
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
        ]),
      );
    return ok('');
  });
  await runStopGate(options(exec));
  return readViolations(stateDirectory(root), 'sid').find(
    (violation) => violation.file === 'src/foo.ts',
  );
}

// Public API (exported from index.ts) with no internal caller — it is what a
// consumer wiring their own Stop hook would use to render the block text.
// stryker reported both its branches as NoCoverage.
const blockDecision = (over: Partial<GateDecision> = {}): GateDecision => ({
  outcome: 'delegate',
  block: true,
  message: 'Guardrail blocked this turn.',
  nextSession: createSession(),
  nextRecurrence: {},
  log: {
    outcome: 'delegate',
    attempt: 1,
    violations: 1,
    rules: { 'eslint/no-console': 1 },
    introduced: 0,
    resolved: 0,
    stalled: false,
  },
  ...over,
});

describe('stopHookReason', () => {
  it('returns the message alone when there is no behavioral correction', () => {
    expect(stopHookReason(blockDecision())).toBe(
      'Guardrail blocked this turn.',
    );
  });

  it('appends the behavioral correction below the message', () => {
    const reason = stopHookReason(
      blockDecision({ additionalContext: 'Do not weaken the test.' }),
    );
    expect(reason).toBe(
      'Guardrail blocked this turn.\n\nDo not weaken the test.',
    );
  });
});

/** A repo stuck on the same eslint finding: every run reports it, so nothing
the fixer could have done shows up between attempts. */
function stuckExec(): Exec {
  return makeExec((line) => {
    if (line.includes('--name-only')) return ok('src/foo.ts');
    if (line.includes('--others')) return ok('');
    if (line.includes('diff') && line.includes('HEAD')) return ok('');
    if (line.includes('eslint')) return ok(eslintError());
    if (line.includes('--showConfig'))
      return ok(JSON.stringify({ files: ['src/foo.ts'] }));
    return ok('');
  });
}

describe('runStopGate: the unchanged-retry message, across processes', () => {
  /**
  The regression guard for the defect review found in #47. The
  unchanged-retry check compares against a digest of the PREVIOUS block, and
  every Stop-hook fire is a fresh CLI process — so the whole mechanism runs
  through `saveSession`/`loadSession` on disk. `gate-decision.test.ts` drives
  the decision twice in memory and cannot see a field that fails to survive
  that round-trip; this exercises the real store, which is where the bug was.
  */
  it('tells the second block to WAIT rather than spawn another fixer', async () => {
    const exec = stuckExec();

    const first = await runStopGate(options(exec));
    const second = await runStopGate({ ...options(exec), isRetry: true });

    expect(first.decision.message).toMatch(/Spawn the \S+ subagent/);
    expect(second.decision.message).toMatch(/unchanged/i);
    expect(second.decision.message).not.toMatch(/Spawn the \S+ subagent/);
  });

  it('keeps saying WAIT while nothing changes', async () => {
    // A fixer taking a while must not fall back into inviting duplicates on the
    // third or fourth attempt either.
    const exec = stuckExec();

    await runStopGate(options(exec));
    await runStopGate({ ...options(exec), isRetry: true });
    const third = await runStopGate({ ...options(exec), isRetry: true });

    expect(third.decision.message).toMatch(/unchanged/i);
  });
});

/** A diff over a generated file: three generator-emitted casts, plus one
finding of a DIFFERENT kind that no `cast-any` grant may cover. */
const generatedDiff = [
  'diff --git a/src/routeTree.gen.ts b/src/routeTree.gen.ts',
  '--- a/src/routeTree.gen.ts',
  '+++ b/src/routeTree.gen.ts',
  '@@ -1,0 +1,4 @@',
  '+  const a = one as any;',
  '+  const b = two as any;',
  '+  const c = three as any;',
  '+  it.skip("still reported", () => {});',
].join('\n');

function generatedDiffExec(): Exec {
  return makeExec((line) => ok(line.includes('diff') ? generatedDiff : ''));
}

function commitOptions(exec: Exec) {
  return { repoRoot: root, baseBranch: 'main', exec, config };
}

describe('runCommitGate — the branch diff could not be read', () => {
  // The same fail-open #87 closed at the Stop rung, at the rung that matters
  // more (#92). The Stop rung's miss is caught later by commit or push; THIS
  // is commit, push and ci -- the path carrying the "CI is authoritative"
  // guarantee. A killed `git diff` here means a suppression introduced on the
  // branch is never audited by anything.
  it('blocks instead of auditing the empty diff a killed `git diff <sha>` leaves', async () => {
    const exec = makeExec((line) => {
      if (line.startsWith('git merge-base')) return ok('abc123');
      if (line.startsWith('git diff abc123')) return killedBy('SIGTERM');
      return ok('');
    });
    const result = await runCommitGate(commitOptions(exec));
    expect(result.blocked).toBe(true);
    expect(result.unreadable).toMatchObject({ signal: 'SIGTERM' });
    expect(result.unreadable?.command).toContain('git diff abc123');
  });

  it('blocks when the merge-base fallback `git diff --cached` is killed', async () => {
    // Shallow clone or missing base: the staged diff is the whole audit
    // surface, so losing it loses the audit entirely.
    const exec = makeExec((line) => {
      if (line.startsWith('git merge-base')) return ok('');
      if (line === 'git diff --cached') return killedBy('SIGKILL');
      return ok('');
    });
    const result = await runCommitGate(commitOptions(exec));
    expect(result.blocked).toBe(true);
    expect(result.unreadable).toMatchObject({ signal: 'SIGKILL' });
  });

  it('names no fixer: no edit to this repository can resolve a killed git call', async () => {
    const exec = makeExec((line) => {
      if (line.startsWith('git merge-base')) return ok('abc123');
      if (line.startsWith('git diff abc123')) return killedBy('SIGTERM');
      return ok('');
    });
    const result = await runCommitGate(commitOptions(exec));
    expect(result.delegation).toBeUndefined();
  });

  it('blocks when `git merge-base` itself is killed, before either diff is attempted', async () => {
    // The three prior tests all kill a call AFTER merge-base has already
    // resolved. `merge-base` is the FIRST git call `branchDiff` makes, and it
    // is checked through the same `killedGitCall` helper as the other two --
    // this pins that the check fires there too, not just on its two siblings.
    const exec = makeExec((line) => {
      return line.startsWith('git merge-base') ? killedBy('SIGTERM') : ok('');
    });
    const result = await runCommitGate(commitOptions(exec));
    expect(result.blocked).toBe(true);
    expect(result.unreadable).toMatchObject({ signal: 'SIGTERM' });
    expect(result.unreadable?.command).toContain('git merge-base');
    // The unreadable result carries no findings to spend a sanction budget
    // against -- there was no diff to audit for any.
    expect(result.findings).toEqual([]);
  });
});

describe('runCommitGate: path-scoped sanctions for generated files', () => {
  it('exempts every occurrence of the granted kind, with no count to keep', async () => {
    // The whole point (#39). A keyed grant needs `count` to equal the real
    // occurrence count, and `sanctionCountDrift` fails the build on a mismatch
    // -- so a generated file churns that number on every regeneration. Three
    // casts here, and the grant names none of them.
    const result = await runCommitGate({
      ...commitOptions(generatedDiffExec()),
      sanctionedFiles: [
        {
          path: 'src/routeTree.gen.ts',
          kind: 'cast-any',
          reason: 'Generated by the router; never hand-edited.',
        },
      ],
    });

    expect(
      result.findings.filter((finding) => finding.kind === 'cast-any'),
    ).toEqual([]);
  });

  it('does not exempt a different kind in the same file', async () => {
    // The grant is file+kind, not file. A generated file that somehow acquires
    // a skipped test is still reported -- otherwise "generated" would become a
    // blanket amnesty.
    const result = await runCommitGate({
      ...commitOptions(generatedDiffExec()),
      sanctionedFiles: [
        {
          path: 'src/routeTree.gen.ts',
          kind: 'cast-any',
          reason: 'Generated by the router.',
        },
      ],
    });

    expect(result.findings.map((finding) => finding.kind)).toEqual([
      'skipped-test',
    ]);
  });

  it('does not exempt the same kind in a different file', async () => {
    const result = await runCommitGate({
      ...commitOptions(generatedDiffExec()),
      sanctionedFiles: [
        {
          path: 'src/somewhere-else.ts',
          kind: 'cast-any',
          reason: 'A different file entirely.',
        },
      ],
    });

    expect(
      result.findings.filter((finding) => finding.kind === 'cast-any'),
    ).toHaveLength(3);
  });

  it('reports everything when no path grant is configured', async () => {
    const result = await runCommitGate(commitOptions(generatedDiffExec()));

    expect(result.findings).toHaveLength(4);
  });
});

/**
The laborious classes (#49) reach the commit rung with no delegation path:
the terse-pointer → fixer loop exists only at `stop`, so knip,
dependency-cruiser and stryker violations blocked with no manifest and no
pointer. Surviving mutants are the most labour-intensive class in the pack
and were the one class with no fixer — on the reported adoption the main
agent worked through 214 of them inline.
*/
function blockingExec(): Exec {
  return makeExec((line) => {
    if (line.includes('--name-only')) return ok('src/foo.ts');
    if (line.includes('--others') || line.includes('diff')) return ok('');
    if (line.includes('eslint')) return ok(eslintError());
    if (line.includes('--showConfig'))
      return ok(JSON.stringify({ files: ['src/foo.ts'] }));
    return ok('');
  });
}

function leases(): FixerLease[] {
  return loadLeases(stateDirectory(root));
}

/** The claims file as it was actually WRITTEN, before `loadLeases` filters it.
Some settle bugs are only visible here — see the release test. */
function readLeasesFile(): unknown {
  return JSON.parse(readFileSync(leasesFile(stateDirectory(root)), 'utf8'));
}

function blockedOptions() {
  return {
    repoRoot: root,
    baseBranch: 'main',
    exec: blockingExec(),
    config,
    sessionId: 'sid',
  };
}

describe('runCommitGate: delegation for the laborious classes', () => {
  it('hands every independent checkout finding back without holding any for a fixer', async () => {
    const result = await runCommitGate({
      ...blockedOptions(),
      isIndependentCheckout: true,
    });
    expect(result.direct).toMatchObject({
      kind: 'independent',
      count: result.violations.length,
      waiting: 0,
    });
    expect(result.delegation).toBeUndefined();
    expect(leases()).toEqual([]);
  });

  it('keeps the standalone peer conflict pointer without an npm lockfile', async () => {
    const tree = JSON.stringify({
      dependencies: {
        host: {
          path: path.join(root, 'node_modules/host'),
          version: '1.0.0',
          invalid: '^2.0.0',
        },
      },
    });
    const result = await runCommitGate({
      repoRoot: root,
      baseBranch: 'main',
      config,
      analyzers: { 'npm-peers': 'required' },
      exec: makeExec((line) => ok(line.includes('npm ls') ? tree : '')),
    });
    expect(result.violations.map((entry) => entry.ruleId)).toEqual([
      'guardrails/peer-range-violation',
    ]);
    expect(result.direct).toBeUndefined();
    expect(result.delegation?.fixerAgent).toBeDefined();
  });

  it('writes the violations to a manifest the fixer can be pointed at', async () => {
    const result = await runCommitGate(blockedOptions());

    expect(result.blocked).toBe(true);
    expect(result.delegation?.manifestPath).toBeDefined();
    expect(readViolations(stateDirectory(root), 'sid-commit')).toHaveLength(
      result.violations.length,
    );
  });

  it('names a fixer agent to spawn', async () => {
    const result = await runCommitGate(blockedOptions());

    expect(result.delegation?.fixerAgent).toBeDefined();
  });

  it('keeps the commit-rung manifest clear of the stop-rung one', async () => {
    // Both rungs write `<id>.last.json`. Sharing an id would have the commit
    // gate clobber a manifest an in-flight stop loop is still working from.
    await runCommitGate(blockedOptions());

    expect(readViolations(stateDirectory(root), 'sid')).toEqual([]);
    expect(
      readViolations(stateDirectory(root), 'sid-commit').length,
    ).toBeGreaterThan(0);
  });

  it('names the manifest for the rung that wrote it', async () => {
    // The push rung used to write `commit-commit.last.json`, which sent
    // agents reading a push block to a file named for the other rung.
    const { sessionId: _unused, ...options } = blockedOptions();
    const result = await runCommitGate({ ...options, profile: 'push' });

    expect(result.delegation?.manifestPath).toContain(
      'nosession-push.last.json',
    );
  });

  it('opens a scope-lock loop for the fixer it names', async () => {
    // Without a loop marker the scope-lock never engaged for a commit-rung
    // fixer, which could then edit anything -- guardrails.config.json included.
    await runCommitGate(blockedOptions());

    const scope = collectManifestScope(stateDirectory(root), 'sid');
    expect(scope.active).toBe(true);
    expect([...scope.files]).toEqual(['src/foo.ts']);
  });

  it('opens no loop for a commit with no session (a git hook, not an agent)', async () => {
    const { sessionId: _unused, ...options } = blockedOptions();
    await runCommitGate(options);

    const markers = readdirSync(stateDirectory(root)).filter((name) =>
      name.endsWith('.pre-fix.json'),
    );
    expect(markers).toEqual([]);
  });

  it('closes the loop once the next commit passes', async () => {
    await runCommitGate(blockedOptions());
    const clean = makeExec(() => ok(''));
    await runCommitGate({ ...blockedOptions(), exec: clean });

    expect(collectManifestScope(stateDirectory(root), 'sid').active).toBe(
      false,
    );
  });

  it('writes nothing and names nobody when the gate passes', async () => {
    // A clean commit must not leave a stale manifest behind for the next
    // block to be read against.
    const clean = makeExec(() => ok(''));
    const result = await runCommitGate({ ...blockedOptions(), exec: clean });

    expect(result.blocked).toBe(false);
    expect(result.delegation?.manifestPath).toBeUndefined();
    expect(result.delegation?.fixerAgent).toBeUndefined();
  });

  it('routes a loose violation to the thorough fixer', async () => {
    // Reusing the stop gate's loose-class rule rather than inventing a second
    // policy. The commit-rung analyzers -- knip, dependency-cruiser, stryker --
    // are loose by construction, which is why this is the branch that matters.
    const result = await runCommitGate({
      ...blockedOptions(),
      config: { ...config, isLoose: () => true },
    });

    expect(result.delegation?.fixerAgent).toBe('guardrail-fixer-thorough');
  });

  it('routes to the thorough fixer when only SOME violations are loose', async () => {
    // `.some`, not `.every`: a batch mixing a mechanical eslint finding with a
    // surviving mutant is the normal commit-rung shape, and the loose one is
    // what decides. `.every` would quietly demote exactly that batch.
    let call = 0;
    const result = await runCommitGate({
      ...blockedOptions(),
      config: {
        ...config,
        isLoose: () => {
          call += 1;
          return call === 1;
        },
      },
    });

    expect(result.delegation?.fixerAgent).toBe('guardrail-fixer-thorough');
  });

  it('routes a tight violation to the fast fixer', async () => {
    const result = await runCommitGate({
      ...blockedOptions(),
      config: { ...config, isLoose: () => false },
    });

    expect(result.delegation?.fixerAgent).toBe('guardrail-fixer');
  });

  it('delivers the manifest and the fixer together or not at all', async () => {
    // The pair is one optional object rather than two optional fields, so
    // "a manifest with nobody named to fix it" is not a state the result can
    // express. Asserted rather than left to the type, since the type is what a
    // future edit would loosen first.
    const result = await runCommitGate(blockedOptions());

    expect(result.delegation).toMatchObject({
      manifestPath: expect.any(String),
      fixerAgent: expect.any(String),
    });
  });

  it('still blocks — delegation changes the message, never the verdict', async () => {
    // The load-bearing assertion. The stop gate's ladder ends in `escalate`,
    // which RELEASES the turn; at the commit rung that would mean letting a
    // bad commit through. Whatever the pointer says, `blocked` stays true.
    const result = await runCommitGate(blockedOptions());

    expect(result.blocked).toBe(true);
    expect(result.violations.length).toBeGreaterThan(0);
  });

  it('works without a session id, as a git hook has none', async () => {
    // `.husky/pre-commit` runs `gate --mode=commit` with no hook payload, so
    // there is no session to key on.
    const { sessionId: _omitted, ...noSession } = blockedOptions();
    const result = await runCommitGate(noSession);

    expect(result.blocked).toBe(true);
    expect(result.delegation?.manifestPath).toBeDefined();
  });
});

/**
The cross-rung collision (#76). The two rungs write different manifests and
name fixers independently, so the unchanged-digest guard — which asks "is a
fixer already running on THIS manifest" — never sees it. Observed as real
damage: two fixers in one file, one removing imports the other's code used.
*/
describe('fixer leases across the two rungs', () => {
  it('claims the files a commit-rung block hands to a fixer', async () => {
    await runCommitGate(blockedOptions());

    expect(leases()).toEqual([
      {
        owner: 'commit:sid-commit',
        manifestPath: path.join('.guardrails', 'state', 'sid-commit.last.json'),
        fixerAgent: 'guardrail-fixer',
        // Every file the manifest names, not only the source one: the commit
        // rung runs analyzers the stop rung does not, and each of their
        // findings is work a fixer is about to do somewhere.
        files: ['package.json', 'src/foo.ts'],
        grantedAt: expect.any(Number),
        deferrals: 0,
      },
    ]);
  });

  it('releases the claim when the commit gate passes', async () => {
    // The fix loop that claim belonged to is over; holding it would make the
    // next Stop gate wait for a fixer that has nothing left to do.
    const clean = makeExec(() => ok(''));
    await runCommitGate(blockedOptions());
    await runCommitGate({ ...blockedOptions(), exec: clean });

    expect(leases()).toEqual([]);
    // Asserted on the FILE, not only on what `loadLeases` gives back. The
    // release is the one branch keyed on "no fixer was named", so code that
    // skipped it would store a claim whose `fixerAgent` is undefined -- which
    // `loadLeases` rejects on the way back in, making an in-memory assertion
    // pass over a claim that is still sitting on disk. Only the file shows
    // the difference.
    expect(readLeasesFile()).toEqual([]);
  });

  it('writes no claims file at all when nothing is ever claimed', async () => {
    // A repo whose gates pass must not accumulate state for claims that were
    // never taken: the settle step returns early rather than writing `[]`.
    const clean = makeExec(() => ok(''));
    await runStopGate(options(clean));

    expect(existsSync(leasesFile(stateDirectory(root)))).toBe(false);
  });

  it('makes the Stop gate wait instead of naming a second fixer', async () => {
    // The whole point: the commit rung's fixer is mid-edit in src/foo.ts when
    // the turn ends and the Stop gate finds the same file.
    await runCommitGate(blockedOptions());
    const { decision } = await runStopGate(options(blockingExec()));

    expect(decision.outcome).toBe('defer');
    expect(decision.block).toBe(true);
    expect(decision.message).toContain('sid-commit.last.json');
    expect(decision.message).toContain('src/foo.ts');
    expect(decision.message).not.toContain('Spawn the');
  });

  it('does not claim the files it just declined to spawn a fixer into', async () => {
    // A deferral names no fixer, so there is nothing to hold the files for --
    // and a second claim on them would make the commit rung wait in turn.
    await runCommitGate(blockedOptions());
    await runStopGate(options(blockingExec()));

    expect(leases().map((lease) => lease.owner)).toEqual(['commit:sid-commit']);
  });

  it('spends the wait, so a fixer that died cannot deadlock the loop', async () => {
    // The commit rung only releases its claim when it fires again, which needs
    // a commit ATTEMPT the agent may never make while the Stop gate blocks.
    // The second Stop gate therefore proceeds normally.
    await runCommitGate(blockedOptions());
    await runStopGate(options(blockingExec()));
    expect(leases()[0]?.deferrals).toBe(1);

    const { decision } = await runStopGate(options(blockingExec()));
    expect(decision.message).toContain('Spawn the');
  });

  it('claims the files once the Stop gate does name a fixer', async () => {
    await runStopGate(options(blockingExec()));

    expect(leases()).toEqual([
      expect.objectContaining({
        owner: 'stop:sid',
        fixerAgent: 'guardrail-fixer',
        files: ['src/foo.ts'],
      }),
    ]);
  });

  it('releases the Stop claim when the turn goes clean', async () => {
    const clean = makeExec(() => ok(''));
    await runStopGate(options(blockingExec()));
    await runStopGate(options(clean));

    expect(leases()).toEqual([]);
  });

  it('tells the commit rung to wait for a Stop-rung fixer too', async () => {
    // Symmetric by construction: whichever rung fires second is the observer.
    await runStopGate(options(blockingExec()));
    const result = await runCommitGate(blockedOptions());

    expect(result.blocked).toBe(true);
    expect(result.delegation?.waitFor).toMatchObject({
      owner: 'stop:sid',
      files: ['src/foo.ts'],
    });
  });

  it('names nobody to wait for when the rungs are in different files', async () => {
    // A lease is a claim on FILES, not a session-wide "a fixer is running"
    // flag: two fixers in disjoint file sets are exactly the parallelism worth
    // keeping.
    const elsewhere = makeExec((line) => {
      if (line.includes('--name-only')) return ok('src/other.ts');
      if (line.includes('--others') || line.includes('diff')) return ok('');
      if (line.includes('eslint'))
        return ok(
          JSON.stringify([
            {
              filePath: path.join(root, 'src/other.ts'),
              messages: [
                {
                  ruleId: 'no-console',
                  severity: 2,
                  message: 'Unexpected console.',
                  line: 2,
                },
              ],
            },
          ]),
        );
      if (line.includes('--showConfig'))
        return ok(JSON.stringify({ files: ['src/other.ts'] }));
      return ok('');
    });
    await runCommitGate(blockedOptions());
    const { decision } = await runStopGate({
      ...options(elsewhere),
      sessionId: 'sid',
    });

    expect(decision.message).toContain('Spawn the');
    expect(
      leases()
        .map((lease) => lease.owner)
        .toSorted((left, right) => left.localeCompare(right)),
    ).toEqual(['commit:sid-commit', 'stop:sid']);
  });
});

/**
#216. `.husky/pre-commit` runs the commit gate with no hook payload, so its
block belongs to no session and nobody is known to have spawned the fixer it
names. It used to claim the files anyway. The session's next commit through
the PreToolUse gate then read that claim as a fixer at work and said "wait
for it to report" -- for a fixer that did not exist, or after the agent had
fixed the findings itself. The only way through was to delete the manifest.
*/
async function hookBlocks(): Promise<void> {
  const { sessionId: _omitted, ...noSession } = blockedOptions();
  await runCommitGate(noSession);
}

describe('a commit gate run with no session claims no files (#216)', () => {
  it('leaves no claim behind when a git hook blocks', async () => {
    await hookBlocks();

    expect(leases()).toEqual([]);
  });

  it('lets the session that commits next be told to spawn, not to wait', async () => {
    await hookBlocks();
    const result = await runCommitGate(blockedOptions());

    expect(result.delegation?.waitFor).toBeUndefined();
    expect(leases().map((lease) => lease.owner)).toEqual(['commit:sid-commit']);
  });

  it("drops a claim an earlier version left under the hook's name", async () => {
    const directory = stateDirectory(root);
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      leasesFile(directory),
      JSON.stringify([
        {
          owner: 'commit:nosession-commit',
          manifestPath: '.guardrails/state/nosession-commit.last.json',
          fixerAgent: 'guardrail-fixer',
          files: ['src/foo.ts'],
          grantedAt: Date.now(),
          deferrals: 0,
        },
      ]),
    );

    await hookBlocks();

    expect(leases()).toEqual([]);
  });

  it("still tells a hook run when a session's fixer holds the files", async () => {
    // Observing is not claiming: the hook's block reports the overlap it
    // finds, it just takes no claim of its own.
    await runCommitGate(blockedOptions());
    const { sessionId: _omitted, ...noSession } = blockedOptions();
    const result = await runCommitGate(noSession);

    expect(result.delegation?.waitFor?.owner).toBe('commit:sid-commit');
  });
});

/**
A clean repo whose fingerprint is whatever `tree.current` holds, counting
every eslint spawn. `rev-parse --git-path index` names a file that does
not exist, so the fingerprint starts from an empty throwaway index.
*/
function fingerprinted(tree: {
  current: string;
  failing?: boolean;
  violating?: boolean;
}) {
  let eslintRuns = 0;
  const exec = makeExec((line) => {
    if (line.includes('--git-path')) return ok('.git/index');
    if (line.includes('write-tree'))
      return tree.failing === true
        ? { stdout: '', stderr: 'boom', code: 128 }
        : ok(`${tree.current}\n`);
    if (line.includes('merge-base')) return ok('BASESHA\n');
    if (line.includes('--name-only')) return ok('src/foo.ts');
    if (line.includes('eslint')) {
      eslintRuns += 1;
      return ok(tree.violating === true ? eslintError() : '[]');
    }
    return ok(
      line.includes('--showConfig')
        ? JSON.stringify({ files: ['src/foo.ts'] })
        : '',
    );
  });
  return { exec, eslintRuns: () => eslintRuns };
}

describe('runStopGate: an unchanged tree is not re-verified', () => {
  it('skips verify when the tree matches the last clean stop', async () => {
    const tree = { current: 'TREE1' };
    const { exec, eslintRuns } = fingerprinted(tree);

    await runStopGate(options(exec));
    const second = await runStopGate(options(exec));

    expect(eslintRuns()).toBe(1);
    expect(second.decision.outcome).toBe('clean');
    // A run that was skipped found nothing, of either kind.
    expect(second.advisories).toEqual([]);
  });

  it('remembers a clean tree, and only a clean one', async () => {
    const clean = fingerprinted({ current: 'TREE1' });
    await runStopGate(options(clean.exec));
    expect(loadCleanTree(stateDirectory(root))).toMatch(/^TREE1\|BASESHA\|/);
  });

  it('remembers nothing when the fingerprint could not be taken', async () => {
    const { exec } = fingerprinted({ current: 'TREE1', failing: true });
    const result = await runStopGate(options(exec));
    expect(result.decision.outcome).toBe('clean');
    expect(loadCleanTree(stateDirectory(root))).toBeUndefined();
    // `loadCleanTree` alone cannot tell "never written" from "written with an
    // undefined fingerprint" (JSON drops the key), so check the file itself.
    expect(existsSync(path.join(stateDirectory(root), 'clean-tree.json'))).toBe(
      false,
    );
  });

  it('remembers nothing when verify blocks', async () => {
    const { exec } = fingerprinted({ current: 'TREE1', violating: true });
    const result = await runStopGate(options(exec));
    expect(result.decision.outcome).toBe('delegate');
    expect(loadCleanTree(stateDirectory(root))).toBeUndefined();
  });

  it('logs the skipped run as cached', async () => {
    const { exec } = fingerprinted({ current: 'TREE1' });

    await runStopGate(options(exec));
    await runStopGate(options(exec));

    expect(
      readDecisions(stateDirectory(root)).map((row) => row.cached ?? false),
    ).toEqual([false, true]);
  });

  it('verifies again once the tree changes', async () => {
    const tree = { current: 'TREE1' };
    const { exec, eslintRuns } = fingerprinted(tree);

    await runStopGate(options(exec));
    tree.current = 'TREE2';
    await runStopGate(options(exec));

    expect(eslintRuns()).toBe(2);
  });

  it('verifies every time when the fingerprint cannot be taken', async () => {
    const { exec, eslintRuns } = fingerprinted({
      current: 'TREE1',
      failing: true,
    });

    await runStopGate(options(exec));
    await runStopGate(options(exec));

    expect(eslintRuns()).toBe(2);
  });

  it('never uses the cache while a fix loop is open', async () => {
    // An open loop means a fixer is mid-flight against a manifest; its
    // progress has to be measured, not assumed from an earlier clean turn.
    const { exec, eslintRuns } = fingerprinted({ current: 'TREE1' });
    await runStopGate(options(exec));
    writeFileSync(
      path.join(stateDirectory(root), 'sid.pre-fix.json'),
      JSON.stringify([]),
    );

    await runStopGate(options(exec));

    expect(eslintRuns()).toBe(2);
  });
});

/**
A repo for the push rung whose fingerprint and merge-base are whatever
`tree` holds, counting every eslint spawn. Both base candidates resolve, so
the ref the memo records is the configured name itself.
*/
function pushRepo(tree: {
  current: string;
  mergeBase?: string;
  violating?: boolean;
  failing?: boolean;
}) {
  let eslintRuns = 0;
  const exec = makeExec((line) => {
    const gitReply = pushRepoGit(line, tree);
    if (gitReply !== undefined) return gitReply;
    if (line.includes('eslint')) {
      eslintRuns += 1;
      return ok(tree.violating === true ? eslintError() : '[]');
    }
    return ok(
      line.includes('--showConfig')
        ? JSON.stringify({ files: ['src/foo.ts'] })
        : '',
    );
  });
  return { exec, eslintRuns: () => eslintRuns };
}

/** `pushRepo`'s git answers: what `tree` holds, or `undefined` for a line
that is not one of its git calls. */
function pushRepoGit(
  line: string,
  tree: { current: string; mergeBase?: string; failing?: boolean },
): ExecResult | undefined {
  if (line.includes('--git-path')) return ok('.git/index');
  if (line.includes('write-tree'))
    return tree.failing === true
      ? { stdout: '', stderr: 'boom', code: 128 }
      : ok(`${tree.current}\n`);
  if (line.includes('merge-base'))
    return ok(`${tree.mergeBase ?? 'BASESHA'}\n`);
  if (line.includes('--name-only')) return ok('src/foo.ts');
  return undefined;
}

function push(exec: Exec, baseBranch = 'main', hasEslintDeclared = true) {
  // A pass is only remembered when no analyzer was silently skipped, so the
  // repo declares the one analyzer these tests run and switches the rest off.
  if (hasEslintDeclared) {
    writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ devDependencies: { eslint: '*' } }),
    );
  }
  return runCommitGate({
    repoRoot: root,
    baseBranch,
    config,
    exec,
    profile: 'push',
    changedScope: 'branch',
    // The push rung carries stryker, which has no report to read here.
    analyzers: {
      stryker: 'off',
      tsc: 'off',
      knip: 'off',
      'dependency-cruiser': 'off',
      dupes: 'off',
    },
  });
}

describe('runCommitGate: the push rung remembers a tree it passed', () => {
  it('skips the analyzers when the same tree is pushed again', async () => {
    const { exec, eslintRuns } = pushRepo({ current: 'TREE1' });

    const first = await push(exec);
    const second = await push(exec);

    expect(first.cached).toBeUndefined();
    expect(second.cached).toBe(true);
    expect(second.blocked).toBe(false);
    expect(second.violations).toEqual([]);
    expect(second.findings).toEqual([]);
    expect(second.skippedAnalyzers).toEqual([]);
    expect(second.cappedAnalyzers).toEqual([]);
    expect(eslintRuns()).toBe(1);
  });

  it('records the fingerprint and the resolved base ref', async () => {
    const { exec } = pushRepo({ current: 'TREE1' });
    await push(exec);
    expect(loadPushPass(stateDirectory(root))).toEqual({
      fingerprint: `TREE1|BASESHA|${packageVersion()}`,
      base: 'main',
    });
  });

  it('fingerprints against origin/<base> where that is all that resolves', async () => {
    const mergeBases: string[] = [];
    const exec = makeExec((line) => {
      if (line.includes('rev-parse --verify --quiet main^{commit}'))
        return { stdout: '', stderr: '', code: 1 };
      if (line.includes('--git-path')) return ok('.git/index');
      if (line.includes('write-tree')) return ok('TREE1\n');
      if (line.startsWith('git merge-base')) {
        mergeBases.push(line);
        return ok('BASESHA\n');
      }
      return ok('');
    });
    await push(exec);
    expect(loadPushPass(stateDirectory(root))?.base).toBe('origin/main');
    expect(mergeBases[0]).toBe('git merge-base origin/main HEAD');
  });

  it('runs again once a byte of the tree changes', async () => {
    const tree = { current: 'TREE1' };
    const { exec, eslintRuns } = pushRepo(tree);
    await push(exec);
    tree.current = 'TREE2';
    const second = await push(exec);
    expect(second.cached).toBeUndefined();
    expect(eslintRuns()).toBe(2);
  });

  it('runs again once the merge-base moves', async () => {
    const tree: { current: string; mergeBase: string } = {
      current: 'TREE1',
      mergeBase: 'BASESHA',
    };
    const { exec, eslintRuns } = pushRepo(tree);
    await push(exec);
    tree.mergeBase = 'NEWBASE';
    await push(exec);
    expect(eslintRuns()).toBe(2);
  });

  it('runs again against a different base ref', async () => {
    const { exec, eslintRuns } = pushRepo({ current: 'TREE1' });
    await push(exec, 'main');
    await push(exec, 'release');
    expect(eslintRuns()).toBe(2);
  });

  it('runs again under a different guardrails-core version', async () => {
    const { exec, eslintRuns } = pushRepo({ current: 'TREE1' });
    mkdirSync(stateDirectory(root), { recursive: true });
    writeFileSync(
      path.join(stateDirectory(root), 'push-pass.json'),
      JSON.stringify({
        fingerprint: 'TREE1|BASESHA|0.0.0-older',
        base: 'main',
      }),
    );
    await push(exec);
    expect(eslintRuns()).toBe(1);
  });

  it('never remembers a pass that skipped an analyzer', async () => {
    // A pass that checked less is not a pass to replay: the cache hit would
    // drop the skipped-analyzer warning the first run printed.
    const { exec, eslintRuns } = pushRepo({ current: 'TREE1' });
    const first = await push(exec, 'main', false);
    const second = await push(exec, 'main', false);
    expect(first.skippedAnalyzers).toEqual([['eslint', 'eslint']]);
    expect(second.cached).toBeUndefined();
    expect(second.skippedAnalyzers).toEqual([['eslint', 'eslint']]);
    expect(eslintRuns()).toBe(2);
    expect(existsSync(path.join(stateDirectory(root), 'push-pass.json'))).toBe(
      false,
    );
  });

  it('never writes the memo for a blocked push', async () => {
    const { exec } = pushRepo({ current: 'TREE1', violating: true });
    const result = await push(exec);
    expect(result.blocked).toBe(true);
    expect(existsSync(path.join(stateDirectory(root), 'push-pass.json'))).toBe(
      false,
    );
  });

  it('does not skip a push whose tree was memoised and then blocked', async () => {
    // A blocked push leaves the memo of an EARLIER tree in place; it must not
    // be read as covering this one.
    const tree = { current: 'TREE1', violating: false };
    const { exec, eslintRuns } = pushRepo(tree);
    await push(exec);
    tree.current = 'TREE2';
    tree.violating = true;
    await push(exec);
    const third = await push(exec);
    expect(third.blocked).toBe(true);
    expect(eslintRuns()).toBe(3);
  });

  it('remembers nothing when the fingerprint could not be taken', async () => {
    const { exec, eslintRuns } = pushRepo({ current: 'TREE1', failing: true });
    await push(exec);
    await push(exec);
    expect(eslintRuns()).toBe(2);
    expect(existsSync(path.join(stateDirectory(root), 'push-pass.json'))).toBe(
      false,
    );
  });

  it('is the push rung only: commit and ci never read or write it', async () => {
    const { exec, eslintRuns } = pushRepo({ current: 'TREE1' });
    for (const profile of ['commit', 'ci'] as const) {
      await runCommitGate({
        repoRoot: root,
        baseBranch: 'main',
        config,
        exec,
        profile,
      });
    }
    expect(existsSync(path.join(stateDirectory(root), 'push-pass.json'))).toBe(
      false,
    );
    await push(exec);
    await runCommitGate({
      repoRoot: root,
      baseBranch: 'main',
      config,
      exec,
      profile: 'ci',
    });
    expect(eslintRuns()).toBe(4);
  });
});

/**
A recorded group of `src/a.ts` and `src/b.ts`, lines 1 to 3, as the Stop
gate keeps it under session `sid` (#287).
*/
const RECORDED_GROUP: RecordedGroup = {
  lineCount: 3,
  isReported: false,
  instances: [
    { file: 'src/a.ts', start: 1, end: 3, blob: 'OLD' },
    { file: 'src/b.ts', start: 1, end: 3, blob: 'SAME' },
  ],
};

/**
A Stop gate that runs `dupes` (moved to this rung) over a repo whose
changed file is `src/foo.ts`. Git answers `hashes` for `hash-object`, and
reports `src/a.ts` edited inside its span from blob OLD to NEW; fallow
reports `groups`; eslint reports one error when `isViolating`.
*/
function cloneStop(scenario: {
  hashes: Record<string, string>;
  groups: readonly object[];
  isViolating?: boolean;
}): StopGateOptions {
  mkdirSync(path.join(root, 'src'), { recursive: true });
  writeFileSync(path.join(root, 'src', 'a.ts'), 'one\nTWO\nthree\n');
  writeFileSync(path.join(root, 'src', 'b.ts'), 'one\ntwo\nthree\n');
  const answers: Record<string, string> = {
    'git diff --no-color --no-ext-diff -U0 OLD NEW':
      '@@ -2 +2 @@\n-two\n+TWO\n',
    'git cat-file -p OLD': 'one\ntwo\nthree\n',
    'fallow dupes --format json --quiet': JSON.stringify({
      kind: 'dupes',
      clone_groups: scenario.groups,
    }),
  };
  for (const [file, blob] of Object.entries(scenario.hashes)) {
    answers[`git hash-object -w -- ${file}`] = `${blob}\n`;
  }
  const exec = makeExec((line) => {
    const answer = answers[line];
    if (answer !== undefined) return ok(answer);
    if (line.includes('--git-path')) return ok('.git/index');
    if (line.includes('write-tree')) return ok('TREE1\n');
    if (line.includes('merge-base')) return ok('BASESHA\n');
    if (line.includes('--name-only')) return ok('src/foo.ts');
    if (line.includes('eslint'))
      return ok(scenario.isViolating === true ? eslintError() : '[]');
    if (line.includes('--showConfig'))
      return ok(JSON.stringify({ files: ['src/foo.ts'] }));
    return ok('');
  });
  return {
    ...options(exec),
    // A host offered the refactorer, as Claude Code is.
    config: { ...config, structuralFixer: 'guardrail-refactorer' },
    resolveBin: (tool) => tool,
    analyzers: { dupes: 'required' },
    analyzerRungs: { dupes: 'stop' },
  };
}

function seedCloneRecord(): void {
  saveCloneRecord(stateDirectory(root), 'sid', [RECORDED_GROUP]);
}

describe('runStopGate: the clone record, where dupes runs at this rung (#287)', () => {
  it('records the clone group it blocks on', async () => {
    const result = await runStopGate(
      cloneStop({
        hashes: { 'src/foo.ts': 'FOO', 'src/b.ts': 'SAME' },
        groups: [
          {
            line_count: 3,
            instances: [
              { file: 'src/foo.ts', start_line: 1, end_line: 3 },
              { file: 'src/b.ts', start_line: 1, end_line: 3 },
            ],
          },
        ],
      }),
    );

    expect(result.decision.outcome).toBe('delegate');
    expect(loadCloneRecord(stateDirectory(root), 'sid')).toEqual([
      {
        lineCount: 3,
        isReported: false,
        instances: [
          { file: 'src/foo.ts', start: 1, end: 3, blob: 'FOO' },
          { file: 'src/b.ts', start: 1, end: 3, blob: 'SAME' },
        ],
      },
    ]);
  });

  it('escalates a reshape to the main agent and writes only it to the manifest', async () => {
    seedCloneRecord();

    const { decision } = await runStopGate(
      cloneStop({
        hashes: { 'src/a.ts': 'NEW', 'src/b.ts': 'SAME' },
        groups: [],
        isViolating: true,
      }),
    );

    expect(decision.outcome).toBe('escalate');
    expect(decision.fixerAgent).toBeUndefined();
    expect(decision.message).toContain(
      '1 other finding(s) are not in that manifest.',
    );
    expect(
      readViolations(stateDirectory(root), 'sid').map(
        (violation) => violation.ruleId,
      ),
    ).toEqual(['guardrails/clone-reshaped', 'guardrails/clone-reshaped']);
    expect(
      loadCloneRecord(stateDirectory(root), 'sid').map(
        (group) => group.isReported,
      ),
    ).toEqual([true]);
  });

  it('deletes the record on a clean stop', async () => {
    seedCloneRecord();

    // The group is still reported, but outside the changed files: kept by
    // the check, and nothing blocks.
    const { decision } = await runStopGate(
      cloneStop({
        hashes: { 'src/a.ts': 'OLD', 'src/b.ts': 'SAME' },
        groups: [
          {
            line_count: 3,
            instances: [
              { file: 'src/a.ts', start_line: 1, end_line: 3 },
              { file: 'src/b.ts', start_line: 1, end_line: 3 },
            ],
          },
        ],
      }),
    );

    expect(decision.outcome).toBe('clean');
    expect(existsSync(path.join(stateDirectory(root), 'sid.clones.json'))).toBe(
      false,
    );
  });

  it('leaves the record alone on a cached clean tree, which runs no verify', async () => {
    const stop = cloneStop({ hashes: {}, groups: [] });
    await runStopGate(stop);
    seedCloneRecord();

    const { decision } = await runStopGate(stop);

    expect(decision.outcome).toBe('clean');
    expect(readDecisions(stateDirectory(root)).at(-1)?.cached).toBe(true);
    expect(loadCloneRecord(stateDirectory(root), 'sid')).toEqual([
      RECORDED_GROUP,
    ]);
  });
});

/**
A turn with one reshaped clone and one other blocking finding (#287
review): the first Stop hands the clone to the main agent and holds the
other finding back, and the retry decides on what is actually left rather
than releasing it.
*/
describe('runStopGate: findings held behind a clone-reshaped escalation (#287)', () => {
  const reshapedTurn = {
    hashes: { 'src/a.ts': 'NEW', 'src/b.ts': 'SAME' },
    groups: [],
    isViolating: true,
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('escalates first, saying one other finding is waiting', async () => {
    seedCloneRecord();

    const { decision } = await runStopGate(cloneStop(reshapedTurn));

    expect(decision.outcome).toBe('escalate');
    expect(decision.message).toContain(
      '1 other finding(s) are not in that manifest.',
    );
  });

  it('blocks the retry on the held-back finding once the clone is resolved', async () => {
    seedCloneRecord();
    await runStopGate(cloneStop(reshapedTurn));

    const { decision } = await runStopGate({
      ...cloneStop({ ...reshapedTurn, hashes: { 'src/a.ts': 'OLD' } }),
      isRetry: true,
    });

    expect(decision.outcome).toBe('delegate');
    expect(decision.block).toBe(true);
    expect(decision.fixerAgent).toBe('guardrail-fixer');
    expect(
      readViolations(stateDirectory(root), 'sid').map(
        (violation) => violation.ruleId,
      ),
    ).toEqual(['no-console']);
  });

  it('releases an untouched clone on the retry and still blocks on the held-back finding', async () => {
    const stderr: MockInstance<typeof process.stderr.write> = vi
      .spyOn(process.stderr, 'write')
      .mockReturnValue(true);
    seedCloneRecord();
    await runStopGate(cloneStop(reshapedTurn));

    const { decision } = await runStopGate({
      ...cloneStop(reshapedTurn),
      isRetry: true,
    });

    expect(stderr).toHaveBeenCalledWith(
      'guardrails: released 2 clone-reshaped finding(s) reported on the ' +
        'previous attempt: src/a.ts:1, src/b.ts:1\n',
    );
    expect(decision.outcome).toBe('delegate');
    expect(decision.block).toBe(true);
    expect(decision.fixerAgent).toBe('guardrail-fixer');
  });
});

/**
`stop`, with a gate lock to write its run-log row beside.
*/
function loggedStop(stop: StopGateOptions): Promise<StopGateResult> {
  return runStopGate({
    ...stop,
    mutationLock: {
      path: path.join(root, 'gate.lock'),
      config: {
        commitWaitSeconds: 60,
        pushWaitSeconds: 60,
        stopGraceSeconds: 1,
        minHoldSeconds: 1200,
      },
    },
  });
}

/**
The one row the stop turn wrote to the run log beside its gate lock.
*/
function onlyRow(): ReturnType<typeof parseRuns>[number] | undefined {
  const rows = parseRuns(
    readFileSync(runLogPath(path.join(root, 'gate.lock')), 'utf8'),
  );
  expect(rows).toHaveLength(1);
  return rows[0];
}

/**
The analyzers a run-log row says ran, in order.
*/
function ranTools(
  row: ReturnType<typeof parseRuns>[number] | undefined,
): string[] | undefined {
  return row?.kind === 'gate'
    ? row.analyzers?.ran.map(({ tool }) => tool)
    : undefined;
}

/**
The Stop rung's clone-evidence paths still write the run-log row #284 gave
every turn, saying what it checked: the reshape escalation and the clean
turn that clears the record return through arms #284 never saw (#287).
*/
describe('runStopGate: the run-log row on the clone-evidence paths (#287)', () => {
  it('writes the reshape escalation as a block that ran its analyzers', async () => {
    seedCloneRecord();

    const { decision } = await loggedStop(
      cloneStop({
        hashes: { 'src/a.ts': 'NEW', 'src/b.ts': 'SAME' },
        groups: [],
        isViolating: true,
      }),
    );

    expect(decision.outcome).toBe('escalate');
    const row = onlyRow();
    expect(row).toMatchObject({
      kind: 'gate',
      rung: 'stop',
      outcome: 'block',
      cached: false,
      clones: { judged: 1, reshaped: 2, released: 0 },
    });
    expect(row).toHaveProperty('diff');
    expect(ranTools(row)).toContain('dupes');
  });

  it('writes the clean turn that clears the record as a pass that ran its analyzers', async () => {
    seedCloneRecord();

    const { decision } = await loggedStop(
      cloneStop({
        hashes: { 'src/a.ts': 'OLD', 'src/b.ts': 'SAME' },
        groups: [
          {
            line_count: 3,
            instances: [
              { file: 'src/a.ts', start_line: 1, end_line: 3 },
              { file: 'src/b.ts', start_line: 1, end_line: 3 },
            ],
          },
        ],
      }),
    );

    expect(decision.outcome).toBe('clean');
    const row = onlyRow();
    expect(row).toMatchObject({
      kind: 'gate',
      rung: 'stop',
      outcome: 'pass',
      cached: false,
      clones: { judged: 0, reshaped: 0, released: 0 },
    });
    expect(row).toHaveProperty('diff');
    expect(ranTools(row)).toContain('dupes');
  });

  it('leaves the clone counts off a cached turn, which checked no record (#296)', async () => {
    const stop = cloneStop({ hashes: {}, groups: [] });
    await runStopGate(stop);
    seedCloneRecord();

    await loggedStop(stop);

    const row = onlyRow();
    expect(row).toMatchObject({ kind: 'gate', rung: 'stop', cached: true });
    expect(row).not.toHaveProperty('clones');
  });

  it('leaves the clone counts off a turn with no record to check (#296)', async () => {
    await loggedStop(cloneStop({ hashes: {}, groups: [] }));

    const row = onlyRow();
    expect(row).toMatchObject({ kind: 'gate', rung: 'stop', cached: false });
    expect(row).not.toHaveProperty('clones');
  });
});

/**
The Stop's scope-lock marker for session `sid`.
*/
function stopMarker(): string {
  return path.join(stateDirectory(root), 'sid.pre-fix.json');
}

/**
The rule ids session `sid`'s manifest holds.
*/
function manifestRules(): string[] {
  return readViolations(stateDirectory(root), 'sid').map(
    (violation) => violation.ruleId,
  );
}

/**
Each live claim as its owner, fixer and files.
*/
function claims(): string[][] {
  return loadLeases(stateDirectory(root)).map((lease) => [
    lease.owner,
    lease.fixerAgent,
    ...lease.files,
  ]);
}

/**
#287, step 7: at Stop a duplication finding goes to the refactorer first,
and the manifest, the marker, the claim and the loop state follow the plan.
*/
/**
What the refactorer added under the grant in the first Stop's loop.
*/
function addUnderTheGrant(): void {
  writeFileSync(path.join(root, 'src', 'shared.ts'), 'export {};\n');
  saveLoopAdditions(stateDirectory(root), 'sid', {
    created: ['src/shared.ts', 'src/gone.ts'],
    addedTo: ['src/b.ts'],
    isClosed: false,
  });
}

describe('runStopGate: a duplication finding is sequenced behind the refactorer (#287)', () => {
  const cloneTurn = {
    hashes: { 'src/foo.ts': 'FOO', 'src/b.ts': 'SAME' },
    groups: [
      {
        line_count: 3,
        instances: [
          { file: 'src/foo.ts', start_line: 1, end_line: 3 },
          { file: 'src/b.ts', start_line: 1, end_line: 3 },
        ],
      },
    ],
    isViolating: true,
  };

  /**
  The first Stop, then a retry with the structural ladder spent.
  */
  async function handedBack(): Promise<StopGateResult> {
    await runStopGate(cloneStop(cloneTurn));
    const directory = stateDirectory(root);
    saveSession(directory, 'sid', {
      ...loadSession(directory, 'sid'),
      attempts: 3,
    });
    return runStopGate({ ...cloneStop(cloneTurn), isRetry: true });
  }

  it('writes only the duplication findings, opens the marker, and claims their files', async () => {
    const { decision } = await runStopGate(cloneStop(cloneTurn));

    expect(decision.fixerAgent).toBe('guardrail-refactorer');
    expect(manifestRules()).toEqual([
      'fallow/code-duplication',
      'fallow/code-duplication',
    ]);
    expect(existsSync(stopMarker())).toBe(true);
    expect(claims()).toEqual([
      ['stop:sid', 'guardrail-refactorer', 'src/b.ts', 'src/foo.ts'],
    ]);
    expect(loadStructuralLoop(stateDirectory(root), 'sid')).toEqual({
      digest: expect.any(String),
      isHandedBack: false,
    });
    expect(readDecisions(stateDirectory(root)).at(-1)?.waiting).toBe(1);
  });

  it('closes the marker and the claim on the hand-back, and records it', async () => {
    const { decision } = await handedBack();

    expect(decision.outcome).toBe('escalate');
    expect(decision.fixerAgent).toBeUndefined();
    expect(manifestRules()).toEqual([
      'fallow/code-duplication',
      'fallow/code-duplication',
    ]);
    expect(existsSync(stopMarker())).toBe(false);
    expect(claims()).toEqual([]);
    expect(loadStructuralLoop(stateDirectory(root), 'sid')?.isHandedBack).toBe(
      true,
    );
  });

  it('hands the held finding to a fixer next, claiming only its file', async () => {
    await handedBack();

    const { decision } = await runStopGate({
      ...cloneStop(cloneTurn),
      isRetry: true,
    });

    expect(decision.fixerAgent).toBe('guardrail-fixer');
    expect(manifestRules()).toEqual(['no-console']);
    expect(existsSync(stopMarker())).toBe(true);
    expect(claims()).toEqual([['stop:sid', 'guardrail-fixer', 'src/foo.ts']]);
  });

  const ADDED_NOTE =
    ' This fix loop created: src/shared.ts; added lines to: src/b.ts.';

  it('starts a fresh record when it names the refactorer', async () => {
    await runStopGate(cloneStop(cloneTurn));

    expect(loadLoopAdditions(stateDirectory(root), 'sid')).toEqual({
      kind: 'record',
      record: { created: [], addedTo: [], isClosed: false },
    });
  });

  it('names what the loop added in the pointer, and claims the created file', async () => {
    await runStopGate(cloneStop(cloneTurn));
    addUnderTheGrant();

    const { decision } = await runStopGate({
      ...cloneStop(cloneTurn),
      isRetry: true,
    });

    expect(decision.fixerAgent).toBe('guardrail-refactorer');
    expect(decision.message.endsWith(ADDED_NOTE)).toBe(true);
    expect(claims()).toEqual([
      [
        'stop:sid',
        'guardrail-refactorer',
        'src/b.ts',
        'src/foo.ts',
        'src/gone.ts',
        'src/shared.ts',
      ],
    ]);
  });

  it('closes the record on the hand-back, and names what it added there', async () => {
    await runStopGate(cloneStop(cloneTurn));
    addUnderTheGrant();
    const directory = stateDirectory(root);
    saveSession(directory, 'sid', {
      ...loadSession(directory, 'sid'),
      attempts: 3,
    });

    const { decision } = await runStopGate({
      ...cloneStop(cloneTurn),
      isRetry: true,
    });

    expect(decision.outcome).toBe('escalate');
    expect(decision.message.endsWith(ADDED_NOTE)).toBe(true);
    expect(loadLoopAdditions(directory, 'sid')).toEqual({
      kind: 'record',
      record: {
        created: ['src/shared.ts', 'src/gone.ts'],
        addedTo: ['src/b.ts'],
        isClosed: true,
      },
    });
  });

  it('keeps the record open, and names it, once the clone is gone and other findings block', async () => {
    await runStopGate(cloneStop(cloneTurn));
    addUnderTheGrant();
    saveCloneRecord(stateDirectory(root), 'sid', []);

    const { decision } = await runStopGate({
      ...cloneStop({ hashes: {}, groups: [], isViolating: true }),
      isRetry: true,
    });

    expect(decision.fixerAgent).toBe('guardrail-fixer');
    expect(decision.message.endsWith(ADDED_NOTE)).toBe(true);
    expect(loadLoopAdditions(stateDirectory(root), 'sid')).toEqual({
      kind: 'record',
      record: {
        created: ['src/shared.ts', 'src/gone.ts'],
        addedTo: ['src/b.ts'],
        isClosed: false,
      },
    });
  });

  it('says nothing of a closed record on the block that follows', async () => {
    await handedBack();
    addUnderTheGrant();
    saveLoopAdditions(stateDirectory(root), 'sid', {
      created: ['src/shared.ts'],
      addedTo: [],
      isClosed: true,
    });

    const { decision } = await runStopGate({
      ...cloneStop(cloneTurn),
      isRetry: true,
    });

    expect(decision.block).toBe(true);
    expect(decision.message).not.toContain('This fix loop');
  });

  it('closes the record on a clean stop', async () => {
    await runStopGate(cloneStop(cloneTurn));
    addUnderTheGrant();
    saveCloneRecord(stateDirectory(root), 'sid', []);

    const { decision } = await runStopGate(
      cloneStop({ hashes: {}, groups: [] }),
    );

    expect(decision.outcome).toBe('clean');
    expect(decision.message).toBe('');
    expect(loadLoopAdditions(stateDirectory(root), 'sid')).toEqual({
      kind: 'record',
      record: {
        created: ['src/shared.ts', 'src/gone.ts'],
        addedTo: ['src/b.ts'],
        isClosed: true,
      },
    });
  });

  it('deletes the loop state on a clean stop', async () => {
    await runStopGate(cloneStop(cloneTurn));
    saveCloneRecord(stateDirectory(root), 'sid', []);

    const { decision } = await runStopGate(
      cloneStop({ hashes: {}, groups: [] }),
    );

    expect(decision.outcome).toBe('clean');
    expect(
      existsSync(path.join(stateDirectory(root), 'sid.structural.json')),
    ).toBe(false);
  });
});

/**
A lease of session `sid`'s Stop rung, granted and its fixer seen just now.
*/
function workingLease(over: Partial<FixerLease> = {}): FixerLease {
  const now = Date.now();
  return {
    owner: 'stop:sid',
    manifestPath: path.join('.guardrails', 'state', 'sid.last.json'),
    fixerAgent: 'guardrail-fixer',
    files: ['src/foo.ts'],
    grantedAt: now,
    deferrals: 0,
    lastSeenAt: now,
    ...over,
  };
}

function holdLeases(...held: FixerLease[]): void {
  const directory = stateDirectory(root);
  mkdirSync(directory, { recursive: true });
  saveLeases(directory, held);
}

const COMMIT_MANIFEST = path.join(
  '.guardrails',
  'state',
  'sid-commit.last.json',
);

/**
A lease of session `sid`'s commit rung, its refactorer seen just now.
*/
function commitLease(over: Partial<FixerLease> = {}): FixerLease {
  return workingLease({
    owner: 'commit:sid-commit',
    manifestPath: COMMIT_MANIFEST,
    fixerAgent: 'guardrail-refactorer',
    ...over,
  });
}

/**
`commitLease`, waited on just now.
*/
function waitedCommitLease(over: Partial<FixerLease> = {}): FixerLease {
  return commitLease({ waitedAt: Date.now(), ...over });
}

/**
Open session `sid`'s commit loop: its scope-lock marker.
*/
function openCommitMarker(): void {
  const directory = stateDirectory(root);
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, 'sid-commit.pre-fix.json'), '[]');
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

function decisionRows(): ReturnType<typeof readDecisions> {
  return readDecisions(stateDirectory(root));
}

const cleanExec = (): Exec => makeExec(() => ok(''));

/**
A gate that finds one eslint error, in `file`.
*/
function errorIn(file: string): Exec {
  return makeExec((line) => {
    if (line.includes('--name-only')) return ok(file);
    if (line.includes('--others') || line.includes('diff')) return ok('');
    if (line.includes('eslint'))
      return ok(
        JSON.stringify([
          {
            filePath: path.join(root, file),
            messages: [
              { ruleId: 'no-console', severity: 2, message: 'x', line: 2 },
            ],
          },
        ]),
      );
    if (line.includes('--showConfig'))
      return ok(JSON.stringify({ files: [file] }));
    return ok('');
  });
}

/**
#287, decisions 29 and 30: while a fixer of this session is in flight the
Stop rung lets the turn end and moves nothing, so a turn that ends mid-fix
cannot re-ladder, release or close the loop under its own fixer.
*/
describe('runStopGate stands down while a fixer of this session is in flight (decision 29)', () => {
  it('lets the turn end, runs nothing and moves nothing while the host lists a fixer', async () => {
    await runStopGate(options(blockingExec()));
    const before = stateFiles();
    const { exec, calls } = recordingExec(() => ok(''));

    const result = await runStopGate({
      ...options(exec),
      fixersInFlight: { listed: ['guardrails-plugin:guardrail-refactorer'] },
    });

    expect(result).toMatchObject({
      decision: { outcome: 'wait', block: false, message: '' },
      auditFindings: [],
      advisories: [],
      waitFor: undefined,
      manifestPath: path.join('.guardrails', 'state', 'sid.last.json'),
    });
    expect(calls).toEqual([]);
    // The manifest, the session, the marker and the claim, byte for byte.
    expect(stateFiles()).toEqual(before);
    expect(before).toHaveProperty(['sid.pre-fix.json']);
    expect(decisionRows()).toHaveLength(2);
    expect(decisionRows()[1]).toMatchObject({
      rung: 'stop',
      session: 'sid',
      outcome: 'wait',
      fixer: 'guardrails-plugin:guardrail-refactorer',
      attempt: 0,
      violations: 0,
    });
  });

  it('stands down on a lease seen working when the host lists no tasks', async () => {
    holdLeases(workingLease());
    const { exec, calls } = recordingExec(() => ok(''));

    const { decision } = await runStopGate({
      ...options(exec),
      fixersInFlight: { listed: undefined },
    });

    expect(decision).toMatchObject({
      outcome: 'wait',
      block: false,
      message: '',
    });
    expect(calls).toEqual([]);
    expect(decisionRows()).toEqual([
      expect.objectContaining({ outcome: 'wait', fixer: 'guardrail-fixer' }),
    ]);
  });

  it.each([
    [
      'last seen too long ago',
      { lastSeenAt: Date.now() - FIXER_IDLE_MS - 1000 },
    ],
    ['past its TTL', { grantedAt: Date.now() - LEASE_TTL_MS }],
    // On files of its own: one this block names is another rung's claim,
    // which defers (#348).
    ['of another session', { owner: 'stop:other', files: ['src/other.ts'] }],
    ['whose fixer reported', { isReported: true }],
  ])(
    'gates as today on a lease %s when the host lists no tasks',
    async (_name, over) => {
      holdLeases(workingLease(over));

      const { decision } = await runStopGate({
        ...options(blockingExec()),
        fixersInFlight: { listed: undefined },
      });

      expect(decision.outcome).toBe('delegate');
    },
  );

  it('neither reports nor answers a wait when the host lists no tasks and no fixer is seen', async () => {
    const held = waitedCommitLease({
      lastSeenAt: Date.now() - FIXER_IDLE_MS - 1000,
    });
    holdLeases(held);
    openCommitMarker();

    const { decision } = await runStopGate({
      ...options(cleanExec()),
      fixersInFlight: { listed: undefined },
    });

    expect(decision.outcome).toBe('clean');
    expect(leases()).toEqual([held]);
  });

  it('gates as today on a host that reports nothing, whatever the leases say', async () => {
    holdLeases(workingLease());

    const { decision } = await runStopGate(options(blockingExec()));

    expect(decision.outcome).toBe('delegate');
  });

  it('marks the session’s leases reported when the host lists no fixer, then gates', async () => {
    const other = workingLease({
      owner: 'stop:other',
      manifestPath: path.join('.guardrails', 'state', 'other.last.json'),
      files: ['src/other.ts'],
    });
    const held = commitLease();
    holdLeases(held, other);
    // An open loop, so only the missing wait keeps this from the hand-back.
    openCommitMarker();

    const { decision } = await runStopGate({
      ...options(cleanExec()),
      fixersInFlight: { listed: [] },
    });

    expect(decision.outcome).toBe('clean');
    expect(leases()).toEqual([{ ...held, isReported: true }, other]);
  });

  it('writes no claims file when the session holds none and the host lists no fixer', async () => {
    await runStopGate({
      ...options(cleanExec()),
      fixersInFlight: { listed: [] },
    });

    expect(existsSync(leasesFile(stateDirectory(root)))).toBe(false);
  });

  it('says once that the fixer a commit waited on has finished', async () => {
    holdLeases(waitedCommitLease());
    openCommitMarker();
    const { exec, calls } = recordingExec(() => ok(''));

    const { decision } = await runStopGate({
      ...options(exec),
      fixersInFlight: { listed: [] },
    });

    expect(decision).toMatchObject({
      outcome: 'wait',
      block: true,
      message: `The guardrail-refactorer given ${COMMIT_MANIFEST} has finished. Commit again.`,
    });
    expect(calls).toEqual([]);
    expect(decisionRows()).toEqual([
      expect.objectContaining({
        outcome: 'wait',
        fixer: 'guardrail-refactorer',
      }),
    ]);
    expect(leases()[0]).toMatchObject({ isReported: true });
    expect(leases()[0]).not.toHaveProperty('waitedAt');

    const next = await runStopGate({
      ...options(cleanExec()),
      fixersInFlight: { listed: [] },
    });
    expect(next.decision.outcome).toBe('clean');
  });

  it.each([
    ['its loop has closed', waitedCommitLease(), false],
    [
      'the wait was another session’s',
      waitedCommitLease({ owner: 'commit:other-commit' }),
      true,
    ],
  ])('gates as today when %s', async (_name, held, isMarkerOpen) => {
    holdLeases(held);
    if (isMarkerOpen) {
      openCommitMarker();
      writeFileSync(
        path.join(stateDirectory(root), 'other-commit.pre-fix.json'),
        '[]',
      );
    }

    const { decision } = await runStopGate({
      ...options(cleanExec()),
      fixersInFlight: { listed: [] },
    });

    expect(decision.outcome).toBe('clean');
  });

  it('keeps the Stop loop open under its fixer while a commit loop is open too', async () => {
    // Findings 1 and 2: two open manifests, and a retry while the Stop fixer
    // works. Gating it would close the Stop loop, deleting its marker and,
    // with it, the fixer's check line.
    await runStopGate(options(errorIn('src/foo.ts')));
    await runCommitGate({ ...blockedOptions(), exec: errorIn('src/other.ts') });
    const stopLine = fixerCheckLine(
      path.join('.guardrails', 'state', 'sid.last.json'),
    );

    await runStopGate({
      ...options(cleanExec()),
      isRetry: true,
      fixersInFlight: { listed: ['guardrail-fixer'] },
    });

    expect(existsSync(stopMarker())).toBe(true);
    expect(collectSessionScope([root], 'sid', Date.now()).checkLines).toContain(
      stopLine,
    );
  });
});

function stopRows(): ReturnType<typeof readDecisions> {
  return decisionRows().filter((row) => row.rung === 'stop');
}

/**
#348: a Stop where the host lists no fixer in flight, on a lease no fixer
has stamped since the last block, is a pointer never acted on. It is
re-issued uncharged, and a deferral to another rung's fixer is charged
nothing either.
*/
describe('runStopGate: a block no fixer acted on is not charged (#348)', () => {
  const noneListed = { listed: [] };

  it('re-issues the pointer when the host lists none and the lease is unstamped', async () => {
    await runStopGate({ ...options(stuckExec()), fixersInFlight: noneListed });

    const { decision } = await runStopGate({
      ...options(stuckExec()),
      isRetry: true,
      fixersInFlight: noneListed,
    });

    expect(decision.outcome).toBe('delegate');
    expect(decision.message).toContain(
      'No guardrail-fixer has run since the last block.',
    );
    expect(decision.message).not.toContain('still running');
    expect(loadSession(stateDirectory(root), 'sid').attempts).toBe(1);
    expect(stopRows()[1]).toMatchObject({ attempt: 1, reissued: true });
    expect(leases()).toEqual([
      expect.not.objectContaining({ lastSeenAt: expect.any(Number) }),
    ]);
  });

  it('reads only its own lease, not another session’s stamped one', async () => {
    await runStopGate({ ...options(stuckExec()), fixersInFlight: noneListed });
    holdLeases(
      workingLease({ owner: 'stop:other', files: ['src/other.ts'] }),
      ...leases(),
    );

    const { decision } = await runStopGate({
      ...options(stuckExec()),
      isRetry: true,
      fixersInFlight: noneListed,
    });

    expect(decision.message).toContain(
      'No guardrail-fixer has run since the last block.',
    );
    expect(loadSession(stateDirectory(root), 'sid').attempts).toBe(1);
  });

  it('charges as today when a fixer stamped the lease since the block', async () => {
    await runStopGate({ ...options(stuckExec()), fixersInFlight: noneListed });
    holdLeases(...leases().map((lease) => ({ ...lease, lastSeenAt: 1 })));

    const { decision } = await runStopGate({
      ...options(stuckExec()),
      isRetry: true,
      fixersInFlight: noneListed,
    });

    expect(decision.message).toContain('still running');
    expect(loadSession(stateDirectory(root), 'sid').attempts).toBe(2);
  });

  it('charges as today when the host sends no list (Codex, Copilot)', async () => {
    await runStopGate({
      ...options(stuckExec()),
      fixersInFlight: { listed: undefined },
    });

    const { decision } = await runStopGate({
      ...options(stuckExec()),
      isRetry: true,
      fixersInFlight: { listed: undefined },
    });

    expect(decision.message).toContain('still running');
    expect(loadSession(stateDirectory(root), 'sid').attempts).toBe(2);
  });

  it('walks a session that never spawns to release in seven Stops, never saying "still running" (run A)', async () => {
    const decisions: GateDecision[] = [];
    for (let stop = 0; stop < 7; stop += 1) {
      const { decision } = await runStopGate({
        ...options(stuckExec()),
        isRetry: stop > 0,
        fixersInFlight: noneListed,
      });
      decisions.push(decision);
    }

    expect(decisions.map((decision) => decision.outcome)).toEqual([
      'delegate',
      'delegate',
      'delegate',
      'delegate',
      'delegate',
      'escalate',
      'release',
    ]);
    expect(stopRows().map((row) => row.attempt)).toEqual([1, 1, 1, 2, 3, 4, 0]);
    for (const decision of decisions) {
      expect(decision.message).not.toContain('still running');
    }
  });

  it('defers to the commit rung’s fixer uncharged, then delegates at attempt 1 (run B)', async () => {
    await runCommitGate(blockedOptions());
    const holder = leases()[0]?.fixerAgent;

    const deferred = await runStopGate({
      ...options(blockingExec()),
      fixersInFlight: noneListed,
    });
    const next = await runStopGate({
      ...options(blockingExec()),
      isRetry: true,
      fixersInFlight: noneListed,
    });

    expect(deferred.decision.outcome).toBe('defer');
    expect(next.decision.outcome).toBe('delegate');
    expect(next.decision.message).toContain(
      'Spawn the guardrail-fixer subagent',
    );
    expect(stopRows()).toEqual([
      expect.objectContaining({ outcome: 'defer', attempt: 0, fixer: holder }),
      expect.objectContaining({ outcome: 'delegate', attempt: 1 }),
    ]);
  });

  it('keeps the fix loop open on a defer, and logs it as a block', async () => {
    await runCommitGate(blockedOptions());

    const { decision } = await loggedStop(options(blockingExec()));

    expect(decision.outcome).toBe('defer');
    expect(existsSync(stopMarker())).toBe(true);
    expect(onlyRow()).toMatchObject({ rung: 'stop', outcome: 'block' });
  });
});
