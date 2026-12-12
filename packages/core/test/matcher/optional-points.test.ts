/**
 * Hebrew points and Arabic harakat are optional vowel marks, not spelling.
 *
 * Names in both scripts are almost always written unpointed, and the same
 * name with its vowels marked is the same name. Keeping every combining mark
 * would make `مُحَمَّد علي` a different token from `محمد علي` — only
 * Jaro-Winkler-similar, never equal, and never the same `name_key`.
 */
import { describe, expect, it } from 'vitest';
import { compareNames, nameKey, nameTokens, transliterate } from '../../src/normalise/index.js';

describe('pointed and unpointed Hebrew and Arabic names are one name', () => {
  for (const [pointed, plain] of [
    ['מֹשֶׁה כֹּהֵן', 'משה כהן'],
    ['مُحَمَّد علي', 'محمد علي'],
    ['عَلِيّ حَسَن', 'علي حسن'],
  ] as const) {
    it(`${pointed} = ${plain}`, () => {
      expect(nameTokens(pointed)).toEqual(nameTokens(plain));
      expect(nameKey(pointed)).toBe(nameKey(plain));
      expect(compareNames(pointed, plain).match).toBe('equal');
    });
  }

  it('keeps the Hebrew punctuation in that block, and other scripts’ marks', () => {
    // Maqaf (U+05BE) is a hyphen: still a word boundary.
    expect(nameTokens('בן־גוריון')).toEqual(['בן', 'גוריון']);
    expect(transliterate('अमित')).toBe('अमित');
  });
});
