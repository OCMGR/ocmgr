import { schema, type TenantTx } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { runQuery } from '../src/analytics.js';
import {
  aliasOrganisation,
  createOrganisationSet,
  deleteTag,
  excludeOrganisation,
  getOrganisation,
  getOrganisationSet,
  getTag,
  listMembers,
  listOrganisationExclusions,
  listOrganisations,
  listTags,
  previewOrganisationAlias,
  rebuildOrganisations,
  restoreOrganisation,
  setOrganisationCustomField,
  stats,
  tagOrganisation,
} from '../src/index.js';
import { sweepOrphanedOrganisations } from '../src/organisation-dissolution.js';
import { organisationSinkSelects } from '../src/sinks/configuration.js';
import { renderOrganisationSubjects } from '../src/sinks-render.js';
import { observeGithubMembership } from './github-membership-fixture.js';

async function seed(tx: TenantTx) {
  const connection = await seedConnection(tx, 'generic');
  const run = await seedIngestRun(tx, connection);
  const person = await seedIdentity(tx, connection, { activity: 1 });
  for (const email of ['a@acme.io', 'a@other.io'])
    await tx.insert(schema.observations).values({
      identityId: person.id,
      ingestRunId: run,
      field: 'email',
      value: email,
      valueNorm: email,
      observedAt: new Date(),
      verified: true,
    });
  await rebuildOrganisations(tx);
  return person;
}

async function updatesFor(tx: TenantTx, id: string) {
  return (
    await tx.execute<{ changed: string[]; members: number }>(sql`
    select payload->'changed' as changed, (payload->>'members')::int as members
    from outbound_events where topic = 'organisation.updated' and payload->>'organisation_id' = ${id}
  `)
  ).rows;
}

