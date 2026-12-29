import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { schema } from '@ocmgr/db';
import { egressFetch } from '@ocmgr/egress';
import { lockWorkspace as lockVault } from '@ocmgr/vault';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  pauseHosting,
  setHosting,
  type TestDatabase,
} from '../../db/test/harness.js';
import { routineVolume } from '../src/claude-routine.js';
import { recordEvent } from '../src/log.js';
import type { TenantRunner } from '../src/publish.js';
import {
  deliverRoutine,
  fireRoutine,
  pruneRoutineDeliveries,
  ROUTINE_FIRES_PER_HOUR,
  routineRetryAt,
  sweepRoutines,
} from '../src/routine-delivery.js';
import { routineJobs } from '../src/routine-jobs.js';
import {
  createRoutine,
  enableRoutine,
  listRoutineDestinations,
  retryRoutine,
  routineAttempts,
  testRoutine,
  updateRoutine,
} from '../src/routine-store.js';
import { seedDeliveryWorkspace } from './workspace.js';

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('Expected test row');
  return value;
}
const actor = { type: 'user' as const };
const token = 'routine-test-token-marker';
const url = 'https://api.anthropic.com/v1/claude_code/routines/trig_TEST/fire';
const session = 'https://claude.ai/code/session_TEST';

describe.skipIf(databaseUrl() === null)('direct routine sender', () => {
  let t: TestDatabase;
  let ws: string;
  let run: TenantRunner;
  let status = 200;
  let retryAfter = '';
  const received: { headers: Record<string, unknown>; body: { text: string } }[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    received.push({ headers: req.headers, body: JSON.parse(body) });
    res.writeHead(status, {
      'content-type': 'application/json',
      ...(retryAfter ? { 'retry-after': retryAfter } : {}),
    });
    res.end(JSON.stringify({ claude_code_session_url: session, echoed_token: token }));
  });
  let transport: typeof fetch;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${Buffer.alloc(32, 7).toString('base64')}`);
    t = await freshDatabase();
    ws = await seedDeliveryWorkspace(t);
    run = (fn) => t.db.tenant(ws, fn);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing server');
    transport = async (target, init) => {
      expect(target).toBe(url);
      expect(init?.redirect).toBe('error');
      return fetch(`http://127.0.0.1:${address.port}/fire`, init);
    };
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await t?.close();
    vi.unstubAllEnvs();
  });
  const create = (tenant = run) =>
    tenant((tx) =>
      createRoutine(
        tx,
        {
          type: 'claude_routine',
          topics: ['member.created'],
          config: { url },
          credentials: { token },
          filters: { 'member.created': { source: 'github' } },
        },
        actor,
      ),
    );
  const record = (source = 'github', tenant = run) =>
    tenant((tx) =>
      recordEvent(tx, {
        topic: 'member.created',
        data: {
          member_id: randomUUID(),
          sources: [source],
          profile: { name: 'Alex', email: 'private@example.com' },
        },
      }),
    );
  async function testDelivery() {
    const { destination } = await create();
    const { eventId } = await run((tx) => testRoutine(tx, destination.id, actor));
    const [row] = await run((tx) =>
      tx
        .select()
        .from(schema.routineDeliveries)
        .where(eq(schema.routineDeliveries.eventId, eventId)),
    );
    return required(row);
  }
  it.each(['standard', 'masked', 'pseudonymous'] as const)(
    'omits profile names from %s routine delivery while retaining the original event',
    async (agentPrivacy) => {
      const { setEventsIncludePersonalData } = await import('../src/settings.js');
      // Keep this scenario independent of the shared destination used by the
      // concurrency tests below, including when delivery fails halfway through.
      const privateWorkspace = await seedDeliveryWorkspace(t);
      const privateRun: TenantRunner = (fn) => t.db.tenant(privateWorkspace, fn);
      await privateRun((tx) =>
        createRoutine(
          tx,
          {
            type: 'claude_routine',
            topics: ['member.created'],
            config: { url },
            credentials: { token },
            filters: { 'member.created': { source: 'github' } },
          },
          actor,
        ),
      );
      const memberId = randomUUID();
      await privateRun(async (tx) => {
        await tx.insert(schema.members).values({ id: memberId });
        await tx
          .insert(schema.memberProfiles)
          .values({ memberId, attrs: { name: 'Live profile marker' } });
        await tx.update(schema.workspaceSettings).set({ agentPrivacy });
        await setEventsIncludePersonalData(tx, true);
      });
      try {
        const event = await privateRun((tx) =>
          recordEvent(tx, {
            topic: 'member.created',
            data: {
              member_id: memberId,
              sources: ['github'],
              profile: { name: 'Alex Private', email: 'private@example.com' },
            },
          }),
        );
        const deliveries = await privateRun((tx) => sweepRoutines(tx));
        const row = await privateRun(
          async (tx) =>
            (
              await tx
                .select()
                .from(schema.routineDeliveries)
                .where(eq(schema.routineDeliveries.eventId, event.id))
            )[0],
        );
        expect(deliveries.some((d) => d.id === row?.id)).toBe(true);
        if (!row) throw new Error('missing delivery');
        status = 200;
        await deliverRoutine(privateRun, row.id, { fetch: transport });
        if (agentPrivacy === 'pseudonymous')
          expect(received.at(-1)?.body.text).toContain(`{{datum:${memberId}}}`);
        else expect(received.at(-1)?.body.text).not.toContain('Who:');
        expect(received.at(-1)?.body.text).not.toMatch(
          /Live profile marker|Alex Private|private@example\.com/,
        );
        const retained = await privateRun(
          async (tx) =>
            (
              await tx
                .select()
                .from(schema.outboundEvents)
                .where(eq(schema.outboundEvents.id, event.id))
            )[0],
        );
        expect(retained?.payload).toMatchObject({ profile: { name: 'Alex Private' } });
      } finally {
        await privateRun(async (tx) => {
          await tx.update(schema.workspaceSettings).set({ agentPrivacy: 'standard' });
          await setEventsIncludePersonalData(tx, false);
        });
      }
    },
  );
  it('encrypts tokens, audits only IDs, isolates tenants, and preserves token on a settings edit', async () => {
    const { destination } = await create();
    await run((tx) =>
      updateRoutine(tx, destination.id, { config: { instructions: 'Prepare a welcome' } }, actor),
    );
    const rows = await run((tx) => listRoutineDestinations(tx));
    const audits = await run((tx) => tx.select().from(schema.auditEvents));
    expect(JSON.stringify([rows, audits])).not.toContain(token);
    const [stored] = await run((tx) => tx.select().from(schema.routineDestinations));
    expect(required(stored).tokenEnc.toString()).not.toContain(token);
    const other = await seedDeliveryWorkspace(t);
    expect(await t.db.tenant(other, listRoutineDestinations)).toEqual([]);
    await expect(
      t.db.tenant(other, (tx) =>
        tx
          .insert(schema.routineEventReceipts)
          .values({ destinationId: destination.id, eventId: randomUUID() }),
      ),
    ).rejects.toThrow();
    expect(await t.db.tenant(other, (tx) => tx.select().from(schema.routineDeliveries))).toEqual(
      [],
    );
    expect(await t.db.tenant(other, (tx) => tx.select().from(schema.routineEventReceipts))).toEqual(
      [],
    );
    await expect(
      run((tx) =>
        updateRoutine(tx, destination.id, { credentials: { token: `${token}\n` } }, actor),
      ),
    ).rejects.toThrow('The routine token is missing or malformed.');
  });
  it('concurrent sweeps and deliveries converge, match topics/filters, and never repeat success', async () => {
    const selected = await record();
    const excluded = await record('slack');
    const otherTopic = await run((tx) =>
      recordEvent(tx, {
        topic: 'member.updated',
        data: { member_id: randomUUID(), changed: ['tags'], tags_added: ['Champion'] },
      }),
    );
    await Promise.all([run((tx) => sweepRoutines(tx)), run((tx) => sweepRoutines(tx))]);
    const rows = await run((tx) =>
      tx
        .select()
        .from(schema.routineDeliveries)
        .where(eq(schema.routineDeliveries.eventId, selected.id)),
    );
    expect(rows).toHaveLength(1);
    expect(
      await run((tx) =>
        tx
          .select()
          .from(schema.routineDeliveries)
          .where(eq(schema.routineDeliveries.eventId, excluded.id)),
      ),
    ).toHaveLength(0);
    expect(
      await run((tx) =>
        tx
          .select()
          .from(schema.routineDeliveries)
          .where(eq(schema.routineDeliveries.eventId, otherTopic.id)),
      ),
    ).toHaveLength(0);
    expect(
      await run((tx) =>
        routineVolume(tx, {
          topics: ['member.updated'],
          filters: { 'member.updated': { tag: 'Champion' } },
        }),
      ),
    ).toMatchObject({ eventsLast7Days: 1 });
    expect(
      await run((tx) =>
        routineVolume(tx, {
          topics: ['member.updated'],
          filters: { 'member.updated': { tag: 'Other' } },
        }),
      ),
    ).toMatchObject({ eventsLast7Days: 0 });
    const start = received.length;
    await Promise.all([
      deliverRoutine(run, required(rows[0]).id, { fetch: transport }),
      deliverRoutine(run, required(rows[0]).id, { fetch: transport }),
    ]);
    await deliverRoutine(run, required(rows[0]).id, { fetch: transport });
    expect(received.length - start).toBe(1);
    expect(required(received.at(-1)).headers).toMatchObject({
      authorization: `Bearer ${token}`,
      'anthropic-beta': 'experimental-cc-routine-2026-04-01',
    });
    expect(required(received.at(-1)).body.text).toContain(`data.event_id: ${selected.id}`);
    expect(required(received.at(-1)).body.text).not.toMatch(/Alex|@/);
    const history = await run((tx) => routineAttempts(tx, { eventId: selected.id }));
    expect(history.attempts[0]).toMatchObject({ status: 'success', sessionUrl: session });
    expect(JSON.stringify(history)).not.toContain(token);
    await expect(
      run((tx) => retryRoutine(tx, required(rows[0]).destinationId, selected.id, actor)),
    ).rejects.toThrow('Only a failed');
    expect(
      await run((tx) =>
        routineVolume(tx, {
          topics: ['member.created'],
          filters: { 'member.created': { source: 'github' } },
        }),
      ),
    ).toEqual({ eventsLast7Days: 1, highVolume: false });
  });
  it('creates a send-only routine, consumes events without delivery, and stops pending events when edited to send-only', async () => {
    const workspace = await seedDeliveryWorkspace(t);
    const run: TenantRunner = (fn) => t.db.tenant(workspace, fn);
    const record = () =>
      run((tx) =>
        recordEvent(tx, {
          topic: 'member.created',
          data: { member_id: randomUUID(), sources: ['github'] },
        }),
      );
    const { destination } = await run((tx) =>
      createRoutine(
        tx,
        {
          type: 'claude_routine',
          topics: [],
          config: { url },
          credentials: { token },
        },
        actor,
      ),
    );
    expect(destination.topics).toEqual([]);
    await record();
    await run((tx) => sweepRoutines(tx));
    const deliveries = () =>
      run((tx) =>
        tx
          .select()
          .from(schema.routineDeliveries)
          .where(eq(schema.routineDeliveries.destinationId, destination.id)),
      );
    expect(await deliveries()).toEqual([]);
    expect(await run((tx) => routineVolume(tx, { topics: [] }))).toEqual({
      eventsLast7Days: 0,
      highVolume: false,
    });
    await run((tx) => updateRoutine(tx, destination.id, { topics: ['member.created'] }, actor));
    const event = await record();
    await run((tx) => sweepRoutines(tx));
    const pending = await deliveries();
    expect(pending).toHaveLength(1);
    expect(pending[0]?.eventId).toBe(event.id);
    const updated = await run((tx) => updateRoutine(tx, destination.id, { topics: [] }, actor));
    expect(updated.topics).toEqual([]);
    const fetch = vi.fn();
    await deliverRoutine(run, required(pending[0]).id, { fetch });
    expect(fetch).not.toHaveBeenCalled();
    expect(await deliveries()).toMatchObject([{ status: 'skipped', errorCode: 'filtered' }]);
  });
  it('sends a connection test at once when the database clock is ahead of this one', async () => {
    // A Docker VM or a database host a little ahead of this process (CI flake,
    // 2026-12-14): the test must be due by the clock that decides it is due.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() - 200, shouldAdvanceTime: true });
    try {
      status = 200;
      const row = await testDelivery();
      const before = received.length;
      await deliverRoutine(run, row.id, { fetch: transport });
      expect(received).toHaveLength(before + 1);
      expect(
        (await run((tx) => routineAttempts(tx, { eventId: row.eventId }))).attempts[0]?.status,
      ).toBe('success');
    } finally {
      vi.useRealTimers();
    }
  });
  it.each([400, 401, 403, 404])('stops terminal %i and exposes a safe reason', async (code) => {
    status = code;
    const row = await testDelivery();
    await deliverRoutine(run, row.id, { fetch: transport });
    const result = await run((tx) => routineAttempts(tx, { eventId: row.eventId }));
    expect(result.attempts[0]).toMatchObject({
      deliveryStatus: 'failed',
      code: `http_${code}`,
      reason: expect.any(String),
    });
    expect(JSON.stringify(result)).not.toContain(token);
    const before = received.length;
    await deliverRoutine(run, row.id, { fetch: transport });
    expect(received).toHaveLength(before);
    await run((tx) => retryRoutine(tx, row.destinationId, row.eventId, actor));
    status = 200;
    await deliverRoutine(run, row.id, { fetch: transport });
    expect(
      (await run((tx) => routineAttempts(tx, { eventId: row.eventId }))).attempts[0]?.status,
    ).toBe('success');
  });
  it('persists Retry-After and exponential backoff across jobs; discards network error text', async () => {
    status = 429;
    retryAfter = '120';
    const row = await testDelivery();
    const now = new Date(Date.now() + 1000);
    await deliverRoutine(run, row.id, { fetch: transport, now });
    const history = await run((tx) => routineAttempts(tx, { eventId: row.eventId }));
    expect(history.attempts[0]?.nextAttemptAt).toBe(new Date(+now + 120_000).toISOString());
    const before = received.length;
    await deliverRoutine(run, row.id, { fetch: transport, now });
    expect(received).toHaveLength(before);
    await deliverRoutine(run, row.id, {
      fetch: async () => {
        throw new Error(token);
      },
      now: new Date(+now + 120_000),
    });
    const second = await run((tx) => routineAttempts(tx, { eventId: row.eventId }));
    expect(second.attempts[0]).toMatchObject({
      code: 'outcome_unknown',
      attemptNumber: 2,
    });
    expect(JSON.stringify(second)).not.toContain(token);
    status = 503;
    retryAfter = '';
    await deliverRoutine(run, row.id, { fetch: transport, now: new Date(+now + 180_000) });
    expect(
      (await run((tx) => routineAttempts(tx, { eventId: row.eventId }))).attempts[0]?.code,
    ).toBe('outcome_unknown');
    status = 200;
  });
  it.each(['EAI_AGAIN', 'ECONNREFUSED', 'ENOTFOUND'])(
    'retries a pre-request %s error',
    async (code) => {
      const response = await fireRoutine(
        { url: 'https://example.invalid', token, text: 'test' },
        async () => {
          throw new TypeError('fetch failed', {
            cause: Object.assign(new Error('lookup'), { code }),
          });
        },
      );
      expect(response).toMatchObject({ outcome: 'retry', code: 'connection_failed' });
    },
  );
  it.each([429, 503, 200, 401, 'network'] as const)(
    'measures delayed %s completion and backoff from receipt, preserving the start time',
    async (responseStatus) => {
      const row = await testDelivery();
      const started = new Date(Date.now() + 1000);
      const completed = new Date(+started + 20_000);
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(started);
        await deliverRoutine(run, row.id, {
          fetch: async () => {
            vi.setSystemTime(completed);
            if (responseStatus === 'network') throw new Error('lost response');
            return new Response('{}', {
              status: responseStatus,
              headers: { 'retry-after': '60' },
            });
          },
        });
        const [stored] = await run((tx) =>
          tx.select().from(schema.routineDeliveries).where(eq(schema.routineDeliveries.id, row.id)),
        );
        expect(stored?.lastAttemptAt).toEqual(started);
        if (responseStatus === 200 || responseStatus === 401 || responseStatus === 'network') {
          expect(stored?.finishedAt).toEqual(completed);
        } else {
          const delay = 60_000;
          expect(stored?.nextAttemptAt).toEqual(new Date(+completed + delay));
          const early = vi.fn<typeof fetch>();
          vi.setSystemTime(new Date(+completed + delay - 1));
          await deliverRoutine(run, row.id, { fetch: early });
          expect(early).not.toHaveBeenCalled();
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it('persists a refusal and retry deadline without waiting for response-body cleanup', async () => {
    const row = await testDelivery();
    const now = new Date(Date.now() + 1000);
    let release: (() => void) | undefined;
    try {
      await deliverRoutine(run, row.id, {
        now,
        fetch: async () =>
          new Response(
            new ReadableStream({
              cancel: () =>
                new Promise<void>((resolve) => {
                  release = resolve;
                }),
            }),
            { status: 429, headers: { 'retry-after': '120' } },
          ),
      });
      const [stored] = await run((tx) =>
        tx.select().from(schema.routineDeliveries).where(eq(schema.routineDeliveries.id, row.id)),
      );
      expect(stored).toMatchObject({
        status: 'pending',
        errorCode: 'http_429',
        attempts: 1,
        nextAttemptAt: new Date(+now + 120_000),
      });
    } finally {
      release?.();
    }
  }, 5000);
  it('skips an event redacted after the sweep before rendering', async () => {
    const event = await record();
    await run((tx) => sweepRoutines(tx));
    await run((tx) =>
      tx.execute(
        sql`update outbound_events set payload = '{}'::jsonb, redacted_at = now() where id = ${event.id}`,
      ),
    );
    const rows = await run((tx) =>
      tx
        .select()
        .from(schema.routineDeliveries)
        .where(eq(schema.routineDeliveries.eventId, event.id)),
    );
    const before = received.length;
    for (const row of rows) await deliverRoutine(run, row.id, { fetch: transport });
    expect(received).toHaveLength(before);
    expect(
      (await run((tx) => routineAttempts(tx, { eventId: event.id }))).attempts.every(
        (a) => a.code === 'redacted',
      ),
    ).toBe(true);
  });
  it.each(['erasure', 'disable'] as const)(
    'waits for a concurrent %s before preparing a queued request',
    async (change) => {
      const workspace = await seedDeliveryWorkspace(t);
      const tenant: TenantRunner = (fn) => t.db.tenant(workspace, fn);
      await create(tenant);
      const event = await record('github', tenant);
      await tenant((tx) => sweepRoutines(tx));
      const [row] = await tenant((tx) =>
        tx
          .select()
          .from(schema.routineDeliveries)
          .where(eq(schema.routineDeliveries.eventId, event.id)),
      );
      if (!row) throw new Error('Expected queued delivery');
      const send = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
      let delivery: Promise<void> | undefined;
      try {
        await tenant(async (tx) => {
          if (change === 'erasure') {
            await lockVault(tx);
            await tx.execute(
              sql`update outbound_events set payload = '{}'::jsonb, redacted_at = now() where id = ${event.id}`,
            );
          } else {
            await tx
              .update(schema.routineDestinations)
              .set({ disabledAt: new Date() })
              .where(eq(schema.routineDestinations.id, row.destinationId));
          }
          const pid = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
          delivery = deliverRoutine(tenant, row.id, { fetch: send });
          await expect
            .poll(async () => {
              const result = await t.superuser.query<{ blocked: boolean }>(
                'select exists(select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))) as blocked',
                [pid.rows[0]?.pid],
              );
              return result.rows[0]?.blocked;
            })
            .toBe(true);
        });
      } finally {
        await delivery;
      }
      expect(send).not.toHaveBeenCalled();
      const result = await tenant((tx) =>
        routineAttempts(tx, { eventId: event.id, destinationId: row.destinationId }),
      );
      expect(result.attempts[0]).toMatchObject({
        deliveryStatus: 'skipped',
        code: change === 'erasure' ? 'redacted' : 'disabled',
      });
    },
  );
  it('does not deliver events recorded while the destination was off once it is switched on', async () => {
    const { destination } = await create();
    const deliveriesFor = (eventId: string) =>
      run((tx) =>
        tx
          .select()
          .from(schema.routineDeliveries)
          .where(
            sql`${schema.routineDeliveries.eventId} = ${eventId} and ${schema.routineDeliveries.destinationId} = ${destination.id}`,
          ),
      );
    for (const archive of [false, true]) {
      await run((tx) => enableRoutine(tx, destination.id, false, actor, archive));
      const missed = await record();
      await run((tx) => sweepRoutines(tx));
      await run((tx) => enableRoutine(tx, destination.id, true, actor));
      await run((tx) => sweepRoutines(tx));
      expect(await deliveriesFor(missed.id), archive ? 'restored' : 'enabled').toHaveLength(0);
      const after = await record();
      await run((tx) => sweepRoutines(tx));
      expect(await deliveriesFor(after.id)).toHaveLength(1);
    }
  });
  it('starts the enabled window at the state change, not the transaction start', async () => {
    const { destination } = await create();
    await run((tx) => enableRoutine(tx, destination.id, false, actor));
    const missed = await run(async (tx) => {
      // The request can spend time authorizing or waiting for another writer.
      await tx.execute(sql`select now()`);
      const event = await record();
      await enableRoutine(tx, destination.id, true, actor);
      return event;
    });
    await run((tx) => sweepRoutines(tx));
    expect(
      await run((tx) =>
        tx
          .select()
          .from(schema.routineDeliveries)
          .where(
            sql`${schema.routineDeliveries.destinationId} = ${destination.id} and ${schema.routineDeliveries.eventId} = ${missed.id}`,
          ),
      ),
    ).toHaveLength(0);
  });
  it('rechecks the enabled state after waiting for a concurrent disable', async () => {
    const { destination } = await create();
    let enabling: ReturnType<typeof run> | undefined;
    let missed: Awaited<ReturnType<typeof record>> | undefined;
    try {
      await run(async (tx) => {
        await enableRoutine(tx, destination.id, false, actor);
        const pid = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        enabling = run((next) => enableRoutine(next, destination.id, true, actor));
        await expect
          .poll(async () => {
            const result = await t.superuser.query<{ blocked: boolean }>(
              'select exists(select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))) as blocked',
              [pid.rows[0]?.pid],
            );
            return result.rows[0]?.blocked;
          })
          .toBe(true);
        missed = await record();
      });
    } finally {
      await enabling;
    }
    await run((tx) => sweepRoutines(tx));
    expect(
      await run((tx) =>
        tx
          .select()
          .from(schema.routineDeliveries)
          .where(
            sql`${schema.routineDeliveries.destinationId} = ${destination.id} and ${schema.routineDeliveries.eventId} = ${missed?.id}`,
          ),
      ),
    ).toHaveLength(0);
  });
  it('preserves the enabled cutoff below millisecond precision', async () => {
    const { destination } = await create();
    const missed = await record();
    await run((tx) =>
      tx.execute(sql`update routine_destinations
      set enabled_at = (select created_at + interval '1 microsecond' from outbound_events where id = ${missed.id})
      where id = ${destination.id}`),
    );
    await run((tx) => sweepRoutines(tx));
    expect(
      await run((tx) =>
        tx
          .select()
          .from(schema.routineDeliveries)
          .where(
            sql`${schema.routineDeliveries.destinationId} = ${destination.id} and ${schema.routineDeliveries.eventId} = ${missed.id}`,
          ),
      ),
    ).toHaveLength(0);
  });
  it('prunes history after 30 days without making replay deliver again', async () => {
    const event = await record();
    await run((tx) => sweepRoutines(tx));
    const rows = await run((tx) =>
      tx
        .select()
        .from(schema.routineDeliveries)
        .where(eq(schema.routineDeliveries.eventId, event.id)),
    );
    const row = required(rows[0]);
    await deliverRoutine(run, row.id, { fetch: transport });
    await run((tx) =>
      tx
        .update(schema.routineDeliveries)
        .set({ finishedAt: new Date(Date.now() - 31 * 86400_000) })
        .where(eq(schema.routineDeliveries.id, row.id)),
    );
    expect(await t.db.sweeper(pruneRoutineDeliveries)).toBe(1);
    await run((tx) => sweepRoutines(tx));
    expect(
      (
        await run((tx) =>
          routineAttempts(tx, { eventId: row.eventId, destinationId: row.destinationId }),
        )
      ).attempts,
    ).toHaveLength(0);
    expect(
      await run((tx) =>
        tx
          .select()
          .from(schema.routineEventReceipts)
          .where(eq(schema.routineEventReceipts.eventId, row.eventId)),
      ),
    ).toHaveLength(rows.length);
    await expect(run((tx) => tx.delete(schema.routineDeliveries))).rejects.toThrow();
  });
  it('sweeps through the restricted role and enqueues due delivery IDs', async () => {
    const row = await testDelivery();
    const jobs = routineJobs();
    const enqueue = vi.fn(async () => randomUUID());
    await jobs.sweep.run(
      {},
      {
        db: t.db,
        jobId: randomUUID(),
        jobName: jobs.sweep.name,
        now: () => new Date(),
        log: vi.fn(),
        enqueue,
      },
    );
    expect(enqueue).toHaveBeenCalledWith(
      jobs.deliver,
      { workspaceId: ws, deliveryId: row.id },
      { singletonKey: row.id },
    );
  });
  it('queues provider status checks behind sends, at a lower priority', async () => {
    const row = await testDelivery();
    await t.superuser.query(
      "update routine_deliveries set check_after=now()-interval '1 second' where id=$1",
      [row.id],
    );
    const jobs = routineJobs(false, async () => undefined);
    const enqueue = vi.fn(async () => randomUUID());
    try {
      await jobs.sweep.run(
        {},
        {
          db: t.db,
          jobId: randomUUID(),
          jobName: jobs.sweep.name,
          now: () => new Date(),
          log: vi.fn(),
          enqueue,
        },
      );
    } finally {
      await t.superuser.query('update routine_deliveries set check_after=null where id=$1', [
        row.id,
      ]);
    }
    const calls = enqueue.mock.calls as unknown as [unknown, { poll?: boolean }, object][];
    const send = calls.findIndex((c) => c[1].poll === undefined);
    const check = calls.findIndex((c) => c[1].poll === true);
    expect(send).toBeGreaterThanOrEqual(0);
    expect(check).toBeGreaterThan(send);
    expect(calls[check]?.[2]).toEqual({ singletonKey: `poll:${row.id}`, priority: -1 });
  });
  it('holds event sends on a paused hosted instance, lets erasure and tests through, and resumes once', async () => {
    const workspaceId = await seedDeliveryWorkspace(t);
    const tenant: TenantRunner = (fn) => t.db.tenant(workspaceId, fn);
    const { destination } = await tenant((tx) =>
      createRoutine(
        tx,
        {
          type: 'claude_routine',
          topics: ['member.created', 'member.redacted'],
          config: { url },
          credentials: { token },
        },
        actor,
      ),
    );
    const ordinary = await tenant((tx) =>
      recordEvent(tx, {
        topic: 'member.created',
        data: { member_id: randomUUID(), sources: ['github'] },
      }),
    );
    const erasure = await tenant((tx) =>
      recordEvent(tx, {
        topic: 'member.redacted',
        data: { member_id: randomUUID(), identity_ids: [] },
      }),
    );
    const test = await tenant((tx) => testRoutine(tx, destination.id, actor));
    await tenant((tx) => sweepRoutines(tx, new Date(), true));
    const deliveries = await tenant((tx) => tx.select().from(schema.routineDeliveries));
    const deliveryId = (eventId: string) =>
      required(deliveries.find((r) => r.eventId === eventId)).id;
    await pauseHosting(t);
    const due = () => tenant((tx) => sweepRoutines(tx, new Date(), true));
    expect((await due()).map((r) => r.id).sort()).toEqual(
      [deliveryId(erasure.id), deliveryId(test.eventId)].sort(),
    );
    const send = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
    const deliver = (eventId: string) =>
      deliverRoutine(tenant, deliveryId(eventId), { hosted: true, fetch: send });
    // The regular delivery was already queued when the subscription was paused.
    await deliver(ordinary.id);
    expect(send).not.toHaveBeenCalled();
    expect(
      (await tenant((tx) => routineAttempts(tx, { eventId: ordinary.id }))).attempts[0],
    ).toMatchObject({ deliveryStatus: 'pending', attemptNumber: 0 });
    await deliver(erasure.id);
    await deliver(test.eventId);
    expect(send).toHaveBeenCalledTimes(2);
    await setHosting(t, null);
    expect(await due()).toEqual([{ id: deliveryId(ordinary.id) }]);
    await deliver(ordinary.id);
    await deliver(ordinary.id);
    expect(send).toHaveBeenCalledTimes(3);
  });
  it('never repeats HTTP success with invalid JSON or a session link echoing the token', async () => {
    for (const body of [
      'not JSON',
      JSON.stringify({ claude_code_session_url: `https://claude.ai/code/session_${token}` }),
    ]) {
      const row = await testDelivery();
      const send = vi.fn<typeof fetch>(async () => new Response(body, { status: 200 }));
      await deliverRoutine(run, row.id, { fetch: send });
      await deliverRoutine(run, row.id, { fetch: send });
      expect(send).toHaveBeenCalledTimes(1);
      const history = await run((tx) => routineAttempts(tx, { eventId: row.eventId }));
      expect(history.attempts[0]?.deliveryStatus).toBe('success');
      expect(history.attempts[0]?.sessionUrl).toBeUndefined();
      expect(JSON.stringify(history)).not.toContain(token);
    }
  });
  describe('throughput', () => {
    let workspace: string;
    let tenant: TenantRunner;
    const routine = (topics: string[]) =>
      tenant((tx) =>
        createRoutine(
          tx,
          { type: 'claude_routine', topics, config: { url }, credentials: { token } },
          actor,
        ),
      );
    const deliveriesOf = (destinationId: string) =>
      tenant((tx) =>
        tx
          .select()
          .from(schema.routineDeliveries)
          .where(eq(schema.routineDeliveries.destinationId, destinationId)),
      );
    const busy = (count: number) =>
      tenant(async (tx) => {
        await tx.execute(sql`
          insert into outbound_events (workspace_id, topic, payload, occurred_at)
          select ${workspace}::uuid, 'member.updated',
            jsonb_build_object('member_id', gen_random_uuid(), 'changed', jsonb_build_array('tags')),
            now()
          from generate_series(1, ${count})`);
      });
    beforeAll(async () => {
      workspace = await seedDeliveryWorkspace(t);
      tenant = (fn) => t.db.tenant(workspace, fn);
    });

    it('reads only its own topics, so a quiet topic is not queued behind a busy one', async () => {
      const { destination } = await routine(['member.created']);
      await busy(1200);
      const joined = await tenant((tx) =>
        recordEvent(tx, {
          topic: 'member.created',
          data: { member_id: randomUUID(), sources: ['github'] },
        }),
      );
      await tenant((tx) => sweepRoutines(tx));
      expect((await deliveriesOf(destination.id)).map((row) => row.eventId)).toEqual([joined.id]);
      const receipts = await tenant((tx) =>
        tx
          .select()
          .from(schema.routineEventReceipts)
          .where(eq(schema.routineEventReceipts.destinationId, destination.id)),
      );
      expect(receipts).toHaveLength(1);
    });

    it('keeps reading pages in one sweep until the log is caught up', async () => {
      const { destination } = await routine(['member.updated']);
      await busy(1100);
      const jobs = routineJobs();
      await jobs.sweep.run(
        {},
        {
          db: t.db,
          jobId: randomUUID(),
          jobName: jobs.sweep.name,
          now: () => new Date(),
          log: vi.fn(),
          enqueue: vi.fn(async () => randomUUID()),
        },
      );
      expect(await deliveriesOf(destination.id)).toHaveLength(1100);
      await tenant((tx) => enableRoutine(tx, destination.id, false, actor));
    });

    it('releases at most the hourly fire allowance per destination', async () => {
      const { destination } = await routine(['member.created']);
      const other = await routine(['member.created']);
      await tenant(async (tx) => {
        for (let i = 0; i < 35; i++)
          await recordEvent(tx, {
            topic: 'member.created',
            data: { member_id: randomUUID(), sources: ['github'] },
          });
      });
      const ids = async (destinationId: string) =>
        new Set((await deliveriesOf(destinationId)).map((row) => row.id));
      const due = await tenant((tx) => sweepRoutines(tx));
      const mine = await ids(destination.id);
      const theirs = await ids(other.destination.id);
      expect(due.filter((row) => mine.has(row.id))).toHaveLength(ROUTINE_FIRES_PER_HOUR);
      expect(due.filter((row) => theirs.has(row.id))).toHaveLength(ROUTINE_FIRES_PER_HOUR);
      // Ten fired in the last hour leave twenty for this one.
      await tenant((tx) =>
        tx.execute(sql`
          update routine_deliveries set status = 'success', attempts = 1,
            last_attempt_at = now() - interval '10 minutes', finished_at = now()
          where id in (select id from routine_deliveries
            where destination_id = ${destination.id} order by id limit 10)`),
      );
      const next = await tenant((tx) => sweepRoutines(tx));
      expect(next.filter((row) => mine.has(row.id))).toHaveLength(20);
      // A fire more than an hour ago no longer counts.
      await tenant((tx) =>
        tx.execute(sql`
          update routine_deliveries set last_attempt_at = now() - interval '61 minutes'
          where destination_id = ${destination.id} and status = 'success'`),
      );
      const later = await tenant((tx) => sweepRoutines(tx));
      expect(later.filter((row) => mine.has(row.id))).toHaveLength(25);
      for (const id of [destination.id, other.destination.id])
        await tenant((tx) => enableRoutine(tx, id, false, actor));
    });

    it('skips notices still queued a day later, but keeps erasure notices and retries', async () => {
      const { destination } = await routine(['member.created', 'member.redacted']);
      const stale = await tenant((tx) =>
        recordEvent(tx, {
          topic: 'member.created',
          data: { member_id: randomUUID(), sources: ['github'] },
        }),
      );
      const erasure = await tenant((tx) =>
        recordEvent(tx, {
          topic: 'member.redacted',
          data: { member_id: randomUUID(), identity_ids: [] },
        }),
      );
      const fresh = await tenant((tx) =>
        recordEvent(tx, {
          topic: 'member.created',
          data: { member_id: randomUUID(), sources: ['github'] },
        }),
      );
      await tenant((tx) => sweepRoutines(tx));
      await tenant((tx) =>
        tx.execute(sql`
          update routine_deliveries set created_at = now() - interval '25 hours'
          where destination_id = ${destination.id} and event_id <> ${fresh.id}`),
      );
      await tenant((tx) => sweepRoutines(tx));
      const rows = new Map(
        (await deliveriesOf(destination.id)).map((row) => [row.eventId, row] as const),
      );
      expect(rows.get(stale.id)).toMatchObject({ status: 'skipped', errorCode: 'backlog_expired' });
      expect(rows.get(erasure.id)).toMatchObject({ status: 'pending' });
      expect(rows.get(fresh.id)).toMatchObject({ status: 'pending' });
      await tenant((tx) => enableRoutine(tx, destination.id, false, actor));
    });

    it('starts a newly added topic from the edit, not from its retained history', async () => {
      const { destination } = await routine(['member.created']);
      const before = await tenant((tx) =>
        recordEvent(tx, {
          topic: 'member.redacted',
          data: { member_id: randomUUID(), identity_ids: [] },
        }),
      );
      await tenant((tx) => sweepRoutines(tx));
      await tenant((tx) =>
        updateRoutine(tx, destination.id, { topics: ['member.created', 'member.redacted'] }, actor),
      );
      const after = await tenant((tx) =>
        recordEvent(tx, {
          topic: 'member.redacted',
          data: { member_id: randomUUID(), identity_ids: [] },
        }),
      );
      await tenant((tx) => sweepRoutines(tx));
      expect((await deliveriesOf(destination.id)).map((row) => row.eventId)).toEqual([after.id]);
      expect(before.id).not.toBe(after.id);
      await tenant((tx) => enableRoutine(tx, destination.id, false, actor));
    });
  });
  it('warns above 1000 matching events without a delivery cap', async () => {
    await run(async (tx) => {
      for (let i = 0; i < 1001; i++)
        await recordEvent(tx, {
          topic: 'member.created',
          data: { member_id: randomUUID(), sources: ['github'] },
        });
    });
    expect(await run((tx) => routineVolume(tx, { topics: ['member.created'] }))).toMatchObject({
      highVolume: true,
    });
  });
});
it('honours HTTP-date Retry-After without shortening exponential backoff', () => {
  const now = new Date(Math.floor(Date.now() / 1000) * 1000);
  expect(+routineRetryAt(1, new Date(+now + 300_000).toUTCString(), now) - +now).toBe(300_000);
  expect(+routineRetryAt(4, '1', now) - +now).toBe(240_000);
  expect(+routineRetryAt(1, '63072000', now) - +now).toBe(63_072_000_000);
  expect(+routineRetryAt(1, '1'.repeat(200), now) - +now).toBe(30_000);
});

it('the fixed routine host needs public DNS, gets a pinned dispatcher, and cannot redirect under deny', async () => {
  const native = vi.fn<typeof fetch>(async () => new Response('{}'));
  await egressFetch('deny', native, { lookup: async () => ['1.1.1.1'] })(url, {
    method: 'POST',
    redirect: 'follow',
  });
  expect(native.mock.calls[0]?.[1]).toMatchObject({
    redirect: 'error',
    dispatcher: expect.anything(),
  });
  native.mockClear();
  await expect(
    egressFetch('deny', native, { lookup: async () => ['127.0.0.1'] })(url),
  ).rejects.toThrow('denied');
  expect(native).not.toHaveBeenCalled();
});
