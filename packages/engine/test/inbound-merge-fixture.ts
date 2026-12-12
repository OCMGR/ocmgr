import { randomUUID } from 'node:crypto';
import { createDb, schema, type TenantDb } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { eq } from 'drizzle-orm';
import { seedConnection, seedWorkspace, type TestDatabase } from '../../db/test/harness.js';
import { pushSourceData } from '../src/inbound.js';
import { type InboundRuntime, inboundJobs } from '../src/inbound-jobs.js';
import { measurePool } from './measure-pool.js';

export const eventAt = '2026-11-01T12:00:00.000Z';
export async function mergeFixture(t: TestDatabase, n = 8, people = 20) {
  const ws = await seedWorkspace(t.system);
  const connectionId = await t.db.tenant(ws, async (tx) => {
    const connectionId = await seedConnection(tx, 'generic');
    await tx
      .update(schema.connections)
      .set({ status: 'active' })
      .where(eq(schema.connections.id, connectionId));
    for (let offset = 0; offset < people; offset += 500) {
      const rows = Array.from({ length: Math.min(500, people - offset) }, (_, j) => ({
        member: randomUUID(),
        externalId: `id:person-${offset + j}`,
      }));
      await tx.insert(schema.members).values(rows.map((row) => ({ id: row.member })));
      await tx.insert(schema.identities).values(
        rows.map((row) => ({
          memberId: row.member,
          connectionId,
          sourceKind: 'generic' as const,
          externalId: row.externalId,
        })),
      );
    }
    return connectionId;
  });
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const userId = i % 2 === 0 ? `person-${(i / 2) % people}` : `new-${i}`;
    const receipt = await t.db.tenant(ws, (tx) =>
      pushSourceData(tx, {
        id: connectionId,
        live: i % 2 === 0,
        payload: {
          users: [{ id: userId, name: `Person ${i}`, email: `person${i}@example.test` }],
          activities: [0, 1].map((j) => ({
            id: `activity-${i}-${j}`,
            userId,
            type: 'joined',
            occurredAt: eventAt,
          })),
        },
      }),
    );
    ids.push(receipt.inbound_event_id);
  }
  return { ws, connectionId, ids };
}
export function mergeContext(db: TenantDb, overrides: Partial<JobContext> = {}): JobContext {
  return {
    db,
    jobId: randomUUID(),
    jobName: 'ingest.inbound',
    now: () => new Date(),
    log: () => {},
    enqueue: async () => randomUUID(),
    ...overrides,
  };
}
// createDb installs lifetime pool/client listeners, once per pool object. A new
// measurePool proxy on every fetch defeats that identity guard on the real pool.
// Reuse one wrapper per fixture pool; slice its log to measure each fetch alone.
const measuredDatabases = new WeakMap<
  TestDatabase['pool'],
  { db: TenantDb; statements: ReturnType<typeof measurePool>['statements'] }
>();
export async function runMergeJobs(
  t: TestDatabase,
  f: Awaited<ReturnType<typeof mergeFixture>>,
  merge: 'on' | 'off',
  runtime: Partial<InboundRuntime> = {},
  context: Partial<JobContext> = {},
) {
  let measured = measuredDatabases.get(t.pool);
  if (!measured) {
    const { pool, statements } = measurePool(t.pool);
    measured = { db: createDb(pool), statements };
    measuredDatabases.set(t.pool, measured);
  }
  const { db } = measured;
  const statementStart = measured.statements.length;
  const job = inboundJobs({ dispatch: async () => {}, ...runtime, merge }).process;
  const payloads = f.ids.map((id) => ({ workspaceId: f.ws, id }));
  const ctx = mergeContext(db, context);
  const start = performance.now();
  const run = job.prepareBatch?.(payloads, Date.now() + 300_000) ?? job.run;
  const outcomes =
    merge === 'on'
      ? await Promise.allSettled(payloads.map((p) => run(p, { ...ctx, jobId: p.id })))
      : await (async () => {
          const results: PromiseSettledResult<void>[] = [];
          for (const p of payloads) results.push(...(await Promise.allSettled([run(p, ctx)])));
          return results;
        })();
  return {
    outcomes,
    statements: measured.statements.slice(statementStart),
    ms: performance.now() - start,
  };
}
export async function mergeSnapshot(t: TestDatabase, ws: string) {
  return t.db.tenant(ws, async (tx) => {
    const identities = await tx.select().from(schema.identities);
    const external = new Map(identities.map((i) => [i.id, i.externalId]));
    const activities = await tx.select().from(schema.activityEvents);
    const observations = await tx.select().from(schema.observations);
    const events = await tx.select().from(schema.outboundEvents);
    const runs = await tx.select().from(schema.ingestRuns);
    const receipts = await tx.select().from(schema.inboundEvents);
    const sorted = <T>(rows: T[]) =>
      rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    return {
      identityCount: identities.length,
      activityCount: activities.length,
      outboundCount: events.length,
      identities: identities.map((i) => i.externalId).sort(),
      activities: sorted(
        activities.map((a) => ({
          externalId: a.externalId,
          identity: external.get(a.identityId),
          type: a.type,
          payload: a.payload,
          runKind: runs.find((r) => r.id === a.ingestRunId)?.kind,
        })),
      ),
      observations: sorted(
        observations.map((o) => ({
          identity: external.get(o.identityId),
          field: o.field,
          value: o.value,
          verified: o.verified,
        })),
      ),
      topics: events.map((e) => e.topic).sort(),
      runs: sorted(runs.map((r) => ({ kind: r.kind, status: r.status, counts: r.counts }))),
      receipts,
    };
  });
}
