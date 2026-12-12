import { expect, it } from 'vitest';
import { DevConfig as Config, DevCursor as Cursor } from '../src/config.js';

const config = { organization: 'org' };
const cursor = {};
it('rejects config and cursor typos without stripping them', () => {
  expect(Config.safeParse({ ...config, baseURL: 'https://typo.example' }).success).toBe(false);
  expect(Cursor.safeParse({ ...cursor, stram: 'answers' }).success).toBe(false);
});
it('rejects unknown keys in persisted nested cursor records with a path', () => {
  const parsed = Cursor.safeParse({
    ...cursor,
    articles: [{ ...{ id: 1, title: 'a', url: 'https://dev.to/a' }, typo: true }],
  });
  expect(parsed.success).toBe(false);
  if (!parsed.success) expect(parsed.error.issues[0]?.path).toEqual(['articles', 0]);
});
it('round trips valid default and nested cursors', () => {
  expect(Config.safeParse(config).success).toBe(true);
  const parsed = Cursor.parse({
    ...cursor,
    articles: [{ id: 1, title: 'a', url: 'https://dev.to/a' }],
  });
  expect(Cursor.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
});
