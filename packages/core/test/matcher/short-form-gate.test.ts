/**
 * A handle that is a short form of the person's name is the name.
 *
 * `theo` is a short form of Theodore, Theodora and Theophilus, rather than
 * an independent anchor or a mere truncation. `teddy` can mean Theodore
 * as well as Edward. Homonyms sharing these handles need review.
 */
import { describe, expect, it } from 'vitest';
import { keyId } from '../../src/blocking.js';
import {
  compareNames,
  handleNameRelation,
  handleStem,
  nameKey,
  sameGivenName,
} from '../../src/normalise/index.js';
import { scorePair } from '../../src/score.js';
import { ident } from '../helpers.js';

function namesakes(name: string, handle: string) {
  const keyCounts = new Map([
    [keyId('handle_stem', handleStem(handle) ?? ''), 2],
    [keyId('name_key', nameKey(name, 1) ?? ''), 2],
  ]);
  return scorePair(
    ident('a', 'slack', [
      ['name', name],
      ['handle', handle],
    ]),
    ident('b', 'github', [
      ['name', name],
      ['handle', handle],
    ]),
    { keyCounts },
  );
}

describe('short forms of a name gate like the name (review of PR #72, M1)', () => {
  for (const [name, handle] of [
    ['Theodore Smith', 'theo'],
    ['Theodore Smith', 'theo42'],
    ['Theodora Smith', 'theo'],
    ['Theophilus Smith', 'theo'],
    ['Theodore Smith', 'teddy'],
    ['Christopher Lee', 'chris'],
    ['Alexandra Novak', 'alexa'],
    ['Maximilian Weber', 'webe'],
  ] as const) {
    it(`${handle} for ${name}`, () => {
      expect(handleNameRelation(handle, [name]).dependence).toBe('derived');
      expect(namesakes(name, handle).decision).not.toBe('auto');
    });
  }

  it('knows the Theodore short forms as given names', () => {
    expect(sameGivenName('teddy', 'theodore')).toBe(true);
    expect(sameGivenName('theo', 'theodore')).toBe(true);
    expect(sameGivenName('teddy', 'edward')).toBe(true);
    expect(compareNames('Ted Smith', 'Theodore Smith').match).toBe('similar');
  });

  it('does not call a handle that merely starts like a name derived', () => {
    expect(handleNameRelation('quietfox', ['Theodore Smith']).dependence).toBe('independent');
    // Three letters is too short to be read as a prefix.
    expect(handleNameRelation('the', ['Theodore Smith']).dependence).not.toBe('derived');
  });
});

/**
 * The short-form table is symmetric over its whole extent: two short forms
 * of one full name are related too. `theo`/`teddy` and `thea`/`dora` must
 * agree just as each agrees with Theodore or Theodora.
 */
describe('two short forms of one full name are one given name', () => {
  it('relates short forms that share a full name, both ways', () => {
    for (const [a, b] of [
      ['theo', 'teddy'],
      ['theo', 'ted'],
      ['thea', 'dora'],
      ['dora', 'dot'],
      ['teddie', 'thea'],
    ] as const) {
      expect(sameGivenName(a, b), `${a}/${b}`).toBe(true);
      expect(sameGivenName(b, a), `${b}/${a}`).toBe(true);
    }
  });

  it('does not relate short forms whose full names differ', () => {
    expect(sameGivenName('theo', 'dot')).toBe(false);
    expect(sameGivenName('dot', 'theo')).toBe(false);
    expect(sameGivenName('teo', 'dora')).toBe(false);
  });

  it('compares the names as a nickname match', () => {
    expect(compareNames('Theo Smith', 'Teddy Smith').match).toBe('similar');
    expect(compareNames('Teddy Smith', 'Theo Smith').match).toBe('similar');
  });
});
