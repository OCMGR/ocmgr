import { describe, expect, it } from 'vitest';
import { notSameSentence } from '../src/not-same-words.js';

describe('notSameSentence (F-members-19)', () => {
  it('says who, when and why, from the latest decision, without a group id', () => {
    const sentence = notSameSentence([
      { authorType: 'system', reason: null, createdAt: new Date('2026-10-01T10:00:00Z') },
      {
        authorType: 'user',
        reason: '  Two different Adas ',
        createdAt: new Date('2026-11-07T10:00:00Z'),
      },
    ]);
    expect(sentence).toBe(
      'a person said on 7 Nov 2026 that these two are not the same person, with the reason “Two different Adas”',
    );
    expect(sentence).not.toMatch(/group/);
  });

  it('still reads as a sentence with no reason, and keeps the phrase callers match on', () => {
    expect(
      notSameSentence([
        { authorType: 'system', reason: null, createdAt: new Date('2026-10-01T10:00:00Z') },
      ]),
    ).toBe('Datum said on 1 Oct 2026 that these two are not the same person');
    expect(notSameSentence([])).toMatch(/not the same person/);
  });
});
