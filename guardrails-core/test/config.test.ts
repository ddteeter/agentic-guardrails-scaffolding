import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  defaultConfig,
  loadConfig,
  mcpToolParts,
  seedSettingsOf,
  parseSanctionsJson,
  readConfigText,
  toGateConfig,
} from '../src/config.js';

let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'guardrails-config-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('defaultConfig', () => {
  it('is solo/warn with the documented thresholds', () => {
    expect(defaultConfig()).toMatchObject({
      baseBranch: 'main',
      maxAttempts: 3,
      recurThreshold: 3,
      graduationThreshold: 3,
      distribution: 'solo',
      enforcement: 'warn',
      fastFixer: 'guardrail-fixer',
      thoroughFixer: 'guardrail-fixer-thorough',
      structuralFixer: 'guardrail-refactorer',
      looseRules: [],
    });
  });

  it('grants no exemptions of either kind by default', () => {
    // Stated as its own case because it is the one default that would be
    // ACTIVELY dangerous to get wrong: a seeded grant is an exemption nobody
    // asked for and nobody reviewed.
    expect(defaultConfig().sanctionedSuppressions).toEqual([]);
    expect(defaultConfig().sanctionedFiles).toEqual([]);
  });

  it('defaults the Copilot model knobs to undefined', () => {
    const config = defaultConfig();
    expect(config.copilotFastModel).toBeUndefined();
    expect(config.copilotThoroughModel).toBeUndefined();
  });
});

describe('loadConfig', () => {
  it('returns defaults when no config file exists', () => {
    expect(loadConfig(root)).toEqual(defaultConfig());
  });

  it('merges file values over defaults', () => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({
        baseBranch: 'develop',
        maxAttempts: 5,
        enforcement: 'block',
      }),
    );
    const config = loadConfig(root);
    expect(config.baseBranch).toBe('develop');
    expect(config.maxAttempts).toBe(5);
    expect(config.enforcement).toBe('block');
    // Unspecified fields keep their defaults.
    expect(config.recurThreshold).toBe(3);
    expect(config.fastFixer).toBe('guardrail-fixer');
  });

  it('reads a repo-named structural fixer (#287)', () => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({ structuralFixer: 'house-refactorer' }),
    );
    expect(loadConfig(root).structuralFixer).toBe('house-refactorer');
  });

  it('falls back to the default structural fixer when the value is not a string', () => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({ structuralFixer: 42 }),
    );
    expect(loadConfig(root).structuralFixer).toBe('guardrail-refactorer');
  });

  it('sets the Copilot model knobs when present as strings', () => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({
        copilotFastModel: 'fast-model-id',
        copilotThoroughModel: 'thorough-model-id',
      }),
    );
    const config = loadConfig(root);
    expect(config.copilotFastModel).toBe('fast-model-id');
    expect(config.copilotThoroughModel).toBe('thorough-model-id');
  });

  it('leaves the Copilot model knobs unset when absent or wrongly typed', () => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({ copilotFastModel: 42 }),
    );
    const config = loadConfig(root);
    expect(config.copilotFastModel).toBeUndefined();
    expect(config.copilotThoroughModel).toBeUndefined();
  });

  it('ignores a corrupt config file and falls back to defaults', () => {
    writeFileSync(path.join(root, 'guardrails.config.json'), '{ not json');
    expect(loadConfig(root)).toEqual(defaultConfig());
  });

  it('ignores unknown keys and wrongly-typed values', () => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({ maxAttempts: 'lots', bogus: true }),
    );
    expect(loadConfig(root).maxAttempts).toBe(3);
  });

  it('reads looseRules as a string array, dropping non-strings', () => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({ looseRules: ['house/no-raw-sql', 42, null] }),
    );
    expect(loadConfig(root).looseRules).toEqual(['house/no-raw-sql']);
  });

  it('falls back to an empty looseRules when the value is not an array', () => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({ looseRules: 'nope' }),
    );
    expect(loadConfig(root).looseRules).toEqual([]);
  });
});

describe('toGateConfig', () => {
  it('projects the core fields onto the gate config shape', () => {
    expect(toGateConfig(defaultConfig(), 'claude')).toMatchObject({
      maxAttempts: 3,
      recurThreshold: 3,
      graduationThreshold: 3,
      fastFixer: 'guardrail-fixer',
      thoroughFixer: 'guardrail-fixer-thorough',
      structuralFixer: 'guardrail-refactorer',
    });
  });

  it('offers the structural fixer to Claude and Codex', () => {
    const config = { ...defaultConfig(), structuralFixer: 'house-refactorer' };
    expect(toGateConfig(config, 'claude').structuralFixer).toBe(
      'house-refactorer',
    );
    expect(toGateConfig(config, 'codex').structuralFixer).toBe(
      'house-refactorer',
    );
  });

  it('does not offer the structural fixer to Copilot (#287, 2a decision 5)', () => {
    const gate = toGateConfig(defaultConfig(), 'copilot');
    expect(gate).not.toHaveProperty('structuralFixer');
    expect(gate.thoroughFixer).toBe('guardrail-fixer-thorough');
  });

  it('builds an isLoose predicate from built-in defaults plus repo looseRules', () => {
    const gate = toGateConfig(
      { ...defaultConfig(), looseRules: ['house/x'] },
      'claude',
    );
    expect(gate.isLoose?.({ ruleId: 'vitest/expect-expect' } as never)).toBe(
      true,
    );
    expect(gate.isLoose?.({ ruleId: 'house/x' } as never)).toBe(true);
    expect(gate.isLoose?.({ ruleId: 'no-console' } as never)).toBe(false);
  });
});

/**
Write a repo config file into the per-test temp root.
*/
function writeConfig(contents: string): void {
  writeFileSync(path.join(root, 'guardrails.config.json'), contents);
}

describe('loadConfig mutation-hardening', () => {
  it('defaults sanctionedSuppressions to an empty list', () => {
    expect(defaultConfig().sanctionedSuppressions).toEqual([]);
  });

  it('rejects a top-level value that is not a plain object', () => {
    // Kills the isRecord mutants: arrays and null are objects to `typeof`, and
    // a bypassed guard would dereference them.
    writeConfig('null');
    expect(loadConfig(root)).toEqual(defaultConfig());
    writeConfig('[1,2,3]');
    expect(loadConfig(root)).toEqual(defaultConfig());
    writeConfig('"a string"');
    expect(loadConfig(root)).toEqual(defaultConfig());
  });

  it('falls back when an enum-valued field is outside its allowed set', () => {
    // Kills the `allowed && !allowed.includes(...)` mutant and the
    // `['solo','team']` -> `[]` mutant (an empty allowlist rejects everything).
    // `enforcement` is deliberately NOT in this test: it does not fall back on
    // a bad value — see the "enforcement" describe below.
    writeConfig(JSON.stringify({ distribution: 'enterprise' }));
    expect(loadConfig(root).distribution).toBe('solo');
    // ...while a legitimate non-default value IS honoured.
    writeConfig(JSON.stringify({ distribution: 'team', enforcement: 'block' }));
    expect(loadConfig(root)).toMatchObject({
      distribution: 'team',
      enforcement: 'block',
    });
  });

  describe('enforcement', () => {
    it('defaults to warn when the field is absent', () => {
      writeConfig(JSON.stringify({ baseBranch: 'main' }));
      expect(loadConfig(root).enforcement).toBe('warn');
    });

    it('honours both valid values', () => {
      writeConfig(JSON.stringify({ enforcement: 'warn' }));
      expect(loadConfig(root).enforcement).toBe('warn');
      writeConfig(JSON.stringify({ enforcement: 'block' }));
      expect(loadConfig(root).enforcement).toBe('block');
    });

    it('blocks — not warns — on a value that is present but invalid', () => {
      // A field the author typed and got wrong must never be what silently
      // turns the commit gate advisory.
      for (const value of ['Block', 'blocked', true, 0]) {
        writeConfig(JSON.stringify({ enforcement: value }));
        expect(loadConfig(root).enforcement).toBe('block');
      }
    });
  });

  it('rejects non-finite and non-number thresholds', () => {
    // Kills the `typeof === 'number' && Number.isFinite(...)` mutants.
    writeConfig(JSON.stringify({ maxAttempts: '5' }));
    expect(loadConfig(root).maxAttempts).toBe(3);
    writeConfig('{"maxAttempts": 1e999}'); // JSON for Infinity
    expect(loadConfig(root).maxAttempts).toBe(3);
  });

  it('omits the optional copilot model keys when absent or wrongly typed', () => {
    // Kills the `typeof raw.copilotThoroughModel === 'string'` -> true mutant.
    writeConfig(JSON.stringify({ copilotThoroughModel: 42 }));
    const config = loadConfig(root);
    expect(Object.hasOwn(config, 'copilotThoroughModel')).toBe(false);
    expect(Object.hasOwn(config, 'copilotFastModel')).toBe(false);
  });

  it('yields an empty sanction list when the field is not an array', () => {
    writeConfig(JSON.stringify({ sanctionedSuppressions: 'nope' }));
    expect(loadConfig(root).sanctionedSuppressions).toEqual([]);
  });

  it('reads sanctionedSuppressions and requires a justification per entry', () => {
    // Fails CLOSED: an entry without a written reason is DROPPED, so the
    // exemption simply does not apply and the gate keeps blocking. A reviewer
    // must be able to read WHY each exemption exists.
    writeConfig(
      JSON.stringify({
        sanctionedSuppressions: [
          { key: 'a.ts|cast-any|x', reason: 'proven equivalent mutant' },
          { key: 'b.ts|cast-any|y' },
          { key: 'c.ts|cast-any|z', reason: ' '.repeat(3) },
          'd.ts|cast-any|w',
          { reason: 'no key' },
          7,
          null,
        ],
      }),
    );
    expect(loadConfig(root).sanctionedSuppressions).toEqual([
      { key: 'a.ts|cast-any|x', reason: 'proven equivalent mutant' },
    ]);
  });

  it('keeps a valid positive-integer count and drops an entry with a malformed one', () => {
    writeConfig(
      JSON.stringify({
        sanctionedSuppressions: [
          { key: 'a.ts|x|y', reason: 'covers two sites', count: 2 },
          { key: 'b.ts|x|y', reason: 'zero count', count: 0 },
          { key: 'c.ts|x|y', reason: 'negative count', count: -1 },
          { key: 'd.ts|x|y', reason: 'fractional count', count: 1.5 },
          { key: 'e.ts|x|y', reason: 'string count', count: '2' },
        ],
      }),
    );
    expect(loadConfig(root).sanctionedSuppressions).toEqual([
      { key: 'a.ts|x|y', reason: 'covers two sites', count: 2 },
    ]);
  });

  it('omits count from a valid entry that does not declare one', () => {
    writeConfig(
      JSON.stringify({
        sanctionedSuppressions: [{ key: 'a.ts|x|y', reason: 'reviewed' }],
      }),
    );
    const [sanction] = loadConfig(root).sanctionedSuppressions;
    expect(Object.hasOwn(sanction ?? {}, 'count')).toBe(false);
  });
});

