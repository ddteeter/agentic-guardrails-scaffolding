import { describe, expect, it } from 'vitest';

import { fixerCheckLine } from '../src/fixer-check-line.js';
import {
  foregroundWait,
  foregroundWaitDenial,
  withoutQuotedText,
} from '../src/foreground-wait.js';
import { LAUNCHER } from '../src/launcher.js';

const LIMIT = 120;

describe('foregroundWait: the waits it names', () => {
  it.each([
    ['gh pr checks 12 --watch', 'gh pr checks --watch'],
    ['gh pr checks --watch', 'gh pr checks --watch'],
    [
      'gh  pr  checks 12 --interval 30 --watch --fail-fast',
      'gh pr checks --watch',
    ],
    ['cd x && gh pr checks --watch', 'gh pr checks --watch'],
    ['gh run watch 123', 'gh run watch'],
    ['gh run watch', 'gh run watch'],
    [
      'until ! kill -0 4242; do sleep 20; done',
      'a wait loop on kill -0 or pgrep',
    ],
    [
      'while kill -0 $pid 2>/dev/null; do sleep 5; done',
      'a wait loop on kill -0 or pgrep',
    ],
    [
      'while kill  -0 $pid; do sleep 5; done',
      'a wait loop on kill -0 or pgrep',
    ],
    [
      'while pgrep -f vitest >/dev/null; do sleep 5; done',
      'a wait loop on kill -0 or pgrep',
    ],
    [
      'echo start\nuntil  ! pgrep x\ndo sleep 1; done',
      'a wait loop on kill -0 or pgrep',
    ],
    ['sleep 600', 'sleep 600'],
    ['sleep 121', 'sleep 121'],
    ['sleep 3m', 'sleep 3m'],
    ['sleep 1h', 'sleep 1h'],
    ['sleep 1d', 'sleep 1d'],
    ['sleep 120.5', 'sleep 120.5'],
    ['npm test; sleep 300', 'sleep 300'],
    ['while true; do sleep 300; done', 'sleep 300'],
    ['if x; then sleep 300; fi', 'sleep 300'],
    ['guardrails ship', 'guardrails ship'],
    ['npx guardrails-core ship --body-file=pr.md', 'guardrails ship'],
    [
      'node ./node_modules/guardrails-core/dist/cli.mjs ship',
      'guardrails ship',
    ],
    [
      'node -e "import(\'guardrails-core/cli\')" guardrails ship',
      'guardrails ship',
    ],
    ['guardrails ship; echo --help', 'guardrails ship'],
    ['guardrails ship | grep -h x', 'guardrails ship'],
    ['guardrails ship && guardrails ship --help', 'guardrails ship'],
    ['guardrails ship --help && guardrails ship', 'guardrails ship'],
    ['guardrails ship --helpful', 'guardrails ship'],
    ['guardrails ship --body-file="--help"', 'guardrails ship'],
    ['gh run watch --helpful', 'gh run watch'],
    ['gh run watch --help && gh run watch 123', 'gh run watch'],
    ['gh run watch 123; gh run watch -h', 'gh run watch'],
    ['gh run watch 123 | grep -h x', 'gh run watch'],
    [
      'gh pr checks 12 --watch; gh pr checks --watch --help',
      'gh pr checks --watch',
    ],
    [
      'gh pr checks --watch -h; gh pr checks 12 --watch',
      'gh pr checks --watch',
    ],
    ['gh pr checks 12 --watch --helpful', 'gh pr checks --watch'],
    ['gh pr checks 12 --watch | grep -h x', 'gh pr checks --watch'],
  ])('names %j', (command, expected) => {
    expect(foregroundWait(command, LIMIT)).toBe(expected);
  });
});

