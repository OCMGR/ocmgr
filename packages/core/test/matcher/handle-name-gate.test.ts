/**
 * The review gate must see a handle that is the person's own name,
 * however `handleStem` trims it.
 *
 * `handleStem` strips vanity suffixes and a leading `the` at boundaries so
 * `jdoe-dev` and `the-jdoe` block with `jdoe`. Stripping inside real names
 * would turn `theodore` into `odore`, `antonio` into `anton` and `weizheng`
 * into `weizh`. Classifying only those stems would wrongly make a name-built
 * handle independent evidence and let homonyms auto-link without review.
 */
import { describe, expect, it } from 'vitest';
import { keyId } from '../../src/blocking.js';
import { handleNameRelation, handleStem, nameKey } from '../../src/normalise/index.js';
import { scorePair } from '../../src/score.js';
import { ident } from '../helpers.js';

/** Two different people who share a display name and a name-built handle. */
function namesakes(name: string, handle: string) {
  const keyCounts = new Map([
    [keyId('handle_stem', handleStem(handle) ?? ''), 2],
    [keyId('name_key', nameKey(name, 1) ?? ''), 2],
  ]);
  return scorePair(
    ident(`sl-${handle}`, 'slack', [
      ['name', name],
      ['handle', handle],
    ]),
    ident(`gh-${handle}`, 'github', [
      ['name', name],
      ['handle', handle],
    ]),
    { keyCounts },
  );
}

const CASES: ReadonlyArray<[name: string, handles: string[]]> = [
  // Name-built handles without a vanity prefix or suffix.
  ['John Smith', ['jsmith', 'johnsmith', 'smith']],
  ['Mark Feng', ['markfeng']],
  // Prefixes and suffixes inside a name must stay.
  ['Theodore Smith', ['theodore', 'theodoresmith', 'theodore42', 'smiththeodore']],
  ['Theresa Ng', ['theresa', 'theresang']],
  ['Antonio Rossi', ['antonio', 'antoniorossi', 'antonio7']],
  ['Emilio Ruiz', ['emilio', 'emilioruiz']],
  ['Wei Zheng', ['weizheng', 'zhengwei']],
  ['Lu Cheng', ['lucheng']],
  ['Rahul Dev', ['rahuldev']],
  ['Hans Knapp', ['hansknapp', 'knapp']],
  ['Ann Blythe', ['annblythe', 'blythe']],
  // Scripts the normaliser keeps, with and without the marks NFKD strips.
  ['José García', ['josé', 'jose', 'josegarcia', 'joségarcía', 'garcía']],
  ['Łukasz Żółć', ['łukasz', 'lukaszzolc']],
  ['Владимир Путин', ['владимир', 'владимирпутин', 'путин']],
  ['Νίκος Παππάς', ['νίκος', 'νικοςπαππας']],
  ['محمد علي', ['محمدعلي', 'محمد']],
];

describe('the name-derived handle gate sees through handleStem', () => {
  for (const [name, handles] of CASES) {
    for (const handle of handles) {
      it(`${handle} for ${name} is the name, so two ${name}s wait for a person`, () => {
        const r = handleNameRelation(handle, [name]);
        expect(r.dependence, JSON.stringify(r)).toBe('derived');
        const pair = namesakes(name, handle);
        expect(pair.decision, JSON.stringify(pair.gate)).not.toBe('auto');
      });
    }
  }

  it('fires the gate itself, not just a lower score, for the over-stripped names', () => {
    for (const [name, handle] of [
      ['Theodore Smith', 'theodore'],
      ['Antonio Rossi', 'antonio'],
      ['Wei Zheng', 'weizheng'],
      ['Emilio Ruiz', 'emilio'],
      ['Theresa Ng', 'theresa'],
    ] as const) {
      expect(namesakes(name, handle).forcedReview, `${name} ${handle}`).toContain(
        'handle_derived_from_name',
      );
    }
  });

  it('no longer reads antonio and anton as one handle', () => {
    const r = scorePair(
      ident('a', 'slack', [
        ['name', 'Antonio Rossi'],
        ['handle', 'antonio'],
      ]),
      ident('b', 'github', [
        ['name', 'Anton Rossi'],
        ['handle', 'anton'],
      ]),
    );
    const handle = r.signals.find((s) => s.signal === 'handle');
    expect(handle?.variant).not.toBe('equal');
  });

  it('keeps the name endings handleStem used to strip, and the vanity strips that are not names', () => {
    expect(handleStem('antonio')).toBe('antonio');
    expect(handleStem('weizheng')).toBe('weizheng');
    expect(handleStem('theodore')).toBe('theodore');
    expect(handleStem('theresa')).toBe('theresa');
    expect(handleStem('blythe')).toBe('blythe');
    expect(handleStem('knapp')).toBe('knapp');
    expect(handleStem('jdoe-dev')).toBe('jdoe');
    expect(handleStem('the-jdoe')).toBe('jdoe');
    expect(handleStem('jdoe_official')).toBe('jdoe');
    expect(handleStem('jdoehq42')).toBe('jdoe');
  });

  it.each([
    ['Devdev', 'devdev'],
    ['devdevdev', 'devdevdev'],
    ['kodev', 'kodev'],
    ['ivandev', 'ivandev'],
    ['dev', null],
    ['johndev', 'johndev'],
    ['john-dev', 'john'],
    ['john_dev', 'john'],
    ['JohnDev', 'john'],
    ['JOHNDEV', 'johndev'],
    ['JOHN-DEV', 'john'],
    ['ＪｏｈｎＤｅｖ', 'john'],
    ['josédev', 'josédev'],
    ['josé-dev', 'josé'],
    ['अमित-dev', 'अमित'],
  ])('stems %s without inventing an unmarked dev boundary', (handle, expected) => {
    expect(handleStem(handle)).toBe(expected);
  });

  it('keeps names that end in dev, and still strips an added dev', () => {
    for (const name of ['sukhdev', 'vasudev', 'jaidev', 'kuldev', 'mahadev', 'baldev'])
      expect(handleStem(name), name).toBe(name);
    expect(handleStem('vasudev')).not.toBe(handleStem('vasu'));
    expect(handleStem('jdoe-dev')).toBe('jdoe');
    expect(handleStem('JDoeDev')).toBe('jdoe');
    expect(handleStem('jdoe42dev')).toBe('jdoe');
    expect(handleStem('sukhdev-dev')).toBe('sukhdev');
    const r = scorePair(
      ident('a', 'slack', [
        ['name', 'Vasudev Rao'],
        ['handle', 'vasudev'],
      ]),
      ident('b', 'github', [
        ['name', 'Vasu Rao'],
        ['handle', 'vasu'],
      ]),
    );
    expect(r.signals.find((s) => s.signal === 'handle')?.variant).not.toBe('equal');
  });

  it('says that a handle is too long to compare, not that it is the name', () => {
    const [line] = namesakes('Theodore Smith', 'quietfox'.repeat(100)).gate;
    expect(line).toMatch(/^handle_derived_from_name: the handle is too long to compare/);
    expect(line).not.toContain('quietfox');
    expect(line).toContain('may restate the name');
  });

  it('still lets an independent handle through without the gate', () => {
    const r = namesakes('Theodore Smith', 'quietfox');
    expect(handleNameRelation('quietfox', ['Theodore Smith']).dependence).toBe('independent');
    expect(r.forcedReview).not.toContain('handle_derived_from_name');
  });
});