describe('readConfigText', () => {
  it('returns the file text when present', () => {
    writeConfig('{"baseBranch":"trunk"}');
    expect(readConfigText(root)).toBe('{"baseBranch":"trunk"}');
  });

  it('returns undefined when the file is missing', () => {
    expect(readConfigText(root)).toBeUndefined();
  });
});

describe('analyzers', () => {
  it('defaults to an empty map, so every analyzer is auto', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'guardrails-config-'));
    expect(loadConfig(directory).analyzers).toEqual({});
  });

  it('reads the three string modes', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'guardrails-config-'));
    writeFileSync(
      path.join(directory, 'guardrails.config.json'),
      JSON.stringify({
        analyzers: { eslint: 'required', knip: 'auto', stryker: 'off' },
      }),
    );
    expect(loadConfig(directory).analyzers).toEqual({
      eslint: 'required',
      knip: 'auto',
      stryker: 'off',
    });
  });

  it('accepts true/false as shorthand for required/off', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'guardrails-config-'));
    writeFileSync(
      path.join(directory, 'guardrails.config.json'),
      JSON.stringify({ analyzers: { eslint: true, knip: false } }),
    );
    expect(loadConfig(directory).analyzers).toEqual({
      eslint: 'required',
      knip: 'off',
    });
  });

  it('drops an entry whose value is neither a known mode nor a boolean', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'guardrails-config-'));
    writeFileSync(
      path.join(directory, 'guardrails.config.json'),
      JSON.stringify({ analyzers: { knip: 'sometimes', eslint: 3 } }),
    );
    // Dropped, not defaulted to off: a malformed entry must never be the thing
    // that silently disables a guard. toStrictEqual (not toEqual) is load-
    // bearing here: it kills the `resolved !== undefined` -> `true` mutant in
    // pickAnalyzerField, which would set `picked[tool] = undefined` instead of
    // omitting the key entirely -- toEqual ignores undefined-valued
    // properties and would pass against that mutant too.
    expect(loadConfig(directory).analyzers).toStrictEqual({});
  });

  it('ignores an analyzers value that is not an object', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'guardrails-config-'));
    writeFileSync(
      path.join(directory, 'guardrails.config.json'),
      JSON.stringify({ analyzers: ['knip'] }),
    );
    expect(loadConfig(directory).analyzers).toEqual({});
  });
});

/**
The object form of an `analyzers` entry, which carries a cadence rung
alongside the mode (#61).

The string and boolean forms stay exactly as they were: an adopter who never
heard of this keeps the config they wrote, and gets the rungs the built-in
table declares.
*/
/**
`loadConfig` over a throwaway repo whose config declares just this
`analyzers` block.
*/
function configured(analyzers: unknown): ReturnType<typeof loadConfig> {
  const directory = mkdtempSync(path.join(tmpdir(), 'guardrails-config-'));
  writeFileSync(
    path.join(directory, 'guardrails.config.json'),
    JSON.stringify({ analyzers }),
  );
  return loadConfig(directory);
}

describe('analyzer rung overrides', () => {
  it('defaults to no overrides, so the table decides every rung', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'guardrails-config-'));
    expect(loadConfig(directory).analyzerRungs).toEqual({});
  });

  it('reads a rung and a mode from the object form', () => {
    const config = configured({ stryker: { mode: 'required', rung: 'push' } });
    expect(config.analyzers).toEqual({ stryker: 'required' });
    expect(config.analyzerRungs).toEqual({ stryker: 'push' });
  });

  it('accepts a rung with no mode, leaving the mode at auto', () => {
    // Moving an analyzer's cadence and opting into it are separate decisions;
    // requiring both would make the common case ("just run it later") wordier
    // than it needs to be.
    const config = configured({ stryker: { rung: 'push' } });
    expect(config.analyzers).toEqual({});
    expect(config.analyzerRungs).toEqual({ stryker: 'push' });
  });

  it('accepts a mode with no rung, which is the string form spelled long', () => {
    const config = configured({ stryker: { mode: 'off' } });
    expect(config.analyzers).toEqual({ stryker: 'off' });
    expect(config.analyzerRungs).toEqual({});
  });

  it('leaves the string and boolean forms untouched', () => {
    const config = configured({ eslint: 'required', knip: true, tsc: false });
    expect(config.analyzers).toEqual({
      eslint: 'required',
      knip: 'required',
      tsc: 'off',
    });
    expect(config.analyzerRungs).toEqual({});
  });

  it('drops an unrecognised rung rather than defaulting it', () => {
    // Same direction as every other defensive path here: a typo must not
    // silently move a guard to a rung that runs it LESS often. Dropping leaves
    // the table's floor, which is the more-checking answer.
    const config = configured({
      stryker: { mode: 'required', rung: 'weekly' },
    });
    expect(config.analyzers).toEqual({ stryker: 'required' });
    expect(config.analyzerRungs).toEqual({});
  });

  it('drops an unrecognised mode while keeping a valid rung', () => {
    const config = configured({ stryker: { mode: 'sometimes', rung: 'push' } });
    expect(config.analyzers).toEqual({});
    expect(config.analyzerRungs).toEqual({ stryker: 'push' });
  });

  it('ignores an entry that is an array or null rather than an object', () => {
    expect(configured({ stryker: ['push'] }).analyzerRungs).toEqual({});
    expect(configured({ stryker: null }).analyzerRungs).toEqual({});
  });
});

/**
`until`, the rung ceiling (#182): the highest rung an analyzer runs at. Read
from the same object form as `rung`, and parsed the same way: a value that
is not a rung is dropped, which leaves the analyzer uncapped -- running at
more rungs, never fewer.
*/
describe('analyzer rung ceilings', () => {
  it('defaults to no ceilings, so every analyzer runs up to ci', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'guardrails-config-'));
    expect(loadConfig(directory).analyzerCeilings).toEqual({});
  });

  it('reads until beside a mode and a rung', () => {
    const config = configured({
      stryker: { mode: 'required', rung: 'push', until: 'push' },
    });
    expect(config.analyzers).toEqual({ stryker: 'required' });
    expect(config.analyzerRungs).toEqual({ stryker: 'push' });
    expect(config.analyzerCeilings).toEqual({ stryker: 'push' });
  });

  it('reads until on its own, leaving the floor to the table', () => {
    const config = configured({ stryker: { until: 'commit' } });
    expect(config.analyzerRungs).toEqual({});
    expect(config.analyzerCeilings).toEqual({ stryker: 'commit' });
  });

  it('drops an unrecognised ceiling, leaving the analyzer uncapped', () => {
    const config = configured({
      stryker: { mode: 'required', rung: 'push', until: 'pr' },
    });
    expect(config.analyzerRungs).toEqual({ stryker: 'push' });
    expect(config.analyzerCeilings).toEqual({});
  });

  it('reads no ceiling from the string and boolean forms', () => {
    expect(
      configured({ stryker: 'required', knip: true }).analyzerCeilings,
    ).toEqual({});
  });
});

