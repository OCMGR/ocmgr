import { expect, it } from 'vitest';
import { StackoverflowConfig as Config, StackoverflowCursor as Cursor } from '../src/config.js';

const config = { tags: ['ts'] };
const cursor = {};
it('rejects config and cursor typos without stripping them', () => {
  expect(Config.safeParse({ ...config, baseURL: 'https://typo.example' }).success).toBe(false);
  expect(Cursor.safeParse({ ...cursor, stram: 'answers' }).success).toBe(false);
});
it('rejects unknown keys in persisted nested cursor records with a path', () => {
  const parsed = Cursor.safeParse({
    ...cursor,
    questions: [{ ...{ id: 1, title: 'a' }, typo: true }],
  });
  expect(parsed.success).toBe(false);
  if (!parsed.success) expect(parsed.error.issues[0]?.path).toEqual(['questions', 0]);
});
it('round trips valid default and nested cursors', () => {
  expect(Config.safeParse(config).success).toBe(true);
  const parsed = Cursor.parse({ ...cursor, questions: [{ id: 1, title: 'a' }] });
  expect(Cursor.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
});
