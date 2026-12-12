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
});
