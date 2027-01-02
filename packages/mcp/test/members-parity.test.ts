import { randomUUID } from 'node:crypto';
import { link, schema } from '@ocmgr/db';
import {
  getOrganisation,
  listOrganisationAliases,
  memberProvenance,
  rebuildOrganisations,
  recomputeProfiles,
  tagMember,
} from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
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
import { directContext } from '../src/context.js';
import { list_links } from '../src/tools/identity.js';
import { get_member } from '../src/tools/members.js';
import { list_audit } from '../src/tools/operations.js';
import { alias_organisation } from '../src/tools/organisation-aliases.js';
import { export_organisations } from '../src/tools/organisations.js';

describe.skipIf(databaseUrl() === null)('members MCP parity', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('previews alias effects without changing counts, events or aliases, and exports a selection', async () => {
    const workspaceId = await seedWorkspace(t.system);
    const keys = ['domain:first.example', 'domain:second.example'];
    await t.db.tenant(workspaceId, async (tx) => {
      const connection = await seedConnection(tx, 'slack');
      const run = await seedIngestRun(tx, connection);
      for (const key of keys) {
        const person = await seedIdentity(tx, connection);
        const email = `ada@${key.slice(7)}`;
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
      const result = [];
      for (const key of keys) result.push(await getOrganisation(tx, key));
      const [sink] = await tx
        .insert(schema.sinks)
        .values({
          name: 'Archived CRM',
          kind: 'crm',
          subject: 'organisation',
          mapping: 'hubspot-companies',
          connectionId: connection,
          deletedAt: new Date(),
        })
        .returning({ id: schema.sinks.id });
      if (!sink) throw new Error('missing sink');
      await tx.insert(schema.sinkDeliveries).values({
        sinkId: sink.id,
        eventId: randomUUID(),
        subjectKind: 'organisation',
        organisationId: result[1]?.id as string,
        action: 'upsert',
        status: 'failed',
        attempts: 1,
      });
      return result;
    });
    const ctx = directContext({ db: t.db, workspaceId, writeEnabled: true, adminEnabled: true });
    const before = await ctx.run((tx) => tx.select().from(schema.outboundEvents));
    const preview = alias_organisation.output.parse(
      await alias_organisation.handler(ctx, {
        canonical: keys[0] as string,
        alias: keys[1] as string,
        dry_run: true,
      }),
    );
    expect(preview).toMatchObject({
      dryRun: true,
      changed: true,
      effects: {
        sinks: [{ name: 'Archived CRM', enabled: false, archived: true }],
        eventTopics: ['organisation.dissolved', 'organisation.updated'],
      },
    });
    expect((await ctx.run(listOrganisationAliases)).aliases).toEqual([]);
    expect(await ctx.run((tx) => tx.select().from(schema.outboundEvents))).toEqual(before);
    expect((await ctx.run((tx) => getOrganisation(tx, keys[0] as string))).members).toBe(1);
    const exported = await export_organisations.handler(ctx, {
      format: 'json',
      filter: { organisation_ids: [keys[0] as string], filters: { min_members: 0 } },
    });
    expect(exported.organisations).toBe(1);
    expect(exported.content).toContain('first.example');
    expect(exported.content).not.toContain('second.example');

    const link = { canonical: preview.canonical, alias: preview.alias };
    await alias_organisation.handler(ctx, link);
    const repeated = await alias_organisation.handler(ctx, { ...link, dry_run: true });
    expect(repeated).toMatchObject({
      changed: false,
      dryRun: true,
      effects: { sinks: [], eventTopics: [], summary: expect.stringContaining('No changes') },
    });
  });

  it('names agreeing connections, exposes source/window link filters, and hydrates audit subjects', async () => {
    const workspaceId = await seedWorkspace(t.system);
    const fixture = await t.db.tenant(workspaceId, async (tx) => {
      const c1 = await seedConnection(tx, 'generic');
      const c2 = await seedConnection(tx, 'generic');
      await tx
        .update(schema.connections)
        .set({ name: 'Product sign-ups' })
        .where(eq(schema.connections.id, c1));
      await tx
        .update(schema.connections)
        .set({ name: 'Meetup RSVPs' })
        .where(eq(schema.connections.id, c2));
      const a = await seedIdentity(tx, c1);
      const b = await seedIdentity(tx, c2);
      const run = await seedIngestRun(tx, c1);
      for (const person of [a, b])
        await tx.insert(schema.observations).values({
          identityId: person.id,
          ingestRunId: run,
          field: 'name',
          value: 'Ada',
          valueNorm: 'ada',
          observedAt: new Date(),
        });
      const merged = await link(tx, a.id, b.id, {
        method: 'manual',
        confidence: 1,
        createdBy: { type: 'user', id: 'operator' },
        evidence: { reason: 'Confirmed together' },
      });
      const [identity] = await tx
        .select()
        .from(schema.identities)
        .where(eq(schema.identities.id, a.id));
      const memberId = identity?.memberId as string;
      await recomputeProfiles(tx, [memberId]);
      return { c1, memberId, linkId: merged.linkId };
    });
    const ctx = directContext({
      db: t.db,
      workspaceId,
      auditActorNames: async (ids) =>
        new Map(ids.includes('operator') ? [['operator', 'Sam']] : []),
    });
    const filter = { connection_id: fixture.c1, until: new Date(Date.now() + 1000).toISOString() };
    const listed = list_links.output.parse(
      await list_links.handler(ctx, list_links.input.parse(filter)),
    );
    expect(listed.links).toHaveLength(1);
    expect(listed.links[0]).toMatchObject({
      linkId: fixture.linkId,
      mergeReason: 'Confirmed together',
    });
    expect(
      (await list_links.handler(ctx, { ...filter, until: '2000-01-01T00:00:00Z' })).total,
    ).toBe(0);
    const provenance = await ctx.run((tx) => memberProvenance(tx, fixture.memberId));
    expect(provenance.rows.find((row) => row.field === 'name')?.sentence).toMatch(
      /Product sign-ups.*Meetup RSVPs|Meetup RSVPs.*Product sign-ups/,
    );
    const audit = list_audit.output.parse(
      await list_audit.handler(ctx, { action: 'member.merged' }),
    );
    expect(audit.events[0]?.accounts?.length).toBeGreaterThan(0);
    expect(audit.events[0]?.members).toContainEqual({ memberId: fixture.memberId, name: 'Ada' });
    expect(audit.events[0]?.actor).toMatchObject({ id: 'operator', name: 'Sam' });
  });

  it('names the teammate who added a tag, and nobody it cannot name', async () => {
    const workspaceId = await seedWorkspace(t.system);
    const memberId = await t.db.tenant(workspaceId, async (tx) => {
      const [member] = await tx.insert(schema.members).values({}).returning();
      if (!member) throw new Error('missing member');
      for (const [tag, actor] of [
        ['a-named', { type: 'user', id: 'person-1' }],
        ['b-left', { type: 'user', id: 'left@example.com' }],
        ['c-address', { type: 'user', id: 'person-2' }],
        ['d-key', { type: 'api', id: 'person-1' }],
        ['e-named', { type: 'user', id: 'person-1' }],
        ['f-source', { type: 'import' }],
      ] as const)
        await tagMember(tx, { memberId: member.id, tag, actor });
      return member.id;
    });
    const asked: string[][] = [];
    const read = async (auditActorNames?: (ids: string[]) => Promise<Map<string, string>>) =>
      // Unparsed, as REST sends it: parsing would drop a leaked field before the check below.
      get_member.handler(
        directContext({ db: t.db, workspaceId, ...(auditActorNames ? { auditActorNames } : {}) }),
        { id: memberId },
      );
    const named = await read(async (ids) => {
      asked.push(ids);
      return new Map([
        ['person-1', 'Mira Sen'],
        ['person-2', 'ada@example.com'],
      ]);
    });
    // One lookup, for people only: an API key's id is never asked about.
    expect(asked).toEqual([['person-1', 'left@example.com', 'person-2']]);
    expect(named.tagAssignments.map((a) => [a.name, a.addedBy])).toEqual([
      ['a-named', { type: 'user', name: 'Mira Sen' }],
      ['b-left', { type: 'user' }],
      ['c-address', { type: 'user' }],
      ['d-key', { type: 'api_key' }],
      ['e-named', { type: 'user', name: 'Mira Sen' }],
      ['f-source', { type: 'system' }],
    ]);
    // Ids can be addresses, so none leaves, with or without a name to show.
    const plain = await read();
    // The names are an extra: without the sign-in database the member still answers.
    expect(await read(() => Promise.reject(new Error('timeout')))).toEqual(plain);
    const refuse = () => {
      throw new Error('no pool');
    };
    expect(await read(refuse)).toEqual(plain);
    expect(get_member.output.safeParse(named).success).toBe(true);
    expect(plain.tagAssignments.every((a) => a.addedBy?.name === undefined)).toBe(true);
    for (const view of [named, plain])
      expect(JSON.stringify(view)).not.toMatch(/person-|example\.com/);
  });
});
