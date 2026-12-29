import { describe, expect, it } from 'vitest';
import { detectMentions } from '../src/note-mentions.js';

const people = [
  { userId: 'ada', email: 'ada@example.test', name: 'Ada' },
  { userId: 'lovelace', email: 'al@example.test', name: 'Ada Lovelace' },
  { userId: 'bob', email: 'bob@example.test', name: '' },
];

describe('mention detection on a note edit', () => {
  it('finds names and addresses at word boundaries', () => {
    expect(detectMentions('Ping @Ada, and @bob@example.test.', people)).toEqual(['ada', 'bob']);
    expect(detectMentions('email@Ada or @Adam', people)).toEqual([]);
    for (const body of [
      '@Ada’s draft',
      "@Ada's draft",
      '(@Ada) knows',
      'Ask “@Ada”',
      '@Ada—thanks',
    ])
      expect(detectMentions(body, people)).toEqual(['ada']);
    expect(detectMentions('@Ada+news @Ada-news @Ada@example.test2', people)).toEqual([]);
  });

  it('gives a position to the longest label, so a name prefix is not mentioned', () => {
    expect(detectMentions('@Ada Lovelace can you look?', people)).toEqual(['lovelace']);
    expect(detectMentions('@Ada Lovelace and @Ada', people)).toEqual(['ada', 'lovelace']);
  });

  it('prefers an email to another teammate’s matching display name', () => {
    const other = { userId: 'other', name: 'bob@example.test', email: 'other@example.test' };
    expect(detectMentions('@bob@example.test', [other, ...people])).toEqual(['bob']);
  });

  it('keeps the teammate an edit already mentioned when an address is also a display name', () => {
    const other = { userId: 'other', name: 'bob@example.test', email: 'other@example.test' };
    const body = '@bob@example.test please';
    expect(detectMentions(body, [other, ...people], { body, mentions: ['other'] })).toEqual([
      'other',
    ]);
  });

  it('resolves a newly entered address even if a previous recipient uses it as their name', () => {
    const other = { userId: 'other', name: 'bob@example.test', email: 'other@example.test' };
    const previous = { body: 'Ask @other@example.test', mentions: ['other'] };
    expect(detectMentions('Ask @bob@example.test', [other, ...people], previous)).toEqual(['bob']);
  });

  it('never guesses between teammates who share a display name', () => {
    const twins = [
      { userId: 'alex-1', email: 'a1@example.test', name: 'Alex' },
      { userId: 'alex-2', email: 'a2@example.test', name: 'Alex' },
    ];
    expect(detectMentions('@Alex hi', twins)).toEqual([]);
    expect(detectMentions('@Alex hi', twins, { body: '@Alex', mentions: ['alex-2'] })).toEqual([
      'alex-2',
    ]);
    expect(detectMentions('@a1@example.test hi', twins)).toEqual(['alex-1']);
  });

  it('only preserves a legacy placeholder with a known, unambiguous prior recipient', () => {
    const body = 'Ask @Team member';
    const previous = { body, mentions: ['bob', 'ada'], legacyPlaceholder: true };
    expect(detectMentions(body, people)).toEqual([]);
    expect(detectMentions(body, people, { ...previous, body: 'Ask @Team membership' })).toEqual([]);
    expect(detectMentions(body, people, { ...previous, legacyPlaceholder: false })).toEqual([]);
    expect(detectMentions(body, people, previous)).toEqual(['bob']);
    expect(detectMentions('Ask @Team member and @Ada', people, previous)).toEqual(['ada', 'bob']);
    expect(detectMentions('Ask nobody', people, previous)).toEqual([]);
    expect(
      detectMentions(
        body,
        people.filter((p) => p.userId !== 'bob'),
        previous,
      ),
    ).toEqual([]);
    const other = { userId: 'other', name: null, email: 'other@example.test' };
    expect(
      detectMentions(body, [...people, other], { ...previous, mentions: ['bob', 'other'] }),
    ).toEqual([]);
  });

  it('does not hand an unresolved placeholder to a teammate the old text never named', () => {
    const body = 'Ask @Team member';
    const named = [
      { userId: 'team', email: 'team@example.test', name: 'Team' },
      { userId: 'tm', email: 'tm@example.test', name: 'Team member' },
      { userId: 'gone', email: 'gone@example.test', name: '' },
    ];
    const previous = { body, mentions: ['left-the-workspace'], legacyPlaceholder: true };
    expect(detectMentions(body, named, previous)).toEqual([]);
    expect(detectMentions(body, named, { ...previous, mentions: ['gone'] })).toEqual(['gone']);
    expect(detectMentions(body, named, { ...previous, mentions: ['gone', 'tm'] })).toEqual([]);
    expect(detectMentions(body, named, { ...previous, mentions: ['tm'] })).toEqual(['tm']);
    const owned = 'Use @Team member’s draft';
    expect(detectMentions(owned, named, { ...previous, body: owned })).toEqual([]);
    // A note with no placeholder before the edit names "Team member" by name.
    expect(
      detectMentions(body, named, { body: 'Ask', mentions: [], legacyPlaceholder: true }),
    ).toEqual(['tm']);
  });
});
