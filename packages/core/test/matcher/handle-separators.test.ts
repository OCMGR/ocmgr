/**
 * Vanity strips happen only where the handle itself marks a boundary.
 *
 * `io`, `eng`, `app` and `code` may be vanity suffixes in `jsmith-io` and
 * `jsmith.eng`, but part of the name in `antonio`. A leading `the` may belong
 * to `theresia`, `thessaly` or `thenmozhi`; a name list cannot cover every
 * case. These strips need a separator next to them in the raw handle.
 */
import { describe, expect, it } from 'vitest';
import { handleNameRelation, handleStem } from '../../src/normalise/index.js';
import { scorePair } from '../../src/score.js';
import { ident } from '../helpers.js';

describe('handleStem strips a separated vanity affix and nothing that is part of a word', () => {
  it('strips io, eng, app and code when a separator precedes them', () => {
    expect(handleStem('jsmith-io')).toBe('jsmith');
    expect(handleStem('jsmith.eng')).toBe('jsmith');
    expect(handleStem('acme_app')).toBe('acme');
    expect(handleStem('jsmith-code')).toBe('jsmith');
    expect(handleStem('jsmith-io42')).toBe('jsmith');
  });

  it('leaves them alone when they end a word', () => {
    expect(handleStem('antonio')).toBe('antonio');
    expect(handleStem('weizheng')).toBe('weizheng');
    expect(handleStem('knapp')).toBe('knapp');
    expect(handleStem('jsmithcode')).toBe('jsmithcode');
  });

  it('strips a leading the only when a separator follows it', () => {
    expect(handleStem('the-real-jsmith')).toBe('realjsmith');
    expect(handleStem('the_jsmith')).toBe('jsmith');
    expect(handleStem('the.jsmith42')).toBe('jsmith');
    expect(handleStem('thejsmith')).toBe('thejsmith');
    for (const name of ['theodore', 'theresa', 'theresia', 'thessaly', 'thenmozhi', 'theo']) {
      expect(handleStem(name), name).toBe(name);
    }
  });

  it('keeps the strips that never needed a separator', () => {
    expect(handleStem('@Jane_Doe-dev99')).toBe('janedoe');
    expect(handleStem('janedoe2dev')).toBe('janedoe');
    expect(handleStem('acmehq')).toBe('acme');
    expect(handleStem('jane123456dev99')).toBe('jane');
    expect(handleStem('dev')).toBeNull();
    expect(handleStem('dev-dev')).toBeNull();
    expect(handleStem('jsmith-2')).toBe('jsmith');
  });

  it('still reads a handle that is `the` plus the name as the name', () => {
    expect(handleNameRelation('thetheodore', ['Theodore Smith']).dependence).toBe('derived');
    expect(handleNameRelation('the_theodore', ['Theodore Smith']).dependence).toBe('derived');
  });
});

/**
 * A camelCase boundary in the raw handle is a separator. It must be read
 * before casefolding erases it, so `TheJSmith` and `JSmithCode` can meet
 * `jsmith`.
 */
describe('a camelCase boundary separates words', () => {
  it('strips a camelCased leading the and a camelCased vanity suffix', () => {
    expect(handleStem('TheJSmith')).toBe('jsmith');
    expect(handleStem('TheCodingAda')).toBe('codingada');
    expect(handleStem('JSmithCode')).toBe('jsmith');
    expect(handleStem('jsmithIO')).toBe('jsmith');
    expect(handleStem('JSmithApp42')).toBe('jsmith');
    expect(handleStem('𝐓𝐡𝐞𝐉𝐒𝐦𝐢𝐭𝐡')).toBe('jsmith');
  });

  it('leaves an all-lower-case or all-capital handle whole', () => {
    expect(handleStem('thejsmith')).toBe('thejsmith');
    expect(handleStem('jsmithcode')).toBe('jsmithcode');
    expect(handleStem('THEJSMITH')).toBe('thejsmith');
    expect(handleStem('Antonio')).toBe('antonio');
    expect(handleStem('Theodore')).toBe('theodore');
    expect(handleStem('İsmail')).toBe('ismail');
  });

  it('scores a camelCased vanity handle against the plain one as before LOWs a and b', () => {
    const pair = (name: string, a: string, b: string) =>
      scorePair(
        ident('a', 'slack', [
          ['name', name],
          ['handle', a],
        ]),
        ident('b', 'github', [
          ['name', name],
          ['handle', b],
        ]),
      );
    const the = pair('John Smith', 'TheJSmith', 'jsmith');
    expect(the.decision).toBe('review');
    expect(the.p).toBeCloseTo(0.982, 3);
    expect(pair('John Smith', 'JSmithCode', 'jsmith').p).toBeCloseTo(0.982, 3);
    expect(pair('Ada Byron', 'TheCodingAda', 'codingada').p).toBeCloseTo(0.982, 3);
    // All lower-case: no boundary, so no strip.
    expect(pair('John Smith', 'thejsmith', 'jsmith').decision).toBe('ignore');
  });
});
