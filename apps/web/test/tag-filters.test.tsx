import { waitFor } from '@testing-library/react';
import { beforeEach, expect, it } from 'vitest';
import { activityExportHref } from '../src/api/queries/activity.js';
import { membersKey, organisationsKey } from '../src/api/queries/keys.js';
import { collectMemberIds, membersExportHref } from '../src/api/queries/members.js';
import { organisationsExportHref } from '../src/api/queries/organisations.js';
import { mountAt } from './render.js';
import { recorded, reset } from './server.js';

beforeEach(() => reset());
const name = 'Sales, EMEA';

it.each([
  ['/members', '/v1/members', 'tag'],
  ['/organisations', '/v1/organisations', 'tag'],
  ['/activity', '/v1/activity', 'tags'],
] as const)(
  '%s sends a comma-containing tag as one exact wire value',
  async (screen, path, key) => {
    mountAt(`${screen}?tag=${encodeURIComponent(name)}`);
    await waitFor(() =>
      expect(recorded.some((r) => r.path === path && r.search.has(key))).toBe(true),
    );
    expect(recorded.find((r) => r.path === path && r.search.has(key))?.search.getAll(key)).toEqual([
      name,
    ]);
  },
);

it('select-all and every export preserve each exact tag value', async () => {
  mountAt('/members');
  await waitFor(() => expect(recorded.some((r) => r.path === '/v1/members')).toBe(true));
  const tags = [name, 'R&D + community'];
  await collectMemberIds({ tags }, 2);
  const walk = recorded.find((r) => r.path === '/v1/members' && r.search.get('limit') === '200');
  expect(walk?.search.getAll('tag')).toEqual(tags);
  for (const href of [membersExportHref({ tags }), organisationsExportHref({ tags })]) {
    expect(new URL(href).searchParams.getAll('tag')).toEqual(tags);
  }
  const activity = new URL(activityExportHref({ tags, actorTags: [name] }));
  expect(activity.searchParams.getAll('tags')).toEqual(tags);
  expect(activity.searchParams.getAll('actor_tags')).toEqual([name]);
});

it('keeps tag arrays distinct in member and organization caches', () => {
  for (const key of [membersKey, organisationsKey]) {
    expect(key({ tags: ['a,b'] })).not.toEqual(key({ tags: ['a', 'b'] }));
  }
});
