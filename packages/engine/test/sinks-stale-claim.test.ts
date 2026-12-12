import { randomBytes, randomUUID } from 'node:crypto';
import { OAuthClientError } from '@ocmgr/connector-oauth';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import * as sinkHost from '@ocmgr/pieces-host';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createConnection } from '../src/connections.js';
import { ConnectionConfigChangedError, SinkNotVerifiedError } from '../src/errors.js';
import { createSink, deliverSink, type SinkRuntime } from '../src/sinks.js';

describe.skipIf(databaseUrl() === null)('superseded sink delivery claims', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `lease:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  it.each([
    'success',
    'skip',
    'retry',
    'exception',
    'oauth refund',
    'config refund',
    'verification refund',
    'paced refund',
    'classified retry',
    'classified skip',
    'classified paced refund',
  ] as const)('ignores stale %s after a newer claim settles or refunds', async (outcome) => {
    for (const replacement of ['sent', 'refunded'] as const) {
      const ws = await seedWorkspace(t.system);
      const connector = createPieceConnector(pieceMapping('snowflake'), {}) as unknown as Connector;
      const connection = await t.db.tenant(ws, (tx) =>
        createConnection(
          tx,
          {
            kind: 'piece:snowflake',
            config: { database: 'COMMUNITY', account: 'myorg-account1', warehouse: 'WH' },
          },
          connector,
        ),
      );
      const sink = await t.db.tenant(ws, (tx) =>
        createSink(tx, {
          name: 'Stale result',
          mapping: 'snowflake',
          connectionId: connection.id,
        }),
      );
      const delivery = await t.db.tenant(ws, async (tx) => {
        await tx
          .update(schema.sinks)
          .set({ enabled: true, verifiedAt: new Date() })
          .where(eq(schema.sinks.id, sink.id));
        const [member] = await tx.insert(schema.members).values({}).returning();
        if (!member) throw new Error('Missing test member');
        const [row] = await tx
          .insert(schema.sinkDeliveries)
          .values({
            sinkId: sink.id,
            eventId: randomUUID(),
            memberId: member.id,
            action: 'upsert',
          })
          .returning();
        if (!row) throw new Error('Missing test delivery');
        return row;
      });
      let enter!: () => void, release!: () => void;
      const entered = new Promise<void>((r) => {
        enter = r;
      });
      const held = new Promise<void>((r) => {
        release = r;
      });
      let clock = new Date();
      let calls = 0;
      const log = vi.fn();
      const runtime: SinkRuntime = {
        connectorFor: () => connector,
        log,
        now: () => clock,
        invoke: async () => {
          calls++;
          if (calls === 1) {
            enter();
            await held;
            if (outcome === 'exception')
              throw Object.assign(new Error('fixture private failure'), { code: '22000' });
            if (outcome === 'oauth refund') throw new OAuthClientError('config');
            if (outcome === 'config refund') throw new ConnectionConfigChangedError();
            if (outcome === 'verification refund')
              throw new SinkNotVerifiedError('fixture verification changed');
            return {
              ok: true,
              result: {
                status: outcome === 'success' ? 200 : outcome === 'skip' ? 400 : 503,
                body: {},
              },
              store: {},
            };
          }
          if (replacement === 'refunded') throw new OAuthClientError('config');
          return { ok: true, result: { status: 200, body: {} }, store: {} };
        },
      };
      const read = async () =>
        (
          await t.db.tenant(ws, (tx) =>
            tx
              .select()
              .from(schema.sinkDeliveries)
              .where(eq(schema.sinkDeliveries.id, delivery.id)),
          )
        )[0];
      let settled: Awaited<ReturnType<typeof read>>;
      let logCount = 0;
      // Inject structured host outcomes at its boundary; the other variants
      // cross the real host, including the thrown SQLSTATE exception.
      const hostOutcome =
        outcome === 'paced refund' || outcome.startsWith('classified ')
          ? vi.spyOn(sinkHost, 'invokeSinkAction').mockImplementationOnce(async () => {
              calls++;
              enter();
              await held;
              if (outcome === 'classified skip')
                return {
                  status: 'skipped',
                  code: 400,
                  failureClass: 'sqlstate:22000',
                  reason: 'refused',
                };
              return {
                status: 'retry',
                ...(outcome !== 'classified retry' ? { paced: true as const } : {}),
                reason: 'local quota',
                seconds: 60,
                ...(outcome.startsWith('classified ') ? { failureClass: 'sqlstate:22000' } : {}),
              };
            })
          : undefined;
      const first = deliverSink(t.db, ws, delivery.id, runtime);
      try {
        await Promise.race([
          entered,
          first.then(() => {
            throw new Error('first never invoked');
          }),
        ]);
        clock = new Date(clock.getTime() + 121000);
        expect(await deliverSink(t.db, ws, delivery.id, runtime)).toMatchObject({
          status: replacement === 'sent' ? 'sent' : 'noop',
        });
        settled = await read();
        // The refunded newer claim has restored the first claim's attempt
        // count. A counter-only guard would accept that stale completion.
        expect(settled?.attempts).toBe(replacement === 'sent' ? 2 : 1);
        logCount = log.mock.calls.length;
      } finally {
        release();
        await first;
        hostOutcome?.mockRestore();
      }
      expect(await first).toEqual({
        status: 'noop',
        reason: 'another attempt superseded this claim',
      });
      expect(await read()).toEqual(settled);
      expect(log).toHaveBeenCalledTimes(logCount);
    }
  });
});