describe('foregroundWait: what it leaves alone', () => {
  it.each([
    'gh pr checks 12',
    'gh pr checks 12 --json name,bucket',
    'gh pr checks 12; echo --watch',
    'gh run list',
    'gh run view 123 --log',
    'sleep 120',
    'sleep 2m',
    'sleep 5',
    'sleep 0.5',
    'kill -0 4242',
    'pgrep -f vitest',
    'until make; do echo retry; done',
    'while read line; do echo "$line"; done',
    'while x; do kill -0 1; done',
    'echo sleep 600',
    'git commit -m "sleep 600"',
    'git commit -m "x; gh pr checks --watch"',
    "echo 'until ! kill -0 1; do sleep 20; done'",
    'git commit -m "then guardrails ship"',
    'echo guardrails ship it',
    'guardrails shipping',
    'notguardrails ship',
    "cat > notes.md <<'EOF'\nsleep 600\ngh run watch\nEOF",
    'mysleep 600',
    'sleep 600x',
    'guardrails ship --help',
    'npx guardrails ship -h',
    'npx guardrails-core ship --body-file=pr.md --help',
    'node ./node_modules/guardrails-core/dist/cli.mjs ship -h | head',
    'gh run watch --help',
    'gh run watch -h',
    'gh run watch 123 --help | head',
    'gh pr checks --watch --help',
    'gh pr checks 12 -h --watch',
    'gh pr checks 12; gh pr checks --watch --help',
  ])('allows %j', (command) => {
    expect(foregroundWait(command, LIMIT)).toBeUndefined();
  });

  it('follows the configured threshold', () => {
    expect(foregroundWait('sleep 60', 30)).toBe('sleep 60');
    expect(foregroundWait('sleep 600', 900)).toBeUndefined();
  });

  it('adds the minutes and hours up', () => {
    expect(foregroundWait('sleep 2m', 119)).toBe('sleep 2m');
    expect(foregroundWait('sleep 2m', 120)).toBeUndefined();
    expect(foregroundWait('sleep 1h', 3599)).toBe('sleep 1h');
    expect(foregroundWait('sleep 1h', 3600)).toBeUndefined();
    expect(foregroundWait('sleep 1d', 86_399)).toBe('sleep 1d');
    expect(foregroundWait('sleep 1d', 86_400)).toBeUndefined();
    expect(foregroundWait('sleep 100s', 99)).toBe('sleep 100s');
    expect(foregroundWait('sleep 100s', 100)).toBeUndefined();
  });
});

describe('withoutQuotedText', () => {
  it('keeps the quotes and drops what is between them', () => {
    expect(withoutQuotedText(`a "b c" d 'e f' g`)).toBe(`a "" d '' g`);
  });

  it('honours a backslash outside single quotes', () => {
    expect(withoutQuotedText(String.raw`a \" b "c \" d" e`)).toBe(
      String.raw`a \" b "" e`,
    );
  });

  it('reads a backslash literally inside single quotes', () => {
    expect(withoutQuotedText(String.raw`'a\' b`)).toBe(`'' b`);
  });

  it('reads an escaped quote or backslash outside quotes', () => {
    expect(withoutQuotedText(String.raw`\'b' c`)).toBe(String.raw`\'b'`);
    expect(withoutQuotedText(String.raw`\"b" c`)).toBe(String.raw`\"b"`);
    expect(withoutQuotedText(String.raw`\\"b" c`)).toBe(String.raw`\\"" c`);
  });

  it('skips any escaped character inside double quotes', () => {
    expect(withoutQuotedText(String.raw`"a\ b" c`)).toBe('"" c');
  });

  it('drops an unterminated single-quoted tail', () => {
    expect(withoutQuotedText("a 'b c")).toBe("a '");
  });

  it('drops an unterminated tail', () => {
    expect(withoutQuotedText('a "b c')).toBe('a "');
    expect(withoutQuotedText('a "')).toBe('a "');
    expect(withoutQuotedText("a '")).toBe("a '");
  });
});

