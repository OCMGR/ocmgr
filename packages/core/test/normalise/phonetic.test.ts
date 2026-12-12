import { describe, expect, it } from 'vitest';
import { metaphone } from '../../src/normalise/phonetic.js';

describe('metaphone', () => {
  it('collapses homophones', () => {
    expect(metaphone('Smith')).toBe(metaphone('Smyth'));
    expect(metaphone('Philips')).toBe(metaphone('Fillips'));
    expect(metaphone('Catherine')).toBe(metaphone('Katherine'));
    expect(metaphone('Stephen')).toBe(metaphone('Steven'));
    expect(metaphone('Jon')).toBe(metaphone('John'));
  });
  it('produces the expected keys for common words', () => {
    expect(metaphone('Thomas')).toBe('0MS');
    expect(metaphone('Knight')).toBe('NT');
    expect(metaphone('Wright')).toBe('RT');
    expect(metaphone('Schmidt')).toBe('SKMTT');
    expect(metaphone('Xavier')).toBe('SFR');
    expect(metaphone('Dumb')).toBe('TM');
    expect(metaphone('Judge')).toBe('JJ');
  });
  it('keeps a leading vowel and drops the rest', () => {
    expect(metaphone('Adams')).toBe('ATMS');
    expect(metaphone('Ollie')).toBe('OL');
  });
  it('distinguishes clearly different surnames', () => {
    expect(metaphone('Garcia')).not.toBe(metaphone('Wilson'));
  });
  it('is empty for empty or non-letter input', () => {
    expect(metaphone('')).toBe('');
    expect(metaphone('123')).toBe('');
  });
});
