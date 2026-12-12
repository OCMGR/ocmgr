import { randomBytes, randomUUID } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema, type TenantDb } from '@ocmgr/db';
import { createPieceConnector, type PieceRuntime, pieceMapping } from '@ocmgr/pieces-host';
import { lockWorkspace as lockVault } from '@ocmgr/vault';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { runBackfill } from '../src/backfill.js';
import { createConnection } from '../src/connections.js';
import { ingest } from '../src/ingest.js';
import { pollPiece } from '../src/piece-jobs.js';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

describe.skipIf(databaseUrl() === null)('CRM ingestion versus erasure lock order', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `crm-lock:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  it.each(['ingest', 'backfill', 'poll'] as const)(
    '%s leaves the graph lock available while waiting for erasure',
    async (mode) => {
      const ws = await seedWorkspace(t.system);
      const pageReady = gate(),
        returnPage = gate(),
        vaultHeld = gate(),
        probeGraph = gate(),
        releaseVault = gate();
      const runtime: PieceRuntime = {
        invoke: async (_mapping, input) => {
          pageReady.release();
          await returnPage.promise;
          return {
            ok: true,
            result: {
              status: 200,
              body: { results: [{ id: '1', properties: { email: 'ada@acme.com' } }] },
            },
            store: input.store,
          };
        },
      };
      const connector = createPieceConnector(
        pieceMapping('hubspot'),
        runtime,
      ) as unknown as Connector;
      const connection = await t.db.tenant(ws, (tx) =>
        createConnection(
          tx,
          { kind: 'piece:hubspot', config: {}, credentials: { access_token: 'test-token' } },
          connector,
        ),
      );
      const runId = await t.db.tenant(ws, (tx) => seedIngestRun(tx, connection.id));
      const label = `crm-lock-${randomUUID()}`;
      const observed: TenantDb = {
        ...t.db,
        tenant: (workspaceId, run) =>
          t.db.tenant(workspaceId, async (tx) => {
            await tx.execute(sql`select set_config('application_name', ${label}, true)`);
            return run(tx);
          }),
      };
      const writing =
        mode === 'ingest'
          ? (async () => {
              pageReady.release();
              await returnPage.promise;
              return observed.tenant(ws, (tx) =>
                ingest(tx, {
                  connectionId: connection.id,
                  ingestRunId: runId,
                  fragments: [],
                  activities: [],
                  crmAssertions: [],
                }),
              );
            })()
          : mode === 'backfill'
            ? runBackfill(observed, ws, connection.id, connector, {}, { pages: 1 })
            : pollPiece(observed, ws, connection.id, {
                ...runtime,
                connectorFor: () => connector,
                dispatch: async () => {},
              });
      let erasing: Promise<boolean> | undefined;
      try {
        await Promise.race([
          pageReady.promise,
          writing.then(() => {
            throw new Error('CRM page did not reach ingestion');
          }),
        ]);
        // Use the same first lock as redactMember, but probe the second lock
        // without blocking so a lock-order failure needs no deadlock timeout.
        erasing = t.db.redactor(ws, async (tx) => {
          await lockVault(tx);
          vaultHeld.release();
          await probeGraph.promise;
          const result = await tx.execute<{ acquired: boolean }>(sql`
            select pg_try_advisory_xact_lock(20260906, hashtext(${ws})) as acquired
          `);
          await releaseVault.promise;
          return result.rows[0]?.acquired === true;
        });
        await vaultHeld.promise;
        returnPage.release();
        await vi.waitFor(
          async () => {
            const waiting = await t.superuser.query<{ blocked: boolean }>(
              'select cardinality(pg_blocking_pids(pid)) > 0 as blocked from pg_stat_activity where application_name=$1',
              [label],
            );
            expect(waiting.rows.some((row) => row.blocked)).toBe(true);
          },
          { timeout: 10000, interval: 20 },
        );
        probeGraph.release();
        releaseVault.release();
        expect(await erasing).toBe(true);
        await writing;
        if (mode !== 'ingest')
          expect(
            await t.db.tenant(ws, (tx) => tx.select().from(schema.crmAssertions)),
          ).toHaveLength(1);
      } finally {
        returnPage.release();
        probeGraph.release();
        releaseVault.release();
        await Promise.allSettled([writing, ...(erasing ? [erasing] : [])]);
      }
    },
  );
});
