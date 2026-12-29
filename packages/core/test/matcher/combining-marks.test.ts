/**
 * Combining marks are part of a word, not a separator.
 *
 * `transliterate` hands back NFKD. Devanagari, Thai, Tamil and the other
 * abugidas write vowels as combining marks (`\p{M}`). Splitting on
 * `[^\p{L}\p{N}]` would turn `अमित शर्मा` and `अमिता शर्मा` into the same
 * consonants-only tokens, `अम त शर म`, granting `name: equal` (+4.0) and a
 * shared `name_key`. Japanese kana would lose their voicing the same way
 * (`ガク` → `カ ク`). Latin diacritics that `transliterate` folds stay folded.
 */
import { describe, expect, it } from 'vitest';
import { blockingKeys } from '../../src/blocking.js';
import {
  companyNameKey,
  compareNames,
  handleNameRelation,
  nameKey,
  nameTokens,
  normaliseHandle,
  trigrams,
} from '../../src/normalise/index.js';
import { scorePair } from '../../src/score.js';
import { ident } from '../helpers.js';

const DIFFERENT: ReadonlyArray<[string, string]> = [
  ['अमित शर्मा', 'अमिता शर्मा'],
  ['सुमित वर्मा', 'सामित वर्मा'],
  ['ปิติ สุข', 'ปีติ สุข'],
  ['สมชาย ใจดี', 'สมชาย ใจดี่'],
  ['குமார் ராஜ்', 'குமரி ராஜ்'],
  ['ガク タロウ', 'カク タロウ'],
];

describe('combining marks stay inside tokens', () => {
  it('does not turn emoji presentation selectors into name or handle evidence', () => {
    const first = ident('a', 'github', [['name', '❤️ 🛠️']]);
    const second = ident('b', 'slack', [['name', '☀️ 🗓️']]);
    expect(blockingKeys(first).filter((k) => k.kind === 'name_key')).toEqual([]);
    expect(scorePair(first, second).signals.find((s) => s.signal === 'name')?.weight).toBe(0);
    expect(nameTokens('Ada Lovelace ❤️')).toEqual(['ada', 'lovelace']);
    expect(normaliseHandle('pilot🛠️')).toBe('pilot');
    expect(companyNameKey('Odyssey LLC ❤️')).toBe('odyssey');
  });

  it('tokenises abugida and kana names by word, marks included', () => {
    expect(nameTokens('अमित शर्मा')).toEqual(['अमित', 'शर्मा']);
    expect(nameTokens('สมชาย ใจดี')).toEqual(['สมชาย', 'ใจดี']);
    expect(nameTokens('குமார் ராஜ்')).toEqual(['குமார்', 'ராஜ்']);
    expect(nameTokens('ガク タロウ')).toEqual(['ガク', 'タロウ']);
  });

  for (const [x, y] of DIFFERENT) {
    it(`does not read "${x}" and "${y}" as one name`, () => {
      expect(nameKey(x)).not.toBe(nameKey(y));
      expect(compareNames(x, y).match).not.toBe('equal');
    });
  }

  it('gives two different Hindi names neither the equal name weight nor a shared name_key', () => {
    const a = ident('a', 'slack', [['name', 'अमित शर्मा']]);
    const b = ident('b', 'github', [['name', 'अमिता शर्मा']]);
    expect(scorePair(a, b).signals.find((s) => s.signal === 'name')?.variant).not.toBe('equal');
    const ka = blockingKeys(a).filter((k) => k.kind === 'name_key');
    const kb = blockingKeys(b).filter((k) => k.kind === 'name_key');
    expect(ka.some((k) => kb.some((j) => j.value === k.value))).toBe(false);
  });

  it('still matches the same name written twice', () => {
    expect(compareNames('अमित शर्मा', 'अमित शर्मा').match).toBe('equal');
    // Decomposed and precomposed kana are one name.
    expect(compareNames('\u30ab\u3099\u30af タロウ', '\u30ac\u30af タロウ').match).toBe('equal');
  });

  it('keeps marks in handles, companies and trigrams', () => {
    expect(normaliseHandle('अमित')).toBe('अमित');
    expect(normaliseHandle('अमित')).not.toBe(normaliseHandle('अमिता'));
    expect(companyNameKey('टाटा मोटर्स')).toBe('टाटा मोटर्स');
    expect([...trigrams('अमित')].every((t) => !t.trim().includes(' '))).toBe(true);
    expect(trigrams('अमित')).not.toEqual(trigrams('अमत'));
    expect(handleNameRelation('अमितशर्मा', ['अमित शर्मा']).dependence).toBe('derived');
    expect(handleNameRelation('สมชาย', ['สมชาย ใจดี']).dependence).toBe('derived');
  });

  it('leaves Latin folding as it was', () => {
    expect(nameTokens('José García')).toEqual(['jose', 'garcia']);
    expect(nameTokens('İsmail Yıldız')).toEqual(['ismail', 'yildiz']);
    expect(nameTokens('Łukasz Żółć')).toEqual(['lukasz', 'zolc']);
    expect(normaliseHandle('İsmail')).toBe('ismail');
    expect(normaliseHandle('José')).toBe('josé');
    expect(companyNameKey('İş Bankası')).toBe(companyNameKey('iş bankası'));
  });
});
