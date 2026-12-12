import { randomBytes, randomUUID } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  seedWorkspaceWithPersonalData,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createConnection } from '../src/connections.js';
import { createSink, deliverSink, type SinkRuntime } from '../src/sinks.js';
import { sinkJobs } from '../src/sinks-jobs.js';

describe.skipIf(databaseUrl() === null)('sink erasure while movement is capped', () => {
  let t: TestDatabase;
  const now = () => new Date('2026-09-25T00:00:00Z');
  const connectorFor = () =>
    createPieceConnector(pieceMapping('hubspot'), {}) as unknown as Connector;
  const ok = () => ({
    ok: true as const,
    result: { status: 200, body: { results: [{ id: 'far-copy' }] } },
    store: {},
  });
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `sink-cap:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  async function fixture(kind: 'member' | 'organisation') {
    // A one-person organisation is sent only with personal data in events on.
    const ws = await (kind === 'organisation' ? seedWorkspaceWithPersonalData : seedWorkspace)(
      t.system,
    );
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:hubspot',
          config: { connector: 'piece:hubspot' },
          credentials: { access_token: 'test-token' },
        },
        connectorFor(),
      ),
    );
    const sink = await t.db.tenant(ws, (tx) =>
      createSink(tx, {
        name: 'Capped sink',
        mapping: kind === 'member' ? 'hubspot' : 'hubspot-companies',
        connectionId: connection.id,
      }),
    );
    const subject = await t.db.tenant(ws, async (tx) => {
      await tx
        .update(schema.sinks)
        .set({ enabled: true, verifiedAt: now() })
        .where(eq(schema.sinks.id, sink.id));
      if (kind === 'member') {
        const [member] = await tx.insert(schema.members).values({}).returning();
        if (!member) throw new Error('Missing member');
        return { subjectKind: kind, memberId: member.id };
      }
      const [org] = await tx
        .insert(schema.organisations)
        .values({
          key: 'domain:acme.test',
          kind: 'email_domain',
          name: 'Acme',
          domain: 'acme.test',
        })
        .returning();
      if (!org) throw new Error('Missing organisation');
      return { subjectKind: kind, organisationId: org.id };
    });
    const insert = async (
      action: 'upsert' | 'merge' | 'redact' | 'dissolve',
      extra: Partial<typeof schema.sinkDeliveries.$inferInsert> = {},
    ) => {
      const [row] = await t.db.tenant(ws, (tx) =>
        tx
          .insert(schema.sinkDeliveries)
          .values({ sinkId: sink.id, eventId: randomUUID(), ...subject, action, ...extra })
          .returning(),
      );
      if (!row) throw new Error('Missing delivery');
      return row;
    };
    const cap = () =>
      t.superuser.query(
        'update workspace_settings set plan_included_events = 0, usage_cap_events = 0 where workspace_id = $1',
        [ws],
      );
    const read = async (id: string) =>
      t.db.tenant(
        ws,
        async (tx) =>
          (
            await tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, id))
          )[0],
      );
    const payload = (deliveryId: string) => ({
      workspaceId: ws,
      sinkId: sink.id,
      deliveryId,
      subjectId: subject.memberId ?? subject.organisationId,
    });
    const enqueue = vi.fn(async () => randomUUID());
    const ctx: JobContext = {
      jobId: randomUUID(),
      jobName: 'sync.deliver',
      db: t.db,
      now,
      log: () => {},
      enqueue,
    };
    return {
      ws,
      sinkId: sink.id,
      connectionId: connection.id,
      insert,
      cap,
      read,
      payload,
      ctx,
      enqueue,
    };
  }

  it.each(['member', 'organisation'] as const)(
    '%s cleanup supersedes capped pending changes without sending or charging them',
    async (kind) => {
      const f = await fixture(kind);
      await f.insert('upsert', { status: 'sent', attempts: 1, sentAt: now() });
      const pending = await f.insert('upsert');
      const expired = await f.insert(kind === 'member' ? 'merge' : 'upsert', {
        attempts: 1,
        leasedUntil: new Date(now().getTime() - 1000),
        nextAttemptAt: new Date(now().getTime() + 3_600_000),
      });
      const otherSink = await t.db.tenant(f.ws, (tx) =>
        createSink(tx, {
          name: 'Other sink',
          mapping: kind === 'member' ? 'hubspot' : 'hubspot-companies',
          connectionId: f.connectionId,
        }),
      );
      const otherSubjectId = await t.db.tenant(f.ws, async (tx) => {
        const [member] = await tx.insert(schema.members).values({}).returning();
        if (!member) throw new Error('Missing other member');
        return member.id;
      });
      const elsewhere = await f.insert('upsert', { sinkId: otherSink.id });
      const unrelated = await f.insert(
        'upsert',
        kind === 'member' ? { memberId: otherSubjectId } : { organisationId: randomUUID() },
      );
      const cleanup = await f.insert(kind === 'member' ? 'redact' : 'dissolve');
      const later = await f.insert('upsert');
      const invoke = vi.fn(async () => ok());
      const job = sinkJobs({ connectorFor, invoke, billingMode: 'polar', now }).deliver;
      await f.cap();
      await job.run(f.payload(pending.id), f.ctx);
      expect(invoke).not.toHaveBeenCalled();
      expect(f.enqueue).toHaveBeenCalledTimes(1);
      expect(await f.read(pending.id)).toMatchObject({ status: 'pending', attempts: 0 });
      f.enqueue.mockClear();

      await job.run(f.payload(cleanup.id), f.ctx);
      expect(await f.read(cleanup.id)).toMatchObject({ status: 'sent', attempts: 1 });
      expect(await f.read(pending.id)).toMatchObject({ status: 'skipped', attempts: 0 });
      expect(await f.read(expired.id)).toMatchObject({
        status: 'skipped',
        attempts: 1,
        leasedUntil: null,
        nextAttemptAt: null,
      });
      expect(await f.read(later.id)).toMatchObject({ status: 'pending', attempts: 0 });
      expect(await f.read(elsewhere.id)).toEqual(elsewhere);
      expect(await f.read(unrelated.id)).toEqual(unrelated);
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(f.enqueue).not.toHaveBeenCalled();

      await job.run(f.payload(pending.id), f.ctx);
      expect(f.enqueue).not.toHaveBeenCalled();
      // Ordinary work is still capped, including work after a dissolution.
      await job.run(f.payload(later.id), f.ctx);
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(await f.read(later.id)).toMatchObject({ status: 'pending', attempts: 0 });
      await t.db.tenant(f.ws, (tx) =>
        tx.update(schema.workspaceSettings).set({ usageCapEvents: null }),
      );
      await job.run(f.payload(pending.id), f.ctx);
      expect(invoke).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['member', 'organisation'] as const)(
    'recovers a %s cleanup behind a full page of capped writes',
    async (kind) => {
      const f = await fixture(kind);
      const backlogTime = new Date(now().getTime() - 120_000);
      await t.db.tenant(f.ws, async (tx) => {
        const [other] =
          kind === 'member'
            ? await tx.insert(schema.members).values({}).returning({ id: schema.members.id })
            : await tx
                .insert(schema.organisations)
                .values({
                  key: 'domain:backlog.test',
                  kind: 'email_domain',
                  name: 'Backlog',
                  domain: 'backlog.test',
                })
                .returning({ id: schema.organisations.id });
        if (!other) throw new Error('Missing backlog subject');
        const otherSubject =
          kind === 'member' ? { memberId: other.id } : { organisationId: other.id };
        await tx.insert(schema.sinkDeliveries).values(
          Array.from({ length: 201 }, () => ({
            sinkId: f.sinkId,
            eventId: randomUUID(),
            subjectKind: kind,
            ...otherSubject,
            action: 'upsert' as const,
            createdAt: backlogTime,
          })),
        );
      });
      const cleanup = await f.insert(kind === 'member' ? 'redact' : 'dissolve', {
        createdAt: new Date(now().getTime() - 60_000),
      });
      const invoke = vi.fn(async () => ok());
      const jobs = sinkJobs({ connectorFor, invoke, billingMode: 'polar', now });
      const retry = () => jobs.retry.run({ workspaceId: f.ws }, f.ctx);
      await f.cap();
      await retry();
      expect(f.enqueue).toHaveBeenCalledTimes(1);
      expect(f.enqueue).toHaveBeenCalledWith(
        jobs.deliver,
        expect.objectContaining({ deliveryId: cleanup.id }),
      );
      await jobs.deliver.run(f.payload(cleanup.id), f.ctx);
      await jobs.deliver.run(f.payload(cleanup.id), f.ctx);
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(await f.read(cleanup.id)).toMatchObject({ status: 'sent', attempts: 1 });
      f.enqueue.mockClear();
      await retry();
      expect(f.enqueue).not.toHaveBeenCalled();
      await t.db.tenant(f.ws, (tx) =>
        tx.update(schema.workspaceSettings).set({ usageCapEvents: null }),
      );
      await retry();
      // Only the first of the 201 writes for this subject is a recovery head.
      expect(f.enqueue).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['member', 'organisation'] as const)(
    '%s cleanup preserves an earlier cleanup and its retry ordering',
    async (kind) => {
      const f = await fixture(kind);
      const action = kind === 'member' ? 'redact' : 'dissolve';
      const earlier = await f.insert(action, { nextAttemptAt: new Date(now().getTime() + 60000) });
      const cleanup = await f.insert(action);
      const invoke = vi.fn(async () => ok());
      await f.cap();
      await sinkJobs({ connectorFor, invoke, billingMode: 'polar', now }).deliver.run(
        f.payload(cleanup.id),
        f.ctx,
      );
      expect(await f.read(earlier.id)).toEqual(earlier);
      expect(await f.read(cleanup.id)).toMatchObject({ status: 'pending', attempts: 0 });
      expect(invoke).not.toHaveBeenCalled();
      expect(f.enqueue).toHaveBeenCalledWith(expect.anything(), f.payload(cleanup.id), {
        startAfter: 60,
      });
    },
  );

  it.each(['member', 'organisation'] as const)(
    '%s cleanup waits for an active vendor write before clearing the far copy',
    async (kind) => {
      const f = await fixture(kind);
      const pending = await f.insert('upsert');
      let entered = () => {};
      let release = () => {};
      const called = new Promise<void>((done) => {
        entered = done;
      });
      const held = new Promise<void>((done) => {
        release = done;
      });
      const invoke = vi.fn(async () => {
        entered();
        await held;
        return ok();
      });
      const runtime: SinkRuntime = { connectorFor, invoke, billingMode: 'polar', now };
      const active = deliverSink(t.db, f.ws, pending.id, runtime);
      let cleanup: Awaited<ReturnType<typeof f.insert>> | undefined;
      try {
        await Promise.race([
          called,
          active.then(() => {
            throw new Error('Vendor was not called');
          }),
        ]);
        const claimed = await f.read(pending.id);
        cleanup = await f.insert(kind === 'member' ? 'redact' : 'dissolve');
        await f.cap();
        await sinkJobs(runtime).deliver.run(f.payload(cleanup.id), f.ctx);
        expect(await f.read(pending.id)).toEqual(claimed);
        expect(await f.read(cleanup.id)).toMatchObject({ status: 'pending', attempts: 0 });
        expect(invoke).toHaveBeenCalledTimes(1);
        expect(f.enqueue).toHaveBeenCalledTimes(1);
      } finally {
        release();
        await active;
      }
      if (!cleanup) throw new Error('Missing cleanup');
      await sinkJobs(runtime).deliver.run(f.payload(cleanup.id), f.ctx);
      expect(await f.read(cleanup.id)).toMatchObject({ status: 'sent', attempts: 1 });
      expect(invoke).toHaveBeenCalledTimes(2);
    },
  );
});
