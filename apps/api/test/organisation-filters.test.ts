import { schema } from '@ocmgr/db';
import { tagMember } from '@ocmgr/engine';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedConnection } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

describe.skipIf(databaseUrl() === null)('organisation filters over REST', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.insert(schema.organisations).values({
        key: 'domain:acme.io',
        name: 'Acme',
        kind: 'email_domain',
        domain: 'acme.io',
        memberCount: 3,
      }),
    );
  });
  afterAll(async () => {
    await h?.close();
  });
  it('publishes B9 fields and warming sort through the shared REST schemas', async () => {
    const page = await h.json('/v1/organisations?team=true&sort=warming');
    expect(page).toMatchObject({
      sort: 'warming',
      warmingCount: 0,
      organisations: [
        {
          activeMembers90d: 0,
          activeMembersPrev90d: 0,
          engagement: 'quiet',
          activeTrend12w: Array(12).fill(0),
        },
      ],
    });
    expect(await h.json('/v1/organisations/domain:acme.io?team=false')).toMatchObject({
      teamExcluded: 0,
      activeMembers90d: 0,
    });
    const csv = await h.json<{ content: string }>(
      '/v1/export/organisations?team=true&sort=warming&format=csv',
    );
    expect(csv.content.split('\n')[0]).toContain(
      'active_members_90d,active_members_prev_90d,engagement',
    );
  });

  it('keeps headline counts independent of the people scope (A-members-11)', async () => {
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      const connection = await seedConnection(tx);
      const [org] = await tx
        .insert(schema.organisations)
        .values({
          key: 'domain:mixed.test',
          name: 'Mixed',
          kind: 'email_domain',
          memberCount: 2,
        })
        .returning();
      if (!org) throw new Error('missing organisation');
      for (const staff of [false, true]) {
        const [member] = await tx.insert(schema.members).values({}).returning();
        if (!member) throw new Error('missing member');
        const [identity] = await tx
          .insert(schema.identities)
          .values({
            connectionId: connection,
            sourceKind: 'github',
            memberId: member.id,
            externalId: staff ? 'staff' : 'community',
          })
          .returning();
        if (!identity) throw new Error('missing identity');
        await tx
          .insert(schema.organisationMembers)
          .values({ organisationId: org.id, memberId: member.id });
        await tx.execute(sql`insert into activity_events(connection_id,identity_id,external_id,type,occurred_at)
          values (${connection}::uuid,${identity.id}::uuid,${identity.id},'comment',now()-interval '1 hour')`);
        if (staff) await tagMember(tx, { memberId: member.id, tag: 'team' });
      }
    });
    for (const [query, peopleTotal] of [
      ['', 2],
      ['?team=false', 1],
      ['?team=true', 1],
    ] as const) {
      expect(await h.json(`/v1/organisations/domain:mixed.test${query}`)).toMatchObject({
        members: 1,
        activeMembers90d: 1,
        activity90d: 1,
        peopleTotal,
      });
    }
  });

  it('uses the same tree for list and export and validates bulk caps', async () => {
    const tree = encodeURIComponent(
      JSON.stringify({ field: 'organisation.members', op: 'gte', value: 2 }),
    );
    const page = await h.json<{ organisations: { id: string }[] }>(
      `/v1/organisations?query=Acme&team=true&filter=${tree}`,
    );
    expect(page.organisations).toHaveLength(1);
    const exported = await h.json<{ content: string }>(
      `/v1/export/organisations?team=true&format=json&filter=${tree}`,
    );
    expect(exported.content).toContain(page.organisations[0]?.id);
    const foreign = await h.request(
      `/v1/organisations?filter=${encodeURIComponent(JSON.stringify({ field: 'contact.tags', op: 'any_of', value: ['customer'] }))}`,
    );
    expect(foreign.status).toBe(400);
    expect(await foreign.text()).toContain('contact.tags');
    const input = { organisations: page.organisations.map((o) => o.id), tag: 'customer' };
    expect(await h.json('/v1/organisations/tags', post(input))).toMatchObject({ changed: 1 });
    // `tags` is the name /openapi.json documents, and `tag` what the web UI sends.
    for (const param of ['tags', 'tag']) {
      const tagged = await h.json<{ organisations: unknown[] }>(
        `/v1/organisations?team=true&${param}=customer`,
      );
      expect(tagged.organisations, param).toHaveLength(1);
      // Unknown references are refused by the compiler, including aliases.
      const untagged = await h.request(`/v1/organisations?team=true&${param}=nobody-has-this`);
      expect(untagged.status, param).toBe(400);
      expect(await untagged.text()).toContain('unknown tag');
    }
    expect(
      (
        await h.request(
          '/v1/organisations/tags',
          post({ ...input, organisations: Array(501).fill(input.organisations[0]) }),
        )
      ).status,
    ).toBe(400);
  });
});
