import { schema } from '@ocmgr/db';
import { HELD_UNTIL_ACTIVE, STOPPED_DELIVERY } from '@ocmgr/engine';
import { installRegistry, type MetricName, type ObservableGauge } from '@ocmgr/telemetry';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createTelemetrySampler,
  type SamplerOpsDb,
} from '../../../packages/cli/src/telemetry-sampler.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../../packages/db/test/harness.js';

describe.skipIf(!databaseUrl())('inbound gauges on a real Postgres', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('leaves deliveries held for a stopped source out of the backlog age until it resumes', async () => {
    const workspaceId = await seedWorkspace(t.system);
    const connectionId = await t.db.tenant(workspaceId, (tx) => seedConnection(tx, 'generic'));
    const receive = (providerEventId: string, minutesAgo: number, nextAttemptAt: Date | null) =>
      t.db.tenant(workspaceId, (tx) =>
        tx.insert(schema.inboundEvents).values({
          workspaceId,
          connectionId,
          providerEventId,
          verified: true,
          receivedAt: new Date(Date.now() - minutesAgo * 60_000),
          nextAttemptAt,
          error: nextAttemptAt === HELD_UNTIL_ACTIVE ? STOPPED_DELIVERY : null,
        }),
      );
    const gauges = new Map<MetricName, ObservableGauge>();
    const reset = installRegistry({
      record() {},
      observe(name, callback) {
        gauges.set(name, callback);
        return () => {};
      },
    });
    // Only the inbound sample matters here, and it reads through the sweeper role.
    const ops: SamplerOpsDb = {
      query: async () => ({ rows: [] }),
      transaction: (run) => run(ops),
    };
    const sampler = createTelemetrySampler(t.db, ops, [], vi.fn(), () => 0, {
      OCMGR_METRICS_DB_GAUGES: 'off',
    });
    const sample = async () => {
      await sampler.tick();
      return {
        pending: gauges.get('datum.inbound.pending')?.()[0]?.value,
        minutes: Math.round(
          Number(gauges.get('datum.inbound.oldest_pending')?.()[0]?.value ?? Number.NaN) / 60,
        ),
      };
    };
    try {
      expect(await sample()).toEqual({ pending: 0, minutes: 0 });
      await receive('held', 120, HELD_UNTIL_ACTIVE);
      expect(await sample()).toEqual({ pending: 1, minutes: 0 });
      // A vendor's Retry-After is still a backlog, as is a delivery never tried.
      await receive('retrying', 40, new Date(Date.now() + 60_000));
      expect(await sample()).toEqual({ pending: 2, minutes: 40 });
      await receive('waiting', 60, null);
      expect(await sample()).toEqual({ pending: 3, minutes: 60 });
      // Resuming the source clears the hold, so its age counts again.
      await t.db.tenant(workspaceId, (tx) =>
        tx
          .update(schema.inboundEvents)
          .set({ nextAttemptAt: null })
          .where(eq(schema.inboundEvents.providerEventId, 'held')),
      );
      expect(await sample()).toEqual({ pending: 3, minutes: 120 });
    } finally {
      sampler.stop();
      reset();
    }
  });
});