describe.skipIf(databaseUrl() === null)('reversible organisation exclusions', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('retains history and people, suppresses every rebuild/read/sink, and restores the same id', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const person = await seed(tx);
      const original = await getOrganisation(tx, 'domain:acme.io');
      await tagOrganisation(tx, { organisation: original.id, tag: 'customer' });
      const set = await createOrganisationSet(tx, {
        name: 'All companies',
        filter: { field: 'organisation.members', op: 'gte', value: 0 },
      });
      const peopleBefore = await tx.select().from(schema.members);
      const observationsBefore = await tx.select().from(schema.observations);
      const eventsBefore = await tx.select().from(schema.outboundEvents);
      const auditsBefore = await tx.select().from(schema.auditEvents);
      const preview = await excludeOrganisation(tx, { id: original.id, dry_run: true });
      expect(preview).toMatchObject({
        dryRun: true,
        effects: { sinks: [], eventTopics: ['organisation.dissolved'] },
      });
      expect((await getOrganisation(tx, original.id)).members).toBe(original.members);
      expect(await tx.select().from(schema.outboundEvents)).toEqual(eventsBefore);
      expect(await tx.select().from(schema.auditEvents)).toEqual(auditsBefore);
      const excluded = await excludeOrganisation(
        tx,
        { id: original.id.toUpperCase(), reason: 'Personal domain' },
        { type: 'user', id: 'owner' },
      );
      expect(excluded).toMatchObject({
        organisationId: original.id,
        key: original.key,
        dissolved: true,
        excludedBy: { type: 'user', id: 'owner' },
      });
      await expect(excludeOrganisation(tx, { id: original.key })).rejects.toMatchObject({
        code: 'CONFLICT',
      });
      for (const scope of [[person.memberId], 'all'] as const)
        await rebuildOrganisations(tx, scope);
      await sweepOrphanedOrganisations(tx);
      for (const ref of [original.id, 'Domain:Acme.io'])
        expect(await getOrganisation(tx, ref)).toMatchObject({
          id: original.id,
          members: 0,
          peopleTotal: 0,
          people: [],
          tags: ['customer'],
          exclusion: { reason: 'Personal domain' },
        });
      expect((await listOrganisations(tx, { team: true })).organisations.map((o) => o.key)).toEqual(
        ['domain:other.io'],
      );
      expect((await listOrganisations(tx)).total).toBe(1);
      expect((await stats(tx)).organisations).toBe(1);
      expect((await getOrganisationSet(tx, { id: set.id, limit: 50 })).set.organisationCount).toBe(
        1,
      );
      expect((await renderOrganisationSubjects(tx, [original.id])).size).toBe(0);
      expect(await organisationSinkSelects(tx, {}, original.id)).toBe(false);
      expect(
        await organisationSinkSelects(
          tx,
          { filter: { field: 'organisation.members', op: 'gte', value: 0 } },
          original.id,
        ),
      ).toBe(false);
      expect(await tx.select().from(schema.members)).toEqual(peopleBefore);
      expect(await tx.select().from(schema.observations)).toEqual(observationsBefore);
      const dissolved = (
        await tx.execute<{ payload: { reason: string } }>(
          sql`select payload from outbound_events where topic = 'organisation.dissolved'`,
        )
      ).rows;
      expect(dissolved).toHaveLength(1);
      expect(dissolved[0]?.payload.reason).toBe('excluded');
      expect(
        await restoreOrganisation(tx, { id: original.key }, { type: 'user', id: 'restorer' }),
      ).toMatchObject({ restored: true, organisationId: original.id });
      expect(await restoreOrganisation(tx, { id: original.id })).toMatchObject({ restored: false });
      expect(await getOrganisation(tx, original.id)).toMatchObject({ members: 1, id: original.id });
      expect((await getOrganisation(tx, original.id)).exclusion).toBeUndefined();
      expect(await listOrganisationExclusions(tx)).toEqual({ exclusions: [] });
      expect((await tx.select().from(schema.organisationExclusions))[0]).toMatchObject({
        endedById: 'restorer',
        endedAt: expect.any(Date),
      });
      expect(await organisationSinkSelects(tx, {}, original.id)).toBe(true);
      await excludeOrganisation(tx, { id: original.id });
      expect(await tx.select().from(schema.organisationExclusions)).toHaveLength(2);
      expect(
        (await tx.select().from(schema.auditEvents)).filter(
          (r) => r.action === 'organisation.restored',
        ),
      ).toHaveLength(1);
    });
  });
  it('counts only listed companies but previews all retained tag assignments', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      await seed(tx);
      const tag = 'Customer';
      const canonical = 'domain:acme.io',
        alias = 'domain:other.io';
      await tagOrganisation(tx, { organisation: alias, tag });
      const check = async (visible: number) => {
        expect((await getTag(tx, tag)).organisationCount).toBe(visible);
        expect((await listTags(tx, { query: tag })).tags[0]?.organisationCount).toBe(visible);
        expect((await deleteTag(tx, { tag, dryRun: true })).organisations).toBe(1);
      };
      await excludeOrganisation(tx, { id: alias });
      await check(0);
      await restoreOrganisation(tx, { id: alias });
      await check(1);
      await aliasOrganisation(tx, { canonical, alias });
      await check(0);
      await aliasOrganisation(tx, { canonical, alias, remove: true });
      await check(1);
    });
  });

  it('announces the return of a retained empty alias exactly once, unless still excluded', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      await seed(tx);
      const canonical = 'domain:acme.io',
        alias = 'domain:idle.io';
      await tx
        .insert(schema.organisations)
        .values({ key: alias, name: 'Idle', kind: 'email_domain' });
      await tagOrganisation(tx, { organisation: alias, tag: 'customer' });
      const { id } = await getOrganisation(tx, alias);
      const before = (await updatesFor(tx, id)).length;
      await aliasOrganisation(tx, { canonical, alias });
      await aliasOrganisation(tx, { canonical, alias, remove: true });
      await rebuildOrganisations(tx);
      expect((await getOrganisation(tx, alias)).id).toBe(id);
      const updates = await updatesFor(tx, id);
      expect(updates).toHaveLength(before + 1);
      expect(updates).toContainEqual({ changed: ['aliases'], members: 0 });
      await aliasOrganisation(tx, { canonical, alias });
      await excludeOrganisation(tx, { id });
      await aliasOrganisation(tx, { canonical, alias, remove: true });
      expect(await updatesFor(tx, id)).toHaveLength(before + 1);
    });
  });

  it('keeps edits on an excluded company quiet until restoration, including alias decisions', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      await seed(tx);
      const canonical = 'domain:acme.io',
        alias = 'domain:other.io';
      const { id } = await getOrganisation(tx, canonical);
      const other = await getOrganisation(tx, alias);
      await excludeOrganisation(tx, { id });
      const before = await updatesFor(tx, id);
      await tagOrganisation(tx, { organisation: id, tag: 'customer' });
      await setOrganisationCustomField(tx, {
        organisation: canonical,
        field: 'tier',
        value: 'Gold',
      });
      const preview = await previewOrganisationAlias(tx, { canonical, alias });
      expect(preview.effects.eventTopics).toEqual(['organisation.dissolved']);
      expect(preview.effects.summary).not.toContain('also receive updates');
      await aliasOrganisation(tx, { canonical, alias });
      await aliasOrganisation(tx, { canonical, alias, remove: true });
      expect(await updatesFor(tx, id)).toEqual(before);
      // The returning alternate's membership and alias transition share an update.
      expect(await updatesFor(tx, other.id)).toEqual([
        { changed: expect.arrayContaining(['members', 'aliases']), members: 1 },
      ]);
      await restoreOrganisation(tx, { id });
      expect(await getOrganisation(tx, id)).toMatchObject({
        tags: ['customer'],
        customFields: [{ key: 'tier', value: 'Gold' }],
      });
      expect(await updatesFor(tx, id)).toContainEqual({ changed: ['exclusion'], members: 1 });
    });
  });

  it('previews only dissolution when all alias members also belong to the canonical company', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      await seed(tx);
      const alias = 'domain:other.io';
      await aliasOrganisation(tx, { canonical: 'domain:acme.io', alias });
      const preview = await excludeOrganisation(tx, { id: alias, dry_run: true });
      expect(preview.effects?.eventTopics).toEqual(['organisation.dissolved']);
    });
  });

  it('excludes only the named alias evidence and keeps the excluded alias readable', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      await seed(tx);
      const connection = await seedConnection(tx, 'generic');
      const person = await seedIdentity(tx, connection);
      const run = await seedIngestRun(tx, connection);
      await tx.insert(schema.observations).values({
        identityId: person.id,
        ingestRunId: run,
        field: 'email',
        value: 'b@other.io',
        valueNorm: 'b@other.io',
        observedAt: new Date(),
      });
      await rebuildOrganisations(tx);
      const alias = await getOrganisation(tx, 'domain:other.io');
      await aliasOrganisation(tx, { canonical: 'domain:acme.io', alias: alias.key });
      expect((await getOrganisation(tx, 'domain:acme.io')).members).toBe(2);
      const preview = await excludeOrganisation(tx, { id: alias.id, dry_run: true });
      expect(preview.effects?.eventTopics).toEqual([
        'organisation.dissolved',
        'organisation.updated',
      ]);
      expect((await getOrganisation(tx, 'domain:acme.io')).members).toBe(2);
      await excludeOrganisation(tx, { id: alias.id });
      expect(await getOrganisation(tx, alias.key)).toMatchObject({
        id: alias.id,
        members: 0,
        exclusion: expect.any(Object),
      });
      expect((await getOrganisation(tx, 'domain:acme.io')).members).toBe(1);
      expect((await listMembers(tx, { organisation: alias.key })).members).toEqual([]);
      await excludeOrganisation(tx, { id: 'domain:acme.io' });
      await rebuildOrganisations(tx);
      expect((await listOrganisations(tx)).total).toBe(0);
      const page = await listOrganisationExclusions(tx, { limit: 1 });
      expect(page.exclusions.map((o) => o.key)).toEqual(['domain:acme.io']);
      expect(
        (
          await listOrganisationExclusions(tx, { limit: 1, cursor: page.nextCursor })
        ).exclusions.map((o) => o.key),
      ).toEqual(['domain:other.io']);
    });
  });
  it('suppresses only the named GitHub key and hides retained rows from analytics', async () => {
    const ws = await seedWorkspace(t.system);
    const org = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx, 'github');
      await tx
        .update(schema.connections)
        .set({ config: { org: 'acme' } })
        .where(eq(schema.connections.id, connection));
      const person = await seedIdentity(tx, connection);
      const run = await seedIngestRun(tx, connection);
      await observeGithubMembership(tx, connection);
      await tx.insert(schema.observations).values({
        identityId: person.id,
        ingestRunId: run,
        field: 'email',
        value: 'a@acme.io',
        valueNorm: 'a@acme.io',
        observedAt: new Date(),
      });
      await rebuildOrganisations(tx);
      const original = await getOrganisation(tx, 'github:acme');
      await excludeOrganisation(tx, { id: original.id });
      await rebuildOrganisations(tx);
      await rebuildOrganisations(tx, [person.memberId]);
      expect((await getOrganisation(tx, 'domain:acme.io')).members).toBe(1);
      expect(await getOrganisation(tx, original.id)).toMatchObject({
        members: 0,
        exclusion: expect.any(Object),
      });
      return original;
    });
    const result = await runQuery(t.db, ws, {
      sql: 'select organisation_id from analytics.organisations',
    });
    expect(JSON.stringify(result.rows)).not.toContain(org.id);
    expect(result.rows).toHaveLength(1);
  });

  it('excludes 33,000 memberships atomically without exceeding the bind limit', async () => {
    const ws = await seedWorkspace(t.system);
    const id = await t.db.tenant(ws, async (tx) => {
      const [org] = await tx
        .insert(schema.organisations)
        .values({
          key: 'domain:large.test',
          name: 'Large',
          kind: 'email_domain',
          memberCount: 33000,
        })
        .returning({ id: schema.organisations.id });
      if (!org) throw new Error('missing organisation');
      await tx.execute(sql`with people as (
        insert into members (id) select gen_random_uuid() from generate_series(1, 33000) returning id
      ) insert into organisation_members (organisation_id, member_id)
        select ${org.id}::uuid, id from people`);
      return org.id;
    });
    // Commit setup separately so a protocol error cannot hide the failing call.
    await t.db.tenant(ws, (tx) => excludeOrganisation(tx, { id }));
    await t.db.tenant(ws, async (tx) => {
      expect(await getOrganisation(tx, id)).toMatchObject({
        members: 0,
        exclusion: expect.any(Object),
      });
      expect((await tx.execute(sql`select count(*)::int as n from members`)).rows).toEqual([
        { n: 33000 },
      ]);
      expect(await tx.select().from(schema.organisationMembers)).toEqual([]);
      const events = await tx.select().from(schema.outboundEvents);
      expect(events.map((event) => event.topic)).toEqual(['organisation.dissolved']);
      expect(events[0]?.payload).toMatchObject({ organisation_id: id, reason: 'excluded' });
    });
  });

  it('isolates tenant decisions, rejects unknown references and preserves them against deletion or edits', async () => {
    const ws = await seedWorkspace(t.system);
    const other = await seedWorkspace(t.system);
    const id = await t.db.tenant(ws, async (tx) => {
      await seed(tx);
      return (await excludeOrganisation(tx, { id: 'domain:acme.io' })).organisationId;
    });
    await t.db.tenant(other, async (tx) => {
      await seed(tx);
      expect(await listOrganisationExclusions(tx)).toEqual({ exclusions: [] });
      expect((await getOrganisation(tx, 'domain:acme.io')).members).toBe(1);
      await expect(restoreOrganisation(tx, { id })).rejects.toMatchObject({
        name: 'OrganisationNotFoundError',
      });
    });
    await expect(
      t.db.tenant(ws, (tx) => tx.delete(schema.organisationExclusions)),
    ).rejects.toThrow();
    await expect(
      t.db.tenant(ws, (tx) =>
        tx.update(schema.organisationExclusions).set({ reason: 'rewritten' }),
      ),
    ).rejects.toThrow();
  });
});
