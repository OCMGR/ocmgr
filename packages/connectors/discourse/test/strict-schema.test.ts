import { expect, it } from 'vitest';
import { DiscourseConfig as Config, DiscourseCursor as Cursor } from '../src/config.js';

const config = { baseUrl: 'https://forum.example.com' };
const cursor = { stream: 'users' };
it('trims only URL suffix slashes while preserving internal repeated slashes', () => {
  expect(Config.parse({ baseUrl: 'https://forum.example.com/community///' }).baseUrl).toBe(
    'https://forum.example.com/community',
  );
  expect(Config.parse({ baseUrl: 'https://forum.example.com/community///latest' }).baseUrl).toBe(
    'https://forum.example.com/community///latest',
  );
});
it('rejects forum addresses that could publish credentials in profile links', () => {
  for (const baseUrl of [
    'https://operator:fixture@forum.example.com',
    'https://forum.example.com/community?api_key=fixture',
    'https://forum.example.com/community#fixture',
    'file:///community',
  ])
    expect(Config.safeParse({ baseUrl }).success).toBe(false);
  expect(Config.safeParse({ baseUrl: 'http://localhost:3000/community' }).success).toBe(true);
});
it('rejects config and cursor typos without stripping them', () => {
  expect(Config.safeParse({ ...config, baseURL: 'https://typo.example' }).success).toBe(false);
  expect(Cursor.safeParse({ ...cursor, stram: 'answers' }).success).toBe(false);
});
it('rejects unknown keys in persisted nested cursor records with a path', () => {
  const parsed = Cursor.safeParse({
    ...cursor,
    categories: [{ ...{ id: 1, slug: 'a', name: 'A', parentId: null }, typo: true }],
  });
  expect(parsed.success).toBe(false);
  if (!parsed.success) expect(parsed.error.issues[0]?.path).toEqual(['categories', 0]);
});
it('round trips valid default and nested cursors', () => {
  expect(Config.safeParse(config).success).toBe(true);
  const parsed = Cursor.parse({
    ...cursor,
    categories: [{ id: 1, slug: 'a', name: 'A', parentId: null }],
  });
  expect(Cursor.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
});
