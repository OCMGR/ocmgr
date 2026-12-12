import { lockWorkspace, schema } from '@ocmgr/db';
import {
  createWorker,
  DEAD_LETTER_QUEUE,
  defineJob,
  defineSystemJob,
  type JobDefinition,
  type Worker,
} from '@ocmgr/jobs';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { auditErasureRefusal, isDryRunArgs } from '../src/erasure-audit.js';
import { MemberErasedError } from '../src/errors.js';
import { addNote } from '../src/notes.js';
import { redactMember } from '../src/redact.js';

describe.skipIf(databaseUrl() === null)('job erasure refusal audit', () => {
  let t: TestDatabase;
  let worker: Worker;
  let retrying: Worker | undefined;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await worker?.stop();
    await retrying?.stop();
    await t?.close();
  });
  it('writes no refusal row for a dry run, and one for the same call made for real', async () => {
    const ws = await seedWorkspace(t.system);
    const member = await t.db.tenant(ws, async (tx) => seedIdentity(tx, await seedConnection(tx)));
    const erased = await redactMember(t.db, ws, { memberId: member.memberId, reason: 'dry' });
    const error = new MemberErasedError(member.memberId, erased.redactedAt);
    const run = <T>(fn: (tx: Parameters<typeof addNote>[0]) => Promise<T>) => t.db.tenant(ws, fn);
    const context = { actor: { type: 'user' as const }, surface: 'rest' as const, path: 'x' };
    expect(await auditErasureRefusal(run, error, { ...context, dryRun: true })).toBe(false);
    const refused = () =>
      t.db.tenant(ws, (tx) =>
        tx
          .select()
          .from(schema.auditEvents)
          .where(eq(schema.auditEvents.action, 'member.write_refused')),
      );
    expect(await refused()).toHaveLength(0);
    expect(await auditErasureRefusal(run, error, context)).toBe(true);
    expect(await refused()).toHaveLength(1);
  });

  it('reads a dry run off either spelling of a tool argument, and only a true', () => {
    expect(isDryRunArgs({ dry_run: true })).toBe(true);
    expect(isDryRunArgs({ dryRun: true })).toBe(true);
    expect(isDryRunArgs({ dry_run: 'true' })).toBe(false);
    expect(isDryRunArgs({ dry_run: false })).toBe(false);
    expect(isDryRunArgs(undefined)).toBe(false);
  });

  it('records one payload-free row after both tenant and system job transactions roll back', async () => {
    const ws = await seedWorkspace(t.system);
    const member = await t.db.tenant(ws, async (tx) => seedIdentity(tx, await seedConnection(tx)));
    const erased = await redactMember(t.db, ws, { memberId: member.memberId, reason: 'job test' });
    const shape = z.object({ workspaceId: z.uuid() });
    const write = async (tx: Parameters<typeof addNote>[0]) => {
      await lockWorkspace(tx);
      // This write must roll back too. A logger inside the guard would lose its audit.
      await tx.insert(schema.tags).values({ name: 'refused-payload' });
      await addNote(tx, {
        targetType: 'member',
        targetId: member.memberId,
        body: 'refused-payload',
        requestId: 'refused-payload',
      });
    };
    const tenant = defineJob({
      name: 'test.erasure_tenant',
      schema: shape,
      queue: { retryLimit: 0 },
      run: write,
    });
    const system = defineSystemJob({
      name: 'test.erasure_system',
      schema: shape,
      queue: { retryLimit: 0 },
      run: (payload) => t.db.tenant(payload.workspaceId, write),
    });
    const recorded: string[] = [];
    worker = createWorker({
      db: t.db,
      connectionString: t.url,
      jobs: [tenant, system] as unknown as JobDefinition<never>[],
      pollingIntervalSeconds: 1,
      onFailure: async (error, context) => {
        await auditErasureRefusal(
          (fn) =>
            t.db.tenant(context.workspaceId, async (tx) => {
              // Taking the same fence proves the failing transaction has released it.
              await lockWorkspace(tx);
              return fn(tx);
            }),
          error,
          { actor: { type: 'system', id: context.jobId }, surface: 'job', path: context.jobName },
        );
        recorded.push(context.jobId);
      },
    });
    await worker.start();
    const ids = [
      await worker.enqueue(tenant, { workspaceId: ws }),
      await worker.enqueue(system, { workspaceId: ws }),
    ];
    const deadline = Date.now() + 20000;
    while (recorded.length < 2 && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 100));
    expect(recorded.sort()).toEqual(ids.sort());
    await t.db.tenant(ws, async (tx) => {
      const rows = (await tx.select().from(schema.auditEvents)).filter(
        (r) => r.action === 'member.write_refused',
      );
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row).toMatchObject({
          actorType: 'system',
          before: null,
          after: null,
          subjects: { memberId: member.memberId, erased_at: erased.redactedAt, surface: 'job' },
        });
        expect(ids).toContain(row.actorId);
      }
      expect(rows.map((r) => (r.subjects as { path: string }).path).sort()).toEqual(
        [system.name, tenant.name].sort(),
      );
      expect(JSON.stringify(rows)).not.toContain('refused-payload');
      expect(await tx.select().from(schema.tags)).toEqual([]);
      expect(await tx.select().from(schema.notes)).toEqual([]);
    });
  });

  it('dead-letters an erased-member failure without retrying, so a retry cannot write a second row, and a failing audit hook never replaces the error', async () => {
    const ws = await seedWorkspace(t.system);
    const member = await t.db.tenant(ws, async (tx) => seedIdentity(tx, await seedConnection(tx)));
    await redactMember(t.db, ws, { memberId: member.memberId, reason: 'retry test' });
    const shape = z.object({ workspaceId: z.uuid(), hookFails: z.boolean() });
    let attempts = 0;
    const job = defineJob({
      name: 'test.erasure_retrying',
      schema: shape,
      // Retries on offer: a transient failure would get three more attempts.
      queue: { retryLimit: 3, retryDelay: 1 },
      run: async (tx) => {
        attempts++;
        await addNote(tx, {
          targetType: 'member',
          targetId: member.memberId,
          body: 'a retried refusal',
          requestId: `retry-${attempts}`,
        });
      },
    });
    const logged: { message: string; fields?: Record<string, unknown> }[] = [];
    const classified: unknown[] = [];
    retrying = createWorker({
      db: t.db,
      connectionString: t.url,
      jobs: [job] as unknown as JobDefinition<never>[],
      pollingIntervalSeconds: 1,
      log: (message, fields) => logged.push({ message, ...(fields ? { fields } : {}) }),
      isPermanent: (error) => {
        classified.push(error);
        return error instanceof MemberErasedError;
      },
      onFailure: async (error, context) => {
        const hookFails = (await retrying?.boss.getJobById(context.jobName, context.jobId))?.data as
          | { hookFails?: boolean }
          | undefined;
        if (hookFails?.hookFails) throw new Error('audit store unavailable');
        await auditErasureRefusal((fn) => t.db.tenant(context.workspaceId, fn), error, {
          actor: { type: 'system', id: context.jobId },
          surface: 'job',
          path: context.jobName,
        });
      },
    });
    await retrying.start();
    const deadBefore = (await retrying.boss.findJobs(DEAD_LETTER_QUEUE)).length;
    const first = await retrying.enqueue(job, { workspaceId: ws, hookFails: false });
    const second = await retrying.enqueue(job, { workspaceId: ws, hookFails: true });
    const deadline = Date.now() + 30000;
    while (
      (await retrying.boss.findJobs(DEAD_LETTER_QUEUE)).length < deadBefore + 2 &&
      Date.now() < deadline
    )
      await new Promise((resolve) => setTimeout(resolve, 200));
    // Wait past the retry delay: a retry, had there been one, would have run by now.
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(attempts).toBe(2);
    // The audit-hook failure must not replace the original typed refusal.
    // Classification gets the full error; retained logs get only a safe summary.
    expect(classified).toHaveLength(2);
    for (const error of classified) {
      expect(error).toBeInstanceOf(MemberErasedError);
      expect(error).toMatchObject({ memberId: member.memberId });
    }
    const dead = await retrying.boss.findJobs(DEAD_LETTER_QUEUE);
    expect(dead.length).toBe(deadBefore + 2);
    await t.db.tenant(ws, async (tx) => {
      const rows = (await tx.select().from(schema.auditEvents)).filter(
        (r) => r.action === 'member.write_refused',
      );
      // One row for the job whose hook worked, none for the one whose hook failed.
      expect(rows.map((r) => r.actorId)).toEqual([first]);
    });
    expect(
      logged
        .filter((l) => l.message === 'jobs: permanent failure, dead-lettering')
        .map((l) => ({
          id: l.fields?.job_id,
          error: l.fields?.error,
        })),
    ).toEqual(
      expect.arrayContaining([
        { id: first, error: 'Job execution failed; check the connection and retry.' },
        { id: second, error: 'Job execution failed; check the connection and retry.' },
      ]),
    );
    expect(logged.some((l) => l.message === 'jobs: failure hook failed')).toBe(true);
    expect(JSON.stringify(logged)).not.toContain(member.memberId);
    expect(JSON.stringify(logged)).not.toContain('audit store unavailable');
    expect(JSON.stringify(logged)).not.toContain('a retried refusal');
  });
});
