import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';
import { recordEvent } from '../src/log.js';
import type { TenantRunner } from '../src/publish.js';
import { deliverRoutine, scanRoutineEvents, sweepRoutines } from '../src/routine-delivery.js';
import {
  createRoutine,
  retryRoutine,
  routineDestination,
  updateRoutine,
} from '../src/routine-store.js';
import { seedDeliveryWorkspace } from './workspace.js';

const actor = { type: 'user' as const };
const hour = 3600_000;
const d = schema.routineDeliveries;
function barrier() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe.skipIf(databaseUrl() === null)('routine delivery windows', () => {
  let db: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${Buffer.alloc(32, 7).toString('base64')}`);
    db = await freshDatabase();
  });
  afterAll(async () => {
    await db?.close();
    vi.unstubAllEnvs();
  });
  async function setup() {
    const workspace = await seedDeliveryWorkspace(db);
    const run: TenantRunner = (fn) => db.db.tenant(workspace, fn);
    const { destination } = await run((tx) =>
      createRoutine(
        tx,
        {
          type: 'claude_routine',
          topics: ['member.created'],
          config: { url: 'https://api.anthropic.com/v1/claude_code/routines/trig_TEST/fire' },
          credentials: { token: 'test-token' },
        },
        actor,
      ),
    );
    const event = () =>
      run((tx) =>
        recordEvent(tx, {
          topic: 'member.created',
          data: { member_id: randomUUID(), sources: ['github'] },
        }),
      );
    const rows = () => run((tx) => tx.select().from(d));
    return { workspace, run, destination, event, rows };
  }

  it('recovers only unclaimed, current sends with time and attempts left', async () => {
    const { run, destination, rows } = await setup();
    const now = new Date();
    const stalled = (id: string, destinationId: string) => ({
      id,
      destinationId,
      eventId: randomUUID(),
      status: 'sending' as const,
      routeVersion: 1,
      attempts: 7,
      lastAttemptAt: new Date(+now - 301000),
      createdAt: new Date(+now - hour),
    });
    await run(async (tx) => {
      for (const provider of ['n8n', 'zapier', 'discourse_workflows', 'chatgpt_workspace_agent']) {
        await tx.insert(schema.routineDestinations).values({
          id: provider,
          provider,
          url: 'example.org',
          topics: [],
          tokenEnc: Buffer.from('unused'),
        });
        await tx.insert(d).values(stalled(provider, provider));
      }
      await tx.insert(schema.routineDestinations).values({
        id: 'off',
        provider: 'n8n',
        url: 'example.org',
        topics: [],
        tokenEnc: Buffer.from('unused'),
        disabledAt: now,
      });
      await tx
        .insert(d)
        .values([
          stalled('claude', destination.id),
          { ...stalled('changed', 'n8n'), routeVersion: 0 },
          stalled('disabled', 'off'),
          { ...stalled('exhausted', 'n8n'), attempts: 8 },
          { ...stalled('expired', 'n8n'), createdAt: new Date(+now - 14 * 24 * hour) },
          { ...stalled('claimed', 'n8n'), consumedAt: now },
          { ...stalled('crashed_test', 'zapier'), test: true },
          { ...stalled('busy', 'n8n'), lastAttemptAt: new Date(+now - 299000) },
        ]);
    });
    const due = await run((tx) => sweepRoutines(tx, now));
    expect(due.map((r) => r.id).sort()).toEqual(['discourse_workflows', 'n8n', 'zapier']);
    const all = new Map((await rows()).map((row) => [row.id, row]));
    for (const { id } of due)
      expect(all.get(id)).toMatchObject({
        status: 'pending',
        nextAttemptAt: now,
        finishedAt: null,
        errorCode: null,
        attempts: 7,
      });
    for (const id of [
      'claude',
      'chatgpt_workspace_agent',
      'changed',
      'disabled',
      'exhausted',
      'expired',
      'crashed_test',
    ])
      expect(all.get(id)).toMatchObject({
        status: 'failed',
        errorCode: 'outcome_unknown',
        finishedAt: now,
      });
    expect(all.get('claimed')).toMatchObject({
      status: 'success',
      errorCode: null,
      finishedAt: now,
    });
    expect(all.get('busy')?.status).toBe('sending');
  });

  it('expires held claims even while billing is capped and leaves old Claude retries alone', async () => {
    const { run, workspace, destination, rows } = await setup();
    const now = new Date();
    await db.superuser.query(
      'update workspace_settings set plan_included_events = 0, usage_cap_events = 0 where workspace_id = $1',
      [workspace],
    );
    await run(async (tx) => {
      await tx.insert(schema.routineDestinations).values({
        id: 'zap',
        provider: 'zapier',
        url: 'Zapier',
        topics: [],
        tokenEnc: Buffer.from('unused'),
      });
      const createdAt = new Date(+now - 15 * 24 * hour);
      await tx.insert(d).values([
        {
          id: 'held',
          destinationId: 'zap',
          eventId: randomUUID(),
          createdAt,
          usageHeldAt: createdAt,
        },
        { id: 'test', destinationId: 'zap', eventId: 'test_old', test: true, createdAt },
        {
          id: 'failed',
          destinationId: destination.id,
          eventId: 'old',
          createdAt,
          status: 'failed',
          attempts: 1,
        },
      ]);
      await retryRoutine(tx, destination.id, 'old', actor);
      await sweepRoutines(tx, now, 'polar');
    });
    expect((await rows()).find((r) => r.id === 'held')).toMatchObject({
      status: 'failed',
      errorCode: 'claim_expired',
      attempts: 0,
    });
    expect((await rows()).find((r) => r.id === 'test')?.status).toBe('pending');
    expect((await rows()).find((r) => r.id === 'failed')?.status).toBe('pending');
  });

  it.each([false, true])(
    'finds late commits behind a swept event (topic edit: %s)',
    async (edit) => {
      const { run, destination, event, rows } = await setup();
      const inserted = barrier();
      const release = barrier();
      const late = run(async (tx) => {
        const row = await recordEvent(tx, {
          topic: 'member.created',
          data: { member_id: randomUUID(), sources: ['github'] },
        });
        inserted.resolve();
        await release.promise;
        return row;
      });
      await inserted.promise;
      let later: Awaited<ReturnType<typeof event>>;
      try {
        later = await event();
        await run((tx) => scanRoutineEvents(tx));
        if (edit)
          await run((tx) =>
            updateRoutine(
              tx,
              destination.id,
              { topics: ['member.created', 'member.updated'] },
              actor,
            ),
          );
      } finally {
        release.resolve();
      }
      const earlier = await late;
      await run((tx) => scanRoutineEvents(tx));
      expect((await rows()).map((r) => r.eventId).sort()).toEqual([earlier.id, later.id].sort());
    },
  );

  it.each([false, true])(
    'preserves unswept old topics when widening (wildcard: %s)',
    async (wildcard) => {
      const { run, destination, event, rows } = await setup();
      const old = await event();
      const update = () =>
        run((tx) =>
          recordEvent(tx, {
            topic: 'member.updated',
            data: { member_id: randomUUID(), changed: ['tags'] },
          }),
        );
      const excluded = await update();
      await run((tx) =>
        updateRoutine(
          tx,
          destination.id,
          { topics: wildcard ? '*' : ['member.created', 'member.updated'] },
          actor,
        ),
      );
      const added = await update();
      await run((tx) => scanRoutineEvents(tx));
      expect((await rows()).map((r) => r.eventId).sort()).toEqual([old.id, added.id].sort());
      expect((await rows()).some((r) => r.eventId === excluded.id)).toBe(false);
      // Narrowing must not reset the remaining topic; re-adding must not replay the gap.
      await run((tx) => updateRoutine(tx, destination.id, { topics: ['member.created'] }, actor));
      const retained = await event();
      const gap = await update();
      await run((tx) =>
        updateRoutine(tx, destination.id, { topics: ['member.created', 'member.updated'] }, actor),
      );
      await run((tx) => scanRoutineEvents(tx));
      expect((await rows()).map((r) => r.eventId)).toContain(retained.id);
      expect((await rows()).map((r) => r.eventId)).not.toContain(gap.id);
    },
  );

  it('limits concurrent claims from overlapping sweeps, including the exact hour boundary', async () => {
    const { run, event, rows } = await setup();
    for (let i = 0; i < 32; i++) await event();
    const now = new Date(Date.now() + 1000);
    await Promise.all([run((tx) => sweepRoutines(tx, now)), run((tx) => sweepRoutines(tx, now))]);
    const send = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
    const queued = await rows();
    // Stale queued jobs must be checked at claim time, regardless of what a sweep returned.
    await Promise.all(queued.map((r) => deliverRoutine(run, r.id, { now, fetch: send })));
    expect(send).toHaveBeenCalledTimes(30);
    const waiting = (await rows()).filter((r) => r.status === 'pending');
    expect(waiting).toHaveLength(2);
    expect(waiting.every((r) => r.attempts === 0)).toBe(true);
    const id = waiting[0]?.id;
    if (!id) throw new Error('Missing waiting delivery');
    await deliverRoutine(run, id, { now: new Date(+now + hour - 1), fetch: send });
    expect(send).toHaveBeenCalledTimes(30);
    await deliverRoutine(run, id, { now: new Date(+now + hour), fetch: send });
    expect(send).toHaveBeenCalledTimes(31);
    await deliverRoutine(run, id, { now: new Date(+now + hour), fetch: send });
    expect(send).toHaveBeenCalledTimes(31);
  });

  it('counts consecutive failures in attempt order and clears them after a successful retry', async () => {
    const { run, destination } = await setup();
    const read = () => run((tx) => routineDestination(tx, destination.id));
    const now = Date.now();
    const attempt = (status: 'success' | 'failed' | 'pending', second: number) => ({
      id: `rd_${randomUUID()}`,
      destinationId: destination.id,
      eventId: `test_${randomUUID()}`,
      status,
      attempts: 1,
      createdAt: new Date(now + second * 1000),
      lastAttemptAt: new Date(now + second * 1000),
      finishedAt: status === 'pending' ? null : new Date(now + second * 1000),
      errorCode: status === 'success' ? null : 'http_503',
    });
    await run((tx) =>
      tx
        .insert(d)
        .values([
          attempt('failed', 1),
          attempt('success', 2),
          attempt('failed', 3),
          attempt('pending', 4),
        ]),
    );
    expect(await read()).toMatchObject({ recentFailures: 2, lastAttemptStatus: 'failed' });
    await run((tx) =>
      tx.insert(d).values([
        { ...attempt('success', 5), attempts: 2, createdAt: new Date(now) },
        { ...attempt('pending', 6), status: 'sending', errorCode: null },
        { ...attempt('pending', 7), status: 'skipped', errorCode: 'filtered' },
      ]),
    );
    expect(await read()).toMatchObject({
      status: 'active',
      recentFailures: 0,
      lastAttemptStatus: 'success',
      failureReason: null,
    });
  });

  it('counts repeated HTTP attempts separately', async () => {
    const { run, event, destination, rows } = await setup();
    await event();
    const now = new Date(Date.now() + 1000);
    await run((tx) => sweepRoutines(tx, now));
    const first = (await rows())[0];
    if (!first) throw new Error('Missing retry delivery');
    const send = vi.fn<typeof fetch>(async () => new Response(null, { status: 503 }));
    await deliverRoutine(run, first.id, { now, fetch: send });
    await deliverRoutine(run, first.id, { now: new Date(+now + 30_000), fetch: send });
    expect(send).toHaveBeenCalledTimes(2);
    expect((await rows())[0]?.attemptTimes).toHaveLength(2);
    // Another 28 attempted deliveries fill the remaining budget. They model
    // pre-upgrade and synchronous sends, which have only last_attempt_at.
    await run(async (tx) => {
      for (let i = 0; i < 28; i++)
        await tx.insert(d).values({
          id: `rd_${randomUUID()}`,
          destinationId: destination.id,
          eventId: `test_${randomUUID()}`,
          status: 'success',
          attempts: 1,
          lastAttemptAt: now,
          finishedAt: now,
        });
    });
    await event();
    expect(await run((tx) => sweepRoutines(tx, new Date(+now + 60_000)))).toEqual([]);
    await deliverRoutine(run, first.id, { now: new Date(+now + 90_000), fetch: send });
    expect(send).toHaveBeenCalledTimes(2);
    // The first attempt ages out independently of the second one.
    expect(await run((tx) => sweepRoutines(tx, new Date(+now + hour)))).toHaveLength(2);
  });

  it('does not charge a notice filtered before HTTP against the hourly allowance', async () => {
    const { run, destination, event, rows } = await setup();
    const excluded = await event();
    const now = new Date(Date.now() + 1000);
    await run((tx) => sweepRoutines(tx, now));
    await run((tx) =>
      updateRoutine(
        tx,
        destination.id,
        { filters: { 'member.created': { source: 'slack' } } },
        actor,
      ),
    );
    await run(async (tx) => {
      for (let i = 0; i < 29; i++)
        await tx.insert(d).values({
          id: `rd_${randomUUID()}`,
          destinationId: destination.id,
          eventId: `test_${randomUUID()}`,
          status: 'success',
          attempts: 1,
          lastAttemptAt: now,
          finishedAt: now,
        });
    });
    const filtered = (await rows()).find((r) => r.eventId === excluded.id);
    if (!filtered) throw new Error('Missing filtered delivery');
    const send = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
    await deliverRoutine(run, filtered.id, { now, fetch: send });
    expect(send).not.toHaveBeenCalled();
    expect((await rows()).find((r) => r.id === filtered.id)).toMatchObject({
      status: 'skipped',
      errorCode: 'filtered',
    });
    await run((tx) =>
      recordEvent(tx, {
        topic: 'member.created',
        data: { member_id: randomUUID(), sources: ['slack'] },
      }),
    );
    const due = await run((tx) => sweepRoutines(tx, now));
    expect(due).toHaveLength(1);
    const id = due[0]?.id;
    if (!id) throw new Error('Missing due delivery');
    await deliverRoutine(run, id, { now, fetch: send });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('pauses backlog expiry across a usage-cap hold and resumes with pacing', async () => {
    const { run, workspace, event, rows } = await setup();
    for (let i = 0; i < 32; i++) await event();
    const now = new Date(Date.now() + 1000);
    await db.superuser.query(
      'update workspace_settings set plan_included_events = 0, usage_cap_events = 0 where workspace_id = $1',
      [workspace],
    );
    expect(await run((tx) => sweepRoutines(tx, now, 'polar'))).toEqual([]);
    const later = new Date(+now + 25 * hour);
    expect(await run((tx) => sweepRoutines(tx, later, 'polar'))).toEqual([]);
    expect((await rows()).every((r) => r.status === 'pending' && r.attempts === 0)).toBe(true);
    await run((tx) => tx.update(schema.workspaceSettings).set({ usageCapEvents: null }));
    expect(await run((tx) => sweepRoutines(tx, later, 'polar'))).toHaveLength(30);
    const send = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
    await Promise.all(
      (await rows()).map((r) =>
        deliverRoutine(run, r.id, { now: later, billing: 'polar', fetch: send }),
      ),
    );
    expect(send).toHaveBeenCalledTimes(30);
    const waiting = (await rows()).find((r) => r.status === 'pending');
    if (!waiting) throw new Error('Missing waiting delivery');
    // Releasing twice must not extend the deadline twice. A stale queued job
    // also checks expiry, even if no sweep ran after the remaining day elapsed.
    await run((tx) => sweepRoutines(tx, later, 'polar'));
    await deliverRoutine(run, waiting.id, { now: new Date(+later + 25 * hour), fetch: send });
    expect(send).toHaveBeenCalledTimes(30);
    expect((await rows()).find((r) => r.id === waiting.id)).toMatchObject({
      status: 'skipped',
      errorCode: 'backlog_expired',
    });
  });
});
