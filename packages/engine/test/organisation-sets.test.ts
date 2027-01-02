import { randomUUID } from 'node:crypto';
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
  applyLabelAssertions,
  createOrganisationSet,
  createTag,
  deleteOrganisationSet,
  deleteTag,
  getOrganisationSet,
  listOrganisationSets,
  organisationSetJobs,
  previewOrganisationSet,
  rebuildOrganisations,
  redactMember,
  refreshOrganisationSet,
  tagMember,
  tagOrganisation,
  tagOrganisations,
  untagMember,
  updateOrganisationSet,
  updateTag,
} from '../src/index.js';

import { sweepOrphanedOrganisations } from '../src/organisation-dissolution.js';
import { halfErased } from './helpers/erasure.js';
import { schedulerClock } from './scheduler-clock.js';

const filter = { field: 'organisation.members', op: 'gte', value: 2 };
/** Recent, and in the past by the database's clock too, which can be behind this one. */
const minuteAgo = () => new Date(Date.now() - 60_000);

describe.skipIf(databaseUrl() === null)('organisation sets', () => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await freshDatabase();
  });
  afterAll(async () => {
    await db?.close();
  });
  it('pins tag IDs before names, normalises references, and refuses deleted IDs despite name collisions', async () => {
    const ws = await seedWorkspace(db.system);
    await db.db.tenant(ws, async (tx) => {
      const requestedId = randomUUID();
      const collisionId = randomUUID();
      // The conflicting name is older, so an unordered OR lookup finds it first.
      await tx.insert(schema.tags).values({ id: collisionId, name: requestedId });
      await tx.insert(schema.tags).values({ id: requestedId, name: 'Customer' });
      const filter = { field: 'organisation.tags', op: 'any_of', value: [requestedId] };
      const set = await createOrganisationSet(tx, { name: 'Customers', filter });
      expect(set.filter).toEqual(filter);
      const updated = await updateOrganisationSet(tx, {
        id: set.id,
        filter: { ...filter, value: [` ${requestedId.toUpperCase()} `] },
      });
      expect(updated.filter).toEqual(filter);
      expect(updated.definitionVersion).toBe(set.definitionVersion);
      expect(
        await previewOrganisationSet(tx, {
          filter: { ...filter, value: [' CUSTOMER '] },
        }),
      ).toMatchObject({ count: 0 });
      await tx
        .update(schema.tags)
        .set({ deletedAt: new Date() })
        .where(eq(schema.tags.id, requestedId));
      // A deleted id is refused by name, not as an unknown uuid.
      await expect(previewOrganisationSet(tx, { filter })).rejects.toThrow(/tag ".*" is archived/i);
    });
  });
  it('previews without writes, materialises transitions, excludes team and closes after erasure/dissolution', async () => {
    const ws = await seedWorkspace(db.system);
    const run = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) => db.db.tenant(ws, fn);
    const { a, b, org } = await run(async (tx) => {
      const connection = await seedConnection(tx);
      const ingestRunId = await seedIngestRun(tx, connection);
      const a = await seedIdentity(tx, connection);
      const b = await seedIdentity(tx, connection);
      for (const [identity, email] of [
        [a, 'a@company.dev'],
        [b, 'b@company.dev'],
      ] as const) {
        await tx.insert(schema.observations).values({
          identityId: identity.id,
          ingestRunId,
          field: 'email',
          value: email,
          valueNorm: email,
          verified: true,
          observedAt: new Date(),
        });
      }
      await rebuildOrganisations(tx);
      const [org] = await tx.select().from(schema.organisations);
      if (!org) throw new Error('missing company');
      return { a, b, org };
    });
    expect(await run((tx) => previewOrganisationSet(tx, { filter }))).toMatchObject({
      count: 1,
      organisationIds: [org.id],
      organisations: [{ id: org.id, key: org.key, name: org.name }],
    });
    expect(await run((tx) => tx.select().from(schema.organisationSetMemberships))).toEqual([]);
    const set = await run((tx) => createOrganisationSet(tx, { name: 'Growing companies', filter }));
    expect(set.organisationCount).toBe(1);
    const [entry] = await run((tx) =>
      tx
        .select()
        .from(schema.outboundEvents)
        .where(eq(schema.outboundEvents.topic, 'organisation_set.entered')),
    );
    expect(entry?.payload?.organisation_set_filter).toEqual(filter);
    expect((await run((tx) => refreshOrganisationSet(tx, set.id))).entered).toBe(0);
    await run((tx) => tagMember(tx, { memberId: b.memberId, tag: 'team' }));
    expect(
      (await run((tx) => getOrganisationSet(tx, { id: set.id, limit: 50 }))).set.organisationCount,
    ).toBe(0);
    await run((tx) => untagMember(tx, { memberId: b.memberId, tag: 'team' }));
    expect(
      (await run((tx) => getOrganisationSet(tx, { id: set.id, limit: 50 }))).set.organisationCount,
    ).toBe(1);
    expect(await run((tx) => tx.select().from(schema.organisationSetMemberships))).toHaveLength(2);
    const other = await seedWorkspace(db.system);
    expect(await db.db.tenant(other, (tx) => tx.select().from(schema.organisationSets))).toEqual(
      [],
    );
    await expect(
      db.db.tenant(other, (tx) => getOrganisationSet(tx, { id: set.id, limit: 50 })),
    ).rejects.toThrow('not found');
    const erasure = {
      memberId: a.memberId,
      reason: 'erasure request',
      actor: { type: 'system' as const },
    };
    await expect(redactMember(halfErased(db.db), ws, erasure)).rejects.toThrow('stopped');
    await run(async (tx) => {
      expect((await listOrganisationSets(tx, { limit: 50 })).sets[0]?.organisationCount).toBe(0);
      expect(await getOrganisationSet(tx, { id: set.id, limit: 50 })).toMatchObject({
        set: { organisationCount: 0 },
        organisations: [],
      });
      expect(await previewOrganisationSet(tx, { filter })).toMatchObject({
        count: 0,
        organisationIds: [],
        organisations: [],
      });
      // The temporary hold is neither a departure nor a new qualifying entry.
      expect(await refreshOrganisationSet(tx, set.id)).toMatchObject({ entered: 0, left: 0 });
    });
    await redactMember(db.db, ws, erasure);
    expect(
      (await run((tx) => getOrganisationSet(tx, { id: set.id, limit: 50 }))).set.organisationCount,
    ).toBe(0);
    const updated = await run((tx) =>
      updateOrganisationSet(tx, { id: set.id, filter: { ...filter, value: 1 } }),
    );
    expect(updated.organisationCount).toBe(1);
    expect(updated.definitionVersion).toBe(2);
    await run((tx) => deleteOrganisationSet(tx, set.id));
    const rows = await run((tx) => tx.select().from(schema.outboundEvents));
    expect(rows.filter((r) => r.topic === 'organisation_set.entered')).toHaveLength(3);
    expect(rows.filter((r) => r.topic === 'organisation_set.left')).toHaveLength(3);
    expect(
      rows
        .filter((r) => r.topic.startsWith('organisation_set.'))
        .every(
          (r) => r.payload.organisation_set_id === set.id && r.payload.organisation_id === org.id,
        ),
    ).toBe(true);
    expect(
      (await run((tx) => tx.select().from(schema.organisationSets)))[0]?.deletedAt,
    ).not.toBeNull();
    expect((await run((tx) => listOrganisationSets(tx, { limit: 50 }))).sets).toHaveLength(0);
    expect(
      (await run((tx) => listOrganisationSets(tx, { limit: 50, include_archived: true }))).sets[0],
    ).toMatchObject({ id: set.id, archivedAt: expect.any(String) });
    expect(
      (await run((tx) => getOrganisationSet(tx, { id: set.id, limit: 50 }))).set.archivedAt,
    ).not.toBeNull();
    expect(
      (await run((tx) => getOrganisationSet(tx, { id: set.id, limit: 50, include_archived: true })))
        .set.archivedAt,
    ).not.toBeNull();
    await expect(
      run((tx) => getOrganisationSet(tx, { id: set.id, limit: 50, include_archived: false })),
    ).rejects.toThrow('not found');
    expect(
      (await run((tx) => getOrganisationSet(tx, { id: set.id, limit: 50 }))).organisations[0],
    ).toMatchObject({
      organisationId: org.id,
      key: org.key,
      name: org.name,
      leftAt: expect.any(String),
    });
  });
  it('gives one set the same times on its own page and in the list', async () => {
    const ws = await seedWorkspace(db.system);
    await db.db.tenant(ws, async (tx) => {
      const { id } = await createOrganisationSet(tx, { name: 'Timed', filter });
      for (const digits of ['123456', '123000']) {
        await tx.execute(sql`update organisation_sets
          set evaluated_at = ${`2026-12-01T10:00:00.${digits}Z`}::timestamptz,
            deleted_at = ${`2026-12-02T10:00:00.${digits}Z`}::timestamptz where id = ${id}`);
        const shown = digits === '123000' ? '123' : digits;
        const times = {
          evaluatedAt: `2026-12-01T10:00:00.${shown}Z`,
          archivedAt: `2026-12-02T10:00:00.${shown}Z`,
        };
        expect((await getOrganisationSet(tx, { id, limit: 1 })).set).toMatchObject(times);
        expect(
          (await listOrganisationSets(tx, { limit: 5, include_archived: true })).sets,
        ).toMatchObject([times]);
      }
    });
  });
  it('closes memberships during the hourly orphan dissolution', async () => {
    const ws = await seedWorkspace(db.system);
    await db.db.tenant(ws, async (tx) => {
      const [org] = await tx
        .insert(schema.organisations)
        .values({
          key: 'domain:orphan.dev',
          kind: 'email_domain',
          name: 'Orphan',
          domain: 'orphan.dev',
          memberCount: 1,
        })
        .returning();
      if (!org) throw new Error('missing organisation');
      const set = await createOrganisationSet(tx, {
        name: 'Orphans',
        filter: { field: 'organisation.domain', op: 'is', value: 'orphan.dev' },
      });
      expect(set.organisationCount).toBe(1);
      expect(await sweepOrphanedOrganisations(tx)).toBe(1);
      expect((await getOrganisationSet(tx, { id: set.id, limit: 50 })).set.organisationCount).toBe(
        0,
      );
      expect(
        await tx
          .select()
          .from(schema.outboundEvents)
          .where(eq(schema.outboundEvents.topic, 'organisation_set.left')),
      ).toHaveLength(1);
    });
  });
  it('ages the rolling activity window independently of the cached organisation count and excludes staff', async () => {
    const ws = await seedWorkspace(db.system);
    await db.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const person = await seedIdentity(tx, connection);
      const [org] = await tx
        .insert(schema.organisations)
        .values({
          key: 'domain:rolling.dev',
          kind: 'email_domain',
          name: 'Rolling',
          memberCount: 1,
          activity90d: 99,
        })
        .returning();
      if (!org) throw new Error('missing organisation');
      await tx
        .insert(schema.organisationMembers)
        .values({ organisationId: org.id, memberId: person.memberId });
      const activity = {
        connectionId: connection,
        identityId: person.id,
        type: 'issue',
        payload: {},
      };
      await tx.insert(schema.activityEvents).values({
        ...activity,
        externalId: 'old',
        occurredAt: new Date(Date.now() - 91 * 86400000),
      });
      await tx.insert(schema.activityEvents).values({
        ...activity,
        externalId: 'future',
        occurredAt: new Date(Date.now() + 40 * 86400000),
      });
      const rolling = { field: 'organisation.activity_90d', op: 'gte', value: 1 };
      expect((await previewOrganisationSet(tx, { filter: rolling })).count).toBe(0);
      const set = await createOrganisationSet(tx, { name: 'Active company', filter: rolling });
      await tx
        .insert(schema.activityEvents)
        .values({ ...activity, externalId: 'recent', occurredAt: minuteAgo() });
      expect(await refreshOrganisationSet(tx, set.id)).toMatchObject({ entered: 1, left: 0 });
      await tagMember(tx, { memberId: person.memberId, tag: 'team' });
      expect((await getOrganisationSet(tx, { id: set.id, limit: 50 })).set.organisationCount).toBe(
        0,
      );
    });
  });
  it('does not roll back tag deletion or broaden a negated filter with a deleted reference', async () => {
    const ws = await seedWorkspace(db.system);
    await db.db.tenant(ws, async (tx) => {
      await tx.insert(schema.organisations).values([
        { key: 'domain:tagged.dev', kind: 'email_domain', name: 'Tagged', memberCount: 1 },
        { key: 'domain:other.dev', kind: 'email_domain', name: 'Other', memberCount: 1 },
      ]);
      // Keep the synthetic company alive when it loses Customer.
      await tagOrganisation(tx, { organisation: 'domain:tagged.dev', tag: 'Tracked' });
      const tag = await tagOrganisation(tx, { organisation: 'domain:tagged.dev', tag: 'Customer' });
      const condition = { field: 'organisation.tags', op: 'any_of', value: [tag.tagId] };
      const positive = await createOrganisationSet(tx, { name: 'Customers', filter: condition });
      const negative = await createOrganisationSet(tx, {
        name: 'Others',
        filter: { not: condition },
      });
      const mixed = await createOrganisationSet(tx, {
        name: 'Either',
        filter: { any: [condition, { field: 'organisation.members', op: 'gte', value: 1 }] },
      });
      const counts = async () => {
        const rows = await listOrganisationSets(tx, { limit: 10 });
        return [positive, negative, mixed].map(
          (s) => rows.sets.find((r) => r.id === s.id)?.organisationCount,
        );
      };
      expect(positive.organisationCount).toBe(1);
      expect(negative.organisationCount).toBe(1);
      await deleteTag(tx, { tag: tag.tagId });
      // Companies that never carried the tag must also leave, even under NOT or OR.
      expect(await counts()).toEqual([0, 0, 0]);
      expect((await refreshOrganisationSet(tx, negative.id)).left).toBe(0);
      await expect(previewOrganisationSet(tx, { filter: { not: condition } })).rejects.toThrow();
      await createTag(tx, { name: 'Customer' });
      expect(await counts()).toEqual([0, 2, 2]);
      expect((await refreshOrganisationSet(tx, negative.id)).entered).toBe(0);
      const { rows } = await tx.execute(sql`
        select topic, count(*)::int as n from outbound_events
        where payload->>'organisation_set_id' = ${negative.id} group by topic order by topic`);
      expect(rows).toEqual([
        { topic: 'organisation_set.entered', n: 3 },
        { topic: 'organisation_set.left', n: 1 },
      ]);
    });
  });
  it('closes a set that still names its tag, and keeps it through a rename', async () => {
    const ws = await seedWorkspace(db.system);
    await db.db.tenant(ws, async (tx) => {
      await tx
        .insert(schema.organisations)
        .values({ key: 'domain:a.dev', kind: 'email_domain', name: 'A', memberCount: 1 });
      const tag = await createTag(tx, { name: 'Customer' });
      const set = await createOrganisationSet(tx, {
        name: 'Others',
        filter: { not: { field: 'organisation.tags', op: 'any_of', value: [tag.id] } },
      });
      // Saved before filters stored tag IDs.
      const named = { not: { field: 'organisation.tags', op: 'any_of', value: ['Customer'] } };
      await tx.execute(
        sql`update organisation_sets set filter = ${JSON.stringify(named)}::jsonb where id = ${set.id}`,
      );
      await updateTag(tx, { tag: tag.id, name: 'Client' });
      const renamed = await refreshOrganisationSet(tx, set.id);
      expect(renamed).toMatchObject({ entered: 0, left: 0, set: { organisationCount: 1 } });
      expect(renamed.set.definitionVersion).toBe(set.definitionVersion);
      await tx.execute(
        sql`update organisation_sets set filter = ${JSON.stringify(named).replace('Customer', 'client')}::jsonb where id = ${set.id}`,
      );
      await deleteTag(tx, { tag: tag.id });
      const closed = await getOrganisationSet(tx, { id: set.id, limit: 10 });
      expect(closed.set.organisationCount).toBe(0);
    });
  });
  it.each(['single', 'bulk'])(
    'restores a negative set after %s organisation tagging without intermediate entries',
    async (mode) => {
      const ws = await seedWorkspace(db.system);
      await db.db.tenant(ws, async (tx) => {
        const keys = ['domain:a.dev', 'domain:b.dev', 'domain:c.dev'];
        await tx
          .insert(schema.organisations)
          .values(
            keys.map((key) => ({ key, name: key, kind: 'email_domain' as const, memberCount: 1 })),
          );
        const tag = await createTag(tx, { name: 'Customer' });
        const set = await createOrganisationSet(tx, {
          name: 'Others',
          filter: { field: 'organisation.tags', op: 'none_of', value: [tag.id] },
        });
        await deleteTag(tx, { tag: tag.id });
        expect((await refreshOrganisationSet(tx, set.id)).set.organisationCount).toBe(0);
        if (mode === 'single')
          await tagOrganisation(tx, { organisation: 'domain:a.dev', tag: tag.name });
        else await tagOrganisations(tx, { organisations: keys.slice(0, 2), tag: tag.name });
        const remaining = mode === 'single' ? 2 : 1;
        const page = await getOrganisationSet(tx, { id: set.id, limit: 10 });
        expect(page.organisations.map((o) => o.key).sort()).toEqual(keys.slice(-remaining));
        const { rows } = await tx.execute(
          sql`select count(*)::int as n from outbound_events where topic='organisation_set.entered' and payload->>'organisation_set_id'=${set.id}`,
        );
        expect(rows[0]?.n).toBe(keys.length + remaining);
      });
    },
  );
  it('marks only sets that use a tag revived by a deferred import for refresh', async () => {
    const ws = await seedWorkspace(db.system);
    await db.db.tenant(ws, async (tx) => {
      const account = await seedIdentity(tx, await seedConnection(tx));
      const tag = await createTag(tx, { name: 'Customer' });
      const dependent = await createOrganisationSet(tx, {
        name: 'Others',
        filter: { not: { field: 'organisation.tags', op: 'any_of', value: [tag.id] } },
      });
      const unrelated = await createOrganisationSet(tx, { name: 'Static', filter });
      await deleteTag(tx, { tag: tag.id });
      await applyLabelAssertions(
        tx,
        [{ kind: 'tag', externalId: 'one', key: tag.name }],
        new Map([['one', account.id]]),
        { deferDerived: true },
      );
      const { sets } = await listOrganisationSets(tx, { limit: 10 });
      expect(sets.find((s) => s.id === dependent.id)?.evaluatedAt).toBeNull();
      expect(sets.find((s) => s.id === unrelated.id)?.evaluatedAt).toBe(unrelated.evaluatedAt);
    });
  });
  it('schedules stale sets across tenants through narrow grants and refreshes in the named tenant', async () => {
    const ws = await seedWorkspace(db.system);
    const set = await db.db.tenant(ws, (tx) => createOrganisationSet(tx, { name: 'Due', filter }));
    await db.db.tenant(ws, (tx) => tx.update(schema.organisationSets).set({ evaluatedAt: null }));
    const jobs = organisationSetJobs(db.db);
    const queued: unknown[] = [];
    const ctx: import('@ocmgr/jobs').JobContext = {
      db: db.db,
      jobId: 'sweep',
      jobName: jobs.sweep.name,
      now: () => new Date(),
      log: () => {},
      enqueue: async (_job, payload) => {
        queued.push(payload);
        return null;
      },
    };
    await jobs.sweep.run({}, ctx);
    expect(queued).toContainEqual({ workspaceId: ws, setId: set.id });
    await expect(
      db.db.sweeper((tx) => tx.execute(sql`select filter from organisation_sets`)),
    ).rejects.toThrow();
    await jobs.refresh.run({ workspaceId: ws, setId: set.id }, ctx);
    queued.length = 0;
    await jobs.sweep.run({}, ctx);
    expect(queued).not.toContainEqual({ workspaceId: ws, setId: set.id });
  });
  it('commits queued refresh pages of at most 500 organisations', async () => {
    const ws = await seedWorkspace(db.system);
    await db.db.tenant(ws, (tx) =>
      tx.insert(schema.organisations).values(
        Array.from({ length: 501 }, (_, i) => ({
          key: `domain:page-${i}.dev`,
          kind: 'email_domain' as const,
          name: `Page ${i}`,
          memberCount: 2,
        })),
      ),
    );
    const set = await db.db.tenant(ws, (tx) =>
      createOrganisationSet(tx, { name: 'Paged', filter }),
    );
    const jobs = organisationSetJobs(db.db);
    const queued: { workspaceId: string; setId: string; after?: string; version?: number }[] = [];
    const ctx = {
      db: db.db,
      now: () => new Date(),
      log: () => {},
      enqueue: async (_job: unknown, payload: (typeof queued)[number]) => {
        queued.push(payload);
        return null;
      },
    } as unknown as import('@ocmgr/jobs').JobContext;
    await jobs.refresh.run({ workspaceId: ws, setId: set.id }, ctx);
    expect(
      (await db.db.tenant(ws, (tx) => getOrganisationSet(tx, { id: set.id, limit: 50 }))).set,
    ).toMatchObject({ organisationCount: 500, evaluatedAt: null });
    const next = queued.shift();
    if (!next) throw new Error('missing continuation');
    // The keys are in a different order in jsonb. Saving the same filter must
    // not invalidate the first page or require a third job.
    await db.db.tenant(ws, (tx) => updateOrganisationSet(tx, { id: set.id, filter }));
    await jobs.refresh.run(next, ctx);
    expect(
      (await db.db.tenant(ws, (tx) => getOrganisationSet(tx, { id: set.id, limit: 50 }))).set
        .organisationCount,
    ).toBe(501);
    expect(queued).toEqual([]);
  });
  it('finishes queued work quietly after archival but still rejects a manual refresh', async () => {
    const ws = await seedWorkspace(db.system);
    const set = await db.db.tenant(ws, async (tx) => {
      const saved = await createOrganisationSet(tx, { name: 'Archived', filter });
      await deleteOrganisationSet(tx, saved.id);
      return saved;
    });
    const jobs = organisationSetJobs(db.db);
    const enqueue = vi.fn();
    await jobs.refresh.run(
      {
        workspaceId: ws,
        setId: set.id,
        after: randomUUID(),
        version: set.definitionVersion,
        generation: null,
      },
      { db: db.db, enqueue } as unknown as import('@ocmgr/jobs').JobContext,
    );
    expect(enqueue).not.toHaveBeenCalled();
    await expect(db.db.tenant(ws, (tx) => refreshOrganisationSet(tx, set.id))).rejects.toThrow(
      /not found/i,
    );
  });
  it('uses scheduler time despite worker skew and keeps one cutoff across pages', async () => {
    const ws = await seedWorkspace(db.system);
    const day = new Date();
    const at = (hour: number, minute: number) => {
      const time = new Date(day);
      time.setUTCHours(hour, minute, 10, 0);
      return time;
    };
    let schedulerNow = at(13, 11);
    const scheduledDb = await schedulerClock(db, () => schedulerNow);
    const rows = await scheduledDb.tenant(ws, (tx) =>
      tx
        .insert(schema.organisationSets)
        .values([
          ...Array.from({ length: 201 }, (_, i) => ({
            name: `Skew due ${i}`,
            filter: { field: 'organisation.last_seen', op: 'within_last', value: { days: 1 } },
            evaluatedAt: at(12, 15),
          })),
          {
            name: 'Later tick',
            filter: { field: 'organisation.activity_90d', op: 'gte', value: 1 },
            evaluatedAt: at(13, 15),
          },
        ])
        .returning(),
    );
    const jobs = organisationSetJobs(scheduledDb);
    const queued: unknown[] = [];
    const ctx: import('@ocmgr/jobs').JobContext = {
      db: scheduledDb,
      jobId: 'skew-sweep',
      jobName: jobs.sweep.name,
      // pg-boss is due at 13:11:10, but this worker is one minute behind.
      now: () => at(13, 10),
      log: () => {},
      enqueue: async (_job, payload) => {
        queued.push(payload);
        schedulerNow = at(14, 11);
        return null;
      },
    };
    await jobs.sweep.run({}, ctx);
    for (const row of rows) {
      const payload = { workspaceId: ws, setId: row.id };
      if (row.name === 'Later tick') expect(queued).not.toContainEqual(payload);
      else expect(queued).toContainEqual(payload);
    }
  });
  it('stamps inline and queued evaluations with the database clock', async () => {
    const ws = await seedWorkspace(db.system);
    const schedulerNow = new Date();
    const scheduledDb = await schedulerClock(db, () => schedulerNow);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(schedulerNow.getTime() + 2 * 3600000));
    try {
      const created = await scheduledDb.tenant(ws, (tx) =>
        createOrganisationSet(tx, { name: 'Database timestamp', filter }),
      );
      expect(created.evaluatedAt).toBe(schedulerNow.toISOString());
      const jobs = organisationSetJobs(scheduledDb);
      await jobs.refresh.run({ workspaceId: ws, setId: created.id }, {
        db: scheduledDb,
        now: () => new Date(),
        log: () => {},
        enqueue: async () => null,
      } as unknown as import('@ocmgr/jobs').JobContext);
      const refreshed = await scheduledDb.tenant(ws, (tx) =>
        getOrganisationSet(tx, { id: created.id, limit: 50 }),
      );
      expect(refreshed.set.evaluatedAt).toBe(schedulerNow.toISOString());
    } finally {
      vi.useRealTimers();
    }
  });
  it('sweeps a 12:30 evaluation at 13:11 after a 12:31 clock threshold, but skips static sets', async () => {
    const ws = await seedWorkspace(db.system);
    const day = new Date();
    const at = (hour: number, minute: number, dayOffset = 0) => {
      const time = new Date(day);
      time.setUTCDate(time.getUTCDate() + dayOffset);
      time.setUTCHours(hour, minute, 0, 0);
      return time;
    };
    const rows = await db.db.tenant(ws, async (tx) => {
      // With a one-day window this company crosses the threshold at 12:31,
      // one minute after the saved sets were evaluated.
      await tx.insert(schema.organisations).values({
        key: 'domain:hourly.dev',
        kind: 'email_domain',
        name: 'Hourly',
        memberCount: 2,
        lastSeen: at(12, 31, -1),
      });
      return tx
        .insert(schema.organisationSets)
        .values(
          [
            {
              name: 'Recent',
              filter: { field: 'organisation.last_seen', op: 'within_last', value: { days: 1 } },
            },
            {
              name: 'Quiet',
              filter: {
                not: { field: 'organisation.last_seen', op: 'not_within_last', value: { days: 1 } },
              },
            },
            {
              name: 'Rolling',
              filter: { field: 'organisation.activity_90d', op: 'gte', value: 1 },
            },
            { name: 'Static', filter },
          ].map((row) => ({ ...row, evaluatedAt: at(12, 30) })),
        )
        .returning();
    });
    let schedulerNow = at(13, 11);
    const scheduledDb = await schedulerClock(db, () => schedulerNow);
    const jobs = organisationSetJobs(scheduledDb);
    const queued: unknown[] = [];
    const ctx: import('@ocmgr/jobs').JobContext = {
      db: db.db,
      jobId: 'hourly-sweep',
      jobName: jobs.sweep.name,
      now: () => at(13, 11),
      log: () => {},
      enqueue: async (_job, payload) => {
        queued.push(payload);
        return null;
      },
    };
    await jobs.sweep.run({}, ctx);
    for (const row of rows) {
      const payload = { workspaceId: ws, setId: row.id };
      if (row.name === 'Static') expect(queued).not.toContainEqual(payload);
      else expect(queued).toContainEqual(payload);
    }
    // Completing after this tick suppresses a duplicate sweep, not the next hour.
    await db.db.tenant(ws, (tx) =>
      tx.update(schema.organisationSets).set({ evaluatedAt: at(13, 12) }),
    );
    queued.length = 0;
    schedulerNow = at(14, 10);
    await jobs.sweep.run({}, ctx);
    for (const row of rows) expect(queued).not.toContainEqual({ workspaceId: ws, setId: row.id });
    schedulerNow = at(14, 11);
    await jobs.sweep.run({}, ctx);
    for (const row of rows.filter((row) => row.name !== 'Static'))
      expect(queued).toContainEqual({ workspaceId: ws, setId: row.id });
  });
  it('schedules all windows in one run and skips evaluated data-only filters', async () => {
    const ws = await seedWorkspace(db.system);
    const rows = await db.db.tenant(ws, (tx) =>
      tx
        .insert(schema.organisationSets)
        .values([
          ...Array.from({ length: 201 }, (_, i) => ({
            name: `Due ${i}`,
            filter,
            evaluatedAt: null,
          })),
          { name: 'Static', filter, evaluatedAt: new Date('2000-01-01') },
          {
            name: 'Upcoming',
            filter: {
              any: [
                filter,
                { field: 'organisation.first_seen', op: 'within_next', value: { days: 3 } },
              ],
            },
            evaluatedAt: new Date('2000-01-01'),
          },
          {
            name: 'Clock',
            filter: { field: 'organisation.activity_90d', op: 'gte', value: 1 },
            evaluatedAt: new Date('2000-01-01'),
          },
        ])
        .returning(),
    );
    const queued: unknown[] = [];
    const jobs = organisationSetJobs(db.db);
    const ctx = {
      db: db.db,
      now: () => new Date(),
      log: () => {},
      enqueue: async (_job: unknown, payload: unknown) => {
        queued.push(payload);
        return null;
      },
    } as unknown as import('@ocmgr/jobs').JobContext;
    await jobs.sweep.run({}, ctx);
    for (const row of rows) {
      const payload = { workspaceId: ws, setId: row.id };
      if (row.name === 'Static') expect(queued).not.toContainEqual(payload);
      else expect(queued).toContainEqual(payload);
    }
  });
  it('rejects member vocabulary and refreshes a clock-dependent filter without duplicates', async () => {
    const ws = await seedWorkspace(db.system);
    await db.db.tenant(ws, async (tx) => {
      await expect(
        previewOrganisationSet(tx, {
          filter: { field: 'contact.tags', op: 'any_of', value: ['champion'] },
        }),
      ).rejects.toThrow();
      const [org] = await tx
        .insert(schema.organisations)
        .values({
          key: 'domain:clock.dev',
          kind: 'email_domain',
          name: 'Clock',
          domain: 'clock.dev',
          memberCount: 1,
          lastSeen: minuteAgo(),
        })
        .returning();
      if (!org) throw new Error('missing company');
      const set = await createOrganisationSet(tx, {
        name: 'Recent',
        filter: { field: 'organisation.last_seen', op: 'within_last', value: { days: 1 } },
      });
      expect(set.organisationCount).toBe(1);
      await tx
        .update(schema.organisations)
        .set({ lastSeen: new Date('2000-01-01') })
        .where(eq(schema.organisations.id, org.id));
      expect(await refreshOrganisationSet(tx, set.id)).toMatchObject({ entered: 0, left: 1 });
      expect(await refreshOrganisationSet(tx, set.id)).toMatchObject({ entered: 0, left: 0 });
    });
  });

  it('shows when an organisation last joined and left an archived set, not the first time', async () => {
    const ws = await seedWorkspace(db.system);
    await db.db.tenant(ws, async (tx) => {
      const set = await createOrganisationSet(tx, { name: 'Twice', filter });
      const [organisation] = await tx
        .insert(schema.organisations)
        .values({ key: 'domain:twice.test', name: 'Twice', kind: 'email_domain' })
        .returning();
      if (!organisation) throw new Error('missing organisation');
      const connection = await seedConnection(tx);
      const { memberId } = await seedIdentity(tx, connection);
      await tx
        .insert(schema.organisationMembers)
        .values({ organisationId: organisation.id, memberId });
      for (const month of ['03', '01'])
        await tx.insert(schema.organisationSetMemberships).values({
          setId: set.id,
          organisationId: organisation.id,
          enteredAt: new Date(`2024-${month}-01T00:00:00Z`),
          leftAt: new Date(`2024-${month}-20T00:00:00Z`),
        });
      await deleteOrganisationSet(tx, set.id);
      expect((await getOrganisationSet(tx, { id: set.id, limit: 50 })).organisations).toMatchObject(
        [{ enteredAt: '2024-03-01T00:00:00.000Z', leftAt: '2024-03-20T00:00:00.000Z' }],
      );
    });
  });
});
