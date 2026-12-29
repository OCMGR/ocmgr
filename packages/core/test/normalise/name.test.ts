import { describe, expect, it } from 'vitest';
import {
  canonicalGivenName,
  compareNames,
  nameKey,
  namePhoneticKey,
  nameTokens,
  normaliseName,
  sameGivenName,
} from '../../src/normalise/name.js';

describe('nameTokens / normaliseName', () => {
  it('casefolds, transliterates and strips punctuation and emoji', () => {
    expect(nameTokens('  José   NÚÑEZ 🚀 ')).toEqual(['jose', 'nunez']);
    expect(normaliseName("Conor O'Brien-Smith")).toBe('conor obrien smith');
    expect(normaliseName('Jean‐Luc Picard')).toBe('jean luc picard');
  });
  it('drops honorifics and generational suffixes', () => {
    expect(nameTokens('Dr. Jane Doe')).toEqual(['jane', 'doe']);
    expect(nameTokens('John Smith Jr.')).toEqual(['john', 'smith']);
    expect(nameTokens('Mr')).toEqual(['mr']);
  });
  it('removes stacked titles and credentials while keeping the actual name', () => {
    for (const name of [
      'Prof. Dr. Ada Lovelace',
      'Ada Lovelace, MD, PhD',
      'Dr. Ada Lovelace Jr., M.B.A.',
      'Ada Lovelace, C.P.A.',
      'Ada Lovelace, Ph.D.',
      'Ada Lovelace, M.D.',
      'Ada Lovelace, M.D. Jr.',
    ]) {
      expect(nameKey(name), name).toBe('ada lovelace');
      expect(namePhoneticKey(name), name).toBe(namePhoneticKey('Ada Lovelace'));
    }
    expect(nameTokens('M.D. Lovelace')).toEqual(['m', 'd', 'lovelace']);
    expect(nameTokens('Petrov I.V.')).toEqual(['petrov', 'i', 'v']);
    expect(nameTokens('Smith, J.R.')).toEqual(['smith', 'j', 'r']);
    expect(nameTokens('Petrov M.D.')).toEqual(['petrov', 'm', 'd']);
    expect(compareNames('Petrov I.I.', 'Petrov I.V.').match).toBe('different');
    expect(nameTokens('Ada M D')).toEqual(['ada', 'm', 'd']);
    expect(nameTokens('Prof. Dr. Li')).toEqual(['li']);
    expect(nameTokens('Ada Lord King')).toEqual(['ada', 'lord', 'king']);
  });
  it('handles full-width and combined forms via NFKC', () => {
    expect(nameTokens('Ｊｏｈｎ Ｓｍｉｔｈ')).toEqual(['john', 'smith']);
  });
  it('is empty for empty or symbol-only input', () => {
    expect(nameTokens('')).toEqual([]);
    expect(nameTokens('🚀🚀')).toEqual([]);
  });
});

describe('nameKey', () => {
  it('sorts tokens so order does not matter', () => {
    expect(nameKey('John Smith')).toBe('john smith');
    expect(nameKey('Smith, John')).toBe('john smith');
    expect(nameKey('smith john')).toBe(nameKey('John Smith'));
  });
  it('requires two tokens by default', () => {
    expect(nameKey('Madonna')).toBeNull();
    expect(nameKey('Madonna', 1)).toBe('madonna');
  });
});

describe('namePhoneticKey', () => {
  it('is metaphone(last) + first initial', () => {
    expect(namePhoneticKey('John Smith')).toBe('SM0j');
    expect(namePhoneticKey('Jon Smyth')).toBe('SM0j');
    expect(namePhoneticKey('Jane Smith')).toBe('SM0j');
    expect(namePhoneticKey('Katherine Philips')).toBe('FLPSk');
    expect(namePhoneticKey('Kate Phillips')).toBe('FLPSk');
  });
  it('is null without a surname', () => {
    expect(namePhoneticKey('Cher')).toBeNull();
  });
});

describe('nicknames', () => {
  it('canonicalises and compares given names', () => {
    expect(canonicalGivenName('Bob')).toBe('robert');
    expect(canonicalGivenName('Robert')).toBe('robert');
    expect(sameGivenName('Bob', 'Robert')).toBe(true);
    expect(sameGivenName('Bill', 'William')).toBe(true);
    expect(sameGivenName('Kate', 'Katherine')).toBe(true);
    expect(sameGivenName('Bob', 'William')).toBe(false);
  });
});

describe('compareNames', () => {
  it('reports equal for the same sorted tokens', () => {
    expect(compareNames('John Smith', 'smith, JOHN').match).toBe('equal');
  });
  it('reports similar for near-typos, nicknames and initials', () => {
    expect(compareNames('Jonathan Smith', 'Jonathon Smith').match).toBe('similar');
    expect(compareNames('Bob Smith', 'Robert Smith')).toMatchObject({
      match: 'similar',
      reason: 'nickname',
    });
    expect(compareNames('J Smith', 'John Smith')).toMatchObject({
      match: 'similar',
      reason: 'initial+last',
    });
  });
  it('reports different only when both sides have two or more tokens', () => {
    expect(compareNames('John Smith', 'Mary Jones').match).toBe('different');
    expect(compareNames('John Smith', 'Jane Smith').match).toBe('different');
    expect(compareNames('John', 'Mary Jones').match).toBe('incomparable');
    expect(compareNames('', 'Mary Jones').match).toBe('incomparable');
  });
  it('never reports equal for single tokens; "Michael" = "Michael" is only similar', () => {
    expect(compareNames('Michael', 'michael')).toMatchObject({
      match: 'similar',
      reason: 'single_token_equal',
      jaroWinkler: 1,
    });
    expect(compareNames('Michael', 'Michael Smith').match).toBe('similar');
    expect(compareNames('Michael', 'Micheal').match).toBe('similar');
    expect(compareNames('Michael', 'Sarah').match).toBe('incomparable');
  });
  it('treats a lone token contained in the other name as weakly similar', () => {
    expect(compareNames('Smith', 'John Smith')).toMatchObject({
      match: 'similar',
      reason: 'single_token_in_other',
    });
  });
});
