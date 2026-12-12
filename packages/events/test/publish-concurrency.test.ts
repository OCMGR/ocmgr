import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { databaseUrl, freshDatabase, type TestDatabase } from '../../db/test/harness.js';
import { assertEventRetryable, ErasedEventRetryError } from '../src/availability.js';
import { getEvent, markPublished, recordEvent } from '../src/log.js';
import type { EventsClient } from '../src/outpost.js';
import { publishChunk, publishEvent, type TenantRunner } from '../src/publish.js';
import { redactedEventPayload, redactOutboundEvents } from '../src/redaction.js';
import { insertPublicationFixtures } from './publication-fixture.js';
import { seedDeliveryWorkspace } from './workspace.js';

function latch<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe.skipIf(databaseUrl() === null)('publishing after a concurrent row update', () => {
  let t: TestDatabase;
  let workspaceId: string;
  let run: TenantRunner;
  const at = new Date('2026-09-25T00:00:00Z');
  beforeAll(async () => {
    t = await freshDatabase();
    workspaceId = await seedDeliveryWorkspace(t);
    run = (fn) => t.db.tenant(workspaceId, fn);
  });
  afterAll(async () => t?.close());

  it('keeps partial erasures routable and checks both Outpost bodies', async () => {
    const memberId = randomUUID();
    const organisation = () =>
      run((tx) =>
        recordEvent(tx, {
          topic: 'organisation.created',
          organisationPrivacy: 'applied',
          organisationSubjectMemberId: memberId,
          data: {
            organisation_id: randomUUID(),
            kind: 'email_domain',
            key: 'domain:person.example',
            domain: 'person.example',
            name: 'Private name',
          },
        }),
      );
    const sent = await organisation();
    const waiting = await organisation();
    const publish = vi.fn<EventsClient['publish']>(async (input) => {
      if (input.id === sent.id)
        await t.db.redactor(workspaceId, (tx) => redactOutboundEvents(tx, [memberId], [], at));
    });
    const client = { publish } as unknown as EventsClient;
    expect(await publishEvent(run, workspaceId, sent.id, client)).toEqual({ status: 'published' });
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0]?.[0].data).toHaveProperty('domain', 'person.example');
    expect(JSON.stringify(publish.mock.calls.slice(1))).not.toContain('person.example');
    for (const id of [sent.id, `${sent.id}.commonroom`])
      await expect(run((tx) => assertEventRetryable(tx, id))).rejects.toBeInstanceOf(
        ErasedEventRetryError,
      );
    expect(await publishEvent(run, workspaceId, waiting.id, client)).toEqual({
      status: 'published',
    });
    expect(publish).toHaveBeenCalledTimes(2);
    expect(await run((tx) => getEvent(tx, waiting.id))).toMatchObject({ redactedAt: null });
    for (const id of [waiting.id, `${waiting.id}.commonroom`])
      await expect(run((tx) => assertEventRetryable(tx, id))).resolves.toBeUndefined();
    expect(JSON.stringify(publish.mock.calls.slice(1))).not.toContain('Private name');
  });

  it('uses the current row when erasure finishes during delivery setup', async () => {
    const memberId = randomUUID();
    const event = await run((tx) =>
      recordEvent(tx, {
        topic: 'member.created',
        data: { member_id: memberId, sources: ['github'], profile: { name: 'Private name' } },
      }),
    );
    const bodies: Record<string, unknown>[] = [];
    const publishCurrent: NonNullable<EventsClient['publishCurrent']> = async (_ws, read) => {
      if (!bodies.length)
        await t.db.redactor(workspaceId, (tx) => redactOutboundEvents(tx, [memberId], [], at));
      const input = await read();
      if (!input) return null;
      bodies.push(input.data);
    };
    const client = { publishCurrent } as EventsClient;
    expect(await publishEvent(run, workspaceId, event.id, client)).toEqual({ status: 'published' });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toHaveProperty('redacted_at', at.toISOString());
    expect(JSON.stringify(bodies)).not.toContain('Private name');
  });

  it('checks pre-upgrade partial cleanup shapes against erasure history in their own workspace', async () => {
    const ws = await seedDeliveryWorkspace(t);
    const ids = [randomUUID(), randomUUID(), randomUUID()] as const;
    // An already-published row inserted directly models an attempt with no
    // retained original body to check against Outpost.
    await t.db.tenant(ws, (tx) =>
      insertPublicationFixtures(tx, [
        { id: ids[0], topic: 'organisation.updated', payload: {}, publishedAt: new Date() },
        {
          id: ids[1],
          topic: 'activity.created',
          payload: { ref: '/t/-/23/2' },
          publishedAt: new Date(),
        },
        {
          id: ids[2],
          topic: 'activity.created',
          payload: { ref: 'issue:2' },
          publishedAt: new Date(),
        },
      ]),
    );
    const retry = (id: string) => t.db.tenant(ws, (tx) => assertEventRetryable(tx, id));
    const audit = (workspace: string) =>
      t.db.tenant(workspace, (tx) =>
        tx.execute(sql`insert into audit_events(actor_type, action, subjects)
        values ('user','member.redacted',jsonb_build_object('memberId', gen_random_uuid()))`),
      );
    await audit(workspaceId);
    for (const id of ids) await expect(retry(id)).resolves.toBeUndefined();
    await audit(ws);
    for (const id of ids.slice(0, 2))
      await expect(retry(id)).rejects.toBeInstanceOf(ErasedEventRetryError);
    await expect(retry(ids[2])).resolves.toBeUndefined();
  });

  it.each(['manual', 'automatic', 'chunk'] as const)(
    'uses the erased payload when the %s publisher waited for erasure to commit',
    async (mode) => {
      const memberId = randomUUID();
      const event = await run((tx) =>
        recordEvent(tx, {
          topic: 'member.created',
          data: { member_id: memberId, sources: ['github'], profile: { name: 'Private name' } },
        }),
      );
      const before = await run((tx) => getEvent(tx, event.id));
      if (!before) throw new Error('Missing test event');
      const locked = latch<number>();
      const release = latch<void>();
      const erasure = t.db.redactor(workspaceId, async (tx) => {
        const pid = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        await redactOutboundEvents(tx, [memberId], [], at);
        locked.resolve(Number(pid.rows[0]?.pid));
        await release.promise;
      });
      const blocker = await locked.promise;
      const publish = vi.fn(async () => {});
      const publishing =
        mode === 'chunk'
          ? publishChunk(run, workspaceId, [event.id], { publish } as unknown as EventsClient, {
              automaticJobId: randomUUID(),
            }).then((outcomes) => outcomes.get(event.id))
          : publishEvent(run, workspaceId, event.id, { publish } as unknown as EventsClient, {
              ...(mode === 'automatic' ? { automaticJobId: randomUUID() } : {}),
            });
      try {
        // Prove the attempt statement (including the chunk locking CTE) is waiting on
        // erasure's row lock, without relying on a scheduling delay.
        await expect
          .poll(async () => {
            const result = await t.superuser.query<{ blocked: boolean }>(
              'select exists(select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))) as blocked',
              [blocker],
            );
            return result.rows[0]?.blocked;
          })
          .toBe(true);
      } finally {
        release.resolve();
        await erasure;
      }
      expect(await publishing).toEqual({ status: 'published' });
      expect(publish).toHaveBeenCalledExactlyOnceWith({
        id: event.id,
        workspaceId,
        topic: 'member.created',
        occurredAt: before.occurredAt,
        createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/),
        data: redactedEventPayload(before.payload, at),
      });
    },
  );

  it('reports already published if another publisher commits while the attempt waits', async () => {
    const event = await run((tx) =>
      recordEvent(tx, {
        topic: 'member.redacted',
        data: { member_id: randomUUID(), identity_ids: [] },
      }),
    );
    const locked = latch<number>();
    const release = latch<void>();
    const completion = run(async (tx) => {
      const pid = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      await markPublished(tx, event.id, at);
      locked.resolve(Number(pid.rows[0]?.pid));
      await release.promise;
    });
    const blocker = await locked.promise;
    const publish = vi.fn(async () => {});
    const publishing = publishEvent(
      run,
      workspaceId,
      event.id,
      { publish } as unknown as EventsClient,
      {
        automaticJobId: randomUUID(),
      },
    );
    try {
      await expect
        .poll(async () => {
          const result = await t.superuser.query<{ blocked: boolean }>(
            'select exists(select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))) as blocked',
            [blocker],
          );
          return result.rows[0]?.blocked;
        })
        .toBe(true);
    } finally {
      release.resolve();
      await completion;
    }
    expect(await publishing).toEqual({ status: 'already_published' });
    expect(publish).not.toHaveBeenCalled();
  });
});
