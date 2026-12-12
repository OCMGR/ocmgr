import { describe, expect, it } from 'vitest';
import {
  classifyHandleStem,
  handleNameRelation,
  numberedHandleSiblings,
} from '../../src/normalise/handle-name.js';

describe('classifyHandleStem', () => {
  it('keeps the earliest matching pattern when name tokens repeat', () => {
    expect(classifyHandleStem('john', 'John Quincy John Smith')).toMatchObject({
      dependence: 'derived',
      pattern: 'first',
    });
    expect(classifyHandleStem('quincy', 'John Quincy Quincy Smith')).toMatchObject({
      dependence: 'derived',
      pattern: 'middle_token',
    });
  });
  it.each([
    ['johnsmith', 'John Smith', 'first+last'],
    ['smithjohn', 'John Smith', 'last+first'],
    ['jsmith', 'John Smith', 'initial+last'],
    ['smithj', 'John Smith', 'last+initial'],
    ['johns', 'John Smith', 'first+last_initial'],
    ['john', 'John Smith', 'first'],
    ['smith', 'John Smith', 'last'],
    ['johnquincysmith', 'John Quincy Smith', 'all_tokens'],
    ['quincy', 'John Quincy Smith', 'middle_token'],
  ])('reads %s as %s of "%s"', (stem, name, pattern) => {
    expect(classifyHandleStem(stem, name)).toMatchObject({ dependence: 'derived', pattern });
  });

  it('reads a romanised single name without changing its native reading', () => {
    expect(classifyHandleStem('giorgos', 'Γιώργος').dependence).toBe('derived');
    expect(classifyHandleStem('γιωργος', 'Γιώργος').dependence).toBe('derived');
  });

  it('reads a nickname beside the surname as derived', () => {
    expect(classifyHandleStem('bobsmith', 'Robert Smith')).toMatchObject({
      dependence: 'derived',
      pattern: 'nickname+last',
    });
    expect(classifyHandleStem('smithbob', 'Robert Smith')).toMatchObject({
      dependence: 'derived',
      pattern: 'last+nickname',
    });
    expect(classifyHandleStem('bobby', 'Robert Smith')).toMatchObject({
      dependence: 'derived',
      pattern: 'nickname',
    });
  });

  it('folds the name the way the rest of the matcher does', () => {
    // Transliteration, honorifics, apostrophes and token order all go through
    // `nameTokens`, so the classifier sees what `nameKey` sees.
    expect(classifyHandleStem('renelefevre', 'René Lefèvre')).toMatchObject({
      dependence: 'derived',
      pattern: 'first+last',
    });
    expect(classifyHandleStem('obrien', "Dr. Siobhan O'Brien")).toMatchObject({
      dependence: 'derived',
      pattern: 'last',
    });
  });

  it('calls a pseudonym independent', () => {
    expect(classifyHandleStem('velvetotter', 'John Smith')).toMatchObject({
      dependence: 'independent',
      pattern: null,
    });
    expect(classifyHandleStem('nightowl', 'Prince Mishra')).toMatchObject({
      dependence: 'independent',
    });
  });

  it('calls name material with something extra partial, not derived', () => {
    expect(classifyHandleStem('johnsmithnyc', 'John Smith')).toMatchObject({
      dependence: 'partial',
      pattern: 'first+last+extra',
    });
    expect(classifyHandleStem('johnsmi', 'John Smith')).toMatchObject({
      dependence: 'partial',
      pattern: 'first+last_truncated',
    });
    expect(classifyHandleStem('xxsmithxx', 'John Smith')).toMatchObject({
      dependence: 'partial',
      pattern: 'contains_token',
    });
  });

  it('never claims dependence on a name it cannot read', () => {
    expect(classifyHandleStem('jsmith', '')).toMatchObject({ dependence: 'independent' });
    expect(classifyHandleStem('', 'John Smith')).toMatchObject({ dependence: 'independent' });
    // A two-letter surname cannot be found inside an unrelated stem.
    expect(classifyHandleStem('velvetotter', 'Li Wu')).toMatchObject({
      dependence: 'independent',
    });
  });
});

describe('handleNameRelation', () => {
  it('stems the handle first: digits and vanity suffixes are not evidence', () => {
    expect(handleNameRelation('@J.Smith_dev99', ['John Smith'])).toMatchObject({
      dependence: 'derived',
      pattern: 'initial+last',
      stem: 'jsmith',
    });
  });

  it('keeps the strongest reading across the names an identity carries', () => {
    expect(handleNameRelation('bobsmith', ['B. Smith', 'Robert Smith'])).toMatchObject({
      dependence: 'derived',
    });
    expect(handleNameRelation('velvetotter', ['John Smith', 'Johnny S'])).toMatchObject({
      dependence: 'independent',
    });
  });
});

describe('numberedHandleSiblings', () => {
  it('is true for one base with a trailing number on at least one side', () => {
    expect(numberedHandleSiblings('jsmith', 'jsmith2')).toBe(true);
    expect(numberedHandleSiblings('jsmith2', 'jsmith')).toBe(true);
    expect(numberedHandleSiblings('jsmith', 'jsmith22')).toBe(true);
    expect(numberedHandleSiblings('jsmith2', 'jsmith3')).toBe(true);
    expect(numberedHandleSiblings('ocmgr_qa_001', 'ocmgr_qa_002')).toBe(true);
    // Normalisation first: the separator is not part of a handle.
    expect(numberedHandleSiblings('jsmith', 'jsmith_2')).toBe(true);
    expect(numberedHandleSiblings('@JSmith', 'j.smith.2')).toBe(true);
  });

  it('is false when the two handles are the same handle', () => {
    expect(numberedHandleSiblings('jsmith', 'jsmith')).toBe(false);
    expect(numberedHandleSiblings('jsmith2', 'jsmith2')).toBe(false);
    expect(numberedHandleSiblings('jsmith', '@j.smith')).toBe(false);
  });

  it('is false when the base is too short to be an identity', () => {
    expect(numberedHandleSiblings('ab1', 'ab2')).toBe(false);
    expect(numberedHandleSiblings('joe', 'joe2')).toBe(false);
    expect(numberedHandleSiblings('1', '2')).toBe(false);
  });

  it('is false when the digits are the handle rather than a suffix', () => {
    expect(numberedHandleSiblings('x2y', 'x3y')).toBe(false);
    expect(numberedHandleSiblings('web3dev', 'web4dev')).toBe(false);
  });

  it('is false for two different bases', () => {
    expect(numberedHandleSiblings('jsmith', 'jjones2')).toBe(false);
    expect(numberedHandleSiblings('jsmith', 'jsmithdev')).toBe(false);
    expect(numberedHandleSiblings('jsmith', '')).toBe(false);
  });
});
