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
  });

  it('gives a position to the longest label, so a name prefix is not mentioned', () => {
    expect(detectMentions('@Ada Lovelace can you look?', people)).toEqual(['lovelace']);
    expect(detectMentions('@Ada Lovelace and @Ada', people)).toEqual(['ada', 'lovelace']);
  });

  it('prefers an email to another teammate’s matching display name', () => {
    const other = { userId: 'other', name: 'bob@example.test', email: 'other@example.test' };
    expect(detectMentions('@bob@example.test', [other, ...people])).toEqual(['bob']);
  });

  it('only preserves a legacy placeholder with a known, unambiguous prior recipient', () => {
    const body = 'Ask @Team member';
    const previous = { body, mentions: ['bob', 'ada'] };
    expect(detectMentions(body, people)).toEqual([]);
    expect(detectMentions(body, people, { ...previous, body: 'Ask @Team membership' })).toEqual([]);
    expect(detectMentions(body, people, previous)).toEqual(['bob']);
    expect(
      detectMentions(
        body,
        people.filter((p) => p.userId !== 'bob'),
        previous,
      ),
    ).toEqual([]);
    const other = { userId: 'other', name: null, email: 'other@example.test' };
    expect(detectMentions(body, [...people, other], { body, mentions: ['bob', 'other'] })).toEqual(
      [],
    );
  });
});