describe('parseSanctionsJson', () => {
  it('splits well-formed entries into valid, with no malformed entries', () => {
    const result = parseSanctionsJson(
      JSON.stringify({
        sanctionedSuppressions: [
          { key: 'a.ts|x|y', reason: 'reviewed' },
          { key: 'b.ts|x|y', reason: 'reviewed twice', count: 2 },
        ],
      }),
    );
    expect(result.valid).toEqual([
      { key: 'a.ts|x|y', reason: 'reviewed' },
      { key: 'b.ts|x|y', reason: 'reviewed twice', count: 2 },
    ]);
    expect(result.malformed).toEqual([]);
  });

  it('reports a 1-indexed, human-readable reason for each malformed entry', () => {
    const result = parseSanctionsJson(
      JSON.stringify({
        sanctionedSuppressions: [
          { key: 'a.ts|x|y', reason: 'reviewed' },
          { key: 'b.ts|x|y' },
          { key: 'c.ts|x|y', reason: ' '.repeat(3) },
          { reason: 'no key' },
          { key: 'd.ts|x|y', reason: 'reviewed', count: 0 },
          'e.ts|x|y',
        ],
      }),
    );
    expect(result.valid).toEqual([{ key: 'a.ts|x|y', reason: 'reviewed' }]);
    expect(result.malformed).toEqual([
      'entry 2: missing reason',
      'entry 3: missing reason',
      'entry 4: missing key',
      'entry 5: count must be a positive integer',
      'entry 6: not an object',
    ]);
  });

  it('treats a whitespace-only key as missing, not merely typed', () => {
    // A key of type string that is blank once trimmed must still be rejected —
    // an untrimmed check would let "   " through as a "valid" key.
    const result = parseSanctionsJson(
      JSON.stringify({
        sanctionedSuppressions: [{ key: ' '.repeat(3), reason: 'reviewed' }],
      }),
    );
    expect(result.valid).toEqual([]);
    expect(result.malformed).toEqual(['entry 1: missing key']);
  });

  it('reports invalid JSON itself as malformed, rather than staying silent', () => {
    expect(parseSanctionsJson('not json')).toEqual({
      valid: [],
      files: [],
      tools: [],
      malformed: ['config is not valid JSON'],
    });
  });

  it('is empty (not malformed) for a non-object top level or a non-array field', () => {
    // These parse as valid JSON, just not the shape sanctionedSuppressions
    // needs — every OTHER field still gets its own defaults via `pick*`.
    expect(parseSanctionsJson('null')).toEqual({
      valid: [],
      files: [],
      tools: [],
      malformed: [],
    });
    expect(
      parseSanctionsJson(JSON.stringify({ sanctionedSuppressions: 'nope' })),
    ).toEqual({ valid: [], files: [], tools: [], malformed: [] });
  });
});

describe('parseSanctionsJson fixerTools', () => {
  it('returns the granted tools, for the CI check to diff against the base', () => {
    const result = parseSanctionsJson(
      JSON.stringify({
        fixerTools: [{ name: 'mcp__docs__read_page', reason: 'Read-only.' }],
      }),
    );

    expect(result.tools).toEqual([
      {
        name: 'mcp__docs__read_page',
        reason: 'Read-only.',
        server: 'docs',
        tool: 'read_page',
      },
    ]);
  });
});

describe('sanctionedFiles', () => {
  const generated = {
    path: 'src/routeTree.gen.ts',
    kind: 'cast-any',
    reason: 'Generated by TanStack Router; never hand-edited.',
  };

  it('parses a well-formed path grant', () => {
    const result = parseSanctionsJson(
      JSON.stringify({ sanctionedFiles: [generated] }),
    );

    expect(result.files).toEqual([generated]);
    expect(result.malformed).toEqual([]);
  });

  it('parses a path grant of the inline ESLint rule-config kind (#367)', () => {
    const inlineConfig = { ...generated, kind: 'eslint-inline-config' };
    const result = parseSanctionsJson(
      JSON.stringify({ sanctionedFiles: [inlineConfig] }),
    );

    expect(result.files).toEqual([inlineConfig]);
    expect(result.malformed).toEqual([]);
  });

  it('is empty when the field is absent', () => {
    // Every existing config predates this field; its absence must be normal,
    // not a parse failure.
    expect(parseSanctionsJson('{}').files).toEqual([]);
  });

  it('drops an entry whose kind is not a real audit kind', () => {
    // A typo'd kind would otherwise grant NOTHING while looking in the config
    // exactly like a grant that works -- the worst of both, since the adopter
    // stops looking. Dropped and reported instead.
    const result = parseSanctionsJson(
      JSON.stringify({
        sanctionedFiles: [{ ...generated, kind: 'cast-anyy' }],
      }),
    );

    expect(result.files).toEqual([]);
    expect(result.malformed[0]).toContain('kind');
  });

  it('drops an entry with no reason', () => {
    // Same rule as a keyed sanction: a bare grant is unreviewable, and this
    // grant is BROADER than a keyed one, so the reason matters more, not less.
    const result = parseSanctionsJson(
      JSON.stringify({
        sanctionedFiles: [{ ...generated, reason: ' '.repeat(3) }],
      }),
    );

    expect(result.files).toEqual([]);
    expect(result.malformed[0]).toContain('reason');
  });

  it('drops an entry with no path', () => {
    const result = parseSanctionsJson(
      JSON.stringify({ sanctionedFiles: [{ ...generated, path: '' }] }),
    );

    expect(result.files).toEqual([]);
    expect(result.malformed[0]).toContain('path');
  });

  it('rejects a count, which this grant deliberately does not have', () => {
    // Removing the count churn is the whole point (#39). Silently ignoring a
    // count would leave an adopter believing they had bounded the grant.
    const result = parseSanctionsJson(
      JSON.stringify({ sanctionedFiles: [{ ...generated, count: 50 }] }),
    );

    expect(result.files).toEqual([]);
    expect(result.malformed[0]).toContain('count');
  });

  it('drops an entry whose path is not a string at all', () => {
    const result = parseSanctionsJson(
      JSON.stringify({ sanctionedFiles: [{ ...generated, path: 42 }] }),
    );

    expect(result.files).toEqual([]);
    expect(result.malformed[0]).toContain('path');
  });

  it('drops an entry whose path is only whitespace', () => {
    // Distinct from the empty-path case: a whitespace path would resolve to no
    // file at all while reading in the config like a real one.
    const result = parseSanctionsJson(
      JSON.stringify({
        sanctionedFiles: [{ ...generated, path: ' '.repeat(3) }],
      }),
    );

    expect(result.files).toEqual([]);
    expect(result.malformed[0]).toContain('path');
  });

  it('drops an entry whose kind is not a string at all', () => {
    const result = parseSanctionsJson(
      JSON.stringify({ sanctionedFiles: [{ ...generated, kind: 42 }] }),
    );

    expect(result.files).toEqual([]);
    expect(result.malformed[0]).toContain('kind');
  });

  it('drops an entry whose reason is not a string at all', () => {
    const result = parseSanctionsJson(
      JSON.stringify({ sanctionedFiles: [{ ...generated, reason: 7 }] }),
    );

    expect(result.files).toEqual([]);
    expect(result.malformed[0]).toContain('reason');
  });

  it('drops an entry that is not an object', () => {
    const result = parseSanctionsJson(
      JSON.stringify({ sanctionedFiles: ['nope', 5, null] }),
    );

    expect(result.files).toEqual([]);
    expect(result.malformed).toHaveLength(3);
  });

  it('numbers malformed entries by their position in the array', () => {
    // The message is read by a human counting entries in a JSON array, so the
    // position has to be 1-based and has to be the right one.
    const result = parseSanctionsJson(
      JSON.stringify({ sanctionedFiles: [generated, generated, 'nope'] }),
    );

    expect(result.malformed[0]).toContain('sanctionedFiles 3');
  });

  it('keeps the valid entries when one is malformed', () => {
    const result = parseSanctionsJson(
      JSON.stringify({
        sanctionedFiles: [{ path: 'x.ts' }, generated],
      }),
    );

    expect(result.files).toEqual([generated]);
    expect(result.malformed).toHaveLength(1);
  });

  it('ignores a non-array field', () => {
    expect(parseSanctionsJson('{"sanctionedFiles":"nope"}').files).toEqual([]);
  });
});

/**
Write a config holding only a `fixerTools` field.
*/
function writeFixerTools(value: unknown): void {
  writeFileSync(
    path.join(root, 'guardrails.config.json'),
    JSON.stringify({ fixerTools: value }),
  );
}

describe('mcpToolParts', () => {
  it.each([
    ['mcp__github__create_issue', { server: 'github', tool: 'create_issue' }],
    ['mcp__code-search__find', { server: 'code-search', tool: 'find' }],
    ['mcp__a___b', { server: 'a', tool: '_b' }],
    ['mcp___a__b', { server: '_a', tool: 'b' }],
  ])('splits %s', (name, parts) => {
    expect(mcpToolParts(name)).toEqual(parts);
  });

  it.each([
    'Bash',
    'mcp__a',
    'mcp__ab',
    'mcp__a__',
    'mcp____b',
    'mcp__a b__c',
    'x_mcp__a__b',
  ])('rejects %s', (name) => {
    expect(mcpToolParts(name)).toBeUndefined();
  });
});

