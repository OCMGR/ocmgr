import { link, schema } from '@ocmgr/db';
import {
  addSelectedToSegment,
  createSegment,
  getMember,
  listMembers,
  recomputeProfiles,
  restoreOrganisation,
  selectMembers,
  splitMemberIdentity,
  tagMember,
  tagSelectedMembers,
} from '@ocmgr/engine';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  linkMeta,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
} from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

describe.skipIf(databaseUrl() === null)('members-admin parity regressions', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
  });
  const run = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) =>
    h.t.db.tenant(h.workspaceId, fn);

  it('searches and reports every linked handle through the shared reader and REST (A-members-1)', async () => {
    const member = await run(async (tx) => {
      const connection = await seedConnection(tx);
      const ingestRunId = await seedIngestRun(tx, connection);
      const a = await seedIdentity(tx, connection);
      const b = await seedIdentity(tx, connection);
      for (const [identity, handle] of [
        [a, 'older-handle'],
        [b, 'newer-handle'],
      ] as const)
        await tx.insert(schema.observations).values({
          identityId: identity.id,
          ingestRunId,
          field: 'handle',
          value: handle,
          valueNorm: handle,
          observedAt: new Date(),
        });
      await link(tx, a.id, b.id, linkMeta());
      const [current] = await tx
        .select()
        .from(schema.identities)
        .where(eq(schema.identities.id, a.id));
      if (!current) throw new Error('missing identity');
      await recomputeProfiles(tx, [current.memberId]);
      expect((await listMembers(tx, { query: 'older-handle' })).total).toBe(1);
      expect((await listMembers(tx, { query: 'newer-handle' })).total).toBe(1);
      const detail = await getMember(tx, current.memberId, { fields: ['provenance'] });
      expect(
        detail.provenance
          ?.find((r) => r.field === 'handle')
          ?.candidates?.map((c) => c.value)
          .sort(),
      ).toEqual(['newer-handle', 'older-handle']);
      return current.memberId;
    });
    for (const query of ['older-handle', 'newer-handle'])
      expect(await h.json(`/v1/members?query=${query}`)).toMatchObject({ total: 1 });
    expect(await h.json(`/v1/members/${member}?fields=provenance`)).toMatchObject({
      provenance: expect.arrayContaining([
        expect.objectContaining({ field: 'handle', candidates: expect.any(Array) }),
      ]),
    });
  });

  it('defaults lists and exports to community and supports explicit everyone (A-members-2)', async () => {
    const connection = await run(async (tx) => {
      const c = await seedConnection(tx);
      const publicMember = await seedIdentity(tx, c);
      const staff = await seedIdentity(tx, c);
      await tagMember(tx, { memberId: staff.memberId, tag: 'team' });
      await recomputeProfiles(tx, [publicMember.memberId, staff.memberId]);
      return c;
    });
    for (const [team, total] of [
      ['', 1],
      ['&team=all', 2],
      ['&team=true', 1],
    ] as const) {
      expect(await h.json(`/v1/members?connection=${connection}${team}`)).toMatchObject({ total });
      expect(await h.json(`/v1/export?format=json&connection=${connection}${team}`)).toMatchObject({
        members: total,
      });
    }
  });

  it('previews filtered bulk adds without writes and refuses oversized selections (A-members-3)', async () => {
    const f = await run(async (tx) => {
      const connection = await seedConnection(tx);
      const person = await seedIdentity(tx, connection);
      const segment = await createSegment(tx, { name: 'Bulk parity' });
      return { connection, person, segment };
    });
    const snapshot = () =>
      run(async (tx) => ({
        audit: await tx.select().from(schema.auditEvents),
        tags: await tx.select().from(schema.memberTags),
        segments: await tx.select().from(schema.segmentMembers),
      }));
    const before = await snapshot();
    await run(async (tx) => {
      expect(
        await tagSelectedMembers(tx, {
          filter: { connection: f.connection, team: false },
          tag: 'bulk-preview',
          dryRun: true,
        }),
      ).toMatchObject({ selected: 1, changed: 1, dryRun: true });
      expect(
        await addSelectedToSegment(tx, {
          filter: { connection: f.connection, team: false },
          segment: f.segment.id,
          dryRun: true,
        }),
      ).toMatchObject({ selected: 1, added: 1, dryRun: true });
    });
    expect(await snapshot()).toEqual(before);
    for (const [path, expected] of [
      [`/v1/tags/bulk-parity/members`, { changed: 1 }],
      [`/v1/segments/${f.segment.id}/members`, { added: 1 }],
    ] as const) {
      expect(
        await h.json(path, post({ filter: { connection: f.connection }, dry_run: true })),
      ).toMatchObject({ ...expected, selected: 1, dryRun: true });
      expect(await snapshot()).toEqual(before);
      expect(await h.json(path, post({ filter: { connection: f.connection } }))).toMatchObject(
        expected,
      );
      // Undo the real call's audit comparison for the following preview.
      Object.assign(before, await snapshot());
    }
    const isolated = await seedWorkspace(h.t.system);
    await h.t.db.tenant(isolated, async (tx) => {
      await tx.execute(
        sql`insert into members(id) select gen_random_uuid() from generate_series(1,10001)`,
      );
      await expect(selectMembers(tx, { all: true })).rejects.toMatchObject({
        name: 'BulkLimitError',
      });
    });
  });

  it('accepts DELETE JSON reasons, refuses missing ones and previews split without changes (A-members-6/7)', async () => {
    const f = await run(async (tx) => {
      const c = await seedConnection(tx);
      const a = await seedIdentity(tx, c),
        b = await seedIdentity(tx, c);
      const applied = await link(tx, a.id, b.id, linkMeta());
      const [current] = await tx
        .select()
        .from(schema.identities)
        .where(eq(schema.identities.id, a.id));
      return { a, b, linkId: applied.linkId, member: current?.memberId };
    });
    const snapshot = () =>
      run(async (tx) => ({
        identities: await tx.select().from(schema.identities),
        links: await tx.select().from(schema.links),
        audit: await tx.select().from(schema.auditEvents),
      }));
    const before = await snapshot();
    expect(
      await run((tx) => splitMemberIdentity(tx, f.b.id, { by: { type: 'user' }, dryRun: true })),
    ).toMatchObject({ dryRun: true, linksRemoved: 1, auditIds: [] });
    expect(await snapshot()).toEqual(before);
    expect(
      await h.json(
        `/v1/members/${f.member}/split`,
        post({ identity_id: f.b.id, reason: 'Preview split', dry_run: true }),
      ),
    ).toMatchObject({ dryRun: true, linksRemoved: 1, auditIds: [] });
    expect(await snapshot()).toEqual(before);
    expect((await h.request(`/v1/links/${f.linkId}`, { method: 'DELETE' })).status).toBe(400);
    expect(
      await h.json(`/v1/links/${f.linkId}`, {
        method: 'DELETE',
        body: JSON.stringify({ reason: 'Different people' }),
      }),
    ).toMatchObject({ removed: true });
    const [edge] = await run((tx) =>
      tx.select().from(schema.links).where(eq(schema.links.id, f.linkId)),
    );
    expect(edge?.reason).toBe('Different people');
  });

  it('keeps the restoration reason on link and merge audit rows (A-members-8)', async () => {
    const member = await run(async (tx) => {
      const c = await seedConnection(tx);
      const a = await seedIdentity(tx, c),
        b = await seedIdentity(tx, c);
      await link(tx, a.id, b.id, linkMeta());
      const [current] = await tx
        .select()
        .from(schema.identities)
        .where(eq(schema.identities.id, a.id));
      return current?.memberId;
    });
    const undone = await h.json<{ groupId: string }>(
      '/v1/merges:bulk-undo',
      post({ filter: { member_id: member }, reason: 'Review these' }, h.adminToken),
    );
    const restored = await h.json<{ groupId: string }>(
      `/v1/audit-groups/${undone.groupId}/undo`,
      post({ reason: 'Confirmed same person' }, h.adminToken),
    );
    const rows = await run((tx) =>
      tx.select().from(schema.auditEvents).where(eq(schema.auditEvents.groupId, restored.groupId)),
    );
    const links = rows.filter((r) => r.action === 'link.added' || r.action === 'member.merged');
    expect(links.length).toBeGreaterThan(0);
    expect(links.every((r) => r.reason === 'Confirmed same person')).toBe(true);
  });

  it('exports stable organisation keys and restores memberships immediately (A-members-12/13)', async () => {
    const org = await run(async (tx) => {
      const c = await seedConnection(tx),
        p = await seedIdentity(tx, c),
        ingestRunId = await seedIngestRun(tx, c);
      await tx.insert(schema.observations).values({
        identityId: p.id,
        ingestRunId,
        field: 'email',
        value: 'one@restore-parity.test',
        valueNorm: 'one@restore-parity.test',
        observedAt: new Date(),
      });
      await recomputeProfiles(tx, [p.memberId]);
      const [org] = await tx
        .select()
        .from(schema.organisations)
        .where(eq(schema.organisations.key, 'domain:restore-parity.test'));
      if (!org) throw new Error('missing organisation');
      return org;
    });
    expect(
      await h.json(
        `/v1/export/organisations?format=json&min_members=0&organisation_ids=${org.key}`,
      ),
    ).toMatchObject({ organisations: 1 });
    expect(await h.json('/v1/organisations?query=restore-parity')).toMatchObject({ total: 0 });
    expect(await h.json('/v1/organisations?query=restore-parity&min_members=0')).toMatchObject({
      total: 1,
    });
    expect(
      await h.json(`/v1/organisations/${org.key}/exclude`, post({}, h.adminToken)),
    ).toMatchObject({ dissolved: true });
    expect(
      await h.json(`/v1/organisations/${org.key}/exclude/remove`, post({}, h.adminToken)),
    ).toMatchObject({ restored: true });
    expect(await h.json(`/v1/organisations/${org.key}`)).toMatchObject({
      members: 1,
      peopleTotal: 1,
    });
    expect(await run((tx) => restoreOrganisation(tx, { id: org.id }))).toMatchObject({
      restored: false,
    });
  });
});
