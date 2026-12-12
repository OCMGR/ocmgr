import { expect, it } from 'vitest';
import { MeetupConfig as Config, MeetupCursor as Cursor } from '../src/config.js';

const config = { urlname: 'group' };
const cursor = {};
it('rejects config and cursor typos without stripping them', () => {
  expect(Config.safeParse({ ...config, baseURL: 'https://typo.example' }).success).toBe(false);
  expect(Cursor.safeParse({ ...cursor, stram: 'answers' }).success).toBe(false);
});
it('rejects unknown keys in persisted nested cursor records with a path', () => {
  const parsed = Cursor.safeParse({
    ...cursor,
    events: [
      {
        ...{ id: '1', title: 'a', dateTime: '2026-01-01', eventUrl: 'https://meetup.com/a' },
        typo: true,
      },
    ],
  });
  expect(parsed.success).toBe(false);
  if (!parsed.success) expect(parsed.error.issues[0]?.path).toEqual(['events', 0]);
});
it('round trips valid default and nested cursors', () => {
  expect(Config.safeParse(config).success).toBe(true);
  const parsed = Cursor.parse({
    ...cursor,
    events: [{ id: '1', title: 'a', dateTime: '2026-01-01', eventUrl: 'https://meetup.com/a' }],
  });
  expect(Cursor.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
});