describe('fixerTools (#319)', () => {
  const search = {
    name: 'mcp__code-search__find_symbol',
    reason: 'Read-only symbol index; the fixer needs it to find callers.',
  };
  /**
  The grant as `loadConfig` holds it: split for the hosts that need the parts.
  */
  const loaded = { ...search, server: 'code-search', tool: 'find_symbol' };

  it('grants no MCP tool by default', () => {
    // A seeded grant would be an MCP tool nobody asked a fixer to have.
    expect(defaultConfig().fixerTools).toEqual([]);
  });

  it('loads a well-formed grant', () => {
    writeFixerTools([search]);
    expect(loadConfig(root).fixerTools).toEqual([loaded]);
  });

  it('reports no complaint for a well-formed grant', () => {
    expect(
      parseSanctionsJson(JSON.stringify({ fixerTools: [search] })).malformed,
    ).toEqual([]);
  });

  it.each([
    ['a blank reason', { ...search, reason: ' '.repeat(3) }, 'missing reason'],
    ['a missing reason', { name: search.name }, 'missing reason'],
    ['a non-MCP name', { ...search, name: 'Bash' }, 'is not an MCP tool name'],
    [
      'a name with no tool part',
      { ...search, name: 'mcp__server' },
      'is not an MCP tool name',
    ],
    [
      'a name with a space',
      { ...search, name: 'mcp__a b__c' },
      'is not an MCP tool name',
    ],
    [
      'a name with text after it',
      { ...search, name: `${search.name}\nx` },
      'is not an MCP tool name',
    ],
    ['a name that is not a string', { ...search, name: 7 }, 'missing name'],
    ['a blank name', { ...search, name: ' ' }, 'missing name'],
    ['an entry that is not an object', 'mcp__a__b', 'not an object'],
  ])('drops and reports an entry with %s', (_label, entry, complaint) => {
    writeFixerTools([entry, search]);
    expect(loadConfig(root).fixerTools).toEqual([loaded]);
    const { malformed } = parseSanctionsJson(
      JSON.stringify({ fixerTools: [entry, search] }),
    );
    expect(malformed).toHaveLength(1);
    expect(malformed[0]).toContain('fixerTools 1');
    expect(malformed[0]).toContain(complaint);
  });

  it('keeps the first of a duplicated name and reports the second', () => {
    // Two reasons for one grant leave a reviewer unsure which one was agreed.
    const again = { ...search, reason: 'Some other reason.' };
    writeFixerTools([search, again]);
    expect(loadConfig(root).fixerTools).toEqual([loaded]);
    const { malformed } = parseSanctionsJson(
      JSON.stringify({ fixerTools: [search, again] }),
    );
    expect(malformed).toEqual([`fixerTools 2: duplicate name ${search.name}`]);
  });

  it('ignores a non-array field', () => {
    writeFixerTools('mcp__a__b');
    expect(loadConfig(root).fixerTools).toEqual([]);
    expect(
      parseSanctionsJson(JSON.stringify({ fixerTools: 'mcp__a__b' })).malformed,
    ).toEqual([]);
  });

  it('reports fixerTools complaints after the sanction ones', () => {
    const { malformed } = parseSanctionsJson(
      JSON.stringify({
        sanctionedSuppressions: [{ key: 'k' }],
        sanctionedFiles: [{ path: 'x.ts' }],
        fixerTools: [{ name: 'Bash', reason: 'r' }],
      }),
    );
    expect(malformed).toHaveLength(3);
    expect(malformed[2]).toContain('fixerTools 1');
  });
});

describe('hookDeadlineSeconds', () => {
  it('defaults below the 300-second hook timeout every template sets', () => {
    // Every host treats a hook timeout as fail-OPEN, so the gate has to decide
    // before the host gives up on it.
    expect(defaultConfig().hookDeadlineSeconds).toBe(240);
  });

  it('reads a positive number', () => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({ hookDeadlineSeconds: 500 }),
    );
    expect(loadConfig(root).hookDeadlineSeconds).toBe(500);
  });

  it.each([0, -5, 'soon'])('ignores %s and keeps the default', (value) => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({ hookDeadlineSeconds: value }),
    );
    expect(loadConfig(root).hookDeadlineSeconds).toBe(240);
  });
});

describe('mutationLock', () => {
  it('waits a minute at commit and three hours at push by default, and gives a stopped run 30s', () => {
    expect(defaultConfig().mutationLock).toEqual({
      commitWaitSeconds: 60,
      pushWaitSeconds: 10_800,
      stopGraceSeconds: 30,
      minHoldSeconds: 1200,
    });
  });

  it('caps a hold from history by default, with a 20-minute floor (#421)', () => {
    expect(defaultConfig().mutationLock).not.toHaveProperty('maxHoldSeconds');
    expect(defaultConfig().mutationLock.minHoldSeconds).toBe(1200);
  });

  it('reads a fixed hold cap, 0 for none, and the floor (#421)', () => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({
        mutationLock: { maxHoldSeconds: 0, minHoldSeconds: 300 },
      }),
    );
    expect(loadConfig(root).mutationLock).toMatchObject({
      maxHoldSeconds: 0,
      minHoldSeconds: 300,
    });
  });

  it.each([-5, 1.5, 'soon'])(
    'ignores a hold cap or floor of %s (#421)',
    (value) => {
      writeFileSync(
        path.join(root, 'guardrails.config.json'),
        JSON.stringify({
          mutationLock: { maxHoldSeconds: value, minHoldSeconds: value },
        }),
      );
      const { mutationLock } = loadConfig(root);
      expect(mutationLock).not.toHaveProperty('maxHoldSeconds');
      expect(mutationLock.minHoldSeconds).toBe(1200);
    },
  );

  it('ignores a floor of 0, which would cap every hold at nothing (#421)', () => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({ mutationLock: { minHoldSeconds: 0 } }),
    );
    expect(loadConfig(root).mutationLock.minHoldSeconds).toBe(1200);
  });

  it('reads both waits and the stop grace', () => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({
        mutationLock: {
          commitWaitSeconds: 30,
          pushWaitSeconds: 600,
          stopGraceSeconds: 90,
        },
      }),
    );
    expect(loadConfig(root).mutationLock).toEqual({
      commitWaitSeconds: 30,
      pushWaitSeconds: 600,
      stopGraceSeconds: 90,
      minHoldSeconds: 1200,
    });
  });

  it.each([0, -5, 'soon'])('ignores a wait or grace of %s', (value) => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({
        mutationLock: {
          commitWaitSeconds: value,
          pushWaitSeconds: value,
          stopGraceSeconds: value,
        },
      }),
    );
    expect(loadConfig(root).mutationLock).toEqual({
      commitWaitSeconds: 60,
      pushWaitSeconds: 10_800,
      stopGraceSeconds: 30,
      minHoldSeconds: 1200,
    });
  });

  it('falls back to GUARDRAILS_GATE_LOCK_TIMEOUT for the push wait', () => {
    expect(
      loadConfig(root, { GUARDRAILS_GATE_LOCK_TIMEOUT: '900' }).mutationLock
        .pushWaitSeconds,
    ).toBe(900);
  });

  it('prefers the config key over the environment', () => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({ mutationLock: { pushWaitSeconds: 600 } }),
    );
    expect(
      loadConfig(root, { GUARDRAILS_GATE_LOCK_TIMEOUT: '900' }).mutationLock
        .pushWaitSeconds,
    ).toBe(600);
  });

  it('ignores an environment timeout that is not a positive number', () => {
    expect(
      loadConfig(root, { GUARDRAILS_GATE_LOCK_TIMEOUT: 'later' }).mutationLock
        .pushWaitSeconds,
    ).toBe(10_800);
  });
});

describe('mutationTimeouts (#202)', () => {
  it('re-tests at most 10 timed-out mutants by default', () => {
    expect(defaultConfig().mutationTimeouts).toStrictEqual({ retestLimit: 10 });
  });

  it.each([[3], [0]])('reads a retestLimit of %j', (retestLimit) => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({ mutationTimeouts: { retestLimit } }),
    );
    expect(loadConfig(root).mutationTimeouts.retestLimit).toBe(retestLimit);
  });

  it.each([[-1], ['5'], [2.5], [null], [Number.MAX_VALUE]])(
    'keeps the default for a retestLimit of %j',
    (retestLimit) => {
      writeFileSync(
        path.join(root, 'guardrails.config.json'),
        JSON.stringify({ mutationTimeouts: { retestLimit } }),
      );
      expect(loadConfig(root).mutationTimeouts.retestLimit).toBe(10);
    },
  );

  it('keeps the default for a section that is not an object', () => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({ mutationTimeouts: 4 }),
    );
    expect(loadConfig(root).mutationTimeouts.retestLimit).toBe(10);
  });
});

