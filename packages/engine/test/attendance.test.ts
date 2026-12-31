import { randomUUID } from 'node:crypto';
import type { AttendanceObservation } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CircleConfig, createCircleConnector } from '../../connectors/circle/src/index.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  AttendanceIdentityMissingError,
  attendanceReadQuery,
  listAttendance,
  memberAttendanceReadQuery,
  recordAttendance,
} from '../src/attendance.js';
import { attendanceExportChunks, exportAttendancePages } from '../src/attendance-export.js';
import { RequestRefusedError } from '../src/errors.js';
import {
  type InboundPrepare,
  pendingInbound,
  processInbound,
  recordInbound,
} from '../src/inbound.js';
import { ingest } from '../src/ingest.js';
import { resolveMemberId } from '../src/member-resolution.js';
import { mergeMembers } from '../src/merge-members.js';
import { readPieceStore, writePieceStore } from '../src/piece-store.js';
import { redactMember } from '../src/redact.js';
import { splitMemberIdentity } from '../src/unmerge.js';

const observation: AttendanceObservation = {
  externalId: '42:user:77',
  eventId: '30',
  spaceId: '20',
  observedAt: '2026-09-01T12:00:00Z',
  occurredAt: null,
  basis: 'circle_attended_live_event_workflow',
};
describe.skipIf(databaseUrl() === null)('observed attendance', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  async function setup() {
    const ws = await seedWorkspace(t.system);
    const data = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'circle');
      await tx
        .update(schema.connections)
        .set({
          config: { communityId: '42', attendanceEvents: [{ eventId: '30', spaceId: '20' }] },
        })
        .where(eq(schema.connections.id, connectionId));
      const [member] = await tx.insert(schema.members).values({}).returning();
      if (!member) throw new Error('fixture');
      const [identity] = await tx
        .insert(schema.identities)
        .values({
          connectionId,
          sourceKind: 'circle',
          externalId: observation.externalId,
          memberId: member.id,
        })
        .returning();
      if (!identity) throw new Error('fixture');
      return { connectionId, identity, runId: await seedIngestRun(tx, connectionId) };
    });
    return { ws, ...data };
  }
  it('records one fact and announces it, without contributions, profiles or matcher keys', async () => {
    const { ws, connectionId, runId, identity } = await setup();
    await t.db.tenant(ws, async (tx) => {
      const result = await ingest(tx, {
        connectionId,
        ingestRunId: runId,
        fragments: [],
        activities: [],
        attendance: [observation],
      });
      expect(result).toMatchObject({
        identitiesCreated: 0,
        observations: 0,
        activityEvents: 1,
        touchedIdentityIds: [identity.id],
        attendance: { written: 1, erased: 0, identityIds: [identity.id] },
      });
      expect(await tx.select().from(schema.outboundEvents)).toMatchObject([
        { topic: 'activity.created', payload: { type: 'circle.event_attended' } },
      ]);
      expect(await tx.select().from(schema.identityKeys)).toHaveLength(0);
      const read = await listAttendance(tx, {
        connection: connectionId,
        event_id: '30',
        limit: 50,
      });
      expect(read.records).toMatchObject([
        {
          memberId: identity.memberId,
          identityId: identity.id,
          observedAt: '2026-09-01T12:00:00.000Z',
          occurredAt: null,
        },
      ]);
    });
  });
  it('keeps the observation clock to PostgreSQL precision on rosters and member exports', async () => {
    const { ws, connectionId, runId, identity } = await setup();
    const run = <T>(fn: (tx: TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
    const expected = '2026-09-01T12:00:00.123456Z';
    await run((tx) =>
      recordAttendance(tx, connectionId, runId, [
        { ...observation, observedAt: '2026-09-01T14:00:00.1234569+02:00' },
      ]),
    );
    const roster = await run((tx) =>
      listAttendance(tx, {
        connection: connectionId,
        event_id: observation.eventId,
        limit: 1,
      }),
    );
    expect(roster.records).toMatchObject([{ observedAt: expected, occurredAt: null }]);
    for (const format of ['json', 'csv'] as const) {
      let text = '';
      for await (const chunk of attendanceExportChunks(
        run,
        { member_id: identity.memberId, format },
        ws,
      ))
        text += chunk.text;
      expect(text).toContain(expected);
    }
  });
  it('deduplicates rejoin/replay, retains original observation and still attributes every delivery', async () => {
    const { ws, connectionId, runId, identity } = await setup();
    await t.db.tenant(ws, async (tx) => {
      await recordAttendance(tx, connectionId, runId, [observation]);
      const replay = await recordAttendance(
        tx,
        connectionId,
        await seedIngestRun(tx, connectionId),
        [{ ...observation, observedAt: '2026-09-02T12:00:00Z' }],
      );
      expect(replay).toEqual({ written: 0, erased: 0, identityIds: [identity.id] });
      const rows = await tx.select().from(schema.attendanceObservations);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.observedAt?.toISOString()).toBe('2026-09-01T12:00:00.000Z');
    });
  });
  it('keeps unknown identity delivery recoverable rather than creating a ghost', async () => {
    const { ws, connectionId, runId } = await setup();
    await expect(
      t.db.tenant(ws, (tx) =>
        recordAttendance(tx, connectionId, runId, [
          { ...observation, externalId: '42:user:unknown' },
        ]),
      ),
    ).rejects.toBeInstanceOf(AttendanceIdentityMissingError);
    expect(
      await t.db.tenant(ws, (tx) => tx.select().from(schema.attendanceObservations)),
    ).toHaveLength(0);
  });
  it('enforces tenant isolation and insert-only application privileges', async () => {
    const { ws, connectionId, runId } = await setup();
    await t.db.tenant(ws, (tx) => recordAttendance(tx, connectionId, runId, [observation]));
    const other = await seedWorkspace(t.system);
    expect(
      await t.db.tenant(other, (tx) => tx.select().from(schema.attendanceObservations)),
    ).toHaveLength(0);
    await expect(
      t.db.tenant(ws, (tx) =>
        tx.execute(sql`update attendance_observations set observed_at = now()`),
      ),
    ).rejects.toThrow();
    await expect(
      t.db.tenant(ws, (tx) => tx.execute(sql`delete from attendance_observations`)),
    ).rejects.toThrow();
  });
  it('erases personal bindings and timestamps and refuses to resurrect facts on duplicate delivery', async () => {
    const { ws, connectionId, runId, identity } = await setup();
    await t.db.tenant(ws, (tx) => recordAttendance(tx, connectionId, runId, [observation]));
    await redactMember(t.db, ws, { memberId: identity.memberId, reason: 'synthetic erasure' });
    await t.db.tenant(ws, async (tx) => {
      const result = await recordAttendance(tx, connectionId, runId, [observation]);
      expect(result.written).toBe(0);
      expect(result.erased).toBe(1);
      expect(
        (await listAttendance(tx, { connection: connectionId, event_id: '30', limit: 50 })).records,
      ).toEqual([]);
      expect((await tx.select().from(schema.attendanceObservations))[0]).toMatchObject({
        eventId: null,
        spaceId: null,
        observedAt: null,
        occurredAt: null,
        basis: null,
      });
    });
  });
  it('refuses attendance when erasure predates the first receipt', async () => {
    const { ws, connectionId, runId, identity } = await setup();
    await redactMember(t.db, ws, { memberId: identity.memberId, reason: 'Erase before delivery' });
    await t.db.tenant(ws, async (tx) => {
      expect(await recordAttendance(tx, connectionId, runId, [observation])).toMatchObject({
        written: 0,
        erased: 1,
      });
      expect(await tx.select().from(schema.attendanceObservations)).toEqual([]);
    });
  });

  it('pages every available observation once and filters erased accounts', async () => {
    const { ws, connectionId, runId, identity } = await setup();
    await t.db.tenant(ws, async (tx) => {
      for (const externalId of ['42:user:78', '42:user:79']) {
        const [member] = await tx.insert(schema.members).values({}).returning();
        if (!member) throw new Error('fixture');
        await tx
          .insert(schema.identities)
          .values({ connectionId, sourceKind: 'circle', externalId, memberId: member.id });
      }
      await recordAttendance(tx, connectionId, runId, [
        observation,
        { ...observation, externalId: '42:user:78' },
        { ...observation, externalId: '42:user:79' },
      ]);
      const first = await listAttendance(tx, {
        connection: connectionId,
        event_id: '30',
        limit: 2,
      });
      expect(first.records).toHaveLength(2);
      expect(first.nextCursor).not.toBeNull();
      const second = await listAttendance(tx, {
        connection: connectionId,
        event_id: '30',
        limit: 2,
        cursor: first.nextCursor as string,
      });
      expect(second.records).toHaveLength(1);
      expect(second.nextCursor).toBeNull();
      expect(new Set([...first.records, ...second.records].map((row) => row.identityId)).size).toBe(
        3,
      );
      expect(
        (await listAttendance(tx, { connection: connectionId, event_id: 'other', limit: 2 }))
          .records,
      ).toEqual([]);
    });
    await redactMember(t.db, ws, { memberId: identity.memberId, reason: 'Roster privacy test' });
    await t.db.tenant(ws, async (tx) => {
      const page = await listAttendance(tx, { connection: connectionId, event_id: '30', limit: 2 });
      expect(page.records).toHaveLength(2);
      expect(page.nextCursor).toBeNull();
      expect(page.records.map((row) => row.memberId)).not.toContain(identity.memberId);
    });
  });
  it('can erase retained attendance even when the source settings no longer describe Circle', async () => {
    const { ws, connectionId, runId, identity } = await setup();
    await t.db.tenant(ws, async (tx) => {
      await recordAttendance(tx, connectionId, runId, [observation]);
      // Simulates a legacy/operator change. Historical erasure must not depend
      // on being able to repeat today's provider-binding validation.
      await tx
        .update(schema.connections)
        .set({ kind: 'discourse', config: {} })
        .where(eq(schema.connections.id, connectionId));
    });
    await redactMember(t.db, ws, {
      memberId: identity.memberId,
      reason: 'Erase historical source',
    });
    const [row] = await t.db.tenant(ws, (tx) => tx.select().from(schema.attendanceObservations));
    expect(row).toMatchObject({ eventId: null, spaceId: null, observedAt: null, basis: null });
    expect(row?.redactedAt).not.toBeNull();
  });
  it('exports all pages across events and connections under current merge/split ownership', async () => {
    const { ws, connectionId, runId, identity } = await setup();
    const second = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx, 'circle');
      await tx
        .update(schema.connections)
        .set({ config: { communityId: '42' } })
        .where(eq(schema.connections.id, connection));
      const [member] = await tx.insert(schema.members).values({}).returning();
      if (!member) throw new Error('fixture');
      const [account] = await tx
        .insert(schema.identities)
        .values({
          connectionId: connection,
          memberId: member.id,
          sourceKind: 'circle',
          externalId: '42:user:88',
        })
        .returning();
      if (!account) throw new Error('fixture');
      await recordAttendance(
        tx,
        connectionId,
        runId,
        Array.from({ length: 205 }, (_, n) => ({ ...observation, eventId: String(n) })),
      );
      await recordAttendance(
        tx,
        connection,
        await seedIngestRun(tx, connection),
        Array.from({ length: 202 }, (_, n) => ({
          ...observation,
          externalId: account.externalId,
          eventId: String(n),
        })),
      );
      const merged = await mergeMembers(tx, {
        memberId: identity.memberId,
        otherMemberId: member.id,
      });
      return {
        account,
        connection,
        merged: merged.memberId,
        mergedAway: merged.memberId === member.id ? identity.memberId : member.id,
      };
    });
    await t.db.tenant(ws, async (tx) => {
      // The id a caller saved before the merge still names the same person.
      const page = await listAttendance(tx, { member_id: second.mergedAway, limit: 5 });
      expect(second.mergedAway).not.toBe(second.merged);
      expect(page.records).toHaveLength(5);
      expect(page.records.every((row) => row.memberId === second.merged)).toBe(true);
      expect(page.nextCursor).not.toBeNull();
    });
    let transactions = 0;
    const run = <T>(fn: (tx: TenantTx) => Promise<T>) => {
      transactions++;
      return t.db.tenant(ws, fn);
    };
    const pages = [];
    for await (const page of exportAttendancePages(run, {
      member_id: second.merged,
      format: 'json',
    }))
      pages.push(page);
    expect(pages.map((page) => page.length)).toEqual([200, 200, 7]);
    expect(transactions).toBe(3);
    const records = pages.flat();
    expect(new Set(records.map((row) => row.id)).size).toBe(407);
    expect(new Set(records.map((row) => row.connectionId))).toEqual(
      new Set([connectionId, second.connection]),
    );
    expect(
      records.every(
        (row) =>
          row.memberId === second.merged &&
          row.occurredAt === null &&
          row.observedAt === '2026-09-01T12:00:00.000Z',
      ),
    ).toBe(true);
    await t.db.tenant(ws, async (tx) => {
      expect(
        (
          await listAttendance(tx, {
            member_id: identity.memberId,
            connection: second.connection,
            event_id: '30',
            limit: 1,
          })
        ).records,
      ).toHaveLength(1);
      await splitMemberIdentity(tx, second.account.id, {
        by: { type: 'user' },
        allowPinned: true,
        reason: 'Attendance ownership test',
      });
      const [a] = await tx
        .select()
        .from(schema.identities)
        .where(eq(schema.identities.id, identity.id));
      const [b] = await tx
        .select()
        .from(schema.identities)
        .where(eq(schema.identities.id, second.account.id));
      if (!a || !b) throw new Error('fixture');
      expect(a.memberId).not.toBe(b.memberId);
      for (const account of [a, b]) {
        const page = await listAttendance(tx, { member_id: account.memberId, limit: 200 });
        expect(page.records.every((row) => row.identityId === account.id)).toBe(true);
        expect(page.records).toHaveLength(200);
      }
    });
    const owner = await t.db.tenant(
      ws,
      async (tx) =>
        (
          await tx
            .select()
            .from(schema.identities)
            .where(eq(schema.identities.id, second.account.id))
        )[0]?.memberId,
    );
    if (!owner) throw new Error('fixture');
    await redactMember(t.db, ws, { memberId: owner, reason: 'Attendance export erasure test' });
    expect(
      (await t.db.tenant(ws, (tx) => listAttendance(tx, { member_id: owner, limit: 200 }))).records,
    ).toEqual([]);
    const other = await seedWorkspace(t.system);
    await expect(
      t.db.tenant(other, (tx) => listAttendance(tx, { member_id: identity.memberId, limit: 200 })),
    ).rejects.toThrow();
  });

  it.each(['merge', 'split'] as const)(
    'rechecks current ownership after a %s between yielded pages',
    async (change) => {
      const { ws, connectionId, runId, identity } = await setup();
      const prefix = randomUUID().slice(0, 8);
      const second = await t.db.tenant(ws, async (tx) => {
        const [member] = await tx.insert(schema.members).values({}).returning();
        if (!member) throw new Error('fixture');
        const [account] = await tx
          .insert(schema.identities)
          .values({
            connectionId,
            memberId: member.id,
            sourceKind: 'circle',
            externalId: '42:user:88',
          })
          .returning();
        if (!account) throw new Error('fixture');
        // Ordered fixture IDs make the first 200 observations belong to the first
        // account, leaving both accounts' later rows beyond the next-page cursor.
        await tx.insert(schema.attendanceObservations).values(
          [identity, account].flatMap((owner, a) =>
            Array.from({ length: 205 }, (_, n) => ({
              id: `${prefix}-0000-4000-8000-${String(a * 205 + n + 1).padStart(12, '0')}`,
              connectionId,
              identityId: owner.id,
              ingestRunId: runId,
              eventId: String(n),
              spaceId: '20',
              observedAt: new Date(observation.observedAt),
              occurredAt: null,
              basis: observation.basis,
            })),
          ),
        );
        const selected =
          change === 'split'
            ? (await mergeMembers(tx, { memberId: identity.memberId, otherMemberId: member.id }))
                .memberId
            : identity.memberId;
        return { account, selected };
      });
      const iterator = exportAttendancePages((fn) => t.db.tenant(ws, fn), {
        member_id: second.selected,
        format: 'json',
      });
      const first = await iterator.next();
      expect(first.value).toHaveLength(200);
      expect(first.value?.every((row) => row.identityId === identity.id)).toBe(true);
      await t.db.tenant(ws, async (tx) => {
        if (change === 'merge')
          await mergeMembers(tx, {
            memberId: identity.memberId,
            otherMemberId: second.account.memberId,
          });
        else
          await splitMemberIdentity(tx, second.account.id, {
            by: { type: 'user' },
            allowPinned: true,
            reason: 'Split between export pages',
          });
      });
      const current = await t.db.tenant(ws, async (tx) => {
        const memberId = await resolveMemberId(tx, second.selected);
        const accounts = await tx
          .select({ id: schema.identities.id })
          .from(schema.identities)
          .where(eq(schema.identities.memberId, memberId));
        return { memberId, accounts: new Set(accounts.map((account) => account.id)) };
      });
      expect(current.accounts.size).toBe(change === 'merge' ? 2 : 1);
      const cursor = first.value?.at(-1)?.id;
      if (!cursor) throw new Error('missing first page');
      // A split may retain the original member ID on either side. Compare
      // the remaining fixture IDs against the actual current holder, not an
      // assumption about which component the graph keeps as its survivor.
      const expected = [identity, second.account]
        .flatMap((account, a) =>
          current.accounts.has(account.id)
            ? Array.from(
                { length: 205 },
                (_, n) => `${prefix}-0000-4000-8000-${String(a * 205 + n + 1).padStart(12, '0')}`,
              )
            : [],
        )
        .filter((id) => id > cursor)
        .sort();
      const remaining = [];
      for await (const page of iterator) remaining.push(...page);
      expect(remaining.map((row) => row.id)).toEqual(expected);
      expect(
        remaining.every(
          (row) => row.memberId === current.memberId && current.accounts.has(row.identityId),
        ),
      ).toBe(true);
      expect(new Set([...(first.value ?? []), ...remaining].map((row) => row.id)).size).toBe(
        200 + expected.length,
      );
    },
  );

  it('rechecks erasure after each committed export page', async () => {
    const { ws, connectionId, runId, identity } = await setup();
    await t.db.tenant(ws, (tx) =>
      recordAttendance(
        tx,
        connectionId,
        runId,
        Array.from({ length: 205 }, (_, n) => ({ ...observation, eventId: String(n) })),
      ),
    );
    const iterator = exportAttendancePages((fn) => t.db.tenant(ws, fn), {
      member_id: identity.memberId,
      format: 'json',
    });
    const first = await iterator.next();
    expect(first.value).toHaveLength(200);
    // The first transaction has committed: erasure can acquire its locks and
    // the next page must not release the five remaining private observations.
    await redactMember(t.db, ws, { memberId: identity.memberId, reason: 'Erase during export' });
    expect((await iterator.next()).done).toBe(true);
  });

  it.skipIf(process.env.DATABASE_PERFORMANCE_BENCHMARK !== '1')(
    'bounds member-history reads using the identity page index',
    async () => {
      const { ws, connectionId, runId, identity } = await setup();
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(sql`insert into attendance_observations (connection_id, identity_id, ingest_run_id, event_id, space_id, observed_at, basis)
        select ${connectionId}::uuid, ${identity.id}::uuid, ${runId}::uuid, n::text, '20', '2026-09-01T12:00:00Z'::timestamptz, 'circle_attended_live_event_workflow' from generate_series(1, 10000) n`);
      });
      await t.system.execute(sql`ANALYZE attendance_observations`);
      await t.system.execute(sql`ANALYZE identities`);
      await t.db.tenant(ws, async (tx) => {
        const first = await listAttendance(tx, { member_id: identity.memberId, limit: 2 });
        const explained = await tx.execute(
          sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${memberAttendanceReadQuery(tx, { member_id: identity.memberId, limit: 2, cursor: first.nextCursor as string })}`,
        );
        const nodes: Record<string, unknown>[] = [];
        function visit(value: unknown): void {
          if (Array.isArray(value)) for (const item of value) visit(item);
          else if (value && typeof value === 'object') {
            const node = value as Record<string, unknown>;
            if (node['Node Type']) nodes.push(node);
            for (const child of Object.values(node)) visit(child);
          }
        }
        visit(explained.rows);
        const scans = nodes.filter((n) => n['Relation Name'] === 'attendance_observations');
        expect(scans.length).toBeGreaterThan(0);
        expect(JSON.stringify(scans)).toContain('attendance_observations_identity_page_idx');
        for (const scan of scans) {
          expect(scan['Node Type']).not.toBe('Seq Scan');
          expect(scan['Actual Rows']).toBeLessThanOrEqual(3);
        }
      });
    },
  );
  it.skipIf(process.env.DATABASE_PERFORMANCE_BENCHMARK !== '1')(
    'bounds selective member/event reads across multiple current accounts',
    async () => {
      const { ws, connectionId, runId, identity } = await setup();
      await t.db.tenant(ws, async (tx) => {
        const [second] = await tx
          .insert(schema.identities)
          .values({
            connectionId,
            memberId: identity.memberId,
            sourceKind: 'circle',
            externalId: '42:user:88',
          })
          .returning();
        if (!second) throw new Error('fixture');
        for (const account of [identity, second])
          await tx.execute(sql`
          insert into attendance_observations (connection_id, identity_id, ingest_run_id, event_id, space_id, observed_at, basis)
          select ${connectionId}::uuid, ${account.id}::uuid, ${runId}::uuid, n::text, '20',
            '2026-09-01T12:00:00Z'::timestamptz, 'circle_attended_live_event_workflow'
          from generate_series(1, 10000) n`);
      });
      await t.system.execute(sql`ANALYZE attendance_observations`);
      await t.system.execute(sql`ANALYZE identities`);
      await t.db.tenant(ws, async (tx) => {
        const filter = {
          member_id: identity.memberId,
          connection: connectionId,
          event_id: '5000',
          limit: 1,
        };
        const first = await listAttendance(tx, filter);
        expect(first.records).toHaveLength(1);
        expect(first.nextCursor).not.toBeNull();
        const second = await listAttendance(tx, { ...filter, cursor: first.nextCursor as string });
        expect(second.records).toHaveLength(1);
        expect(second.records[0]?.identityId).not.toBe(first.records[0]?.identityId);
        expect(second.nextCursor).toBeNull();
        for (const cursor of [undefined, first.nextCursor as string]) {
          const explained = await tx.execute(sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
            ${memberAttendanceReadQuery(tx, { ...filter, ...(cursor ? { cursor } : {}) })}`);
          const nodes: Record<string, unknown>[] = [];
          function visit(value: unknown): void {
            if (Array.isArray(value)) for (const item of value) visit(item);
            else if (value && typeof value === 'object') {
              const node = value as Record<string, unknown>;
              if (node['Node Type']) nodes.push(node);
              for (const child of Object.values(node)) visit(child);
            }
          }
          visit(explained.rows);
          const scans = nodes.filter((node) => node['Relation Name'] === 'attendance_observations');
          expect(scans.length).toBeGreaterThan(0);
          for (const scan of scans) {
            expect(scan['Node Type']).not.toBe('Seq Scan');
            expect(scan['Actual Rows']).toBeLessThanOrEqual(2);
            expect(Number(scan['Rows Removed by Filter'] ?? 0)).toBeLessThanOrEqual(2);
            expect(
              Number(scan['Shared Hit Blocks'] ?? 0) + Number(scan['Shared Read Blocks'] ?? 0),
            ).toBeLessThan(100);
          }
        }
      });
    },
  );

  it.skipIf(process.env.DATABASE_PERFORMANCE_BENCHMARK !== '1')(
    'uses a bounded event index for the production roster query',
    async () => {
      const { ws, connectionId, runId, identity } = await setup();
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(sql`insert into attendance_observations (connection_id, identity_id, ingest_run_id, event_id, space_id, observed_at, basis)
        select ${connectionId}::uuid, ${identity.id}::uuid, ${runId}::uuid, n::text, '20', '2026-09-01T12:00:00Z'::timestamptz, 'circle_attended_live_event_workflow' from generate_series(1, 10000) n`);
      });
      await t.system.execute(sql`ANALYZE attendance_observations`);
      await t.db.tenant(ws, async (tx) => {
        const explained = await tx.execute(
          sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${attendanceReadQuery(tx, { connection: connectionId, event_id: '30', limit: 2 })}`,
        );
        const nodes: Record<string, unknown>[] = [];
        function visit(value: unknown): void {
          if (Array.isArray(value)) {
            for (const item of value) visit(item);
          } else if (value && typeof value === 'object') {
            const node = value as Record<string, unknown>;
            if (node['Node Type']) nodes.push(node);
            for (const child of Object.values(node)) visit(child);
          }
        }
        visit(explained.rows);
        expect(
          nodes.some(
            (node) =>
              node['Relation Name'] === 'attendance_observations' &&
              node['Node Type'] === 'Seq Scan',
          ),
        ).toBe(false);
        const scans = nodes.filter((node) => node['Relation Name'] === 'attendance_observations');
        expect(scans.length).toBeGreaterThan(0);
        for (const scan of scans) expect(scan['Actual Rows']).toBeLessThanOrEqual(3);
        expect(JSON.stringify(explained.rows)).toMatch(
          /attendance_observations_(event_idx|source_key)/,
        );
      });
    },
  );
  it('a stale piece revision defers the delivery instead of failing it, and the retry imports it', async () => {
    const { ws, connectionId } = await setup();
    const { inbound_event_id: id } = await t.db.tenant(ws, (tx) =>
      recordInbound(tx, {
        connectionId,
        verified: true,
        raw: Buffer.from(
          JSON.stringify({
            type: 'live_event_ended',
            data: { event_id: 30, space_id: 20, community_id: 42, community_member_id: 7 },
          }),
        ),
      }),
    );
    const page = {
      fragments: [],
      activities: [],
      attendance: [observation],
      pieceStore: { 'circle:budget': { window: '2026-09', attempts: 2, nextRequestAt: 0 } },
    };
    const row = async () => {
      const [found] = await t.db.tenant(ws, (tx) => tx.select().from(schema.inboundEvents));
      if (!found) throw new Error('missing delivery');
      return found;
    };
    const started = new Date('2026-09-01T12:00:00Z');
    // A poll commits between this delivery reading the revision and writing its store.
    const raced = await processInbound(
      t.db,
      ws,
      id,
      async () => {
        await t.db.tenant(ws, async (tx) => {
          const current = await readPieceStore(tx, connectionId);
          await writePieceStore(tx, connectionId, current.revision, { moved: true });
        });
        return { page };
      },
      () => started,
    );
    expect(raced).toBeNull();
    const deferred = await row();
    expect(deferred).toMatchObject({ status: 'received', processedAt: null });
    expect(deferred.error).toMatch(/state changed/);
    expect(deferred.nextAttemptAt?.getTime()).toBeGreaterThan(started.getTime());
    await t.db.tenant(ws, async (tx) => {
      expect(await tx.select().from(schema.attendanceObservations)).toEqual([]);
      // The sweep skips a failed row. This one waits for its clock, then returns.
      const eligibleAt = new Date(deferred.nextAttemptAt?.getTime() ?? 0);
      expect(await pendingInbound(tx, 10, started)).toEqual([]);
      expect((await pendingInbound(tx, 10, eligibleAt)).map((r) => r.id)).toEqual([id]);
    });

    const later = deferred.nextAttemptAt ?? started;
    const effects = await processInbound(
      t.db,
      ws,
      id,
      async () => ({ page }),
      () => later,
    );
    expect(effects).not.toBeNull();
    expect(await row()).toMatchObject({ status: 'processed', error: null, nextAttemptAt: null });
    const store = await t.db.tenant(ws, (tx) => readPieceStore(tx, connectionId));
    expect(store.store['circle:budget']).toEqual(page.pieceStore['circle:budget']);
    await t.db.tenant(ws, async (tx) =>
      expect(await tx.select().from(schema.attendanceObservations)).toHaveLength(1),
    );
  });
  it('stops retrying a delivery that keeps losing the revision, with spread-out delays', async () => {
    const { ws, connectionId } = await setup();
    const { inbound_event_id: id } = await t.db.tenant(ws, (tx) =>
      recordInbound(tx, {
        connectionId,
        verified: true,
        raw: Buffer.from(
          JSON.stringify({
            type: 'live_event_ended',
            data: { event_id: 30, space_id: 20, community_id: 42, community_member_id: 7 },
          }),
        ),
      }),
    );
    let prepared = 0;
    const racing = async () => {
      prepared++;
      await t.db.tenant(ws, async (tx) => {
        const current = await readPieceStore(tx, connectionId);
        await writePieceStore(tx, connectionId, current.revision, { moved: prepared });
      });
      return { page: { fragments: [], activities: [], pieceStore: { 'circle:budget': prepared } } };
    };
    let now = new Date('2026-09-01T12:00:00Z');
    const row = async () => {
      const [found] = await t.db.tenant(ws, (tx) => tx.select().from(schema.inboundEvents));
      if (!found) throw new Error('missing delivery');
      return found;
    };
    for (const [attempt, base] of [15, 30, 60, 120, 240, 480].entries()) {
      await expect(processInbound(t.db, ws, id, racing, () => now)).resolves.toBeNull();
      const deferred = await row();
      expect(deferred.status).toBe('received');
      expect(deferred.error).toContain(`attempt ${attempt + 1} of 6`);
      const seconds = ((deferred.nextAttemptAt?.getTime() ?? 0) - now.getTime()) / 1000;
      expect(seconds).toBeGreaterThanOrEqual(base);
      expect(seconds).toBeLessThanOrEqual(base * 2);
      now = deferred.nextAttemptAt ?? now;
    }
    // Not thrown: a queue retry would have gone round again from attempt 1.
    await expect(processInbound(t.db, ws, id, racing, () => now)).resolves.toBeNull();
    const failed = await row();
    expect(failed).toMatchObject({ status: 'failed', nextAttemptAt: null });
    expect(failed.error).toMatch(/kept changing/);
    expect(prepared).toBe(7);
    // A stale job reaching it anyway spends nothing and restarts nothing.
    await expect(processInbound(t.db, ws, id, racing, () => now)).resolves.toBeNull();
    expect(await row()).toEqual(failed);
    expect(prepared).toBe(7);
    await t.db.tenant(ws, async (tx) =>
      expect(await pendingInbound(tx, 10, new Date(now.getTime() + 86400000))).toEqual([]),
    );
  });
  it('a burst of Circle deliveries all commit without contending for the piece store', async () => {
    const { ws, connectionId } = await setup();
    const delivery = (member: number) => ({
      type: 'live_event_ended',
      data: { event_id: 30, space_id: 20, community_id: 42, community_member_id: member },
    });
    const members = [101, 102, 103, 104];
    const ids = await t.db.tenant(ws, async (tx) => {
      const created: string[] = [];
      for (const member of members) {
        const [row] = await tx.insert(schema.members).values({}).returning();
        if (!row) throw new Error('fixture');
        await tx.insert(schema.identities).values({
          connectionId,
          sourceKind: 'circle',
          externalId: `42:user:${member}`,
          memberId: row.id,
        });
        const received = await recordInbound(tx, {
          connectionId,
          verified: true,
          raw: Buffer.from(JSON.stringify(delivery(member))),
        });
        created.push(received.inbound_event_id);
      }
      return created;
    });
    const before = await t.db.tenant(ws, (tx) => readPieceStore(tx, connectionId));
    const reads: string[] = [];
    const fetch = (async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname;
      reads.push(path);
      const member = path.match(/community_members\/(\d+)$/)?.[1];
      return member
        ? Response.json({ id: Number(member), user_id: Number(member), community_id: 42 })
        : Response.json({
            id: 30,
            name: 'Event',
            space: { id: 20, community_id: 42 },
            starts_at: '2026-08-01T13:00:00Z',
            location_type: 'live_room',
          });
    }) as typeof globalThis.fetch;
    const config = CircleConfig.parse({
      communityId: '42',
      monthlyRequestBudget: 1000,
      attendanceEvents: [{ eventId: '30', spaceId: '20' }],
    });
    // Nobody commits until everybody holds the same revision: the worst case.
    let waiting = members.length;
    let release: () => void = () => {};
    const together = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prepare: InboundPrepare = async ({ row, connection, runId, pieceStore }) => {
      let clock = Date.parse('2026-09-01T12:00:00Z');
      const page = await createCircleConnector({ fetch }).handleWebhook?.(
        {
          connectionId: connection.id,
          ingestRunId: runId,
          config,
          credentials: { token: 'synthetic' },
          now: () => observation.observedAt,
          processingNow: () => {
            clock += 2000;
            return new Date(clock).toISOString();
          },
          webhookVerified: true,
          ...(pieceStore ? { pieceStore } : {}),
        },
        {
          method: 'POST',
          url: 'https://ocmgr.invalid/webhooks/circle',
          headers: {},
          rawBody: JSON.stringify(row.payload),
        },
      );
      if (!page) throw new Error('no handler');
      if (--waiting === 0) release();
      await together;
      return { page };
    };
    await Promise.all(ids.map((id) => processInbound(t.db, ws, id, prepare)));
    const rows = await t.db.tenant(ws, (tx) => tx.select().from(schema.inboundEvents));
    expect(rows.map((row) => [row.status, row.error])).toEqual(
      members.map(() => ['processed', null]),
    );
    expect(reads).toHaveLength(members.length * 2);
    await t.db.tenant(ws, async (tx) =>
      expect(await tx.select().from(schema.attendanceObservations)).toHaveLength(members.length),
    );
    expect((await t.db.tenant(ws, (tx) => readPieceStore(tx, connectionId))).revision).toBe(
      before.revision,
    );
  });
  it('a burst of piece webhooks all commit when none of them changes the store', async () => {
    const ws = await seedWorkspace(t.system);
    const mapping = pieceMapping('hubspot');
    const contact = (id: number) => ({
      id: String(id),
      updatedAt: '2026-09-11T12:00:00.000Z',
      properties: { email: `member-${id}@example.com`, firstname: 'Member' },
      associations: { companies: { results: [] } },
    });
    const connector = createPieceConnector(mapping, {
      invoke: async (_mapping, input) => ({
        ok: true,
        result: {
          status: 200,
          body: contact(
            Number(
              String((input.propsValue.url as { url: string }).url)
                .split('/')
                .at(-1),
            ),
          ),
        },
        // Equal, not identical, as a subprocess hands it back.
        store: JSON.parse(JSON.stringify(input.store)),
      }),
    });
    // The worker's concurrency: all of them hold one revision until the last has read.
    const contacts = [1, 2, 3, 4, 5, 6, 7, 8];
    const { connectionId, ids } = await t.db.tenant(ws, async (tx) => {
      const connectionId = await seedConnection(tx, 'generic');
      await tx
        .update(schema.connections)
        .set({ config: { connector: 'piece:hubspot' } })
        .where(eq(schema.connections.id, connectionId));
      await writePieceStore(tx, connectionId, 0, {
        'hubspot:lastFull': 1,
        checkpoint: { b: 1, a: [2] },
      });
      const ids: string[] = [];
      for (const objectId of contacts) {
        const received = await recordInbound(tx, {
          connectionId,
          verified: true,
          raw: Buffer.from(
            JSON.stringify([{ objectId, portalId: 123, subscriptionType: 'contact.creation' }]),
          ),
        });
        ids.push(received.inbound_event_id);
      }
      return { connectionId, ids };
    });
    const before = await t.db.tenant(ws, (tx) => readPieceStore(tx, connectionId));
    let waiting = contacts.length;
    let release: () => void = () => {};
    const together = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prepare: InboundPrepare = async ({ row, connection, runId, pieceStore }) => {
      const page = await connector.handleWebhook?.(
        {
          connectionId: connection.id,
          ingestRunId: runId,
          config: { enabled: true, hubspotPortalId: '123' },
          credentials: { access_token: 'synthetic' },
          now: () => observation.observedAt,
          webhookVerified: true,
          ...(pieceStore ? { pieceStore } : {}),
        },
        {
          method: 'POST',
          url: 'https://ocmgr.invalid/webhooks/hubspot',
          headers: {},
          rawBody: JSON.stringify(row.payload),
        },
      );
      if (!page) throw new Error('no handler');
      expect(page.pieceStore).toEqual(before.store);
      if (--waiting === 0) release();
      await together;
      return { page };
    };
    await Promise.all(ids.map((id) => processInbound(t.db, ws, id, prepare)));
    const rows = await t.db.tenant(ws, (tx) => tx.select().from(schema.inboundEvents));
    expect(rows.map((row) => [row.status, row.error])).toEqual(
      contacts.map(() => ['processed', null]),
    );
    const after = await t.db.tenant(ws, (tx) => readPieceStore(tx, connectionId));
    expect(after.revision).toBe(before.revision);
    expect(after.store).toEqual(before.store);
  });
  it('refuses a roster for a connection that is not Circle rather than reporting nobody', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx, 'github');
      await expect(
        listAttendance(tx, { connection, event_id: '30', limit: 50 }),
      ).rejects.toBeInstanceOf(RequestRefusedError);
    });
  });
});
