import { afterEach, describe, expect, it } from 'vitest';

import {
  clearGatePhase,
  currentGatePhase,
  setGatePhase,
} from '../src/gate-phase.js';

describe('the gate phase (#317)', () => {
  afterEach(() => {
    clearGatePhase();
  });

  it('is unknown before a gate says what it is doing', () => {
    expect(currentGatePhase()).toBeUndefined();
  });

  it('is the last phase a gate set', () => {
    setGatePhase('running eslint');
    setGatePhase('mutating 3 file(s)');
    expect(currentGatePhase()).toBe('mutating 3 file(s)');
  });

  it('is unknown again once cleared', () => {
    setGatePhase('running eslint');
    clearGatePhase();
    expect(currentGatePhase()).toBeUndefined();
  });
});
