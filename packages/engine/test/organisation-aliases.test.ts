import { schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  aliasOrganisation,
  getOrganisation,
  listActivity,
  listMembers,
  listOrganisationAliases,
  listOrganisations,
  mergeMembers,
  rebuildOrganisations,
  redactMember,
  tagMember,
  unaliasOrganisation,
} from '../src/index.js';
import { resolveOrganisationKeys } from '../src/organisation-alias-resolution.js';
import { renderOrganisationSubjects } from '../src/sinks-render.js';
import { observeGithubMembership } from './github-membership-fixture.js';

describe.skipIf(databaseUrl() === null)('reversible organisation aliases', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('unions three keys before aggregation, retains ids, resolves pickers and reverses without losing history', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      await tx
        .update(schema.connections)
        .set({ config: { org: 'acme' } })
        .where(eq(schema.connections.id, connection));
      const run = await seedIngestRun(tx, connection);
      const a = await seedIdentity(tx, connection, { activity: 1 });
      const b = await seedIdentity(tx, connection);
      const staff = await seedIdentity(tx, connection);
      await observeGithubMembership(tx, connection);
      for (const [identityId, email] of [
        [a.id, 'a@acme.io'],
        [a.id, 'a@acme.com'],
        [b.id, 'b@acme.com'],
        [staff.id, 'staff@acme.io'],
      ] as const) {
        await tx.insert(schema.observations).values({
          identityId,
          ingestRunId: run,
          field: 'email',
          value: email,
          valueNorm: email,
          observedAt: new Date(),
          verified: true,
        });
      }
      await tagMember(tx, { memberId: staff.memberId, tag: 'team' });
      await rebuildOrganisations(tx);
      const original = await listOrganisations(tx, { team: false });
      expect(original.organisations).toHaveLength(3);
      const canonicalId = original.organisations.find((o) => o.key === 'domain:acme.io')?.id;
      const aliasId = original.organisations.find((o) => o.key === 'github:acme')?.id as string;
      await aliasOrganisation(tx, { canonical: 'domain:acme.io', alias: 'domain:acme.com' });
      await aliasOrganisation(tx, { canonical: 'domain:acme.io', alias: 'github:acme' });
      const refs = [aliasId, 'Domain:Acme.com', ' github:Acme ', 'domain:missing.io', aliasId];
      const capture = vi.spyOn(tx, 'execute');
      const keys = await resolveOrganisationKeys(tx, refs);
      expect(capture).toHaveBeenCalledTimes(1);
      capture.mockRestore();
      expect(keys).toEqual([
        'domain:acme.io',
        'domain:acme.io',
        'domain:acme.io',
        'domain:missing.io',
        'domain:acme.io',
      ]);
      expect(
        (
          await listOrganisations(tx, { organisationIds: refs, team: false, sort: 'impact' })
        ).organisations.map((o) => o.id),
      ).toEqual([canonicalId]);
      expect((await listOrganisations(tx, { organisationIds: [] })).total).toBe(0);
      const companies = await listOrganisations(tx, { team: false });
      expect(companies.organisations).toHaveLength(1);
      expect(companies.organisations[0]).toMatchObject({
        id: canonicalId,
        members: 2,
        domain: 'acme.io',
        sources: { github: 2 },
      });
      expect(await getOrganisation(tx, 'github:acme', { team: false })).toMatchObject({
        id: canonicalId,
        aliases: ['domain:acme.com', 'github:acme'],
        members: 2,
      });
      expect(
        (await listOrganisations(tx, { query: 'github:acme', team: false })).organisations[0]?.id,
      ).toBe(canonicalId);
      expect((await listActivity(tx, { organisation: 'github:acme' })).events).toHaveLength(1);
      // The Members filter and the organisation page's People tab: an alias key,
      // or the aliased row's own id, is the canonical company's people.
      for (const reference of ['github:acme', 'Domain:Acme.com', aliasId]) {
        expect(
          (await listMembers(tx, { organisation: reference, team: false })).members
            .map((m) => m.memberId)
            .sort(),
          reference,
        ).toEqual([a.memberId, b.memberId].sort());
      }
      expect((await renderOrganisationSubjects(tx, [aliasId])).size).toBe(0);
      const events = (
        await tx.execute<{ topic: string; payload: Record<string, unknown> }>(
          sql`select topic,payload from outbound_events where topic like 'organisation.%'`,
        )
      ).rows;
      expect(events.filter((e) => e.topic === 'organisation.dissolved')).toHaveLength(2);
      expect(
        events.some(
          (e) =>
            e.topic === 'organisation.updated' &&
            (e.payload.changed as string[])?.includes('aliases'),
        ),
      ).toBe(true);
      // A linked identity's old member is a tombstone, never another person.
      await mergeMembers(tx, {
        memberId: a.memberId,
        otherMemberId: b.memberId,
        reason: 'test same human',
      });
      await rebuildOrganisations(tx);
      expect((await getOrganisation(tx, 'domain:acme.io', { team: false })).members).toBe(1);
      await unaliasOrganisation(tx, { canonical: 'domain:acme.io', alias: 'github:acme' });
      expect((await getOrganisation(tx, 'github:acme')).id).toBe(aliasId);
      expect((await listOrganisations(tx, { team: false })).organisations).toHaveLength(2);
      expect(
        (await tx.select().from(schema.organisationAliases)).filter((a) => a.removedAt),
      ).toHaveLength(1);
    });
    const other = await seedWorkspace(t.system);
    await t.db.tenant(other, async (tx) => {
      expect((await listOrganisationAliases(tx)).aliases).toEqual([]);
    });
  });
  it('dissolves organisations after their alias is removed and their last members leave', async () => {
    const ws = await seedWorkspace(t.system);
    const person = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx, 'generic');
      const person = await seedIdentity(tx, connection);
      const run = await seedIngestRun(tx, connection);
      for (const email of ['a@old.test', 'a@new.test']) {
        await tx.insert(schema.observations).values({
          identityId: person.id,
          ingestRunId: run,
          field: 'email',
          value: email,
          valueNorm: email,
          observedAt: new Date(),
        });
      }
      await rebuildOrganisations(tx);
      await aliasOrganisation(tx, { canonical: 'domain:new.test', alias: 'domain:old.test' });
      await unaliasOrganisation(tx, { canonical: 'domain:new.test', alias: 'domain:old.test' });
      const ids = (await listOrganisations(tx)).organisations.map((o) => o.id);
      expect(ids).toHaveLength(2);
      return person;
    });
    await redactMember(t.db, ws, { memberId: person.memberId, reason: 'Erasure request' });
    await t.db.tenant(ws, async (tx) => {
      await rebuildOrganisations(tx);
      expect(await tx.select().from(schema.organisations)).toEqual([]);
      const events = (
        await tx.execute<{ id: string }>(
          sql`select payload->'subject'->>'id' as id from outbound_events where topic = 'organisation.dissolved'`,
        )
      ).rows;
      expect(events.length).toBeGreaterThanOrEqual(2);
      expect((await tx.select().from(schema.organisationAliases))[0]?.removedAt).not.toBeNull();
    });
  });
  it('keeps rows a live alias names when their members leave, then dissolves each once when it is removed', async () => {
    const ws = await seedWorkspace(t.system);
    const dissolved = async () =>
      t.db.tenant(ws, async (tx) =>
        (
          await tx.execute<{ id: string }>(
            sql`select coalesce(payload->'data'->>'organisation_id', payload->>'organisation_id') as id from outbound_events where topic = 'organisation.dissolved' order by created_at`,
          )
        ).rows.map((r) => r.id),
      );
    const person = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx, 'generic');
      const person = await seedIdentity(tx, connection);
      const run = await seedIngestRun(tx, connection);
      for (const email of ['b@old.test', 'b@new.test']) {
        await tx.insert(schema.observations).values({
          identityId: person.id,
          ingestRunId: run,
          field: 'email',
          value: email,
          valueNorm: email,
          observedAt: new Date(),
        });
      }
      await rebuildOrganisations(tx);
      await aliasOrganisation(tx, { canonical: 'domain:new.test', alias: 'domain:old.test' });
      return person;
    });
    await redactMember(t.db, ws, { memberId: person.memberId, reason: 'Erasure request' });
    const whileAliased = await dissolved();
    const kept = await t.db.tenant(ws, async (tx) => {
      await rebuildOrganisations(tx);
      return (await tx.select().from(schema.organisations)).map((o) => o.key).sort();
    });
    expect(kept).toEqual(['domain:new.test', 'domain:old.test']);
    expect(await dissolved()).toEqual(whileAliased);
    const ids = await t.db.tenant(ws, async (tx) => {
      const ids = (await tx.select().from(schema.organisations)).map((o) => o.id);
      await unaliasOrganisation(tx, { canonical: 'domain:new.test', alias: 'domain:old.test' });
      await rebuildOrganisations(tx);
      await rebuildOrganisations(tx);
      expect(await tx.select().from(schema.organisations)).toEqual([]);
      return ids;
    });
    const after = (await dissolved()).slice(whileAliased.length);
    expect(after.sort()).toEqual([...ids].sort());
  });
  it('refuses self links and either direction of a chain with the path', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      for (const key of ['domain:a.io', 'domain:b.io', 'github:c'])
        await tx.insert(schema.organisations).values({
          key,
          name: key,
          kind: key.startsWith('domain:') ? 'email_domain' : 'github_org',
        });
      await expect(
        aliasOrganisation(tx, { canonical: 'domain:a.io', alias: 'domain:a.io' }),
      ).rejects.toThrow('alias:');
      await aliasOrganisation(tx, { canonical: 'domain:a.io', alias: 'domain:b.io' });
      await expect(
        aliasOrganisation(tx, { canonical: 'domain:b.io', alias: 'github:c' }),
      ).rejects.toThrow('canonical:');
      await expect(
        aliasOrganisation(tx, { canonical: 'github:c', alias: 'domain:a.io' }),
      ).rejects.toThrow('alias:');
    });
  });
});
