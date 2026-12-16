// Manual held-window recording cost on a large hold: scripts/held-replay/README.md. Not in CI.
import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { databaseUrl, freshDatabase } from '../../db/test/harness.js';
import type { DestinationView } from '../src/destinations.js';
import { HELD_PAGE, processHeldPage, setDestinationHeld } from '../src/held.js';
import { recordEvents } from '../src/log.js';
import type { EventsClient } from '../src/outpost.js';
import { analyzeHeld, bulkHeldEvents } from './held-bench-helpers.js';
import { seedDeliveryWorkspace } from './workspace.js';

it.skipIf(databaseUrl() === null)(
  'records a large held window at a page cost that does not grow with the hold',
  async () => {
    const oneCommit = Number(process.env.HELD_RECORD_ONE_COMMIT ?? 0);
    const n = oneCommit || Number(process.env.HELD_RECORD_EVENTS ?? 100_000);
    // Events recorded before the window opens, which no page should read.
    const earlier = Number(process.env.HELD_RECORD_EARLIER ?? 0);
    const t = await freshDatabase();
    try {
      const ws = await seedDeliveryWorkspace(t);
      const run = <T>(fn: Parameters<typeof t.db.tenant<T>>[1]) => t.db.tenant(ws, fn);
      const seed = async (count: number) => {
        for (let i = 0; i < count; i += 1000)
          await run((tx) =>
            recordEvents(
              tx,
              Array.from({ length: Math.min(1000, count - i) }, () => ({
                topic: 'member.merged',
                data: {
                  member_id: randomUUID(),
                  merged_member_ids: [randomUUID()],
                  method: 'review',
                },
              })),
            ),
          );
      };
      await seed(earlier);
      if (earlier) {
        await t.superuser.query(
          `update event_commits set created_at = now() - interval '2 hours' where workspace_id = $1`,
          [ws],
        );
        await t.superuser.query(
          `update outbound_events set created_at = now() - interval '2 hours' where workspace_id = $1`,
          [ws],
        );
      }
      const now = new Date();
      let d: DestinationView = {
        id: 'one',
        type: 'webhook',
        topics: ['member.merged'],
        disabledAt: null,
        createdAt: new Date(now.getTime() - 3_600_000).toISOString(),
        target: 'https://example.test',
        config: {},
        recentFailures: 0,
        lastAttemptStatus: null,
      };
      const client = {
        destination: async () => d,
        setDestinationFence: async () => undefined,
        setDestinationEnabled: async (_ws: string, _id: string, enabled: boolean) => {
          d = { ...d, disabledAt: enabled ? null : new Date().toISOString() };
          return d;
        },
        attempts: async () => ({ attempts: [] }),
      } as unknown as EventsClient;
      await setDestinationHeld(run, client, ws, 'one', false, { type: 'system' });
      if (oneCommit) await bulkHeldEvents(t, ws, n, n);
      else await seed(n);
      await analyzeHeld(t);
      const [hold] = await run((tx) => tx.select().from(schema.destinationHolds));
      if (!hold) throw new Error('No hold');
      const count = async () =>
        (
          await run((tx) =>
            tx
              .select({ n: sql<number>`count(*)::int` })
              .from(schema.destinationHeldDeliveries)
              .where(eq(schema.destinationHeldDeliveries.holdId, hold.id)),
          )
        )[0]?.n ?? 0;
      const pages: number[] = [];
      const started = performance.now();
      const pageLimit = Math.ceil(n / HELD_PAGE);
      while (pages.length < pageLimit) {
        const at = performance.now();
        await processHeldPage(run, client, ws, hold.id, () => new Date());
        pages.push(performance.now() - at);
        if (pages.length % 200 === 0 && (await count()) >= n) break;
      }
      const elapsed = (performance.now() - started) / 1000;
      expect(await count()).toBe(n);
      const avg = (xs: number[]) => Number((xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(1));
      console.log(
        'HELDRECORD',
        JSON.stringify({
          events: n,
          earlier,
          one_commit: oneCommit,
          pages: pages.length,
          elapsed_seconds: Number(elapsed.toFixed(1)),
          first_100_ms_per_page: avg(pages.slice(0, 100)),
          last_100_ms_per_page: avg(pages.slice(-100)),
        }),
      );
    } finally {
      await t.close();
    }
  },
  3_600_000,
);
