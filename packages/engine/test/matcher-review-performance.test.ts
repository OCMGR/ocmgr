/** Opt-in matcher statement counts for 100 independent review questions.
 * Run with DATABASE_PERFORMANCE_BENCHMARK=1 to record create, replay and
 * stale phases.
 */

import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_SCORING, type IdentityFragment } from '@ocmgr/core';
import { createDb } from '@ocmgr/db';
import { afterAll, beforeAll, describe, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { ingest, matchIdentities, rebuildKeys, refreshKeyCounts } from '../src/index.js';
import { measurePool } from './measure-pool.js';

describe.skipIf(databaseUrl() === null || process.env.DATABASE_PERFORMANCE_BENCHMARK !== '1')(
  'round4 review writes',
  () => {
    let t: TestDatabase;
    beforeAll(async () => {
      t = await freshDatabase();
    });
    afterAll(async () => {
      await t?.close();
    });
    it('measures independent review questions', async () => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        for (const source of ['github', 'slack'] as const) {
          const connectionId = await seedConnection(tx, source),
            ingestRunId = await seedIngestRun(tx, connectionId);
          const fragments: IdentityFragment[] = [];
          for (let n = 0; n < 100; n++)
            for (const [field, value] of [
              ['name', `Carol${n} Danvers${n}`],
              ['location_city', 'Leeds'],
            ] as const)
              fragments.push({
                connectionId,
                ingestRunId,
                source,
                externalId: `${source}-${n}`,
                field,
                value,
                verified: false,
                observedAt: '2026-09-01T00:00:00Z',
              });
          await ingest(tx, {
            connectionId,
            ingestRunId,
            fragments,
            activities: [],
            historical: true,
          });
        }
        await rebuildKeys(tx, 'all');
        await refreshKeyCounts(tx);
      });
      const m = measurePool(t.pool),
        db = createDb(m.pool),
        results: unknown[] = [];
      for (let n = 0; n < 3; n++) {
        m.statements.length = 0;
        const start = performance.now();
        const report = await db.tenant(ws, (tx) =>
          matchIdentities(
            tx,
            'all',
            n === 2
              ? { scoring: { ...DEFAULT_SCORING, autoLinkThreshold: 1, reviewThreshold: 1 } }
              : {},
          ),
        );
        results.push({
          round: n,
          elapsed: performance.now() - start,
          report,
          total: m.statements.length,
          writes: m.statements
            .filter((q) => /^\s*(insert into|update) "review_items"/i.test(q.text))
            .map((q) => ({ text: q.text.slice(0, 120), rows: q.rows })),
        });
      }
      writeFileSync(
        join(tmpdir(), 'ocmgr-matcher-review-performance.json'),
        JSON.stringify(results),
      );
    });
  },
);