describe('mutationCache', () => {
  it('rewrites the cache by the targeted rule, and seeds nothing, by default', () => {
    expect(defaultConfig().mutationCache).toStrictEqual({
      invalidation: 'targeted',
      seedFrom: undefined,
      seedTimeoutSeconds: 120,
      verdictDependencies: [],
      maxTracedModules: 5000,
      runtimeModules: [],
    });
  });

  it('reads the modules the runtime provides, keeping only non-blank names (#265)', () => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({
        mutationCache: {
          runtimeModules: [' cloudflare:workers ', '', 7, 'cloudflare:sockets'],
        },
      }),
    );
    expect(loadConfig(root).mutationCache.runtimeModules).toEqual([
      'cloudflare:workers',
      'cloudflare:sockets',
    ]);
  });

  it.each([['cloudflare:workers'], [{ name: 'x' }], [undefined]])(
    'counts no runtime modules for %j (#265)',
    (runtimeModules) => {
      writeFileSync(
        path.join(root, 'guardrails.config.json'),
        JSON.stringify({ mutationCache: { runtimeModules } }),
      );
      expect(loadConfig(root).mutationCache.runtimeModules).toEqual([]);
    },
  );

  it('reads a cap on the modules traced for a test-support change (#197)', () => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({ mutationCache: { maxTracedModules: 20_000 } }),
    );
    expect(loadConfig(root).mutationCache.maxTracedModules).toBe(20_000);
  });

  it.each([[0], [-5], ['600'], [2.5]])(
    'keeps the default for a maxTracedModules of %j',
    (maxTracedModules) => {
      writeFileSync(
        path.join(root, 'guardrails.config.json'),
        JSON.stringify({ mutationCache: { maxTracedModules } }),
      );
      expect(loadConfig(root).mutationCache.maxTracedModules).toBe(5000);
    },
  );

  it('reads extra fingerprint packages, keeping only non-blank names (#177)', () => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({
        mutationCache: {
          verdictDependencies: [' @vitejs/plugin-react ', '', 3, '  ', 'msw'],
        },
      }),
    );
    expect(loadConfig(root).mutationCache.verdictDependencies).toEqual([
      '@vitejs/plugin-react',
      'msw',
    ]);
  });

  it.each([['msw'], [{ name: 'msw' }], [undefined]])(
    'counts no extra fingerprint packages for %j',
    (verdictDependencies) => {
      writeFileSync(
        path.join(root, 'guardrails.config.json'),
        JSON.stringify({ mutationCache: { verdictDependencies } }),
      );
      expect(loadConfig(root).mutationCache.verdictDependencies).toEqual([]);
    },
  );

  it('reads a seed command and its timeout (#157)', () => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({
        mutationCache: { seedFrom: 'fetch-reports', seedTimeoutSeconds: 30 },
      }),
    );
    expect(loadConfig(root).mutationCache).toMatchObject({
      seedFrom: 'fetch-reports',
      seedTimeoutSeconds: 30,
    });
  });

  it.each([[''], [' '.repeat(3)], [3], [['fetch']]])(
    'seeds nothing for a seedFrom of %j',
    (seedFrom) => {
      writeFileSync(
        path.join(root, 'guardrails.config.json'),
        JSON.stringify({ mutationCache: { seedFrom } }),
      );
      expect(loadConfig(root).mutationCache.seedFrom).toBeUndefined();
    },
  );

  it('hands the gate a seed only when a command is configured', () => {
    expect(seedSettingsOf(defaultConfig())).toBeUndefined();
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({ mutationCache: { seedFrom: 'fetch-reports' } }),
    );
    expect(seedSettingsOf(loadConfig(root))).toStrictEqual({
      command: 'fetch-reports',
      timeoutSeconds: 120,
    });
  });

  it.each([[0], [-5], ['60']])(
    'keeps the default for a seedTimeoutSeconds of %j',
    (seedTimeoutSeconds) => {
      writeFileSync(
        path.join(root, 'guardrails.config.json'),
        JSON.stringify({ mutationCache: { seedTimeoutSeconds } }),
      );
      expect(loadConfig(root).mutationCache.seedTimeoutSeconds).toBe(120);
    },
  );

  it('reads the opt-in any-test-change rule', () => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({ mutationCache: { invalidation: 'any-test-change' } }),
    );
    expect(loadConfig(root).mutationCache.invalidation).toBe('any-test-change');
  });

  it.each([['sometimes'], [3], [undefined]])(
    'keeps the default for an invalidation of %s',
    (invalidation) => {
      writeFileSync(
        path.join(root, 'guardrails.config.json'),
        JSON.stringify({ mutationCache: { invalidation } }),
      );
      expect(loadConfig(root).mutationCache.invalidation).toBe('targeted');
    },
  );

  it('keeps the default when the section is not an object', () => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({ mutationCache: 'any-test-change' }),
    );
    expect(loadConfig(root).mutationCache).toStrictEqual(
      defaultConfig().mutationCache,
    );
  });
});

function scopeOf(mutationScope: unknown): unknown {
  writeFileSync(
    path.join(root, 'guardrails.config.json'),
    JSON.stringify({ mutationScope }),
  );
  return loadConfig(root).mutationScope;
}

describe('mutationScope', () => {
  const defaults = {
    lines: true,
    padding: 5,
    wholeFileAbove: 0.4,
    enclosing: true,
  };

  it('mutates changed lines with five lines of padding by default', () => {
    expect(defaultConfig().mutationScope).toEqual(defaults);
  });

  it('reads each key', () => {
    expect(
      scopeOf({
        lines: false,
        padding: 0,
        wholeFileAbove: 1,
        enclosing: false,
      }),
    ).toEqual({
      lines: false,
      padding: 0,
      wholeFileAbove: 1,
      enclosing: false,
    });
  });

  it('keeps the default for each key it is not given', () => {
    expect(scopeOf({ padding: 12 })).toEqual({ ...defaults, padding: 12 });
  });

  it.each([['no'], [0], [null]])('keeps lines on for %j', (lines) => {
    expect(scopeOf({ lines })).toEqual(defaults);
  });

  it.each([['no'], [0], [null]])('keeps enclosing on for %j', (enclosing) => {
    expect(scopeOf({ enclosing })).toEqual(defaults);
  });

  it.each([[-1], [2.5], ['5'], [Infinity]])(
    'keeps the default padding for %j',
    (padding) => {
      expect(scopeOf({ padding })).toEqual(defaults);
    },
  );

  it.each([[-0.1], [1.1], ['0.4'], [null]])(
    'keeps the default wholeFileAbove for %j',
    (wholeFileAbove) => {
      expect(scopeOf({ wholeFileAbove })).toEqual(defaults);
    },
  );

  it('accepts a share of zero, which mutates every changed file whole', () => {
    expect(scopeOf({ wholeFileAbove: 0 })).toEqual({
      ...defaults,
      wholeFileAbove: 0,
    });
  });

  it('keeps the defaults when the section is not an object', () => {
    expect(scopeOf(false)).toEqual(defaults);
  });
});

describe('denyForegroundWaits and foregroundSleepLimitSeconds', () => {
  it('denies foreground waits by default, with a two-minute sleep limit', () => {
    expect(defaultConfig().denyForegroundWaits).toBe(true);
    expect(defaultConfig().foregroundSleepLimitSeconds).toBe(120);
  });

  it('reads both', () => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({
        denyForegroundWaits: false,
        foregroundSleepLimitSeconds: 30,
      }),
    );
    expect(loadConfig(root)).toMatchObject({
      denyForegroundWaits: false,
      foregroundSleepLimitSeconds: 30,
    });
  });

  it.each(['no', 0, null])(
    'keeps denying when the switch is %j rather than false',
    (value) => {
      writeFileSync(
        path.join(root, 'guardrails.config.json'),
        JSON.stringify({ denyForegroundWaits: value }),
      );
      expect(loadConfig(root).denyForegroundWaits).toBe(true);
    },
  );

  it.each([0, -5, 'soon'])('ignores a sleep limit of %j', (value) => {
    writeFileSync(
      path.join(root, 'guardrails.config.json'),
      JSON.stringify({ foregroundSleepLimitSeconds: value }),
    );
    expect(loadConfig(root).foregroundSleepLimitSeconds).toBe(120);
  });
});

function shipOf(ship: unknown): ReturnType<typeof loadConfig>['ship'] {
  writeFileSync(
    path.join(root, 'guardrails.config.json'),
    JSON.stringify({ ship }),
  );
  return loadConfig(root).ship;
}

describe('ship.preflight (#243)', () => {
  it('runs nothing before the gate by default', () => {
    expect(defaultConfig().ship).toEqual({
      preflight: [],
      warnings: [],
      labelGatedChecks: [],
    });
  });

  it('keeps each command, trimmed, in order', () => {
    expect(shipOf({ preflight: ['  npm run build ', 'npm test'] })).toEqual({
      preflight: ['npm run build', 'npm test'],
      warnings: [],
      labelGatedChecks: [],
    });
  });

  it.each([
    ['a missing key', {}],
    ['a ship that is not an object', 3],
    ['a preflight that is a string', { preflight: 'npm test' }],
    ['a preflight that is an object', { preflight: { 0: 'npm test' } }],
  ])('reads %s as no commands, with nothing to warn of', (_label, ship) => {
    expect(shipOf(ship)).toEqual({
      preflight: [],
      warnings: [],
      labelGatedChecks: [],
    });
  });

  it('drops an entry that is not a command, and says which', () => {
    expect(shipOf({ preflight: [1, '', 'x', ' '.repeat(3), null] })).toEqual({
      preflight: ['x'],
      warnings: [
        'ship.preflight entry 1 is not a command; ignored',
        'ship.preflight entry 2 is not a command; ignored',
        'ship.preflight entry 4 is not a command; ignored',
        'ship.preflight entry 5 is not a command; ignored',
      ],
      labelGatedChecks: [],
    });
  });

  it('reads no config file as no commands', () => {
    expect(loadConfig(root).ship).toEqual({
      preflight: [],
      warnings: [],
      labelGatedChecks: [],
    });
  });
});

