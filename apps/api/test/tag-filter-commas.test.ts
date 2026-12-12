import { schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedConnection, seedIdentity } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

interface MembersBody {
  members: { memberId: string }[];
  total: number;
}

/**
 * A tag may be called "Speaker, 2024" — `create_tag` accepts commas, and a
 * migration can bring such names in — while a query string's comma is a list
 * separator. Splitting every value would turn one tag into two nobody chose:
 * the members list could match nobody or the wrong people, and the activity
 * feed could refuse the request over an "unknown tag".
 */
describe.skipIf(databaseUrl() === null)('tag filters with commas in a tag name', () => {
  let h: ApiHarness;
  let speaker: string;
  let plain: string;
  let customer: string;

  beforeAll(async () => {
    h = await apiHarness();
    const seeded = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const connection = await seedConnection(tx);
      const a = await seedIdentity(tx, connection);
      const b = await seedIdentity(tx, connection);
      const c = await seedIdentity(tx, connection);
      await tx.insert(schema.activityEvents).values({
        connectionId: connection,
        identityId: a.id,
        externalId: 'comma-tag',
        type: 'issue',
        occurredAt: new Date(),
      });
      return [a.memberId, b.memberId, c.memberId] as const;
    });
    [speaker, plain, customer] = seeded;
    const tag = async (member: string, name: string) =>
      expect((await h.request(`/v1/members/${member}/tags`, post({ tag: name }))).status).toBe(201);
    await tag(speaker, 'Speaker, 2024');
    // The two halves exist as tags of their own, so splitting is not merely
    // "matches nobody": it matches the wrong person.
    await tag(plain, 'Speaker');
    await tag(plain, '2024');
    await tag(customer, 'customer');
  });
  afterAll(async () => {
    await h?.close();
  });

  const ids = (body: MembersBody) => body.members.map((m) => m.memberId).sort();

  it('keeps a value that names a tag whole, on tag and on tags', async () => {
    for (const param of ['tag', 'tags']) {
      const body = await h.json<MembersBody>(
        `/v1/members?${param}=${encodeURIComponent('Speaker, 2024')}`,
      );
      expect(ids(body)).toEqual([speaker]);
    }
    // Case and surrounding space are what every tag filter ignores.
    const loose = await h.json<MembersBody>(
      `/v1/members?tag=${encodeURIComponent(' speaker, 2024 ')}`,
    );
    expect(ids(loose)).toEqual([speaker]);
  });

  it('still splits a list of names, and takes a repeated parameter per name', async () => {
    const split = await h.json<MembersBody>('/v1/members?tag=Speaker,customer');
    expect(ids(split)).toEqual([plain, customer].sort());
    const repeated = await h.json<MembersBody>(
      `/v1/members?tag=${encodeURIComponent('Speaker, 2024')}&tag=customer`,
    );
    expect(ids(repeated)).toEqual([speaker, customer].sort());
  });

  it('reaches the export and the activity feed the same way', async () => {
    const exported = await h.json<{ members: number }>(
      `/v1/export?format=json&tag=${encodeURIComponent('Speaker, 2024')}`,
    );
    expect(exported.members).toBe(1);
    const feed = await h.request(`/v1/activity?actor_tags=${encodeURIComponent('Speaker, 2024')}`);
    expect(feed.status).toBe(200);
    expect(((await feed.json()) as { events: unknown[] }).events).toHaveLength(1);
  });
});
