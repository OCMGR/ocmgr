import { describe, expect, it } from 'vitest';
import { handleStem, normaliseHandle } from '../../src/normalise/handle.js';

describe('normaliseHandle', () => {
  it('casefolds and strips @ and separators', () => {
    expect(normaliseHandle('@Jane_Doe')).toBe('janedoe');
    expect(normaliseHandle('jane.doe-99')).toBe('janedoe99');
  });
});

describe('handleStem', () => {
  it('strips trailing digits and known suffixes, repeatedly', () => {
    expect(handleStem('@Jane_Doe-dev99')).toBe('janedoe');
    expect(handleStem('janedoe2dev')).toBe('janedoe');
    expect(handleStem('acmehq')).toBe('acme');
    expect(handleStem('acme_official')).toBe('acme');
    // A leading `the` goes only when a separator follows it.
    expect(handleStem('the_janedoe')).toBe('janedoe');
    expect(handleStem('thejanedoe')).toBe('thejanedoe');
  });
  it('never empties a handle by stripping', () => {
    expect(handleStem('dev')).toBeNull();
    expect(handleStem('official')).toBeNull();
    expect(handleStem('dev-dev')).toBeNull();
    expect(handleStem('dev_dev_dev')).toBeNull();
  });
  it('rejects stems shorter than four characters', () => {
    expect(handleStem('bob')).toBeNull();
    expect(handleStem('bob123')).toBeNull();
    expect(handleStem('bobb')).toBe('bobb');
    expect(handleStem('bob', 3)).toBe('bob');
  });
  it('keeps digits inside a handle', () => {
    expect(handleStem('r2d2fan')).toBe('r2d2fan');
    expect(handleStem('k8s_jane')).toBe('k8sjane');
    expect(handleStem('jane123456fan')).toBe('jane123456fan');
    expect(handleStem('jane123456dev99')).toBe('jane');
    expect(handleStem('123456')).toBe('123456');
  });
});
