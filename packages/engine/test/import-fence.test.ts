import { randomUUID } from 'node:crypto';
import {
  heldGraphFence,
  lockMembers,
  lockWorkspace,
  schema,
  type TenantDb,
  type TenantTx,
} from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { heldVaultFence } from '@ocmgr/vault';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { type CsvRowMapper, importCsvBatch } from '../src/csv-upload.js';
import { pgError } from '../src/errors.js';
import {
  type InboundPrepare,
  lockSlackExportPages,
  pendingInbound,
  processInbound,
  recordInbound,
} from '../src/inbound.js';
import { FENCE_BUSY_DEFERRALS, inboundJobs, MEMBER_BUSY_EXCLUSIVE } from '../src/inbound-jobs.js';
import { IdentityMembershipChanged } from '../src/ingest-member-locks.js';
import {
  IngestFenceBusyError,
  ingestSavepoint,
  SegmentDefinitionWrite,
} from '../src/ingest-transaction.js';
import { redactMember } from '../src/redact.js';
import { importSlackExportBatch } from '../src/slack-export-upload.js';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
async function withinMemberBound<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('member contention exceeded 5000ms')), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
const observedAt = '2026-01-01T00:00:00.000Z';
const actor = { type: 'user' as const };
const mapRows: CsvRowMapper = (_config, _input, ctx) => ({
  columns: [],
  fragments: [
    {
      ...ctx,
      source: 'csv',
      externalId: 'UHUMAN',
      field: 'name',
      value: 'Person',
      verified: false,
    },
  ],
  activities: [],
  labels: [],
  stats: { identities: 1 },
});
type Kind = 'csv' | 'slack-export';
async function upload(
  tx: TenantTx,
  kind: Kind,
  id: string,
  batchId = 'a'.repeat(64),
  externalId = 'UHUMAN',
) {
  const base = { id, batchId, observedAt };
  return kind === 'csv'
    ? importCsvBatch(
        tx,
        { ...base, file: 'people.csv', headers: ['name'], rows: [['Person']] },
        actor,
        mapRows,
      )
    : importSlackExportBatch(
        tx,
        {
          ...base,
          kind: 'users',
          usersComplete: true,
          records: [{ id: externalId, name: 'Person', is_bot: false }],
        },
        actor,
      );
}

function messages(tx: TenantTx, id: string, batchId = 'b'.repeat(64)) {
  return importSlackExportBatch(
    tx,
    {
      id,
      batchId,
      observedAt,
      kind: 'messages',
      channel: { id: 'CTEST', name: 'general' },
      records: [
        { type: 'message', user: 'UHUMAN', ts: '1700000000.000001' },
        { type: 'message', user: 'UBOT', ts: '1700000000.000002' },
      ],
    },
    actor,
  );
}
const intake = async (tx: TenantTx, kind: Kind, id: string, batchId: string) =>
  kind === 'csv' ? upload(tx, kind, id, batchId) : messages(tx, id, batchId);

