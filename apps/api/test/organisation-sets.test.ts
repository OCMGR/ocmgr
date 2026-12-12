import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

describe.skipIf(databaseUrl() === null)('organisation sets REST parity', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
  });
  it('previews with read scope, saves and edits with write scope, and rejects member filters', async () => {
    const filter = { field: 'organisation.members', op: 'gte', value: 3 };
    const preview = await h.request('/v1/organisation-sets/preview', {
      ...post({ filter }),
      token: h.readToken,
    });
    expect(preview.status).toBe(200);
    expect(await preview.json()).toMatchObject({ count: 0, organisationIds: [] });
    const denied = await h.request('/v1/organisation-sets', {
      ...post({ name: 'Denied', filter }),
      token: h.readToken,
    });
    expect(denied.status).toBe(403);
    const created = await h.request('/v1/organisation-sets', post({ name: 'Growing', filter }));
    expect(created.status, await created.clone().text()).toBe(201);
    const set = (await created.json()) as { id: string };
    expect(await h.json(`/v1/organisation-sets/${set.id}`)).toMatchObject({
      set: { name: 'Growing', organisationCount: 0 },
    });
    const edited = await h.request(`/v1/organisation-sets/${set.id}`, {
      ...post({ name: 'Renamed' }),
      method: 'PATCH',
    });
    expect(edited.status).toBe(200);
    const refresh = await h.request(`/v1/organisation-sets/${set.id}/refresh`, post({}));
    expect(refresh.status).toBe(200);
    const invalid = await h.request(
      '/v1/organisation-sets/preview',
      post({ filter: { field: 'contact.tags', op: 'any_of', value: ['x'] } }),
    );
    expect(invalid.status).toBe(400);
    expect((await h.request(`/v1/organisation-sets/${set.id}`, { method: 'DELETE' })).status).toBe(
      200,
    );
    expect(await h.json(`/v1/organisation-sets/${set.id}`)).toMatchObject({
      set: { archivedAt: expect.any(String) },
    });
    expect((await h.request(`/v1/organisation-sets/${set.id}?include_archived=false`)).status).toBe(
      404,
    );
    expect(await h.json('/v1/organisation-sets')).toMatchObject({ sets: [] });
    expect(await h.json('/v1/organisation-sets?include_archived=true')).toMatchObject({
      sets: [expect.objectContaining({ id: set.id, archivedAt: expect.any(String) })],
    });
  });
});