describe('foregroundWait: a command that starts itself detached', () => {
  it.each([
    'nohup npx guardrails ship --body-file=pr.md > ship.log 2>&1 &',
    'setsid gh run watch 99 > watch.log 2>&1 &',
    'nohup sh -c "until ! kill -0 4242; do sleep 20; done" &',
    'cd x && nohup gh pr checks --watch &',
    'git push; nohup npx guardrails ship &',
    'nohup sleep 600 &',
  ])('is not a wait: %j', (command) => {
    expect(foregroundWait(command, LIMIT)).toBeUndefined();
  });

  it.each([
    ['gh run watch 99 &', 'gh run watch'],
    ['npx guardrails ship > ship.log 2>&1 &', 'guardrails ship'],
    ['sleep 600 &', 'sleep 600'],
    ['nohup true & gh run watch 99', 'gh run watch'],
    ['nohup true && sleep 600', 'sleep 600'],
  ])('a bare background is still a wait: %j', (command, wait) => {
    expect(foregroundWait(command, LIMIT)).toBe(wait);
  });

  // Review of #128: any leading word used to hide a wait from command
  // position, so a wrapper that detaches nothing let it through.
  it.each([
    ['nice sleep 600 &', 'sleep 600'],
    ['nice -n 10 gh run watch 99', 'gh run watch'],
    ['time gh run watch 99 &', 'gh run watch'],
    ['time -p sleep 600', 'sleep 600'],
    ['env FOO=1 gh pr checks 42 --watch', 'gh pr checks --watch'],
    ['GH_PAGER= gh run watch 99', 'gh run watch'],
    ['command sleep 600', 'sleep 600'],
    ['exec gh run watch 99', 'gh run watch'],
    ['timeout 3600 gh pr checks 42 --watch', 'gh pr checks --watch'],
    ['caffeinate -i npx guardrails ship', 'guardrails ship'],
    [`${LAUNCHER} ship --body-file=pr.md`, 'guardrails ship'],
    ['npx --yes --quiet guardrails-core ship', 'guardrails ship'],
    ['do nice sleep 600', 'sleep 600'],
  ])('sees through a wrapper that detaches nothing: %j', (command, wait) => {
    expect(foregroundWait(command, LIMIT)).toBe(wait);
  });

  it.each([
    ['nohup gh run watch 99', 'gh run watch'],
    ['nohup gh run watch 99 > w.log 2>&1', 'gh run watch'],
    ['setsid sleep 600', 'sleep 600'],
    ['nohup sleep 600 && echo done', 'sleep 600'],
  ])('nohup/setsid without a trailing & still waits: %j', (command, wait) => {
    expect(foregroundWait(command, LIMIT)).toBe(wait);
  });

  // Second review of #128: nohup covers its own command only, so a wait
  // later in the pipe or chain is still attached even with one trailing &.
  it.each([
    ['nohup true | gh run watch 99 &', 'gh run watch'],
    ['nohup true && gh run watch 99 &', 'gh run watch'],
    ['nohup true || sleep 600 &', 'sleep 600'],
    ['setsid true | npx guardrails ship &', 'guardrails ship'],
  ])('a wait chained after a nohup is still a wait: %j', (command, wait) => {
    expect(foregroundWait(command, LIMIT)).toBe(wait);
  });

  it.each([
    'nohup nice sleep 600 &',
    'nohup gh run watch 99 >w.log 2>&1 & echo started',
    'nohup gh run watch 99 &\necho started',
    'setsid gh run watch 99 &;',
    'env FOO=1 nohup gh run watch 99 &',
    'GH_PAGER= nice nohup sleep 600 > s.log 2>&1 &',
  ])('is not a wait once nohup/setsid and & both cover it: %j', (command) => {
    expect(foregroundWait(command, LIMIT)).toBeUndefined();
  });
});

describe('foregroundWaitDenial: per host', () => {
  it('tells Claude to background and end the turn', () => {
    expect(foregroundWaitDenial('sleep 600')).toContain('run_in_background');
    expect(foregroundWaitDenial('sleep 600', 'claude')).toContain(
      'end your turn',
    );
  });

  it.each(['codex', 'copilot'] as const)('tells %s to detach', (dialect) => {
    const text = foregroundWaitDenial('sleep 600', dialect);
    expect(text).toContain('sleep 600 waits inside the agent');
    expect(text).toContain('nohup');
    expect(text).toContain('write its outcome to a file');
    expect(text).not.toContain('run_in_background');
    expect(text.split('\n').length).toBeLessThanOrEqual(3);
  });

  // Review of #128: only `guardrails ship` writes ship-status.json, so only
  // its denial may point there.
  it.each(['codex', 'copilot'] as const)(
    'points %s at ship-status.json for guardrails ship alone',
    (dialect) => {
      expect(foregroundWaitDenial('guardrails ship', dialect)).toContain(
        '.guardrails/state/ship-status.json',
      );
      expect(foregroundWaitDenial('gh run watch', dialect)).not.toContain(
        'ship-status.json',
      );
    },
  );
});

describe('foregroundWait: the fixer-check line (#287)', () => {
  it('leaves the one line a confined fixer may run alone', () => {
    const line = fixerCheckLine('.guardrails/state/abc-commit.last.json');
    expect(line).toBeDefined();
    expect(foregroundWait(line ?? '', 30)).toBeUndefined();
  });
});

it('distinguishes the detached Codex worker from foreground commands', () => {
  const cli = 'node ./node_modules/guardrails-core/dist/cli.mjs';
  const job =
    cli + ' codex-run --background -- ' + cli + ' ship --body-file=pr.md';
  expect(foregroundWait(job, LIMIT)).toBeUndefined();
  expect(foregroundWait(job + ' && sleep 600', LIMIT)).toBe('sleep 600');
  expect(foregroundWait(job.replace(' --background', ''), LIMIT)).toBe(
    'guardrails ship',
  );
  expect(foregroundWait(`${LAUNCHER} codex-run -- gh run watch 4`, LIMIT)).toBe(
    'gh run watch',
  );
  expect(foregroundWaitDenial('sleep 600', 'codex')).toContain(
    'codex-run --check',
  );
  expect(foregroundWaitDenial('sleep 600', 'copilot')).not.toContain(
    'codex-run',
  );
});
