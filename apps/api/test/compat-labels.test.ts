/**
 * `/community/v1` tags, segments and custom fields (ADR 0023).
 *
 * The contract test proves these answer in Common Room's shapes. This proves
 * they *do* something: a tag created here is on the tag list and on a contact,
 * a segment add finds the person by the same lookup `GET /members` uses, and a
 * delete takes the assignments without taking the record that the tag existed.
 */
import { schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

const SOURCE = '/community/v1/source/9001/user';

interface TagBody {
  id: string;
  name: string;
  entityTypes: string[];
  deletedAt: string | null;
}

interface Contact {
  member_tags: string[];
  segments: { id: number; name: string }[];
  custom_fields: { name: string; type: string; value: unknown }[];
}

describe.skipIf(databaseUrl() === null)('/community/v1 tags, segments and custom fields', () => {
  let h: ApiHarness;

  beforeAll(async () => {
    h = await apiHarness();
    await h.request(
      SOURCE,
      post({
        id: 'ada',
        fullName: 'Ada Lovelace',
        email: 'ada@example.test',
        tags: [{ type: 'name', name: 'champion' }],
        customFields: [{ id: 12345, value: { type: 'string', value: 'Analytical' } }],
        companyDomain: 'engines.example',
      }),
    );
    await h.request(
      SOURCE,
      post({ id: 'grace', fullName: 'Grace Hopper', email: 'grace@example.test' }),
    );
  });

  afterAll(async () => {
    await h?.close();
  });

  it('a pushed tag is a real tag, and it is on the contact', async () => {
    const list = await h.json<{ labels: TagBody[] }>('/community/v1/tags');
    expect(list.labels.map((l) => l.name)).toContain('champion');
    // Their Core API v1 vocabulary, not API v2's: the two specs disagree and we
    // answer each in its own words.
    expect(list.labels.find((l) => l.name === 'champion')?.entityTypes).toEqual(['member']);

    const contacts = await h.json<Contact[]>('/community/v1/members?email=ada@example.test');
    expect(contacts[0]?.member_tags).toEqual(['champion']);
  });

  it('skips the reserved team tag by id on a non-admin push', async () => {
    const tag = await h.json<TagBody>('/community/v1/tags', post({ name: 'team' }, h.adminToken));
    const response = await h.request(
      SOURCE,
      post({ id: 'grace', tags: [{ type: 'id', id: tag.id }] }),
    );
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ attributesWritten: 0 });
    const contacts = await h.json<Contact[]>('/community/v1/members?email=grace@example.test');
    expect(contacts[0]?.member_tags).toEqual([]);
  });

  it('a push that only labels an account works, whether the account is new or known', async () => {
    const tag = (await (
      await h.request('/community/v1/tags', post({ name: 'By id', entityTypes: ['member'] }))
    ).json()) as { id: string };
    const push = (body: object) => h.request('/community/v1/source/900/user', post(body));

    const created = await push({ id: 'labels-only', tags: [{ type: 'id', id: tag.id }] });
    expect(created.status).toBe(202);
    const { memberId } = (await created.json()) as { memberId: string };
    const again = await push({
      id: 'labels-only',
      tags: [{ name: 'No type' }],
      customFields: [{ id: 777, value: { type: 'string', value: 'gold' } }],
    });
    expect(again.status).toBe(202);
    expect(await again.json()).toMatchObject({ memberId, attributesWritten: 2 });

    const member = await (await h.request(`/v1/members/${memberId}?fields=custom`)).text();
    for (const label of ['By id', 'No type', 'gold']) expect(member).toContain(label);

    const unknown = await push({ id: 'labels-only', tags: [{ type: 'id', id: h.workspaceId }] });
    expect(unknown.status).toBe(400);
  });

  it('POST /tags creates one, POST /tags/{id} renames it, and both were 501 yesterday', async () => {
    const created = await h.request('/community/v1/tags', post({ name: 'speaker' }));
    expect(created.status, await created.clone().text()).toBe(201);
    const renamed = await h.request('/community/v1/tags/speaker', post({ name: 'Speakers' }));
    expect(renamed.status).toBe(200);
    expect(((await renamed.json()) as TagBody).name).toBe('Speakers');
    // Addressable by the new name, and by the id it kept.
    const one = await h.json<TagBody>('/community/v1/tags/Speakers');
    expect(one.deletedAt).toBeNull();
    expect((await h.json<TagBody>(`/community/v1/tags/${one.id}`)).name).toBe('Speakers');
  });

  it('DELETE /tags/{id} drops the assignments and keeps the record', async () => {
    await h.request('/community/v1/tags', post({ name: 'temporary' }));
    const res = await h.request('/community/v1/tags/temporary', { method: 'DELETE' });
    expect(res.status, await res.clone().text()).toBe(200);
    const body = (await res.json()) as { status: string; deletedAt: string };
    expect(body.status).toBe('success');
    // Listed with `deletedAt` set rather than gone: their own shape has the
    // field, and every audit row naming the tag keeps resolving.
    const list = await h.json<{ labels: TagBody[] }>('/community/v1/tags');
    expect(list.labels.find((l) => l.name === 'temporary')?.deletedAt).toBe(body.deletedAt);
  });

  it('404s a tag nobody created, rather than 500ing', async () => {
    const res = await h.request('/community/v1/tags/nothing-like-this');
    expect(res.status).toBe(404);
    expect(((await res.json()) as { reason: string }).reason).toBe('not-found');
  });

  it('adds a contact to a segment by email, and reports the ones it could not find', async () => {
    // A segment has to exist first; `/community/v1` has no create, so this is
    // the native surface doing it — one graph, two front doors.
    const created = await h.request('/v1/segments', post({ name: 'Advocates' }));
    expect(created.status, await created.clone().text()).toBe(201);

    const segments =
      await h.json<{ id: number; segment_id: string; name: string }[]>('/community/v1/segments');
    const advocates = segments.find((s) => s.name === 'Advocates');
    expect(advocates).toBeDefined();

    const added = await h.request(
      `/community/v1/segments/${advocates?.id}`,
      post({ contacts: [{ email: 'ada@example.test' }, { email: 'nobody@example.test' }] }),
    );
    expect(added.status, await added.clone().text()).toBe(200);
    const body = (await added.json()) as { added: number; not_found?: string[] };
    expect(body.added).toBe(1);
    // Named, not silently skipped: a client adding fifty people needs to know
    // which ones landed.
    expect(body.not_found).toEqual(['email:nobody@example.test']);

    const status = await h.json<{ memberCount: number; explicitCount: number }>(
      `/community/v1/segments/${advocates?.id}/status`,
    );
    expect(status.memberCount).toBe(1);
    expect(status.explicitCount).toBe(1);

    const contacts = await h.json<Contact[]>('/community/v1/members?email=ada@example.test');
    expect(contacts[0]?.segments.map((s) => s.name)).toEqual(['Advocates']);
  });

  it('custom fields are a definition table now, and a push’s numeric id survives', async () => {
    const fields = await h.json<{ id: number | string; name: string; providedBy?: string }[]>(
      '/community/v1/members/customFields',
    );
    expect(fields.map((f) => f.id)).toContain(12345);
    // `companyDomain` has no observation field, so it is a custom field marked
    // as this layer's own rather than something a person here defined.
    const domain = fields.find((f) => f.name === 'companyDomain');
    expect(domain?.providedBy).toBe('commonroom-compat');

    const contacts = await h.json<Contact[]>('/community/v1/members?email=ada@example.test');
    expect(contacts[0]?.custom_fields.map((f) => `${f.name}=${String(f.value)}`).sort()).toEqual([
      '12345=Analytical',
      'companyDomain=engines.example',
    ]);
  });

  /*
   * `GET /tags` and `GET /segments` return one array with no cursor, so both
   * must read every engine page. Numeric segment lookup must also reach past
   * the first 200 names or a contact's `segments[]` id could fail to resolve.
   */
  it('lists every tag and segment past one page, and resolves a numeric id past it', async () => {
    const n = 205;
    const names = (prefix: string) =>
      Array.from({ length: n }, (_, i) => `${prefix}-${String(i).padStart(3, '0')}`);
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      await tx.insert(schema.tags).values(names('zz-tag').map((name) => ({ name })));
      await tx.insert(schema.segments).values(names('zz-seg').map((name) => ({ name })));
    });

    const tags = await h.json<{ labels: TagBody[] }>('/community/v1/tags');
    expect(tags.labels.map((l) => l.name)).toContain(`zz-tag-${n - 1}`);

    const segments =
      await h.json<{ id: number; segment_id: string; name: string }[]>('/community/v1/segments');
    const last = segments.find((s) => s.name === `zz-seg-${n - 1}`);
    expect(last).toBeDefined();

    const added = await h.request(
      `/community/v1/segments/${last?.id}`,
      post({ contacts: [{ email: 'grace@example.test' }] }),
    );
    expect(added.status, await added.clone().text()).toBe(200);
    expect(((await added.json()) as { segment_id: string }).segment_id).toBe(last?.segment_id);
  });
});