describe.skipIf(databaseUrl() === null)('shared import intake fence', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  async function setup(kind: Kind) {
    const ws = await seedWorkspace(t.system);
    return t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx, kind === 'csv' ? 'csv' : 'slack');
      await tx
        .update(schema.connections)
        .set({ config: { connector: kind, browserUpload: true } })
        .where(eq(schema.connections.id, connection));
      const identity = await seedIdentity(tx, connection, { externalId: 'UHUMAN' });
      return { ws, connection, ...identity };
    });
  }
  async function waiting(pid: () => number, locktype: 'transactionid' | 'advisory') {
    await vi.waitFor(
      async () => {
        const blocked = await t.superuser.query(
          'select 1 from pg_locks where pid=$1 and locktype=$2 and not granted',
          [pid(), locktype],
        );
        expect(blocked.rowCount).toBeGreaterThan(0);
      },
      { timeout: 5000 },
    );
  }

  // Sample the actual deferred backend while it runs: a one-second member
  // timeout must not pass merely because the outer watchdog allows five seconds.
  async function withoutLockWait<T>(tx: TenantTx, run: () => Promise<T>): Promise<T> {
    const { rows } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
    let done = false;
    const waits: unknown[] = [];
    const monitor = (async () => {
      while (!done) {
        const observed = await t.superuser.query(
          "select wait_event from pg_stat_activity where pid=$1 and wait_event_type='Lock'",
          [rows[0]?.pid],
        );
        waits.push(...observed.rows);
      }
    })();
    try {
      return await run();
    } finally {
      done = true;
      await monitor;
      expect(waits).toEqual([]);
    }
  }

  it.each(['csv', 'slack-export'] as const)(
    '%s imports on different connections proceed together',
    async (kind) => {
      const p = await setup(kind);
      const other = await t.db.tenant(p.ws, async (tx) => {
        const id = await seedConnection(tx, kind === 'csv' ? 'csv' : 'slack');
        await tx
          .update(schema.connections)
          .set({ config: { connector: kind, browserUpload: true } })
          .where(eq(schema.connections.id, id));
        return id;
      });
      const release = gate();
      let held = false;
      const first = t.db.tenant(p.ws, async (tx) => {
        await upload(tx, kind, p.connection);
        expect(await heldGraphFence(tx)).toBe('shared');
        held = true;
        await release.promise;
      });
      try {
        await vi.waitFor(() => expect(held).toBe(true), { timeout: 5000 });
        await t.db.tenant(p.ws, async (tx) => {
          await tx.execute(sql`set local lock_timeout = '200ms'`);
          expect((await upload(tx, kind, other)).duplicate).toBe(false);
        });
      } finally {
        release.release();
        await first;
      }
    },
  );

  it('rolls back CSV preview receipts, audit rows and the graph fence', async () => {
    const p = await setup('csv');
    await t.db.tenant(p.ws, async (tx) => {
      const result = await importCsvBatch(
        tx,
        {
          id: p.connection,
          batchId: 'a'.repeat(64),
          observedAt,
          dry_run: true,
          file: 'people.csv',
          headers: ['name'],
          rows: [['Person']],
        },
        actor,
        mapRows,
      );
      expect(result).toMatchObject({ dryRun: true, rows: 1, accounts: 1, duplicate: false });
      expect(result).not.toHaveProperty('inbound_event_id');
      expect(await heldGraphFence(tx)).toBeUndefined();
      expect(await tx.select({ id: schema.inboundEvents.id }).from(schema.inboundEvents)).toEqual(
        [],
      );
      expect(
        await tx
          .select({ id: schema.auditEvents.id })
          .from(schema.auditEvents)
          .where(eq(schema.auditEvents.action, 'csv_upload.accepted')),
      ).toEqual([]);
      // The rolled-back preview must not deduplicate the real upload.
      expect((await upload(tx, 'csv', p.connection)).duplicate).toBe(false);
      expect(await heldGraphFence(tx)).toBe('shared');
    });
  });

  it.each(['csv', 'slack-export'] as const)(
    '%s batches on the same connection (and Slack channel) proceed before the first commits',
    async (kind) => {
      const p = await setup(kind);
      if (kind === 'slack-export') await t.db.tenant(p.ws, (tx) => upload(tx, kind, p.connection));
      const release = gate();
      let held = false;
      const first = t.db.tenant(p.ws, async (tx) => {
        await intake(tx, kind, p.connection, 'b'.repeat(64));
        expect(await heldGraphFence(tx)).toBe('shared');
        held = true;
        await release.promise;
      });
      try {
        await vi.waitFor(() => expect(held).toBe(true), { timeout: 5000 });
        await t.db.tenant(p.ws, async (tx) => {
          await tx.execute(sql`set local statement_timeout = '2s'`);
          expect((await intake(tx, kind, p.connection, 'c'.repeat(64))).duplicate).toBe(false);
        });
      } finally {
        release.release();
        await first;
      }
    },
  );

  it.each(['csv', 'slack-export'] as const)(
    '%s deduplicates concurrent receipts at their unique key, not the connection lock',
    async (kind) => {
      const p = await setup(kind);
      if (kind === 'slack-export') await t.db.tenant(p.ws, (tx) => upload(tx, kind, p.connection));
      const release = gate();
      let held = false;
      let pid = 0;
      const first = t.db.tenant(p.ws, async (tx) => {
        const result = await intake(tx, kind, p.connection, 'b'.repeat(64));
        held = true;
        await release.promise;
        return result;
      });
      let second: Promise<Awaited<typeof first>> | undefined;
      try {
        await vi.waitFor(() => expect(held).toBe(true), { timeout: 5000 });
        second = t.db.tenant(p.ws, async (tx) => {
          await tx.execute(sql`set local statement_timeout = '10s'`);
          pid =
            (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows[0]?.pid ??
            0;
          return intake(tx, kind, p.connection, 'b'.repeat(64));
        });
        await waiting(() => pid, 'transactionid');
        const blocked = await t.superuser.query('select query from pg_stat_activity where pid=$1', [
          pid,
        ]);
        expect(blocked.rows[0]?.query).toContain('insert into "inbound_events"');
        release.release();
        const receipt = await first;
        expect(await second).toMatchObject({
          duplicate: true,
          inbound_event_id: receipt.inbound_event_id,
        });
        const audits = await t.db.tenant(p.ws, (tx) =>
          tx
            .select()
            .from(schema.auditEvents)
            .where(eq(schema.auditEvents.id, receipt.inbound_event_id ?? '')),
        );
        expect(audits).toHaveLength(1);
      } finally {
        release.release();
        await Promise.allSettled([first, ...(second ? [second] : [])]);
      }
    },
  );

  it.each(['csv', 'slack-export'] as const)(
    '%s permits FK readers but blocks credential/config/disable writers',
    async (kind) => {
      const p = await setup(kind);
      const release = gate();
      let held = false;
      const first = t.db.tenant(p.ws, async (tx) => {
        await upload(tx, kind, p.connection);
        held = true;
        await release.promise;
      });
      try {
        await vi.waitFor(() => expect(held).toBe(true), { timeout: 5000 });
        await t.db.tenant(p.ws, (tx) =>
          tx
            .select({ id: schema.connections.id })
            .from(schema.connections)
            .where(eq(schema.connections.id, p.connection))
            .for('key share', { noWait: true }),
        );
        // Also catches a hidden SHARE-to-NO-KEY-UPDATE upgrade in the users
        // census helper: an FK check alone would tolerate that upgrade.
        await t.db.tenant(p.ws, (tx) =>
          tx
            .select({ id: schema.connections.id })
            .from(schema.connections)
            .where(eq(schema.connections.id, p.connection))
            .for('share', { noWait: true }),
        );
        const writers = [
          { credentials: 'fixture' },
          { config: { connector: kind, browserUpload: false } },
          { status: 'paused' as const },
        ];
        for (const values of writers) {
          const error = await t.db
            .tenant(p.ws, async (tx) => {
              await tx.execute(sql`set local lock_timeout = '100ms'`);
              await tx
                .update(schema.connections)
                .set(values)
                .where(eq(schema.connections.id, p.connection));
            })
            .then(
              () => undefined,
              (error: unknown) => error,
            );
          expect(pgError(error)?.code).toBe('55P03');
        }
      } finally {
        release.release();
        await first;
      }
    },
  );

  it.each(['csv', 'slack-export'] as const)(
    '%s waits for credential/config/disable writers before reading the connection',
    async (kind) => {
      for (const values of [
        { credentials: 'fixture' },
        { config: { connector: kind, browserUpload: false } },
        { status: 'paused' as const },
      ]) {
        const p = await setup(kind);
        const release = gate();
        let held = false;
        const writer = t.db.tenant(p.ws, async (tx) => {
          await tx
            .update(schema.connections)
            .set(values)
            .where(eq(schema.connections.id, p.connection));
          held = true;
          await release.promise;
        });
        let pid = 0;
        let reader: Promise<unknown> | undefined;
        try {
          await vi.waitFor(() => expect(held).toBe(true), { timeout: 5000 });
          reader = t.db
            .tenant(p.ws, async (tx) => {
              await tx.execute(sql`set local statement_timeout = '10s'`);
              pid =
                (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows[0]
                  ?.pid ?? 0;
              return upload(tx, kind, p.connection);
            })
            .then(
              () => undefined,
              (error: unknown) => error,
            );
          await waiting(() => pid, 'transactionid');
          const blocked = await t.superuser.query(
            'select query from pg_stat_activity where pid=$1',
            [pid],
          );
          expect(blocked.rows[0]?.query).toContain('"connections"');
          expect(blocked.rows[0]?.query).toContain('for share');
          release.release();
          await writer;
          const error = await reader;
          if ('config' in values)
            expect(error).toMatchObject({ message: expect.stringContaining('browser uploads') });
          else expect(error).toBeUndefined();
        } finally {
          release.release();
          await Promise.allSettled([writer, ...(reader ? [reader] : [])]);
        }
        if ('config' in values)
          await expect(t.db.tenant(p.ws, (tx) => upload(tx, kind, p.connection))).rejects.toThrow(
            /browser uploads/,
          );
      }
    },
  );

  it.each(['first users', 'empty final users', 'unfinished new users'] as const)(
    'messages wait for %s and read the committed bot list and gate',
    async (stage) => {
      const p = await setup('slack-export');
      const users = (tx: TenantTx, complete: boolean, empty = false) =>
        importSlackExportBatch(
          tx,
          {
            id: p.connection,
            batchId: 'd'.repeat(64),
            observedAt,
            kind: 'users',
            ...(complete ? { usersComplete: true as const } : {}),
            records: empty ? [] : [{ id: 'UBOT', is_bot: true }],
          },
          actor,
        );
      if (stage !== 'first users')
        await t.db.tenant(p.ws, (tx) => users(tx, stage === 'unfinished new users'));
      const release = gate();
      let held = false;
      let pid = 0;
      const first = t.db.tenant(p.ws, async (tx) => {
        await users(tx, stage !== 'unfinished new users', stage === 'empty final users');
        held = true;
        await release.promise;
      });
      let second:
        | Promise<{ receipt?: Awaited<ReturnType<typeof messages>>; error?: unknown }>
        | undefined;
      try {
        await vi.waitFor(() => expect(held).toBe(true), { timeout: 5000 });
        second = t.db
          .tenant(p.ws, async (tx) => {
            await tx.execute(sql`set local statement_timeout = '10s'`);
            pid =
              (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows[0]
                ?.pid ?? 0;
            return messages(tx, p.connection.toUpperCase());
          })
          .then(
            (receipt) => ({ receipt }),
            (error: unknown) => ({ error }),
          );
        await waiting(() => pid, 'transactionid');
        const blocked = await t.superuser.query('select query from pg_stat_activity where pid=$1', [
          pid,
        ]);
        expect(blocked.rows[0]?.query).toContain('"piece_store"');
        release.release();
        await first;
        const result = await second;
        if (stage === 'unfinished new users') {
          expect(result.error).toMatchObject({ hint: 'SLACK_EXPORT_USERS_FIRST' });
        } else {
          expect(result.error).toBeUndefined();
          const [row] = await t.db.tenant(p.ws, (tx) =>
            tx
              .select({ payload: schema.inboundEvents.payload })
              .from(schema.inboundEvents)
              .where(eq(schema.inboundEvents.id, result.receipt?.inbound_event_id ?? '')),
          );
          expect(row?.payload).toMatchObject({ activities: [{ identityExternalId: 'UHUMAN' }] });
        }
      } finally {
        release.release();
        await Promise.allSettled([first, ...(second ? [second] : [])]);
      }
    },
  );

  it.each([false, true])(
    'serializes users batches on the users gate (existing=%s)',
    async (existing) => {
      const p = await setup('slack-export');
      if (existing) await t.db.tenant(p.ws, (tx) => upload(tx, 'slack-export', p.connection));
      const release = gate();
      let held = false;
      let pid = 0;
      const first = t.db.tenant(p.ws, async (tx) => {
        await importSlackExportBatch(
          tx,
          {
            id: p.connection,
            batchId: 'd'.repeat(64),
            observedAt,
            kind: 'users',
            records: [{ id: 'UBOT', is_bot: true }],
          },
          actor,
        );
        held = true;
        await release.promise;
      });
      let second: Promise<unknown> | undefined;
      try {
        await vi.waitFor(() => expect(held).toBe(true), { timeout: 5000 });
        second = t.db.tenant(p.ws, async (tx) => {
          await tx.execute(sql`set local statement_timeout = '10s'`);
          pid =
            (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows[0]?.pid ??
            0;
          return importSlackExportBatch(
            tx,
            {
              id: p.connection,
              batchId: 'e'.repeat(64),
              observedAt,
              kind: 'users',
              usersComplete: true,
              records: [],
            },
            actor,
          );
        });
        await waiting(() => pid, 'transactionid');
        const blocked = await t.superuser.query('select query from pg_stat_activity where pid=$1', [
          pid,
        ]);
        expect(blocked.rows[0]?.query).toContain('"piece_store"');
        expect(blocked.rows[0]?.query).toContain(existing ? 'for no key update' : 'insert into');
        release.release();
        await Promise.all([first, second]);
        const receipt = await t.db.tenant(p.ws, (tx) => messages(tx, p.connection));
        const [row] = await t.db.tenant(p.ws, (tx) =>
          tx
            .select({ payload: schema.inboundEvents.payload })
            .from(schema.inboundEvents)
            .where(eq(schema.inboundEvents.id, receipt.inbound_event_id)),
        );
        expect(row?.payload).toMatchObject({ activities: [{ identityExternalId: 'UHUMAN' }] });
      } finally {
        release.release();
        await Promise.allSettled([first, ...(second ? [second] : [])]);
      }
    },
  );

  it('a new users census waits on the users gate until in-flight messages commit', async () => {
    const p = await setup('slack-export');
    await t.db.tenant(p.ws, (tx) => upload(tx, 'slack-export', p.connection));
    const release = gate();
    let held = false;
    let pid = 0;
    const first = t.db.tenant(p.ws, async (tx) => {
      await messages(tx, p.connection);
      held = true;
      await release.promise;
    });
    let second: Promise<unknown> | undefined;
    try {
      await vi.waitFor(() => expect(held).toBe(true), { timeout: 5000 });
      second = t.db.tenant(p.ws, async (tx) => {
        await tx.execute(sql`set local statement_timeout = '10s'`);
        pid =
          (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows[0]?.pid ??
          0;
        return upload(tx, 'slack-export', p.connection, 'c'.repeat(64), 'UNEW');
      });
      await waiting(() => pid, 'transactionid');
      const blocked = await t.superuser.query('select query from pg_stat_activity where pid=$1', [
        pid,
      ]);
      expect(blocked.rows[0]?.query).toContain('"piece_store"');
      expect(blocked.rows[0]?.query).toContain('for no key update');
      release.release();
      await first;
      expect(await second).toMatchObject({ duplicate: false });
    } finally {
      release.release();
      await Promise.allSettled([first, ...(second ? [second] : [])]);
    }
  });

  it('a busy users gate rolls back its member locks, fence and receipt before retry', async () => {
    const p = await setup('slack-export');
    await t.db.tenant(p.ws, (tx) => upload(tx, 'slack-export', p.connection));
    const release = gate();
    let held = false;
    const first = t.db.tenant(p.ws, async (tx) => {
      await messages(tx, p.connection);
      held = true;
      await release.promise;
    });
    try {
      await vi.waitFor(() => expect(held).toBe(true), { timeout: 5000 });
      await t.db.tenant(p.ws, async (tx) => {
        await tx.execute(sql`set local lock_timeout = '100ms'`);
        await expect(
          upload(tx, 'slack-export', p.connection, 'c'.repeat(64)),
        ).rejects.toMatchObject({
          code: 'CONFLICT',
          hint: expect.stringMatching(/^SLACK_EXPORT_MEMBERS_BUSY: retry the same batch/),
        });
        expect(await heldGraphFence(tx)).toBeUndefined();
        const timeout = await tx.execute<{ timeout: string }>(
          sql`select current_setting('lock_timeout') as timeout`,
        );
        expect(timeout.rows[0]?.timeout).toBe('100ms');
        // The failed users attempt must release these before the caller ends
        // its outer transaction; the message reader does not hold member rows.
        await t.db.tenant(p.ws, (other) =>
          lockMembers(other, [p.memberId], 'no key update', { noWait: true }),
        );
        const receipts = await tx
          .select({ id: schema.inboundEvents.id })
          .from(schema.inboundEvents);
        expect(receipts).toHaveLength(1); // Only the committed initial users batch.
      });
    } finally {
      release.release();
      await first;
    }
    await t.db.tenant(p.ws, async (tx) => {
      await tx.execute(sql`set local lock_timeout = '1s'`);
      expect(await upload(tx, 'slack-export', p.connection, 'c'.repeat(64))).toMatchObject({
        duplicate: false,
      });
      const timeout = await tx.execute<{ timeout: string }>(
        sql`select current_setting('lock_timeout') as timeout`,
      );
      expect(timeout.rows[0]?.timeout).toBe('1s');
    });
  });

  it.each(['csv', 'slack-export'] as const)(
    '%s excludes actual erasure until its receipt and audit subjects commit',
    async (kind) => {
      const p = await setup(kind);
      const release = gate();
      let held = false;
      let pid = 0;
      const first = t.db.tenant(p.ws, async (tx) => {
        const receipt = await upload(tx, kind, p.connection);
        held = true;
        await release.promise;
        return receipt;
      });
      const db: TenantDb = {
        ...t.db,
        redactor: (ws, run) =>
          t.db.redactor(ws, async (tx) => {
            await tx.execute(sql`set local statement_timeout = '10s'`);
            pid =
              (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows[0]
                ?.pid ?? 0;
            return run(tx);
          }),
      };
      let erasure: ReturnType<typeof redactMember> | undefined;
      try {
        await vi.waitFor(() => expect(held).toBe(true), { timeout: 5000 });
        erasure = redactMember(db, p.ws, { memberId: p.memberId, reason: 'Test import exclusion' });
        await waiting(() => pid, 'advisory');
        release.release();
        const receipt = await first;
        await erasure;
        const [row] = await t.db.tenant(p.ws, (tx) =>
          tx
            .select({
              payload: schema.inboundEvents.payload,
              redactedAt: schema.inboundEvents.redactedAt,
            })
            .from(schema.inboundEvents)
            .where(eq(schema.inboundEvents.id, receipt.inbound_event_id ?? '')),
        );
        expect(row?.payload).toBeNull();
        expect(row?.redactedAt).toBeInstanceOf(Date);
      } finally {
        release.release();
        await Promise.allSettled([first, ...(erasure ? [erasure] : [])]);
      }
    },
  );

  it.each(['csv', 'slack-export'] as const)(
    '%s waits for an in-flight erasure before accepting intake',
    async (kind) => {
      const p = await setup(kind);
      const release = gate();
      let held = false;
      const db: TenantDb = {
        ...t.db,
        redactor: (ws, run) =>
          t.db.redactor(ws, async (tx) => {
            const result = await run(tx);
            held = true;
            await release.promise;
            return result;
          }),
      };
      const erasure = redactMember(db, p.ws, {
        memberId: p.memberId,
        reason: 'Test import exclusion',
      });
      try {
        await vi.waitFor(() => expect(held).toBe(true), { timeout: 5000 });
        const error = await t.db
          .tenant(p.ws, async (tx) => {
            await tx.execute(sql`set local lock_timeout = '100ms'`);
            return upload(tx, kind, p.connection);
          })
          .then(
            () => undefined,
            (error: unknown) => error,
          );
        expect(pgError(error)?.code).toBe('55P03');
      } finally {
        release.release();
        await erasure;
      }
    },
  );

  it('locks Slack owners before reversing bot evidence and defers derived work', async () => {
    const p = await setup('slack-export');
    await t.db.tenant(p.ws, (tx) =>
      tx.insert(schema.nonPersonAccounts).values({
        connectionId: p.connection,
        externalId: 'UHUMAN',
        evidence: 'bot',
        evidenceAt: new Date(observedAt),
        classifiedAt: new Date(observedAt),
      }),
    );
    const release = gate();
    let held = false;
    const first = t.db.tenant(p.ws, async (tx) => {
      await upload(tx, 'slack-export', p.connection);
      expect(await heldGraphFence(tx)).toBe('shared');
      held = true;
      await release.promise;
    });
    try {
      await vi.waitFor(() => expect(held).toBe(true), { timeout: 5000 });
      await expect(
        t.db.tenant(p.ws, (tx) => lockMembers(tx, [p.memberId], 'no key update', { noWait: true })),
      ).rejects.toThrow('Member rows are held');
    } finally {
      release.release();
      await first;
    }
    const [row] = await t.db.tenant(p.ws, (tx) =>
      tx
        .select({
          evidence: schema.nonPersonAccounts.evidence,
          clearedAt: schema.nonPersonAccounts.clearedAt,
        })
        .from(schema.nonPersonAccounts)
        .where(eq(schema.nonPersonAccounts.connectionId, p.connection)),
    );
    expect(row?.evidence).toBe('person');
    expect(row?.clearedAt).toBeInstanceOf(Date);
    const [member] = await t.db.tenant(p.ws, (tx) =>
      tx
        .select({ dirty: schema.members.derivedDirtyAt })
        .from(schema.members)
        .where(eq(schema.members.id, p.memberId)),
    );
    expect(member?.dirty).toBeInstanceOf(Date);
  });

  it('commits one Slack export page per connection at a time, while other connections proceed', async () => {
    const p = await setup('slack-export');
    const other = await t.db.tenant(p.ws, async (tx) => {
      const id = await seedConnection(tx, 'slack');
      await tx
        .update(schema.connections)
        .set({ config: { connector: 'slack-export', browserUpload: true } })
        .where(eq(schema.connections.id, id));
      return id;
    });
    const mine = await t.db.tenant(p.ws, (tx) => upload(tx, 'slack-export', p.connection));
    const theirs = await t.db.tenant(p.ws, (tx) => upload(tx, 'slack-export', other));
    const failedFirst = await t.db.tenant(p.ws, (tx) =>
      upload(tx, 'slack-export', p.connection, 'd'.repeat(64)),
    );
    if (!mine.inbound_event_id || !theirs.inbound_event_id || !failedFirst.inbound_event_id)
      throw new Error('missing receipt');
    const dispatch = vi.fn(async () => {});
    const job = inboundJobs({ dispatch }).process;
    const ctx: JobContext = {
      db: t.db,
      jobId: randomUUID(),
      jobName: 'ingest.inbound',
      now: () => new Date(),
      log: () => {},
      enqueue: vi.fn(async () => randomUUID()),
    };
    // Another page of this connection is committing: its lock is held to commit.
    const held = gate(),
      release = gate();
    const page = t.db.tenant(p.ws, async (tx) => {
      await lockSlackExportPages(tx, p.connection);
      held.release();
      await release.promise;
    });
    await held.promise;
    let done = false;
    const waiting = job.run({ workspaceId: p.ws, id: mine.inbound_event_id }, ctx).then(() => {
      done = true;
    });
    try {
      // The page is queued on the connection's lock, before any graph or member lock.
      let waiter = 0;
      await vi.waitFor(
        async () => {
          const queued = await t.superuser.query<{ pid: number }>(
            "select pid from pg_locks where locktype='advisory' and classid=20261208 and not granted",
          );
          expect(queued.rowCount).toBe(1);
          waiter = queued.rows[0]?.pid ?? 0;
        },
        { timeout: 5000 },
      );
      const owned = await t.superuser.query(
        `select locktype, classid, relation::regclass::text as relation from pg_locks
          where pid=$1 and granted and (locktype in ('advisory', 'tuple')
            or (locktype='relation' and relation in ('members'::regclass, 'identities'::regclass)
              and mode in ('RowShareLock', 'RowExclusiveLock')))`,
        [waiter],
      );
      expect(owned.rows).toEqual([]);
      // The waiting page holds no graph fence, so the other upload commits.
      await withinMemberBound(job.run({ workspaceId: p.ws, id: theirs.inbound_event_id }, ctx));
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(done).toBe(false);
    } finally {
      release.release();
      await page;
    }
    await withinMemberBound(waiting);
    expect(dispatch).toHaveBeenCalledTimes(2);
    // A page that fails releases the lock with its rollback.
    await expect(
      t.db.tenant(p.ws, async (tx) => {
        await lockSlackExportPages(tx, p.connection);
        throw new Error('page failed');
      }),
    ).rejects.toThrow('page failed');
    await withinMemberBound(job.run({ workspaceId: p.ws, id: failedFirst.inbound_event_id }, ctx));
    expect(dispatch).toHaveBeenCalledTimes(3);
  });

  it('defers overlapping inbound commits while a Slack users batch owns the members', async () => {
    const p = await setup('slack-export');
    const receipt = await t.db.tenant(p.ws, (tx) => upload(tx, 'slack-export', p.connection));
    const receiptId = receipt.inbound_event_id;
    if (!receiptId) throw new Error('missing receipt');
    const held = gate(),
      release = gate();
    const holder = t.db.tenant(p.ws, async (tx) => {
      await upload(tx, 'slack-export', p.connection, 'c'.repeat(64));
      held.release();
      await release.promise;
    });
    const dispatch = vi.fn(async () => {});
    const enqueue = vi.fn(async () => randomUUID());
    const job = inboundJobs({ dispatch }).process;
    const ctx: JobContext = {
      db: {
        ...t.db,
        tenant: (ws, run) => t.db.tenant(ws, (tx) => withoutLockWait(tx, () => run(tx))),
      },
      jobId: randomUUID(),
      jobName: 'ingest.inbound',
      now: () => new Date(),
      log: () => {},
      enqueue,
    };
    await held.promise;
    try {
      const started = performance.now();
      await withinMemberBound(job.run({ workspaceId: p.ws, id: receiptId }, ctx));
      expect(performance.now() - started).toBeLessThan(5000);
      expect(dispatch).not.toHaveBeenCalled();
      expect(enqueue).toHaveBeenCalledTimes(1);
      const [row] = await t.db.tenant(p.ws, (tx) =>
        tx.select().from(schema.inboundEvents).where(eq(schema.inboundEvents.id, receiptId)),
      );
      expect(row).toMatchObject({ status: 'received', effects: null, ingestRunId: null });
      expect(row?.nextAttemptAt).toBeInstanceOf(Date);
      expect(
        await t.db.sweeper((tx) =>
          pendingInbound(tx, 1000, new Date((row?.nextAttemptAt?.getTime() ?? 0) - 1)),
        ),
      ).not.toContainEqual({
        workspaceId: p.ws,
        id: receiptId,
      });
      // A failed NOWAIT attempt must also release the graph fence before requeue.
      // Only the holder above owns one; the deferred writer owns none.
      const locks = await t.superuser.query(
        "select count(*)::int as n from pg_locks where locktype='advisory' and classid=20260906 and objid=(hashtext($1)::bigint & 4294967295) and granted",
        [p.ws],
      );
      expect(locks.rows[0]?.n).toBe(1);
    } finally {
      release.release();
      await holder;
    }
    ctx.now = () => new Date(Date.now() + 10_000);
    await job.run({ workspaceId: p.ws, id: receiptId, busyDeferrals: 1 }, ctx);
    await job.run({ workspaceId: p.ws, id: receiptId, busyDeferrals: 1 }, ctx);
    expect(dispatch).toHaveBeenCalledTimes(1);
    await t.db.tenant(p.ws, async (tx) => {
      expect(await tx.select().from(schema.ingestRuns)).toHaveLength(1);
      expect(await tx.select().from(schema.observations)).toHaveLength(1);
    });
  });

  it('bounds Slack upload retries behind inbound, releases failed savepoints and accepts one receipt after commit', async () => {
    const p = await setup('slack-export');
    const earlierMember = '00000000-0000-4000-8000-000000000001';
    expect(earlierMember < p.memberId).toBe(true);
    await t.db.tenant(p.ws, async (tx) => {
      await tx.insert(schema.members).values({ id: earlierMember });
      await tx.insert(schema.identities).values({
        connectionId: p.connection,
        sourceKind: 'slack',
        externalId: 'UOTHER',
        memberId: earlierMember,
      });
    });
    const retryUpload = (tx: TenantTx) =>
      importSlackExportBatch(
        tx,
        {
          id: p.connection,
          batchId: 'd'.repeat(64),
          observedAt,
          kind: 'users',
          usersComplete: true,
          records: [
            { id: 'UOTHER', name: 'Other', is_bot: false },
            { id: 'UHUMAN', name: 'Person', is_bot: false },
          ],
        },
        actor,
      );
    const receipt = await t.db.tenant(p.ws, (tx) => upload(tx, 'slack-export', p.connection));
    const receiptId = receipt.inbound_event_id;
    if (!receiptId) throw new Error('missing receipt');
    const held = gate(),
      release = gate();
    let heldOnce = false;
    const db: TenantDb = {
      ...t.db,
      tenant: (ws, run) =>
        t.db.tenant(ws, async (tx) => {
          const result = await run(tx);
          if (!heldOnce && result && typeof result === 'object' && 'activityIds' in result) {
            heldOnce = true;
            // Ordinary Slack profile commits need only the graph erasure fence.
            expect(await heldVaultFence(tx)).toBeUndefined();
            held.release();
            await release.promise;
          }
          return result;
        }),
    };
    const inbound = processInbound(db, p.ws, receiptId);
    await Promise.race([
      held.promise,
      inbound.then(() => {
        throw new Error('inbound did not reach the commit gate');
      }),
    ]);
    try {
      const started = performance.now();
      await withinMemberBound(
        t.db.tenant(p.ws, async (tx) => {
          let attempt = 0;
          const observed = new Proxy(tx, {
            get(target, property, receiver) {
              if (property === 'transaction')
                return (run: (nested: TenantTx) => Promise<unknown>) =>
                  target.transaction((nested) => {
                    const scoped = Object.assign(nested, { workspaceId: tx.workspaceId });
                    // Only the final attempt may wait (bounded at two seconds).
                    return ++attempt < 4 ? withoutLockWait(scoped, () => run(scoped)) : run(scoped);
                  });
              return Reflect.get(target, property, receiver);
            },
          });
          await expect(retryUpload(observed)).rejects.toMatchObject({
            code: 'CONFLICT',
            hint: expect.stringMatching(/^SLACK_EXPORT_MEMBERS_BUSY: retry the same batch/),
          });
          // Rollback released every failed attempt, even though this caller's
          // outer transaction is still open and can safely return a retry answer.
          expect(await heldGraphFence(tx)).toBeUndefined();
          // The first UUID was acquired before NOWAIT hit the held second one.
          // Savepoint rollback must release that partial set, too.
          await t.db.tenant(p.ws, (probe) =>
            lockMembers(probe, [earlierMember], 'no key update', { noWait: true }),
          );
          expect(await tx.select().from(schema.inboundEvents)).toHaveLength(1);
        }),
      );
      expect(performance.now() - started).toBeLessThan(5000);
    } finally {
      release.release();
      await inbound;
    }
    const accepted = await t.db.tenant(p.ws, (tx) => retryUpload(tx));
    const duplicate = await t.db.tenant(p.ws, (tx) => retryUpload(tx));
    expect(duplicate).toMatchObject({
      inbound_event_id: accepted.inbound_event_id,
      duplicate: true,
    });
    const acceptedId = accepted.inbound_event_id;
    if (!acceptedId) throw new Error('missing receipt');
    await processInbound(t.db, p.ws, acceptedId);
    await t.db.tenant(p.ws, async (tx) => {
      expect(await tx.select().from(schema.inboundEvents)).toHaveLength(2);
      expect(await tx.select().from(schema.observations)).toHaveLength(2);
    });
  });

  it.each(['ownership', 'segment'] as const)(
    'rolls back %s attempts and releases shared before exclusive fallback',
    async (failure) => {
      const p = await setup('csv');
      const marker = randomUUID();
      const modes: string[] = [];
      await t.db.tenant(p.ws, (tx) =>
        ingestSavepoint(tx, async (nested, mode) => {
          await lockWorkspace(
            nested,
            mode,
            mode === 'shared' ? 'csv.import' : 'csv.import.exclusive',
          );
          modes.push(mode);
          expect(await heldGraphFence(nested)).toBe(mode);
          if (mode === 'shared') {
            await nested.insert(schema.auditEvents).values({
              id: marker,
              actorType: 'system',
              action: 'test.import_retry',
              subjects: {},
            });
            throw failure === 'ownership'
              ? new IdentityMembershipChanged()
              : new SegmentDefinitionWrite();
          }
          expect(
            await nested
              .select({ id: schema.auditEvents.id })
              .from(schema.auditEvents)
              .where(eq(schema.auditEvents.id, marker)),
          ).toEqual([]);
        }),
      );
      expect(modes).toEqual(
        failure === 'ownership'
          ? ['shared', 'shared', 'shared', 'exclusive']
          : ['shared', 'exclusive'],
      );
    },
  );
  it('the bounded starvation turn runs ahead of new shared writers when the holder releases promptly', async () => {
    const p = await setup('slack-export');
    const receipt = await t.db.tenant(p.ws, (tx) => upload(tx, 'slack-export', p.connection));
    if (!receipt.inbound_event_id) throw new Error('missing receipt');
    const held = gate(),
      release = gate();
    const holder = t.db.tenant(p.ws, async (tx) => {
      await lockWorkspace(tx, 'shared');
      await lockMembers(tx, [p.memberId]);
      held.release();
      await release.promise;
    });
    await held.promise;
    let pid = 0;
    const order: string[] = [];
    const db: TenantDb = {
      ...t.db,
      tenant: (ws, run) =>
        t.db.tenant(ws, async (tx) => {
          const { rows } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
          pid = rows[0]?.pid ?? 0;
          const result = await run(tx);
          if (result && typeof result === 'object' && 'activityIds' in result) order.push('commit');
          return result;
        }),
    };
    const dispatch = vi.fn(async () => {});
    const enqueue = vi.fn(async () => randomUUID());
    const job = inboundJobs({ dispatch }).process;
    const running = job.run(
      {
        workspaceId: p.ws,
        id: receipt.inbound_event_id,
        busyDeferrals: MEMBER_BUSY_EXCLUSIVE,
        fenceDeferrals: FENCE_BUSY_DEFERRALS,
      },
      {
        db,
        jobId: randomUUID(),
        jobName: 'ingest.inbound',
        now: () => new Date(),
        log: () => {},
        enqueue,
      },
    );
    const newcomers: Promise<void>[] = [];
    try {
      await waiting(() => pid, 'advisory');
      // Continued arrivals queue behind the exclusive waiter instead of
      // repeatedly winning this member and starving the import.
      for (let n = 0; n < 3; n++)
        newcomers.push(
          t.db.tenant(p.ws, async (tx) => {
            await lockWorkspace(tx, 'shared');
            await lockMembers(tx, [p.memberId]);
            order.push('new writer');
          }),
        );
    } finally {
      release.release();
      await holder;
      await running;
      await Promise.all(newcomers);
    }
    expect(order).toEqual(['commit', 'new writer', 'new writer', 'new writer']);
    expect(dispatch).toHaveBeenCalledOnce();
    expect(enqueue).not.toHaveBeenCalled();
  });
  it.each([false, true])(
    'preserves the prepared page while %s selects paid-page escalation versus direct waiting',
    async (paid) => {
      const ws = await seedWorkspace(t.system);
      const p = await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx, 'github');
        if (paid)
          await tx
            .update(schema.connections)
            .set({ config: { connector: 'piece:reddit' } })
            .where(eq(schema.connections.id, connection));
        const identity = await seedIdentity(tx, connection, { externalId: 'same' });
        const receipt = await recordInbound(tx, {
          connectionId: connection,
          raw: Buffer.from('{}'),
          verified: true,
        });
        return { connection, ...identity, ...receipt };
      });
      const held = gate(),
        release = gate();
      const holder = t.db.tenant(ws, async (tx) => {
        await lockWorkspace(tx, 'shared');
        await lockMembers(tx, [p.memberId]);
        held.release();
        await release.promise;
      });
      await held.promise;
      let pid = 0;
      let fenceMisses = 0;
      const db: TenantDb = {
        ...t.db,
        tenant: (workspace, run) =>
          t.db
            .tenant(workspace, async (tx) => {
              const { rows } = await tx.execute<{ pid: number }>(
                sql`select pg_backend_pid() as pid`,
              );
              pid = rows[0]?.pid ?? 0;
              return run(tx);
            })
            .catch((error: unknown) => {
              if (error instanceof IngestFenceBusyError) fenceMisses++;
              throw error;
            }),
      };
      const prepare = vi.fn<InboundPrepare>(async ({ runId }) => ({
        page: {
          fragments: [
            {
              connectionId: p.connection,
              ingestRunId: runId,
              source: 'github',
              externalId: 'same',
              field: 'name',
              value: 'Prepared once',
              verified: false,
              observedAt,
            },
          ],
          activities: [],
        },
      }));
      const processing = processInbound(
        db,
        ws,
        p.inbound_event_id,
        prepare,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        paid ? { memberLocksNoWait: true, deferSuccess: true } : undefined,
      );
      // Attach a rejection handler before observing a blocked backend.
      const settled = processing.then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      try {
        if (paid) {
          // Observe two rolled-back attempts while the member is still held.
          // Unrelated shared work must be able to enter during backoff.
          await vi.waitFor(() => expect(fenceMisses).toBeGreaterThanOrEqual(2), { timeout: 5000 });
          await t.db.tenant(ws, async (tx) => {
            await tx.execute(sql`set local lock_timeout = '1s'`);
            await lockWorkspace(tx, 'shared');
          });
        } else {
          await waiting(() => pid, 'transactionid');
        }
        expect(prepare).toHaveBeenCalledOnce();
      } finally {
        release.release();
        await holder;
      }
      const outcome = await settled;
      expect(outcome).not.toHaveProperty('error');
      expect(prepare).toHaveBeenCalledOnce();
      await t.db.tenant(ws, async (tx) => {
        expect(await tx.select().from(schema.ingestRuns)).toHaveLength(1);
        expect(await tx.select().from(schema.observations)).toHaveLength(1);
      });
    },
  );
});
