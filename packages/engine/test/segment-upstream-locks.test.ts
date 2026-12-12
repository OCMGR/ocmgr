import { randomUUID } from 'node:crypto';
import { schema, type TenantTx } from '@ocmgr/db';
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
import { ingest } from '../src/ingest.js';
import { deleteTag, setCustomField, tagMember, untagMember } from '../src/labels.js';
import { rebuildOrganisations } from '../src/organisations.js';
import { configurePresence, recordPresence } from '../src/presence.js';
import { recomputeProfiles } from '../src/profiles.js';
import { resolveReviewItem } from '../src/review-decide.js';
import * as membership from '../src/segment-membership.js';
import { observeGithubMembership } from './github-membership-fixture.js';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
function outcome(result: PromiseSettledResult<unknown>) {
  if (result.status === 'fulfilled') return 'ok';
  return result.reason?.cause?.code ?? result.reason?.code ?? result.reason?.message;
}

describe.skipIf(databaseUrl() === null)('upstream writes versus merge segment hooks', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it.each([
    'untag',
    'delete-tag',
    'tag',
    'custom-field',
    'profile',
    'organisation',
    'ingest',
    'presence',
  ] as const)('%s takes the common lock before writing rows merge also touches', async (kind) => {
    const ws = await seedWorkspace(t.system);
    const p = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const a = await seedIdentity(tx, connection, { memberCreatedAt: new Date('2020-01-01') });
      const b = await seedIdentity(tx, connection, {
        externalId: 'b',
        memberCreatedAt: new Date('2021-01-01'),
      });
      const runId = await seedIngestRun(tx, connection);
      if (kind === 'organisation')
        await tx
          .update(schema.connections)
          .set({ config: { org: 'acme' } })
          .where(eq(schema.connections.id, connection));
      if (kind === 'organisation') await observeGithubMembership(tx, connection);
      if (kind === 'presence')
        await configurePresence(tx, { connectionId: connection, enabled: true });
      await tx.insert(schema.segments).values({
        name: 'Profile filter',
        definition: { filter: { field: 'contact.name', op: 'is_empty' } },
      });
      await tagMember(tx, { memberId: b.memberId, tag: 'Champion' });
      await setCustomField(tx, { memberId: b.memberId, field: 'level', value: 'old' });
      await recomputeProfiles(tx, [a.memberId]);
      const [review] = await tx
        .insert(schema.reviewItems)
        .values({
          aIdentityId: a.id < b.id ? a.id : b.id,
          bIdentityId: a.id < b.id ? b.id : a.id,
          score: 0.8,
          logit: 1,
          breakdown: {},
          evidence: [],
          activityValue: 1,
          status: 'open',
        })
        .returning();
      if (!review) throw new Error('no review');
      return { a, b, reviewId: review.id, runId };
    });
    let upstreamTx: TenantTx | undefined;
    const wrote = gate(),
      resume = gate();
    const evaluate = membership.evaluateSegmentsFor;
    const spy = vi
      .spyOn(membership, 'evaluateSegmentsFor')
      .mockImplementation(async (tx, ids, options) => {
        if (tx === upstreamTx) {
          wrote.release();
          await resume.promise;
        }
        return evaluate(tx, ids, options);
      });
    const upstream = t.db.tenant(ws, async (tx) => {
      upstreamTx = tx;
      if (kind === 'untag') return untagMember(tx, { memberId: p.b.memberId, tag: 'Champion' });
      if (kind === 'delete-tag') return deleteTag(tx, { tag: 'Champion' });
      if (kind === 'tag') return tagMember(tx, { memberId: p.b.memberId, tag: 'New tag' });
      if (kind === 'custom-field')
        return setCustomField(tx, { memberId: p.b.memberId, field: 'level', value: 'new' });
      if (kind === 'organisation') return rebuildOrganisations(tx, [p.a.memberId]);
      if (kind === 'ingest')
        return ingest(tx, {
          connectionId: p.b.connectionId,
          ingestRunId: p.runId,
          activities: [],
          fragments: [
            {
              connectionId: p.b.connectionId,
              ingestRunId: p.runId,
              externalId: 'b',
              source: 'github',
              field: 'name',
              value: 'Updated',
              verified: false,
              observedAt: new Date().toISOString(),
            },
          ],
        });
      if (kind === 'presence')
        return recordPresence(tx, p.b.connectionId, [
          {
            externalId: 'b',
            day: '2026-01-01',
            basis: 'event',
            firstAt: '2026-01-01T12:00:00Z',
            lastAt: '2026-01-01T12:00:00Z',
          },
        ]);
      return recomputeProfiles(tx, [p.a.memberId]);
    });
    const label = `upstream-lock-${randomUUID()}`;
    let merging: Promise<unknown> | undefined;
    let mergeFinished = false;
    try {
      await Promise.race([
        wrote.promise,
        upstream.then(() => {
          throw new Error('no evaluation hook reached');
        }),
      ]);
      merging = t.db
        .tenant(ws, async (tx) => {
          await tx.execute(sql`select set_config('application_name', ${label}, true)`);
          return resolveReviewItem(tx, { reviewItemId: p.reviewId, decision: 'merge' });
        })
        .finally(() => {
          mergeFinished = true;
        });
      // A brand-new tag may be invisible rather than lock-conflicting;
      // either completion or a proven DB lock wait is enough to release.
      await vi.waitFor(
        async () => {
          const rows = await t.superuser.query<{ blocked: boolean }>(
            'select cardinality(pg_blocking_pids(pid))>0 blocked from pg_stat_activity where application_name=$1',
            [label],
          );
          expect(mergeFinished || rows.rows.some((r) => r.blocked)).toBe(true);
        },
        { timeout: 10000, interval: 20 },
      );
      resume.release();
      expect((await Promise.allSettled([upstream, merging])).map(outcome)).toEqual(['ok', 'ok']);
      if (kind === 'tag')
        await t.db.tenant(ws, async (tx) => {
          const rows = await tx
            .select({ memberId: schema.memberTags.memberId })
            .from(schema.memberTags)
            .innerJoin(schema.tags, eq(schema.tags.id, schema.memberTags.tagId))
            .where(eq(schema.tags.name, 'New tag'));
          expect(rows).toEqual([{ memberId: p.a.memberId }]);
        });
    } finally {
      resume.release();
      await Promise.allSettled([upstream, ...(merging ? [merging] : [])]);
      spy.mockRestore();
    }
  });
});