describe('ship.labelGatedChecks (#264)', () => {
  it('names no check a human gate by default', () => {
    expect(defaultConfig().ship.labelGatedChecks).toEqual([]);
  });

  it('keeps each check name, trimmed, in order', () => {
    expect(
      shipOf({ labelGatedChecks: ['  Protected paths ', 'Owner sign-off'] })
        .labelGatedChecks,
    ).toEqual(['Protected paths', 'Owner sign-off']);
  });

  it('drops an entry that is blank or not a string', () => {
    expect(
      shipOf({
        labelGatedChecks: [1, '', 'Protected paths', ' '.repeat(3), null],
      }).labelGatedChecks,
    ).toEqual(['Protected paths']);
  });

  it.each([
    ['a missing key', {}],
    ['a ship that is not an object', 3],
    ['a list that is a string', { labelGatedChecks: 'Protected paths' }],
    [
      'a list that is an object',
      { labelGatedChecks: { 0: 'Protected paths' } },
    ],
  ])('reads %s as no gated checks', (_label, ship) => {
    expect(shipOf(ship).labelGatedChecks).toEqual([]);
  });

  it('leaves preflight as it was', () => {
    expect(
      shipOf({
        preflight: ['npm test'],
        labelGatedChecks: ['Protected paths'],
      }),
    ).toEqual({
      preflight: ['npm test'],
      warnings: [],
      labelGatedChecks: ['Protected paths'],
    });
  });
});

function stacksOf(stacks: unknown): ReturnType<typeof loadConfig>['stacks'] {
  writeFileSync(
    path.join(root, 'guardrails.config.json'),
    JSON.stringify({ stacks }),
  );
  return loadConfig(root).stacks;
}

describe('stacks (GR-02)', () => {
  const web = {
    pack: 'typescript',
    root: '.',
    exclude: [],
    wholeProjectTrigger: 'always',
    debugTargets: [],
  };

  it('configures none by default, so the implicit TypeScript stack applies', () => {
    expect(defaultConfig().stacks).toEqual({
      configured: undefined,
      warnings: [],
    });
  });

  it('configures none for a config with no stacks key, and warns of nothing', () => {
    writeFileSync(path.join(root, 'guardrails.config.json'), '{}');
    expect(loadConfig(root).stacks).toEqual({
      configured: undefined,
      warnings: [],
    });
  });

  it('reads every key of an entry', () => {
    expect(
      stacksOf([
        {
          pack: 'typescript',
          root: '.',
          exclude: [' ios/** ', 'docs/**'],
          wholeProjectTrigger: 'stack-changes',
        },
        {
          pack: 'swift',
          root: 'ios',
          debugTargets: ['DialedDebugHooks', ' Other '],
          wholeProjectTrigger: 'always',
        },
      ]),
    ).toEqual({
      configured: [
        {
          ...web,
          exclude: ['ios/**', 'docs/**'],
          wholeProjectTrigger: 'stack-changes',
        },
        {
          pack: 'swift',
          root: 'ios',
          exclude: [],
          wholeProjectTrigger: 'always',
          debugTargets: ['DialedDebugHooks', 'Other'],
        },
      ],
      warnings: [],
    });
  });

  it('defaults the trigger by pack: always for TypeScript, stack-changes for Swift', () => {
    expect(
      stacksOf([
        { pack: 'typescript', root: '.' },
        { pack: 'swift', root: 'ios', wholeProjectTrigger: 'sometimes' },
      ]).configured?.map((stack) => stack.wholeProjectTrigger),
    ).toEqual(['always', 'stack-changes']);
  });

  it.each([
    ['./', '.'],
    ['.', '.'],
    ['ios/', 'ios'],
    ['./ios//Packages/', 'ios/Packages'],
    ['  ios  ', 'ios'],
    ['..hidden', '..hidden'],
  ])('normalises the root %j to %j', (written, read) => {
    expect(
      stacksOf([{ pack: 'swift', root: written }]).configured?.[0]?.root,
    ).toBe(read);
  });

  it('reads a wrongly typed optional key as its default', () => {
    expect(
      stacksOf([
        { pack: 'typescript', root: '.', exclude: 'ios/**', debugTargets: 3 },
      ]).configured,
    ).toEqual([web]);
  });

  it('accepts and ignores the keys later packs will read', () => {
    expect(
      stacksOf([
        {
          pack: 'typescript',
          root: '.',
          tools: { swiftlint: '0.65.1' },
          mutate: ['ios/Packages/*/Sources/**'],
        },
      ]),
    ).toEqual({ configured: [web], warnings: [] });
  });

  it('drops an entry it cannot use, naming it by position and reason', () => {
    expect(
      stacksOf([
        'typescript',
        { pack: 'java', root: '.' },
        { root: '.' },
        { pack: 'typescript' },
        { pack: 'typescript', root: '  ' },
        { pack: 'typescript', root: '/abs' },
        { pack: 'typescript', root: '..' },
        { pack: 'typescript', root: '../outside' },
        { pack: 'typescript', root: 'a/../..' },
        { pack: 'typescript', root: '.' },
      ]),
    ).toEqual({
      configured: [web],
      warnings: [
        'stacks entry 1 is not an object; ignored',
        'stacks entry 2 names no known pack (typescript, swift); ignored',
        'stacks entry 3 names no known pack (typescript, swift); ignored',
        'stacks entry 4 has no root inside the repository; ignored',
        'stacks entry 5 has no root inside the repository; ignored',
        'stacks entry 6 has no root inside the repository; ignored',
        'stacks entry 7 has no root inside the repository; ignored',
        'stacks entry 8 has no root inside the repository; ignored',
        'stacks entry 9 has no root inside the repository; ignored',
      ],
    });
  });

  it.each([
    ['a stacks that is not a list', { pack: 'typescript', root: '.' }],
    ['a stacks that is a string', 'typescript'],
  ])('reads %s as none configured, and says so', (_label, stacks) => {
    expect(stacksOf(stacks)).toEqual({
      configured: undefined,
      warnings: ['stacks is not a list; the TypeScript default applies'],
    });
  });

  it('reads a list with no usable entry as none configured, and says so', () => {
    expect(stacksOf([])).toEqual({
      configured: undefined,
      warnings: [
        'stacks holds no usable entry; the TypeScript default applies',
      ],
    });
    expect(stacksOf([3])).toEqual({
      configured: undefined,
      warnings: [
        'stacks entry 1 is not an object; ignored',
        'stacks holds no usable entry; the TypeScript default applies',
      ],
    });
  });
});

