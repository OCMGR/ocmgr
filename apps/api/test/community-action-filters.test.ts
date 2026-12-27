import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedConnection, seedIdentity } from '../../../packages/db/test/harness.js';
import { addToSegment, createSegment, tagMember } from '../../../packages/engine/src/index.js';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

describe.skipIf(databaseUrl() === null)('GET /v1/community-actions filters', () => {
  let h: ApiHarness;
  const people: string[] = [];
  beforeAll(async () => {
    h = await apiHarness();
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      const connection = await seedConnection(tx);
      for (let i = 0; i < 2; i++) people.push((await seedIdentity(tx, connection)).memberId);
    });
    const [staff, speaker] = people as [string, string];
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      await tagMember(tx, { memberId: staff, tag: 'team' });
      await tagMember(tx, { memberId: speaker, tag: 'Speaker, 2024' });
      await createSegment(tx, { name: 'Speakers' });
      await addToSegment(tx, { segment: 'Speakers', memberIds: [speaker] });
    });
    for (const member_id of people) {
      const sent = await h.request('/v1/community-actions', {
        token: h.token,
        ...post({
          member_id,
          kind: 'welcome',
          state: 'succeeded',
          operation_key: member_id,
          update_id: 'sent',
        }),
      });
      expect(sent.status, await sent.clone().text()).toBe(200);
    }
  });
  afterAll(() => h?.close());

  const members = async (query: string) => {
    const body = await h.json<{ actions: { member_id: string }[] }>(
      `/v1/community-actions?${query}`,
    );
    return body.actions.map((a) => a.member_id);
  };

  it('reads each filter from the query string', async () => {
    const [staff, speaker] = people as [string, string];
    expect((await members('')).sort()).toEqual([...people].sort());
    expect(await members('team=true')).toEqual([staff]);
    expect(await members('team=false')).toEqual([speaker]);
    expect(await members('segment=Speakers')).toEqual([speaker]);
    // One tag, comma and all.
    expect(await members('actor_tags=Speaker%2C%202024')).toEqual([speaker]);
    expect(await members('organisation=domain%3Aacme.example')).toEqual([]);
    expect(await members('source=github')).toEqual([]);
  });

  it('refuses a filter value it cannot read', async () => {
    for (const [query, status] of [
      ['team=only', 400],
      ['source=myspace', 400],
      ['actor_tags=nobody', 400],
      ['segment=nobody', 404],
    ] as const)
      expect((await h.request(`/v1/community-actions?${query}`)).status, query).toBe(status);
  });
});
