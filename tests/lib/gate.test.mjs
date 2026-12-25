import { describe, expect, it } from 'vitest';
import { FAIL_ON_LEVELS, failingSeverities, passes } from '../../plugins/atelier/lib/gate.mjs';

describe('gate', () => {
  const CASES = [
    ['critical', ['critical']],
    ['serious', ['critical', 'serious']],
    ['moderate', ['critical', 'serious', 'moderate']],
    ['minor', ['critical', 'serious', 'moderate', 'minor']],
    ['none', []],
  ];

  it.each(CASES)('at %s only %j fail an audit', (failOn, failing) => {
    expect(failingSeverities(failOn)).toEqual(failing);
    // null is an axe rule without an impact.
    for (const severity of ['critical', 'serious', 'moderate', 'minor', null]) {
      expect(passes([severity], failOn), String(severity)).toBe(!failing.includes(severity));
    }
  });

  it('knows no other level, and one failing rule among others is enough', () => {
    expect(CASES.map(([failOn]) => failOn)).toEqual([...FAIL_ON_LEVELS]);
    expect(passes([], 'minor')).toBe(true);
    expect(passes(['minor', null, 'moderate'], 'serious')).toBe(true);
    expect(passes(['minor', null, 'serious', 'moderate'], 'serious')).toBe(false);
  });

  it('throws for an unknown level, so a typo never lets a page pass', () => {
    for (const bad of [undefined, null, '', 'high', 'Serious', 0]) {
      expect(() => passes(['critical'], bad), String(bad)).toThrow(/^failOn must be one of critical, serious, moderate, minor, none$/);
    }
  });
});