describe('stacks: the Swift keys (GR-07)', () => {
  const ios = {
    pack: 'swift',
    root: 'ios',
    exclude: [],
    wholeProjectTrigger: 'stack-changes',
    debugTargets: [],
  };

  it('reads developerDir, tools and packages of a Swift stack', () => {
    expect(
      stacksOf([
        {
          pack: 'swift',
          root: 'ios',
          developerDir: ' /Applications/Xcode.app/Contents/Developer ',
          tools: { swiftlint: '0.65.1', ' ast-grep ': ' 0.51.3 ' },
          packages: ['ios/Packages/*', ' ios/Tools/Lint '],
        },
      ]),
    ).toStrictEqual({
      configured: [
        {
          ...ios,
          developerDir: '/Applications/Xcode.app/Contents/Developer',
          tools: { swiftlint: '0.65.1', 'ast-grep': '0.51.3' },
          packages: ['ios/Packages/*', 'ios/Tools/Lint'],
        },
      ],
      warnings: [],
    });
  });

  it('leaves each key out of a Swift stack that does not set it', () => {
    expect(stacksOf([{ pack: 'swift', root: 'ios' }])).toStrictEqual({
      configured: [ios],
      warnings: [],
    });
  });

  it('reads none of them for a TypeScript stack', () => {
    expect(
      stacksOf([
        {
          pack: 'typescript',
          root: '.',
          developerDir: '/Applications/Xcode.app/Contents/Developer',
          tools: { swiftlint: '0.65.1' },
          packages: ['ios/Packages/*'],
        },
      ]),
    ).toStrictEqual({
      configured: [
        {
          pack: 'typescript',
          root: '.',
          exclude: [],
          wholeProjectTrigger: 'always',
          debugTargets: [],
        },
      ],
      warnings: [],
    });
  });

  it.each([
    ['a relative path', 'Xcode.app/Contents/Developer'],
    ['a blank string', ' '],
    ['a number', 3],
  ])('drops a developerDir that is %s, and says so', (_label, written) => {
    expect(
      stacksOf([{ pack: 'swift', root: 'ios', developerDir: written }]),
    ).toStrictEqual({
      configured: [ios],
      warnings: [
        'stacks entry 1: developerDir is not an absolute path; ignored',
      ],
    });
  });

  it.each([
    ['a list', ['swiftlint']],
    ['a string', 'swiftlint@0.65.1'],
  ])('drops a tools block that is %s, and says so', (_label, tools) => {
    expect(stacksOf([{ pack: 'swift', root: 'ios', tools }])).toStrictEqual({
      configured: [ios],
      warnings: [
        'stacks entry 1: tools is not an object of tool to version; ignored',
      ],
    });
  });

  it('drops a pin that is not exactly x.y.z, naming the tool and the entry', () => {
    expect(
      stacksOf([
        { pack: 'typescript', root: '.' },
        {
          pack: 'swift',
          root: 'ios',
          tools: {
            swiftlint: '0.65',
            swiftformat: '^0.64.7',
            periphery: 3,
            xcodegen: '2.46.0-beta',
            xcbeautify: 'v3.2.1',
            'ast-grep': '0.51.3',
            '  ': '1.2.3',
          },
        },
      ]),
    ).toStrictEqual({
      configured: [
        {
          pack: 'typescript',
          root: '.',
          exclude: [],
          wholeProjectTrigger: 'always',
          debugTargets: [],
        },
        { ...ios, tools: { 'ast-grep': '0.51.3' } },
      ],
      warnings: [
        'stacks entry 2: tools.swiftlint is not an exact x.y.z version; ignored',
        'stacks entry 2: tools.swiftformat is not an exact x.y.z version; ignored',
        'stacks entry 2: tools.periphery is not an exact x.y.z version; ignored',
        'stacks entry 2: tools.xcodegen is not an exact x.y.z version; ignored',
        'stacks entry 2: tools.xcbeautify is not an exact x.y.z version; ignored',
        'stacks entry 2: tools has a pin with no tool name; ignored',
      ],
    });
  });

  it('reads a pin whose parts have several digits', () => {
    expect(
      stacksOf([
        {
          pack: 'swift',
          root: 'ios',
          tools: { swiftlint: '10.2.3', periphery: '1.2.30' },
        },
      ]).configured?.[0]?.tools,
    ).toStrictEqual({ swiftlint: '10.2.3', periphery: '1.2.30' });
  });

  const UNKNOWN_TOOL =
    'is not a tool a Swift stack pins (ast-grep, periphery, swiftformat, ' +
    'swiftlint, xcbeautify, xcodegen), so the tool it was meant for runs ' +
    'unpinned; ignored';

  it.each([
    ['a misspelling', 'swiftlnit'],
    ['another case (swiftlint renamed swiftLint)', 'swiftLint'],
    ['a tool the pack does not run', 'swiftgen'],
    ['a tool that is not pinned by the stack (jscpd)', 'jscpd'],
    ['the toolchain', 'swift'],
  ])('refuses a pin under a name that is %s', (_label, name) => {
    expect(
      stacksOf([
        {
          pack: 'swift',
          root: 'ios',
          tools: { [name]: '0.66.0', periphery: '3.8.0' },
        },
      ]),
    ).toStrictEqual({
      configured: [{ ...ios, tools: { periphery: '3.8.0' } }],
      warnings: [`stacks entry 1: tools.${name} ${UNKNOWN_TOOL}`],
    });
  });

  it('keeps a pin for every tool a Swift stack pins, and says nothing', () => {
    const tools = {
      'ast-grep': '0.51.3',
      periphery: '3.8.0',
      swiftformat: '0.58.7',
      swiftlint: '0.66.0',
      xcbeautify: '3.1.4',
      xcodegen: '2.49.0',
    };
    expect(stacksOf([{ pack: 'swift', root: 'ios', tools }])).toStrictEqual({
      configured: [{ ...ios, tools }],
      warnings: [],
    });
  });

  it('names an unknown tool once, whatever its version', () => {
    expect(
      stacksOf([{ pack: 'swift', root: 'ios', tools: { swiftLint: '0.66' } }])
        .warnings,
    ).toStrictEqual([`stacks entry 1: tools.swiftLint ${UNKNOWN_TOOL}`]);
  });

  it('keeps an empty tools block as one that pins nothing', () => {
    expect(
      stacksOf([{ pack: 'swift', root: 'ios', tools: {} }]).configured,
    ).toStrictEqual([{ ...ios, tools: {} }]);
  });

  it('reads packages that is not a list as none, and keeps only names', () => {
    expect(
      stacksOf([{ pack: 'swift', root: 'ios', packages: 'ios/Packages/*' }])
        .configured,
    ).toStrictEqual([ios]);
    expect(
      stacksOf([{ pack: 'swift', root: 'ios', packages: [3, ' ', 'ios/A'] }])
        .configured,
    ).toStrictEqual([{ ...ios, packages: ['ios/A'] }]);
  });

  it('reads mutate and mutateExclude as lists of globs, and leaves each out when unset', () => {
    expect(
      stacksOf([
        {
          pack: 'swift',
          root: 'ios',
          mutate: [' ios/Packages/*/Sources/** ', 3, ''],
          mutateExclude: ['ios/Packages/UI/**'],
        },
      ]).configured,
    ).toStrictEqual([
      {
        ...ios,
        mutate: ['ios/Packages/*/Sources/**'],
        mutateExclude: ['ios/Packages/UI/**'],
      },
    ]);
    expect(
      stacksOf([
        { pack: 'swift', root: 'ios', mutate: 'ios/**', mutateExclude: 3 },
      ]).configured,
    ).toStrictEqual([ios]);
    expect(
      stacksOf([{ pack: 'swift', root: 'ios', mutateExclude: [] }]).configured,
    ).toStrictEqual([{ ...ios, mutateExclude: [] }]);
  });

  it('reads dupesExclude as a list of globs, and leaves it out when unset or no list', () => {
    expect(
      stacksOf([
        {
          pack: 'swift',
          root: 'ios',
          dupesExclude: [' ios/**/Generated/** ', 3, ''],
        },
      ]).configured,
    ).toStrictEqual([{ ...ios, dupesExclude: ['ios/**/Generated/**'] }]);
    expect(
      stacksOf([{ pack: 'swift', root: 'ios', dupesExclude: 'ios/**' }])
        .configured,
    ).toStrictEqual([ios]);
  });

  it('reads app as a spec and a scheme, and drops it, named, when either is missing', () => {
    expect(
      stacksOf([
        {
          pack: 'swift',
          root: 'ios',
          app: { xcodegen: ' ios/project.yml ', scheme: ' DemoApp ' },
        },
      ]),
    ).toStrictEqual({
      configured: [
        { ...ios, app: { xcodegen: 'ios/project.yml', scheme: 'DemoApp' } },
      ],
      warnings: [],
    });
    expect(
      stacksOf([
        { pack: 'swift', root: 'ios', app: { xcodegen: 'ios/project.yml' } },
        { pack: 'swift', root: 'mac', app: { xcodegen: ' ', scheme: 'Mac' } },
        { pack: 'swift', root: 'tv', app: { xcodegen: 3, scheme: 'Tv' } },
        { pack: 'swift', root: 'watch', app: { xcodegen: 'w.yml', scheme: 3 } },
        { pack: 'swift', root: 'car', app: 'ios/project.yml' },
      ]),
    ).toStrictEqual({
      configured: [
        ios,
        { ...ios, root: 'mac' },
        { ...ios, root: 'tv' },
        { ...ios, root: 'watch' },
        { ...ios, root: 'car' },
      ],
      warnings: [
        'stacks entry 1: app needs an "xcodegen" spec and a "scheme"; ignored',
        'stacks entry 2: app needs an "xcodegen" spec and a "scheme"; ignored',
        'stacks entry 3: app needs an "xcodegen" spec and a "scheme"; ignored',
        'stacks entry 4: app needs an "xcodegen" spec and a "scheme"; ignored',
        'stacks entry 5: app is not an object; ignored',
      ],
    });
  });

  it('reads the import counts, each a whole number that is not negative', () => {
    expect(
      stacksOf([
        { pack: 'swift', root: 'ios', importCounts: { rules: 6, names: 0 } },
        { pack: 'swift', root: 'mac', importCounts: { names: 19, extra: 1 } },
        { pack: 'swift', root: 'tv', importCounts: {} },
      ]),
    ).toStrictEqual({
      configured: [
        { ...ios, importCounts: { rules: 6, names: 0 } },
        { ...ios, root: 'mac', importCounts: { names: 19 } },
        { ...ios, root: 'tv', importCounts: {} },
      ],
      warnings: [],
    });
  });

  it('reads an app’s bundle: the libraries, the entitlements and the budget', () => {
    const app = { xcodegen: 'ios/project.yml', scheme: 'DemoApp' };
    const entitlements = { 'com.apple.developer.healthkit': true };
    expect(
      stacksOf([
        {
          pack: 'swift',
          root: 'ios',
          app: {
            ...app,
            bundle: {
              libraries: [' SwiftUI ', 3, ''],
              entitlements,
              maxMegabytes: 0.5,
              debugStubs: [' Hooks.Settings '],
            },
          },
        },
        { pack: 'swift', root: 'mac', app: { ...app, bundle: {} } },
      ]),
    ).toStrictEqual({
      configured: [
        {
          ...ios,
          app: {
            ...app,
            bundle: {
              libraries: ['SwiftUI'],
              entitlements,
              maxMegabytes: 0.5,
              debugStubs: ['Hooks.Settings'],
            },
          },
        },
        { ...ios, root: 'mac', app: { ...app, bundle: {} } },
      ],
      warnings: [],
    });
  });

  it('keeps a bundle of the wrong shape as one that expects nothing, by name', () => {
    const app = { xcodegen: 'ios/project.yml', scheme: 'DemoApp' };
    const strictest = { ...app, bundle: {} };
    expect(
      stacksOf([
        {
          pack: 'swift',
          root: 'ios',
          app: {
            ...app,
            bundle: { libraries: 'UIKit', entitlements: [], maxMegabytes: 0 },
          },
        },
        {
          pack: 'swift',
          root: 'mac',
          app: { ...app, bundle: { maxMegabytes: '20', debugStubs: 'A.b' } },
        },
        { pack: 'swift', root: 'tv', app: { ...app, bundle: ['UIKit'] } },
      ]),
    ).toStrictEqual({
      configured: [
        { ...ios, app: strictest },
        { ...ios, root: 'mac', app: strictest },
        { ...ios, root: 'tv', app: strictest },
      ],
      warnings: [
        'stacks entry 1: app.bundle.libraries is not a list; ignored',
        'stacks entry 1: app.bundle.entitlements is not an object; ignored',
        'stacks entry 1: app.bundle.maxMegabytes is not a number above 0; ignored',
        'stacks entry 2: app.bundle.maxMegabytes is not a number above 0; ignored',
        'stacks entry 2: app.bundle.debugStubs is not a list; ignored',
        'stacks entry 3: app.bundle is not an object; read as an empty one',
      ],
    });
  });

  it('drops an import count of the wrong shape, by name', () => {
    expect(
      stacksOf([
        {
          pack: 'swift',
          root: 'ios',
          importCounts: { rules: -1, names: 2.5 },
        },
        { pack: 'swift', root: 'mac', importCounts: { rules: '6', names: 4 } },
        { pack: 'swift', root: 'tv', importCounts: 6 },
        { pack: 'swift', root: 'car', importCounts: [6, 19] },
      ]),
    ).toStrictEqual({
      configured: [
        { ...ios, importCounts: {} },
        { ...ios, root: 'mac', importCounts: { names: 4 } },
        { ...ios, root: 'tv' },
        { ...ios, root: 'car' },
      ],
      warnings: [
        'stacks entry 1: importCounts.rules is not a whole number, 0 or ' +
          'more; ignored',
        'stacks entry 1: importCounts.names is not a whole number, 0 or ' +
          'more; ignored',
        'stacks entry 2: importCounts.rules is not a whole number, 0 or ' +
          'more; ignored',
        'stacks entry 3: importCounts is not an object of counts; ignored',
        'stacks entry 4: importCounts is not an object of counts; ignored',
      ],
    });
  });

  it('reads the mutation runner’s settings', () => {
    expect(
      stacksOf([
        {
          pack: 'swift',
          root: 'ios',
          mutation: {
            operators: ['EqualityOperator', 'MethodSwap'],
            workers: 3,
            timeoutFactor: 2,
            timeoutMs: 0,
            buildTimeoutMs: 60_000,
            unknown: true,
          },
        },
        { pack: 'swift', root: 'mac', mutation: {} },
      ]),
    ).toStrictEqual({
      configured: [
        {
          ...ios,
          mutation: {
            operators: ['EqualityOperator', 'MethodSwap'],
            workers: 3,
            timeoutFactor: 2,
            timeoutMs: 0,
            buildTimeoutMs: 60_000,
          },
        },
        { ...ios, root: 'mac', mutation: {} },
      ],
      warnings: [],
    });
  });

  it('drops a mutation setting of the wrong shape, by name, and keeps the rest', () => {
    expect(
      stacksOf([
        {
          pack: 'swift',
          root: 'ios',
          mutation: { operators: ['Nope'], workers: 2.5, timeoutMs: 100 },
        },
        { pack: 'swift', root: 'mac', mutation: ['workers'] },
        { pack: 'swift', root: 'tv', mutation: 'default' },
      ]),
    ).toStrictEqual({
      configured: [
        { ...ios, mutation: { timeoutMs: 100 } },
        { ...ios, root: 'mac' },
        { ...ios, root: 'tv' },
      ],
      warnings: [
        'stacks entry 1: mutation.operators must be "default" or a list of ' +
          'one or more operator names; ignored (every operator runs)',
        'stacks entry 1: mutation.workers must be a whole number, 1 or ' +
          'more; ignored',
        'stacks entry 2: mutation is not an object of settings; ignored',
        'stacks entry 3: mutation is not an object of settings; ignored',
      ],
    });
  });

  it('reads allowPluginsIn, requiredSettings and importRules', () => {
    expect(
      stacksOf([
        {
          pack: 'swift',
          root: 'ios',
          allowPluginsIn: [' ios/Tools/* ', 3],
          requiredSettings: ['strictMemorySafety', ''],
          importRules: ' ios/guardrails-imports.json ',
        },
      ]).configured,
    ).toStrictEqual([
      {
        ...ios,
        allowPluginsIn: ['ios/Tools/*'],
        requiredSettings: ['strictMemorySafety'],
        importRules: 'ios/guardrails-imports.json',
      },
    ]);
    expect(
      stacksOf([
        {
          pack: 'swift',
          root: 'ios',
          allowPluginsIn: 'ios/Tools/*',
          requiredSettings: 3,
          importRules: ['a.json'],
        },
        { pack: 'swift', root: 'mac', importRules: '  ', requiredSettings: [] },
      ]).configured,
    ).toStrictEqual([ios, { ...ios, root: 'mac', requiredSettings: [] }]);
  });

  it('reads the allowlist, each entry an identity at an exact version', () => {
    expect(
      stacksOf([
        {
          pack: 'swift',
          root: 'ios',
          allowlist: [
            { identity: ' swift-openapi-runtime ', version: ' 1.8.2 ' },
            {
              identity: 'gtm-session-fetcher',
              version: '3.5.0',
              via: ' googlesignin-ios ',
            },
            { identity: 'no-via', version: '1.0.0', via: '  ' },
            { identity: 'numeric-via', version: '1.0.0', via: 3 },
          ],
        },
      ]),
    ).toStrictEqual({
      configured: [
        {
          ...ios,
          allowlist: [
            { identity: 'swift-openapi-runtime', version: '1.8.2' },
            {
              identity: 'gtm-session-fetcher',
              version: '3.5.0',
              via: 'googlesignin-ios',
            },
            { identity: 'no-via', version: '1.0.0' },
            { identity: 'numeric-via', version: '1.0.0' },
          ],
        },
      ],
      warnings: [],
    });
  });

  it('drops an allowlist entry it cannot use, naming it by position', () => {
    expect(
      stacksOf([
        {
          pack: 'swift',
          root: 'ios',
          allowlist: [
            'swift-log',
            null,
            { identity: 'a' },
            { identity: 'b', version: '^1.0.0' },
            { identity: '  ', version: '1.0.0' },
            { identity: 3, version: '1.0.0' },
            { identity: 'c', version: 1 },
            { identity: 'kept', version: '10.20.30' },
          ],
        },
      ]),
    ).toStrictEqual({
      configured: [
        { ...ios, allowlist: [{ identity: 'kept', version: '10.20.30' }] },
      ],
      warnings: [1, 2, 3, 4, 5, 6, 7].map(
        (position) =>
          `stacks entry 1: allowlist entry ${String(position)} needs an ` +
          'identity and an exact x.y.z version; ignored',
      ),
    });
  });

  it('drops an allowlist that is not a list, and says so', () => {
    expect(
      stacksOf([{ pack: 'swift', root: 'ios', allowlist: { a: '1.0.0' } }]),
    ).toStrictEqual({
      configured: [ios],
      warnings: ['stacks entry 1: allowlist is not a list; ignored'],
    });
    expect(
      stacksOf([{ pack: 'swift', root: 'ios', allowlist: [] }]).configured,
    ).toStrictEqual([{ ...ios, allowlist: [] }]);
  });

  it('names dropped entries first, then what was dropped inside kept ones', () => {
    expect(
      stacksOf([
        { pack: 'swift', root: 'ios', developerDir: 'relative' },
        'nonsense',
        { pack: 'swift', root: 'mac', tools: 3 },
      ]).warnings,
    ).toStrictEqual([
      'stacks entry 2 is not an object; ignored',
      'stacks entry 1: developerDir is not an absolute path; ignored',
      'stacks entry 3: tools is not an object of tool to version; ignored',
    ]);
  });
});

