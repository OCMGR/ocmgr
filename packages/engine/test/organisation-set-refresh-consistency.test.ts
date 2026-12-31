import { schema } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createTag, deleteTag } from '../src/labels.js';
import { organisationSetJobs } from '../src/organisation-set-jobs.js';
import {
  createOrganisationSet,
  evaluateOrganisationSetsFor,
  getOrganisationSet,
  markOrganisationSetsStale,
  previewOrganisationSet,
  refreshOrganisationSetPage,
} from '../src/organisation-sets.js';

describe.skipIf(databaseUrl() === null)('organisation set refresh invalidation', () => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await freshDatabase();
  });
  afterAll(async () => {
    await db?.close();
  });

  it('restarts a legacy cursor even while the stored generation is still null', async () => {
    const ws = await seedWorkspace(db.system);
    const set = await db.db.tenant(ws, async (tx) => {
      await tx.insert(schema.organisations).values(
        Array.from({ length: 501 }, (_, index) => ({
          key: `domain:legacy-${index}.dev`,
          kind: 'email_domain' as const,
          name: `Legacy ${index}`,
          memberCount: 1,
        })),
      );
      return createOrganisationSet(tx, {
        name: 'Legacy continuation',
        filter: { field: 'organisation.members', op: 'gte', value: 1 },
      });
    });
    const first = await db.db.tenant(ws, (tx) => refreshOrganisationSetPage(tx, set.id));
    expect(first.next).toBeDefined();
    expect(first.generation).toBeNull();
    const legacy = await db.db.tenant(ws, (tx) =>
      refreshOrganisationSetPage(tx, set.id, first.next, first.definitionVersion),
    );
    expect(legacy.next).toBe(first.next);
    expect(legacy.generation).toBeNull();
    const complete = await db.db.tenant(ws, (tx) =>
      refreshOrganisationSetPage(
        tx,
        set.id,
        legacy.next,
        legacy.definitionVersion,
        legacy.generation,
      ),
    );
    expect(complete.next).toBeUndefined();
    expect(
      (await db.db.tenant(ws, (tx) => getOrganisationSet(tx, { id: set.id, limit: 1 }))).set
        .organisationCount,
    ).toBe(501);
  });

  it.each([
    ['bulk organisations', false],
    ['workspace settings', false],
    ['tag deletion', false],
    ['bulk organisations', true],
  ] as const)(
    'revisits committed pages after %s invalidate a running walk (legacy job: %s)',
    async (invalidation, legacy) => {
      const ws = await seedWorkspace(db.system);
      const filter =
        invalidation === 'tag deletion'
          ? { not: { field: 'organisation.tags', op: 'any_of', value: ['Customer'] } }
          : { field: 'organisation.members', op: 'gte', value: 1 };
      const { ids, set } = await db.db.tenant(ws, async (tx) => {
        if (invalidation === 'tag deletion') await createTag(tx, { name: 'Customer' });
        const rows = await tx
          .insert(schema.organisations)
          .values(
            Array.from({ length: 501 }, (_, index) => ({
              key: `domain:company-${index}.dev`,
              kind: 'email_domain' as const,
              name: `Company ${index}`,
              memberCount: 1,
            })),
          )
          .returning({ id: schema.organisations.id });
        return {
          ids: rows.map((row) => row.id),
          set: await createOrganisationSet(tx, { name: 'Community companies', filter }),
        };
      });
      const jobs = organisationSetJobs(db.db);
      type Payload = Parameters<typeof jobs.refresh.run>[0];
      const queued: Payload[] = [];
      const ctx: JobContext = {
        db: db.db,
        jobId: 'refresh-invalidation',
        jobName: jobs.refresh.name,
        now: () => new Date(),
        log: () => {},
        enqueue: async (_job, payload) => {
          queued.push(jobs.refresh.schema.parse(payload));
          return null;
        },
      };
      await jobs.refresh.run({ workspaceId: ws, setId: set.id }, ctx);
      expect(queued).toHaveLength(1);
      expect(queued[0]?.generation).toBeNull();
      if (legacy && queued[0]) delete queued[0].generation;
      expect(
        (await db.db.tenant(ws, (tx) => getOrganisationSet(tx, { id: set.id, limit: 1 }))).set
          .organisationCount,
      ).toBe(500);

      await db.db.tenant(ws, async (tx) => {
        // The change and its invalidation commit together between worker pages.
        if (invalidation === 'tag deletion') {
          await deleteTag(tx, { tag: 'Customer' });
          // Nobody carried this tag. Its disappearance still invalidates every page.
          const page = await getOrganisationSet(tx, { id: set.id, limit: 1 });
          expect(page.set.organisationCount).toBe(500);
          expect(page.set.evaluatedAt).toBeNull();
          return;
        }
        await tx.update(schema.organisations).set({ memberCount: 0 });
        if (invalidation === 'bulk organisations') await evaluateOrganisationSetsFor(tx, ids);
        else await markOrganisationSetsStale(tx);
        expect((await previewOrganisationSet(tx, { filter })).count).toBe(0);
      });
      const stale = { ...queued[0] } as Payload;
      for (let attempts = 0; queued.length && attempts < 5; attempts++) {
        const payload = queued.shift();
        if (!payload) throw new Error('missing continuation');
        await jobs.refresh.run(payload, ctx);
      }
      expect(queued).toEqual([]);
      // A delayed duplicate cannot resurrect membership or duplicate departures.
      await jobs.refresh.run(stale, ctx);
      for (let attempts = 0; queued.length && attempts < 5; attempts++) {
        const payload = queued.shift();
        if (!payload) throw new Error('missing duplicate continuation');
        await jobs.refresh.run(payload, ctx);
      }
      expect(queued).toEqual([]);
      await db.db.tenant(ws, async (tx) => {
        const result = await getOrganisationSet(tx, { id: set.id, limit: 1 });
        expect(result.set.evaluatedAt).not.toBeNull();
        expect(result.set.definitionVersion).toBe(set.definitionVersion);
        expect(result.set.organisationCount).toBe(0);
        const [departures] = (
          await tx.execute<{ n: number }>(sql`
          select count(*)::int as n from outbound_events
          where topic = 'organisation_set.left' and payload->>'organisation_set_id' = ${set.id}
        `)
        ).rows;
        expect(departures?.n).toBe(500);
        expect(
          (
            await tx
              .select()
              .from(schema.organisationSets)
              .where(eq(schema.organisationSets.id, set.id))
          )[0]?.evaluatedAt,
        ).not.toBeNull();
      });
    },
  );
});
