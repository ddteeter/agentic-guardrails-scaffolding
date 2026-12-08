import { describe, expect, it } from 'vitest';

import { violationDigest } from '../src/state.js';
import {
  planManifest,
  planStop,
  type StructuralLoop,
} from '../src/structural-routing.js';
import {
  CLONE_RESHAPED_RULE,
  DUPLICATION_RULE,
  type Violation,
} from '../src/violation.js';

function v(partial: Partial<Violation> & Pick<Violation, 'ruleId'>): Violation {
  return {
    file: 'src/foo.ts',
    message: 'boom',
    severity: 'error',
    fixable: false,
    tool: 'eslint',
    ...partial,
  };
}

const reshaped = v({ ruleId: CLONE_RESHAPED_RULE, file: 'src/a.ts', line: 3 });
const clone = v({ ruleId: DUPLICATION_RULE, file: 'src/b.ts', line: 7 });
const secondClone = v({ ruleId: DUPLICATION_RULE, file: 'src/c.ts', line: 9 });
const other = v({ ruleId: 'ts/2322', file: 'src/d.ts', line: 1 });
const refactorer = 'guardrail-refactorer';

/**
The loop state a block over `violations` would have saved.
*/
function loopOver(
  violations: readonly Violation[],
  isHandedBack: boolean,
): StructuralLoop {
  return { digest: violationDigest(violations), isHandedBack };
}

describe('planManifest', () => {
  it.each<{
    name: string;
    violations: Violation[];
    structuralFixer: string | undefined;
    loop: StructuralLoop | undefined;
    kind: string;
    entries: Violation[];
    held: Violation[];
    fixer?: string;
  }>([
    {
      name: 'clone-reshaped findings go first, and everything else is held',
      violations: [other, reshaped],
      structuralFixer: refactorer,
      loop: undefined,
      kind: 'reshaped',
      entries: [reshaped],
      held: [other],
    },
    {
      name: 'reshaped wins over a structural finding, which is held too',
      violations: [clone, reshaped, other],
      structuralFixer: refactorer,
      loop: loopOver([clone], true),
      kind: 'reshaped',
      entries: [reshaped],
      held: [clone, other],
    },
    {
      name: 'a structural finding with no refactorer offered is handed back',
      violations: [other, clone],
      structuralFixer: undefined,
      loop: undefined,
      kind: 'handed-back',
      entries: [clone],
      held: [other],
    },
    {
      name: 'the same structural findings as a handed-back loop stay handed back',
      violations: [clone, other],
      structuralFixer: refactorer,
      loop: loopOver([clone], true),
      kind: 'handed-back',
      entries: [clone],
      held: [other],
    },
    {
      name: 'structural findings go to the refactorer, and the rest are held',
      violations: [other, clone, secondClone],
      structuralFixer: refactorer,
      loop: undefined,
      kind: 'structural',
      fixer: refactorer,
      entries: [clone, secondClone],
      held: [other],
    },
    {
      name: 'structural findings alone hold nothing back',
      violations: [clone],
      structuralFixer: refactorer,
      loop: undefined,
      kind: 'structural',
      fixer: refactorer,
      entries: [clone],
      held: [],
    },
    {
      name: 'a loop not yet handed back names the refactorer again',
      violations: [clone],
      structuralFixer: refactorer,
      loop: loopOver([clone], false),
      kind: 'structural',
      fixer: refactorer,
      entries: [clone],
      held: [],
    },
    {
      name: 'a handed-back loop over different findings is structural again',
      violations: [clone, secondClone, other],
      structuralFixer: refactorer,
      loop: loopOver([clone], true),
      kind: 'structural',
      fixer: refactorer,
      entries: [clone, secondClone],
      held: [other],
    },
    {
      name: 'a handed-back digest is compared over the structural findings only',
      violations: [clone, other],
      structuralFixer: refactorer,
      loop: loopOver([clone, other], true),
      kind: 'structural',
      fixer: refactorer,
      entries: [clone],
      held: [other],
    },
    {
      name: 'nothing structural or reshaped puts everything in the manifest',
      violations: [other],
      structuralFixer: refactorer,
      loop: loopOver([clone], true),
      kind: 'everything',
      entries: [other],
      held: [],
    },
    {
      name: 'an empty block plans an empty manifest',
      violations: [],
      structuralFixer: undefined,
      loop: undefined,
      kind: 'everything',
      entries: [],
      held: [],
    },
  ])(
    '$name',
    ({ violations, structuralFixer, loop, kind, entries, held, fixer }) => {
      expect(planManifest({ violations, structuralFixer, loop })).toEqual({
        kind,
        entries,
        held,
        ...(fixer !== undefined && { fixer }),
      });
    },
  );

  it('names whichever structural fixer it is given', () => {
    expect(
      planManifest({
        violations: [clone],
        structuralFixer: 'house-refactorer',
        loop: undefined,
      }),
    ).toEqual({
      kind: 'structural',
      fixer: 'house-refactorer',
      entries: [clone],
      held: [],
    });
  });

  it.each([
    ['not fixable', { fixable: false }],
    ['fixable', { fixable: true }],
    ['a warning', { severity: 'warn' as const }],
  ])('a structural finding that is %s plans the same', (_name, partial) => {
    const finding = { ...clone, ...partial };
    expect(
      planManifest({
        violations: [other, finding],
        structuralFixer: refactorer,
        loop: undefined,
      }),
    ).toEqual({
      kind: 'structural',
      fixer: refactorer,
      entries: [finding],
      held: [other],
    });
  });
});

describe('planStop', () => {
  it.each<{
    name: string;
    violations: Violation[];
    structuralFixer: string | undefined;
    loop: StructuralLoop | undefined;
    kind: string;
    entries: Violation[];
    held: Violation[];
  }>([
    {
      name: 'a handed-back loop with findings held gives the ladder those',
      violations: [clone, other],
      structuralFixer: refactorer,
      loop: loopOver([clone], true),
      kind: 'held-over',
      entries: [other],
      held: [clone],
    },
    {
      name: 'the same with no refactorer offered',
      violations: [clone, other],
      structuralFixer: undefined,
      loop: loopOver([clone], true),
      kind: 'held-over',
      entries: [other],
      held: [clone],
    },
    {
      name: 'a first hand-back, with no refactorer offered, stays a hand-back',
      violations: [clone, other],
      structuralFixer: undefined,
      loop: undefined,
      kind: 'handed-back',
      entries: [clone],
      held: [other],
    },
    {
      name: 'a handed-back loop with nothing held stays a hand-back',
      violations: [clone],
      structuralFixer: refactorer,
      loop: loopOver([clone], true),
      kind: 'handed-back',
      entries: [clone],
      held: [],
    },
    {
      name: 'a reshaped plan is never held over, whatever the loop matches',
      violations: [reshaped, other],
      structuralFixer: refactorer,
      loop: loopOver([reshaped], true),
      kind: 'reshaped',
      entries: [reshaped],
      held: [other],
    },
  ])('$name', ({ name: _name, kind, entries, held, ...input }) => {
    expect(planStop(input)).toMatchObject({ kind, entries, held });
  });
});
