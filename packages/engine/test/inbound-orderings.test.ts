/**
 * The orders that the Inbound model (`models/`) calls faulty, run against the
 * real code and a real database.
 */
import { createSlackApiConnector, SlackApiConfig } from '@ocmgr/connector-slack';
import { ConnectorRateLimitError, WebhookResult } from '@ocmgr/core';
import { link, schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  linkMeta,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
  userActor,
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
import { unmergeLink } from '../src/unmerge.js';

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
      const source: {
        answer:
          | 'ok'
          | 'down'
          | 'unreachable'
          | 'reset'
          | 'limited'
          | 'broken'
          | 'cut off'
          | 'refused';
        /** Called before each answer. */
        before?: () => Promise<void>;
      } = { answer: 'ok' };
      const connector = createSlackApiConnector({
        sleep: async () => {},
        fetch: async (input, init) => {
          const { answer } = source;
          await source.before?.();
          if (answer === 'cut off')
            return new Response(
              new ReadableStream({ pull: (body) => body.error(new TypeError('terminated')) }),
            );
          if (answer === 'unreachable') throw new TypeError('fetch failed');
          if (answer === 'reset')
            throw new TypeError('fetch failed', {
              cause: Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }),
            });
          if (answer === 'limited')
            return new Response('', { status: 429, headers: { 'retry-after': '30' } });
          if (answer === 'broken') return Response.json({ ok: false, error: 'fatal_error' });
          if (answer === 'down') return new Response('', { status: 503 });
          if (answer === 'refused') return Response.json({ ok: false, error: 'invalid_auth' });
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
      const attempt = (prepared: InboundPrepare = prepare) =>
        processInbound(t.db, ws, id, prepared, () => now);
      const status = (value: 'active' | 'paused') =>
        t.db.tenant(ws, async (tx) => {
          await tx
            .update(schema.connections)
            .set({ status: value })
            .where(eq(schema.connections.id, connection));
          if (value === 'active') await connectionActivated(tx, connection);
        });
      const detail = () => t.db.tenant(ws, (tx) => getInbound(tx, id));
      /** Seconds since the worker gave up, by the database's clock. */
      const gaveUp = async () => {
        const [row] = await t.db.tenant(ws, (tx) =>
          tx
            .select({
              ago: sql<number>`extract(epoch from clock_timestamp() - ${schema.inboundEvents.failedAt})::float`,
            })
            .from(schema.inboundEvents)
            .where(eq(schema.inboundEvents.id, id)),
        );
        return row?.ago;
      };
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
      return { source, attempt, detail, gaveUp, due, wait, status, prepare, clock: () => now };
    }

    it.each(['down', 'unreachable', 'reset', 'broken', 'cut off'] as const)(
      'I1: a delivery that arrives while the source is %s is processed later',
      async (answer) => {
        const f = await fixture();
        f.source.answer = answer;
        await f.attempt().catch(() => null);
        const waiting = await f.detail();
        expect(waiting.status).toBe('received');
        expect(waiting.error).toContain('The source did not answer (attempt 1 of');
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
      expect(await f.gaveUp()).toBeLessThan(60);
    });

    it('two jobs for one delivery count one try, not two', async () => {
      const f = await fixture();
      f.source.answer = 'down';
      await Promise.all([f.attempt(), f.attempt(), f.attempt()]);
      expect((await f.detail()).error).toContain('attempt 1 of');
      // A job that comes before the next try is due adds nothing either.
      const due = await f.due();
      await f.attempt();
      expect((await f.detail()).error).toContain('attempt 1 of');
      expect(await f.due()).toEqual(due);
    });

    it('waits as long as a source that is down asks', async () => {
      const f = await fixture();
      await f.attempt(async () => {
        throw new ConnectorRateLimitError(5 * 3600, true);
      });
      expect((await f.detail()).error).toContain('attempt 1 of');
      const due = await f.due();
      expect(due?.getTime()).toBeGreaterThanOrEqual(f.clock().getTime() + 5 * 3_600_000);
    });

    it('two jobs at once, one with a rate limit: the outage counts, and the wait stays', async () => {
      const f = await fixture();
      await f.attempt(async () => {
        // The other job reads the same try, and is told to wait half an hour.
        await f.attempt(async () => {
          throw new ConnectorRateLimitError(1800);
        });
        throw new TypeError('fetch failed');
      });
      expect((await f.detail()).error).toContain('attempt 1 of');
      const due = await f.due();
      expect(due?.getTime()).toBeGreaterThanOrEqual(f.clock().getTime() + 1_800_000);
    });

    it('two jobs at once, both with an outage: the longer wait stays', async () => {
      for (const [first, second] of [
        [0, 5],
        [5, 0],
      ] as const) {
        const f = await fixture();
        const down = (hours: number) =>
          hours === 0
            ? new TypeError('fetch failed')
            : new ConnectorRateLimitError(hours * 3600, true);
        await f.attempt(async () => {
          await f.attempt(async () => {
            throw down(first);
          });
          throw down(second);
        });
        expect((await f.detail()).error).toContain('attempt 1 of');
        const due = await f.due();
        expect(due?.getTime()).toBeGreaterThanOrEqual(f.clock().getTime() + 5 * 3_600_000);
      }
    });

    it('a pause does not cancel a wait that the source asked for', async () => {
      const f = await fixture();
      await f.attempt(async (input) => {
        await f.attempt(async () => {
          throw new ConnectorRateLimitError(1800);
        });
        await f.status('paused');
        return f.prepare(input);
      });
      const due = await f.due();
      await f.status('active');
      expect(await f.due()).toEqual(due);
      expect(due?.getTime()).toBe(f.clock().getTime() + 1_800_000);
      await f.wait();
      await f.attempt();
      expect((await f.detail()).status).toBe('processed');
    });

    it('a rate limit between two outages does not start the count again', async () => {
      const f = await fixture();
      let tries = 0;
      for (; tries < 60; tries++) {
        f.source.answer = tries % 2 ? 'limited' : 'down';
        await f.attempt();
        if (!(await f.due())) break;
        await f.wait();
      }
      expect((await f.detail()).status).toBe('failed');
      expect(await f.gaveUp()).toBeLessThan(60);
      expect(tries).toBe(20);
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
      return { ws, connection, receive, process, status, plan, member, prepare };
    }
    /** Process a delivery as one about this account. */
    const person = (f: Awaited<ReturnType<typeof fixture>>, externalId: string) => (id: string) =>
      processInbound(t.db, f.ws, id, async (input) => {
        const { page } = await f.prepare(input);
        return {
          page: {
            ...page,
            fragments: page.fragments.map((row) => ({ ...row, externalId })),
            labels: page.labels?.map((row) => ({ ...row, externalId })),
          },
        };
      });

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

    it('a browser whose clock is ahead does not hold back a later delivery', async () => {
      const f = await fixture();
      const store = (plan: string, now: Date, observedAt?: Date) =>
        t.db.tenant(f.ws, (tx) =>
          recordInbound(tx, {
            connectionId: f.connection,
            raw: Buffer.from(JSON.stringify({ plan, name: 'Ada' })),
            verified: true,
            now,
            ...(observedAt ? { observedAt } : {}),
          }),
        );
      const now = Date.now();
      const file = await store('from a file', new Date(now - 2000), new Date(now + 240_000));
      const later = await store('later', new Date(now - 1000));
      await f.process(file.inbound_event_id);
      await f.process(later.inbound_event_id);
      expect(await f.plan()).toEqual(['later']);
    });

    it('a replay of a file from a browser whose clock is ahead stays older', async () => {
      const f = await fixture();
      const now = Date.now();
      const file = await t.db.tenant(f.ws, (tx) =>
        recordInbound(tx, {
          connectionId: f.connection,
          raw: Buffer.from(JSON.stringify({ plan: 'from a file', name: 'Ada' })),
          verified: true,
          now: new Date(now - 2000),
          observedAt: new Date(now + 240_000),
        }),
      );
      await f.process(file.inbound_event_id);
      const later = await t.db.tenant(f.ws, (tx) =>
        recordInbound(tx, {
          connectionId: f.connection,
          raw: Buffer.from(JSON.stringify({ plan: 'later', name: 'Ada' })),
          verified: true,
          now: new Date(now - 1000),
        }),
      );
      await f.process(later.inbound_event_id);
      const copy = await t.db.tenant(f.ws, (tx) => replayInbound(tx, file.inbound_event_id));
      await f.process(copy.inbound_event_id);
      expect(await f.plan()).toEqual(['later']);
    });

    it('a worker whose clock is behind still keeps the newer value', async () => {
      const f = await fixture();
      // Received by a machine whose clock is two minutes ahead of this one.
      const at = Date.now() + 120_000;
      const store = (plan: string, now: number) =>
        t.db.tenant(f.ws, (tx) =>
          recordInbound(tx, {
            connectionId: f.connection,
            raw: Buffer.from(JSON.stringify({ plan, name: 'Ada' })),
            verified: true,
            now: new Date(now),
          }),
        );
      const older = await store('older', at);
      const newer = await store('newer', at + 1000);
      const process = (id: string) =>
        processInbound(t.db, f.ws, id, f.prepare, () => new Date(at + 2000));
      await process(newer.inbound_event_id);
      await process(older.inbound_event_id);
      expect(await f.plan()).toEqual(['newer']);
    });

    it("does not show a delivery that is older than the same person's waiting value", async () => {
      const f = await fixture();
      const [first, second] = [await f.receive('first'), await f.receive('second')];
      const late = await f.receive('late');
      const last = await f.receive('last');
      const [ada, bea] = [person(f, 'ada'), person(f, 'bea')];
      await ada(first);
      await bea(second);
      await bea(last);
      const accounts = await t.db.tenant(f.ws, (tx) => tx.select().from(schema.identities));
      const of = (name: string) => accounts.find((row) => row.externalId === name)?.id ?? '';
      await t.db.tenant(f.ws, (tx) => link(tx, of('ada'), of('bea'), linkMeta()));
      const shown = await f.plan();
      await bea(late);
      expect(await f.plan()).toEqual(shown);
      expect(shown).toHaveLength(1);
    });

    it("counts a delivery about a person's second account as theirs", async () => {
      const f = await fixture();
      const [first, second, third] = [
        await f.receive('first'),
        await f.receive('second'),
        await f.receive('third'),
      ];
      const [late, last, newest] = [
        await f.receive('late'),
        await f.receive('last'),
        await f.receive('newest'),
      ];
      const [ada, bea, bea2] = [person(f, 'ada'), person(f, 'bea'), person(f, 'bea2')];
      await ada(first);
      await bea(second);
      await bea2(third);
      const accounts = await t.db.tenant(f.ws, (tx) => tx.select().from(schema.identities));
      const of = (name: string) => accounts.find((row) => row.externalId === name)?.id ?? '';
      const merge = (a: string, b: string) =>
        t.db.tenant(f.ws, (tx) => link(tx, of(a), of(b), linkMeta()));
      await merge('bea', 'bea2');
      await bea(last);
      await merge('ada', 'bea');
      const shown = await f.plan();
      expect(shown).toHaveLength(1);
      await bea2(late);
      expect(await f.plan()).toEqual(shown);
      // Ada's own older value is no reason to keep a newer one out.
      await ada(newest);
      expect(await f.plan()).toEqual(['newest']);
    });

    it("does not hold a person's delivery back for the value of somebody they were merged with", async () => {
      const f = await fixture();
      const [first, second, third] = [
        await f.receive('first'),
        await f.receive('second'),
        await f.receive('third'),
      ];
      const [late, last] = [await f.receive('late'), await f.receive('last')];
      const [ada, bea, cy] = [person(f, 'ada'), person(f, 'bea'), person(f, 'cy')];
      await ada(first);
      await bea(second);
      await cy(third);
      const accounts = await t.db.tenant(f.ws, (tx) => tx.select().from(schema.identities));
      const of = (name: string) => accounts.find((row) => row.externalId === name)?.id ?? '';
      const merge = (a: string, b: string) =>
        t.db.tenant(f.ws, (tx) => link(tx, of(a), of(b), linkMeta()));
      const { linkId } = await merge('bea', 'cy');
      await t.db.tenant(f.ws, (tx) =>
        unmergeLink(tx, linkId, { by: userActor, allowRelink: true }),
      );
      await bea(last);
      await merge('ada', 'bea');
      await merge('ada', 'cy');
      expect(await f.plan()).toEqual(['first']);
      await cy(late);
      expect(await f.plan()).toEqual(['late']);
    });

    it('a replay on a machine whose clock is behind still has the time of the original', async () => {
      const f = await fixture();
      // Both came to a machine whose clock is two minutes ahead of this one.
      const at = Date.now() + 120_000;
      const store = (plan: string, now: number) =>
        t.db.tenant(f.ws, (tx) =>
          recordInbound(tx, {
            connectionId: f.connection,
            raw: Buffer.from(JSON.stringify({ plan, name: 'Ada' })),
            verified: true,
            now: new Date(now),
          }),
        );
      const free = await store('free', at);
      const pro = await store('pro', at + 1000);
      await f.process(free.inbound_event_id);
      await expect(
        processInbound(t.db, f.ws, pro.inbound_event_id, async () => {
          throw new Error('a fault of ours');
        }),
      ).rejects.toThrow();
      const copy = await t.db.tenant(f.ws, (tx) => replayInbound(tx, pro.inbound_event_id));
      await f.process(copy.inbound_event_id);
      expect(await f.plan()).toEqual(['pro']);
    });

    it('a newer delivery still replaces an older value', async () => {
      const f = await fixture();
      await f.process(await f.receive('free'));
      await f.process(await f.receive('pro'));
      expect(await f.plan()).toEqual(['pro']);
    });
  });
});