function fixerCheckOf(
  fixerCheck: unknown,
): ReturnType<typeof loadConfig>['fixerCheck'] {
  writeFileSync(
    path.join(root, 'guardrails.config.json'),
    JSON.stringify({ fixerCheck }),
  );
  return loadConfig(root).fixerCheck;
}

describe('fixerCheck.alwaysRun (#338)', () => {
  it('runs no extra test by default', () => {
    expect(defaultConfig().fixerCheck).toEqual({ alwaysRun: [] });
    expect(loadConfig(root).fixerCheck).toEqual({ alwaysRun: [] });
  });

  it('keeps each glob, trimmed, in order', () => {
    expect(
      fixerCheckOf({ alwaysRun: [' test/architecture/**/*.test.ts ', 'a'] }),
    ).toEqual({ alwaysRun: ['test/architecture/**/*.test.ts', 'a'] });
  });

  it('drops an entry that is blank or not a string', () => {
    expect(
      fixerCheckOf({
        alwaysRun: [1, '', 'test/x.test.ts', ' '.repeat(3), null],
      }),
    ).toEqual({ alwaysRun: ['test/x.test.ts'] });
  });

  it.each([
    ['a missing key', {}],
    ['a fixerCheck that is not an object', 3],
    ['a fixerCheck that is a list', ['test/x.test.ts']],
    ['an alwaysRun that is a string', { alwaysRun: 'test/x.test.ts' }],
    ['an alwaysRun that is an object', { alwaysRun: { 0: 'test/x.test.ts' } }],
  ])('reads %s as no extra test', (_label, fixerCheck) => {
    expect(fixerCheckOf(fixerCheck)).toEqual({ alwaysRun: [] });
  });
});

it('routes structural findings to the identified Antigravity refactorer', () => {
  expect(toGateConfig(defaultConfig(), 'antigravity')).toHaveProperty(
    'structuralFixer',
    'guardrail-refactorer',
  );
});
