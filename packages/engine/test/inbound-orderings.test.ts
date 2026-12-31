/**
 * The orders that the Inbound model (`models/`) calls faulty, run against the
 * real code and a real database.
 */
import { createSlackApiConnector, SlackApiConfig } from '@ocmgr/connector-slack';
import { WebhookResult } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { connectionActivated } from '../src/connection-activation.js';
import {
  getInbound,
  type InboundPrepare,
  processInbound,
  recordInbound,
  replayInbound,
} from '../src/inbound.js';
import { setCustomField } from '../src/labels.js';

describe.skipIf(databaseUrl() === null)('a stored webhook from its arrival to its end', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  describe('a source that does not answer for a while', () => {
    const CONFIG = { teamId: 'T1', pacing: 0, profileFields: false };
    async function fixture() {
      const ws = await seedWorkspace(t.system);
      const connection = await t.db.tenant(ws, (tx) => seedConnection(tx, 'slack'));
      await t.db.tenant(ws, (tx) =>
        tx
          .update(schema.connections)
          .set({ config: CONFIG })
          .where(eq(schema.connections.id, connection)),
      );
      const source: { answer: 'ok' | 'down' | 'unreachable' | 'refused' } = { answer: 'ok' };
      const connector = createSlackApiConnector({
        sleep: async () => {},
        fetch: async (input, init) => {
          if (source.answer === 'unreachable') throw new TypeError('fetch failed');
          if (source.answer === 'down') return new Response('', { status: 503 });
          if (source.answer === 'refused')
            return Response.json({ ok: false, error: 'invalid_auth' });
          const method = new URL(String(input)).pathname.split('/').pop() ?? '';
          const user = new URLSearchParams(String(init?.body)).get('user') ?? '';
          const data: Record<string, object> = {
            'auth.test': { team_id: 'T1' },
            'conversations.info': {
              channel: {
                id: 'C1',
                name: 'general',
                is_channel: true,
                is_private: false,
                is_member: true,
                is_archived: false,
              },
            },
            'users.info': { user: { id: user, is_bot: false } },
          };
          return Response.json({ ok: true, ...data[method] });
        },
      });
      const prepare: InboundPrepare = async ({ row, runId, pieceStore }) => ({
        page: WebhookResult.parse(
          await connector.handleWebhook?.(
            {
              connectionId: connection,
              ingestRunId: runId,
              config: SlackApiConfig.parse(CONFIG),
              credentials: { token: 'fake-slack' },
              now: () => row.observedAt.toISOString(),
              webhookVerified: true,
              deferRateLimits: true,
              ...(pieceStore ? { pieceStore } : {}),
            },
            {
              method: 'POST',
              url: 'https://ocmgr.invalid/webhooks/slack/connection',
              headers: {},
              rawBody: row.rawPayload?.toString('utf8') ?? JSON.stringify(row.payload),
            },
          ),
        ),
      });
      const receipt = await t.db.tenant(ws, (tx) =>
        recordInbound(tx, {
          connectionId: connection,
          providerEventId: 'Ev1',
          raw: Buffer.from(
            JSON.stringify({
              type: 'event_callback',
              team_id: 'T1',
              event_id: 'Ev1',
              event: {
                type: 'message',
                user: 'UONE',
                channel: 'C1',
                channel_type: 'channel',
                ts: '1790000001.000001',
              },
            }),
          ),
          verified: true,
        }),
      );
      const id = receipt.inbound_event_id;
      let now = new Date();
      const attempt = () => processInbound(t.db, ws, id, prepare, () => now);
      const detail = () => t.db.tenant(ws, (tx) => getInbound(tx, id));
      const due = async () => {
        const [row] = await t.db.tenant(ws, (tx) =>
          tx.select().from(schema.inboundEvents).where(eq(schema.inboundEvents.id, id)),
        );
        return row?.nextAttemptAt ?? null;
      };
      const wait = async () => {
        const at = await due();
        if (!at) throw new Error('nothing is due');
        now = new Date(at.getTime() + 1);
      };
      return { source, attempt, detail, due, wait };
    }

    it.each(['down', 'unreachable'] as const)(
      'I1: a delivery that arrives while the source is %s is processed later',
      async (answer) => {
        const f = await fixture();
        f.source.answer = answer;
        await f.attempt().catch(() => null);
        expect((await f.detail()).status).toBe('received');
        await f.wait();
        f.source.answer = 'ok';
        await f.attempt();
        expect((await f.detail()).status).toBe('processed');
      },
    );

    it('a delivery that the source refuses fails at once, for a person to look at', async () => {
      const f = await fixture();
      f.source.answer = 'refused';
      await expect(f.attempt()).rejects.toThrow();
      expect((await f.detail()).status).toBe('failed');
    });

    it('a source that never answers again shows as failed within a day', async () => {
      const f = await fixture();
      f.source.answer = 'down';
      let tries = 0;
      const start = Date.now();
      let last = start;
      while (tries < 50) {
        await f.attempt();
        tries += 1;
        const at = await f.due();
        if (!at) break;
        last = at.getTime();
        await f.wait();
      }
      const { status, error } = await f.detail();
      expect({ status, tries }).toEqual({ status: 'failed', tries: 11 });
      expect(error).toContain('did not answer');
      expect(last - start).toBeGreaterThan(5 * 3_600_000);
      expect(last - start).toBeLessThan(24 * 3_600_000);
    });
  });

  describe('an older delivery that is processed after a newer one', () => {
    /** Each delivery sets one custom field, as Bevy's webhooks do. */
    async function fixture() {
      const ws = await seedWorkspace(t.system);
      const connection = await t.db.tenant(ws, (tx) => seedConnection(tx, 'bevy'));
      const prepare: InboundPrepare = async ({ row, runId }) => {
        const { plan, name } = row.payload as { plan: string; name: string };
        return {
          page: {
            fragments: [
              {
                source: 'bevy',
                connectionId: connection,
                externalId: 'ada',
                field: 'name',
                value: name,
                verified: false,
                observedAt: row.observedAt.toISOString(),
                ingestRunId: runId,
              },
            ],
            activities: [],
            labels: [{ kind: 'custom', externalId: 'ada', key: 'plan', value: plan }],
          },
        };
      };
      let clock = Date.now() - 60_000;
      const receive = (plan: string) => {
        clock += 1000;
        return t.db
          .tenant(ws, (tx) =>
            recordInbound(tx, {
              connectionId: connection,
              raw: Buffer.from(JSON.stringify({ plan, name: `Ada ${plan}` })),
              verified: true,
              now: new Date(clock),
            }),
          )
          .then((r) => r.inbound_event_id);
      };
      const process = (id: string) => processInbound(t.db, ws, id, prepare);
      const status = (value: 'active' | 'paused') =>
        t.db.tenant(ws, async (tx) => {
          await tx
            .update(schema.connections)
            .set({ status: value })
            .where(eq(schema.connections.id, connection));
          if (value === 'active') await connectionActivated(tx, connection);
        });
      const plan = async () =>
        t.db.tenant(ws, async (tx) => {
          const rows = await tx.select().from(schema.memberCustomValues);
          return rows.map((row) => row.value);
        });
      const member = () =>
        t.db.tenant(ws, async (tx) => {
          const [row] = await tx.select().from(schema.identities);
          if (!row) throw new Error('no account');
          return row.memberId;
        });
      return { ws, receive, process, status, plan, member, prepare };
    }

    it('I2: a delivery held by a pause does not bring back an old custom field', async () => {
      const f = await fixture();
      await f.status('paused');
      const held = await f.receive('free');
      await f.process(held);
      await f.status('active');
      await f.process(await f.receive('pro'));
      await f.process(held);
      expect(await f.plan()).toEqual(['pro']);
    });

    it('I2: a replay does not replace what a person set since', async () => {
      const f = await fixture();
      const first = await f.receive('free');
      await f.process(first);
      const member = await f.member();
      await t.db.tenant(f.ws, (tx) =>
        setCustomField(tx, { memberId: member, field: 'plan', value: 'chosen by hand' }),
      );
      const copy = await t.db.tenant(f.ws, (tx) => replayInbound(tx, first));
      await f.process(copy.inbound_event_id);
      expect(await f.plan()).toEqual(['chosen by hand']);
    });

    it('a newer delivery still replaces an older value', async () => {
      const f = await fixture();
      await f.process(await f.receive('free'));
      await f.process(await f.receive('pro'));
      expect(await f.plan()).toEqual(['pro']);
    });
  });
});
