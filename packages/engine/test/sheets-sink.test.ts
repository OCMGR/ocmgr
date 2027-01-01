/**
 * The Google Sheets sink through the engine: `verify` creates the
 * header on an empty tab and refuses a tab that is somebody else's, and the
 * member and organisation mappings share one `piece:google-sheets` connection.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import {
  createPieceConnector,
  invokeSheetAction,
  pieceMapping,
  SHEETS_READ_ROWS,
  sheetHeader,
  sinkMappingById,
} from '@ocmgr/pieces-host';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { fakeSheets, SPREADSHEET } from '../../pieces/host/test/sheets-fake.js';
import { createConnection, updateConnection } from '../src/connections.js';
import { createSink, deliverSink, type SinkRuntime, verifySink } from '../src/sinks.js';

describe.skipIf(databaseUrl() === null)('google-sheets sink verification', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `sheets:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  async function setup(
    options: { spreadsheet?: boolean; credentials?: Record<string, string> } = {},
  ) {
    const ws = await seedWorkspace(t.system);
    const connector = () =>
      createPieceConnector(pieceMapping('piece:google-sheets'), {}) as unknown as Connector;
    const connection = await t.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'piece:google-sheets',
          config: {
            connector: 'piece:google-sheets',
            ...(options.spreadsheet === false ? {} : { spreadsheet_id: SPREADSHEET }),
          },
          credentials: options.credentials ?? { access_token: 'ya29.test' },
        },
        connector(),
      ),
    );
    const [members, organisations] = await t.db.tenant(ws, async (tx) => [
      await createSink(tx, {
        name: 'Members sheet',
        mapping: 'google-sheets',
        connectionId: connection.id,
      }),
      await createSink(tx, {
        name: 'Companies sheet',
        mapping: 'google-sheets-organisations',
        connectionId: connection.id,
      }),
    ]);
    return { ws, connector, connectionId: connection.id, members, organisations };
  }

  /*
   * drive.file: the grant reaches only files this app created, so
   * a connection that names no spreadsheet gets one at verify, recorded on the
   * connection, and the second sink on it finds that one rather than making
   * another.
   */
  it('creates the spreadsheet at verify and records it on the connection, once', async () => {
    const { ws, connector, connectionId, members, organisations } = await setup({
      spreadsheet: false,
    });
    const sheet = fakeSheets({});
    const runtime = {
      connectorFor: connector,
      invoke: sheet.runtime.invoke,
    } as unknown as SinkRuntime;
    const first = await verifySink(t.db, ws, members.id, runtime);
    expect(first.ok).toBe(true);
    expect(first.details.provisioned).toMatchObject({
      configKey: 'spreadsheet_id',
      id: SPREADSHEET,
    });
    expect(first.message).toContain(SPREADSHEET);
    expect(sheet.created).toEqual([
      { title: 'Datum community', tabs: ['ocmgr_members', 'ocmgr_organisations'] },
    ]);
    const stored = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .select({ config: schema.connections.config })
        .from(schema.connections)
        .where(eq(schema.connections.id, connectionId));
      const audit = await tx
        .select({ action: schema.auditEvents.action })
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'connection.updated'));
      return { config: row?.config, audit };
    });
    expect(stored.config).toMatchObject({ spreadsheet_id: SPREADSHEET });
    expect(stored.audit).toHaveLength(1);
    const second = await verifySink(t.db, ws, organisations.id, runtime);
    expect(second.ok).toBe(true);
    expect(second.details.provisioned).toBeUndefined();
    expect(sheet.created).toHaveLength(1);
    expect(sheet.tabs.ocmgr_members?.[0]).toEqual(sheetHeader(sinkMappingById('google-sheets')));
    expect(sheet.tabs.ocmgr_organisations?.[0]).toEqual(
      sheetHeader(sinkMappingById('google-sheets-organisations')),
    );
  });

  it('serializes first verifies before the creation request and retains interrupted provisioning', async () => {
    const { ws, connector, members, organisations } = await setup({
      spreadsheet: false,
    });
    const sheet = fakeSheets({});
    let release = () => {};
    let started = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    let creates = 0;
    const runtime = {
      connectorFor: connector,
      invoke: async (...args: Parameters<typeof sheet.runtime.invoke>) => {
        const invocation = args[1];
        if (
          (invocation.propsValue.url as { url: string }).url ===
          'https://sheets.googleapis.com/v4/spreadsheets'
        ) {
          creates++;
          started();
          // Only the first request waits: a duplicate request must expose the race
          // without a timer or a hanging barrier.
          if (creates === 1) await gate;
        }
        return sheet.runtime.invoke(...args);
      },
    } as unknown as SinkRuntime;
    const first = verifySink(t.db, ws, members.id, runtime);
    await ready;
    try {
      const second = await verifySink(t.db, ws, organisations.id, runtime);
      expect(creates).toBe(1);
      expect(second).toMatchObject({
        ok: false,
        details: { hint: expect.stringContaining('provisioning') },
      });
    } finally {
      release();
      await first.catch(() => {});
    }
    expect((await first).ok).toBe(true);
    expect((await verifySink(t.db, ws, organisations.id, runtime)).ok).toBe(true);
    expect(creates).toBe(1);
  });

  it('resumes a lost config write and permits an explicit replacement after completion', async () => {
    const { ws, connector, connectionId, members } = await setup({ spreadsheet: false });
    const sheet = fakeSheets({});
    let interruptWrite = false;
    const runtime = {
      connectorFor: () => {
        if (interruptWrite) {
          interruptWrite = false;
          throw new Error('interrupted config write');
        }
        return connector();
      },
      invoke: async (...args: Parameters<typeof sheet.runtime.invoke>) => {
        const result = await sheet.runtime.invoke(...args);
        if (
          (args[1].propsValue.url as { url: string }).url ===
          'https://sheets.googleapis.com/v4/spreadsheets'
        )
          interruptWrite = true;
        return result;
      },
    } as unknown as SinkRuntime;
    await expect(verifySink(t.db, ws, members.id, runtime)).rejects.toThrow(
      'interrupted config write',
    );
    const resumed = {
      connectorFor: connector,
      invoke: sheet.runtime.invoke,
    } as unknown as SinkRuntime;
    expect((await verifySink(t.db, ws, members.id, resumed)).ok).toBe(true);
    expect(sheet.created).toHaveLength(1);
    // The documented permission repair deliberately clears a completed file
    // binding; it must allow provisioning a replacement, unlike a crash retry.
    await t.db.tenant(ws, (tx) =>
      updateConnection(tx, {
        connectionId,
        config: { spreadsheet_id: null },
        connectorFor: connector,
      }),
    );
    expect((await verifySink(t.db, ws, members.id, resumed)).ok).toBe(true);
    expect(sheet.created).toHaveLength(2);
  });

  it('does not repeat an external creation whose response was lost', async () => {
    const { ws, connector, connectionId, members } = await setup({ spreadsheet: false });
    const sheet = fakeSheets({});
    let creates = 0;
    const runtime = {
      connectorFor: connector,
      invoke: async (...args: Parameters<typeof sheet.runtime.invoke>) => {
        creates++;
        await sheet.runtime.invoke(...args);
        return { ok: false, error: 'http', httpStatus: 502 };
      },
    } as unknown as SinkRuntime;
    expect((await verifySink(t.db, ws, members.id, runtime)).ok).toBe(false);
    const retry = await verifySink(t.db, ws, members.id, runtime);
    expect(retry.ok).toBe(false);
    expect(retry.details.hint).toContain('interrupted');
    expect(creates).toBe(1);
    await t.db.tenant(ws, (tx) =>
      updateConnection(tx, {
        connectionId,
        config: { spreadsheet_id: SPREADSHEET },
        connectorFor: connector,
      }),
    );
    expect(
      (
        await verifySink(t.db, ws, members.id, {
          connectorFor: connector,
          invoke: sheet.runtime.invoke,
        } as unknown as SinkRuntime)
      ).ok,
    ).toBe(true);
  });

  it('keeps a grant made under the spreadsheets scope working, and says not to reconnect it', async () => {
    const { ws, connector, members } = await setup({
      credentials: {
        access_token: 'ya29.test',
        scope: 'https://www.googleapis.com/auth/spreadsheets',
      },
    });
    const sheet = fakeSheets({ ocmgr_members: [] });
    const runtime = {
      connectorFor: connector,
      invoke: sheet.runtime.invoke,
    } as unknown as SinkRuntime;
    const result = await verifySink(t.db, ws, members.id, runtime);
    expect(result.ok).toBe(true);
    expect(result.message).toMatch(/older .*auth\/spreadsheets grant and keeps working/);
    expect(result.message).toContain('drive.file');
    expect(sheet.created).toHaveLength(0);
  });

  it('tells a drive.file grant that cannot reach a named spreadsheet exactly what to run', async () => {
    const { ws, connector, connectionId, members } = await setup();
    const sheet = fakeSheets({ ocmgr_members: [] }, { unreachable: true });
    const runtime = {
      connectorFor: connector,
      invoke: sheet.runtime.invoke,
    } as unknown as SinkRuntime;
    const result = await verifySink(t.db, ws, members.id, runtime);
    expect(result.ok).toBe(false);
    expect(result.message).toContain(
      `ocmgr connection update ${connectionId} --config '{"spreadsheet_id":null}'`,
    );
    // The web toast prefers details.hint over message.
    expect(result.details.hint).toBe(result.message);
    // Nothing was written, and no header write was attempted on a 404.
    expect(sheet.asked.every((a) => a.method === 'GET')).toBe(true);
    expect(sheet.created).toHaveLength(0);
  });

  it('writes the header on empty tabs, for both subjects on one connection', async () => {
    const { ws, connector, members, organisations } = await setup();
    const sheet = fakeSheets({ ocmgr_members: [], ocmgr_organisations: [] });
    const runtime = {
      connectorFor: connector,
      invoke: sheet.runtime.invoke,
    } as unknown as SinkRuntime;
    expect((await verifySink(t.db, ws, members.id, runtime)).ok).toBe(true);
    expect((await verifySink(t.db, ws, organisations.id, runtime)).ok).toBe(true);
    expect(sheet.tabs.ocmgr_members?.[0]).toEqual(sheetHeader(sinkMappingById('google-sheets')));
    expect(sheet.tabs.ocmgr_organisations?.[0]).toEqual(
      sheetHeader(sinkMappingById('google-sheets-organisations')),
    );
    // Verifying again reads a matching header and writes nothing.
    const writes = () =>
      sheet.asked.filter((a) => a.method !== 'GET' && !a.url.endsWith(':getByDataFilter'));
    expect(writes()).toHaveLength(2);
    expect((await verifySink(t.db, ws, members.id, runtime)).ok).toBe(true);
    expect(writes()).toHaveLength(2);
  });

  it('reports data added between the initial check and header creation', async () => {
    const { ws, connector, members } = await setup();
    const sheet = fakeSheets();
    const result = await verifySink(t.db, ws, members.id, {
      connectorFor: connector,
      invoke: async (...args: Parameters<typeof sheet.runtime.invoke>) => {
        const response = await sheet.runtime.invoke(...args);
        if (sheet.asked.length === 3) sheet.tabs.ocmgr_members?.push([], ['Notes']);
        return response;
      },
    } as unknown as SinkRuntime);
    expect(result.ok).toBe(false);
    expect(result.message).toContain('already contains data');
    expect(result.details.hint).toBe(result.message);
    expect(sheet.tabs.ocmgr_members).toEqual([[], ['Notes']]);
  });

  it('keeps a verified sink verified when a delivery adds a row during the check', async () => {
    const { ws, connector, members } = await setup();
    const rows = [
      sheetHeader(sinkMappingById('google-sheets')),
      ...Array.from({ length: 1_200 }, (_, i) => [`member-${i}`]),
    ];
    const sheet = fakeSheets({ ocmgr_members: rows });
    const verify = (invoke: typeof sheet.runtime.invoke) =>
      verifySink(t.db, ws, members.id, {
        connectorFor: connector,
        invoke,
      } as unknown as SinkRuntime);
    const stored = () =>
      t.db.tenant(
        ws,
        async (tx) =>
          (
            await tx
              .select({ at: schema.sinks.verifiedAt, error: schema.sinks.lastError })
              .from(schema.sinks)
              .where(eq(schema.sinks.id, members.id))
          )[0],
      );
    expect((await verify(sheet.runtime.invoke)).ok).toBe(true);
    const before = await stored();
    const asked = sheet.asked.length;
    const result = await verify(async (...args: Parameters<typeof sheet.runtime.invoke>) => {
      const response = await sheet.runtime.invoke(...args);
      if (sheet.asked.length === asked + 1) sheet.tabs.ocmgr_members?.push(['new-member']);
      return response;
    });
    expect(result).toMatchObject({ ok: false, details: { retryable: true } });
    expect(await stored()).toEqual(before);
    expect(before?.at).not.toBeNull();
    expect((await verify(sheet.runtime.invoke)).ok).toBe(true);
  });

  it('says how to repair a missing tab', async () => {
    const { ws, connector, members } = await setup();
    const sheet = fakeSheets({ other: [] });
    const result = await verifySink(t.db, ws, members.id, {
      connectorFor: connector,
      invoke: sheet.runtime.invoke,
    } as unknown as SinkRuntime);
    expect(result.ok).toBe(false);
    expect(result.details.hint).toContain('Add an empty tab named ocmgr_members');
  });

  it('withdraws verification when the grid or ID column would prevent delivery', async () => {
    const { ws, connector, members } = await setup();
    const header = sheetHeader(sinkMappingById('google-sheets'));
    const sheet = fakeSheets({ ocmgr_members: [header, ['member']] });
    const grid = sheet.tabs.ocmgr_members;
    if (!grid) throw new Error('missing tab');
    const verify = () =>
      verifySink(t.db, ws, members.id, {
        connectorFor: connector,
        invoke: sheet.runtime.invoke,
      } as unknown as SinkRuntime);
    const verified = () =>
      t.db.tenant(
        ws,
        async (tx) =>
          (
            await tx
              .select({ at: schema.sinks.verifiedAt })
              .from(schema.sinks)
              .where(eq(schema.sinks.id, members.id))
          )[0]?.at,
      );
    expect((await verify()).ok).toBe(true);
    grid.push([123]);
    expect(await verify()).toMatchObject({
      ok: false,
      message: expect.stringContaining('literal text IDs'),
    });
    expect(await verified()).toBeNull();
    grid.pop();
    expect((await verify()).ok).toBe(true);
    grid.length = SHEETS_READ_ROWS + 1;
    expect(await verify()).toMatchObject({
      ok: false,
      message: expect.stringContaining('allocated rows'),
    });
    expect(await verified()).toBeNull();
  });

  /*
   * Pacing is a queue, not a refusal. A delivery the host holds back under the
   * per-minute budget made no request, so it must not spend one of its six
   * attempts: a backfill of thousands would otherwise end in thousands of
   * `failed` rows, an erasure among them. And an erasure behind a backfill
   * still goes.
   */
  /** Provider work must never run while this process holds a transaction or a lock. */
  const heldDuringCall = async () =>
    (
      await t.pool.query(
        `select
           (select count(*)::int from pg_stat_activity
             where datname = current_database() and state like 'idle in transaction%') as open_tx,
           (select count(*)::int from pg_locks
             where locktype = 'advisory'
               and database = (select oid from pg_database where datname = current_database())
           ) as advisory`,
      )
    ).rows[0];

  it('releases a provisioning claim when no request was made, so the next verify provisions', async () => {
    const { ws, connector, connectionId, members } = await setup({ spreadsheet: false });
    const sheet = fakeSheets({});
    let busy = true;
    const held: unknown[] = [];
    const runtime = {
      connectorFor: connector,
      invoke: async (...args: Parameters<typeof sheet.runtime.invoke>) => {
        held.push(await heldDuringCall());
        return busy ? ({ ok: false, error: 'capacity' } as const) : sheet.runtime.invoke(...args);
      },
    } as unknown as SinkRuntime;
    const refused = await verifySink(t.db, ws, members.id, runtime);
    expect(refused).toMatchObject({
      ok: false,
      message: expect.stringContaining('worker is busy'),
      details: { retryable: true },
    });
    expect(JSON.stringify(refused)).not.toContain('Drive');
    expect(sheet.created).toEqual([]);
    busy = false;
    const second = await verifySink(t.db, ws, members.id, runtime);
    expect(second.ok).toBe(true);
    expect(second.details.provisioned).toMatchObject({ id: SPREADSHEET });
    expect(sheet.created).toHaveLength(1);
    const [marker] = await t.db.tenant(ws, (tx) =>
      tx
        .select({ value: schema.pieceStore.value })
        .from(schema.pieceStore)
        .where(eq(schema.pieceStore.connectionId, connectionId)),
    );
    expect(marker?.value).toEqual({ state: 'complete', id: SPREADSHEET });
    expect(held.length).toBeGreaterThan(1);
    for (const row of held) expect(row).toEqual({ open_tx: 0, advisory: 0 });
  });

  it('leaves an existing verification alone when the worker has no capacity', async () => {
    const { ws, connector, members } = await setup();
    const verifiedAt = new Date(Date.now() - 86_400_000);
    await t.db.tenant(ws, (tx) =>
      tx.update(schema.sinks).set({ verifiedAt }).where(eq(schema.sinks.id, members.id)),
    );
    const refused = await verifySink(t.db, ws, members.id, {
      connectorFor: connector,
      invoke: async () => ({ ok: false, error: 'capacity' }),
    } as unknown as SinkRuntime);
    expect(refused).toMatchObject({ ok: false, details: { retryable: true } });
    const [row] = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.sinks).where(eq(schema.sinks.id, members.id)),
    );
    expect(row).toMatchObject({ verifiedAt, lastError: null });
  });

  it.each(['upsert', 'redact'] as const)(
    'spends no attempt on seven capacity refusals of a %s, and neither calls nor fails it',
    async (action) => {
      const { ws, connector, members } = await setup();
      await t.db.tenant(ws, (tx) =>
        tx
          .update(schema.sinks)
          .set({ enabled: true, verifiedAt: new Date() })
          .where(eq(schema.sinks.id, members.id)),
      );
      const id = await t.db.tenant(ws, async (tx) => {
        const [member] = await tx.insert(schema.members).values({}).returning();
        const [row] = await tx
          .insert(schema.sinkDeliveries)
          .values({ sinkId: members.id, eventId: randomUUID(), memberId: member?.id, action })
          .returning();
        return row?.id as string;
      });
      let clock = Date.now();
      const runtime = {
        connectorFor: connector,
        now: () => new Date(clock),
        invoke: async () => ({ ok: false, error: 'capacity' }),
      } as unknown as SinkRuntime;
      for (let round = 0; round < 7; round++) {
        const outcome = await deliverSink(t.db, ws, id, runtime);
        expect(outcome).toMatchObject({ status: 'retry_after' });
        if (outcome.status !== 'retry_after') throw new Error('expected a wait');
        expect(outcome.seconds).toBeGreaterThanOrEqual(30);
        expect(outcome.seconds).toBeLessThanOrEqual(60);
        clock += (outcome.seconds + 1) * 1000;
      }
      const [row] = await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, id)),
      );
      expect(row).toMatchObject({
        status: 'pending',
        attempts: 0,
        leasedUntil: null,
        lastError: expect.stringContaining('worker is busy'),
      });
    },
  );

  it('appends nothing once the lease could lapse, and appends one row when it comes back', async () => {
    const { ws, connector, members } = await setup();
    const sheet = fakeSheets({ ocmgr_members: [sheetHeader(sinkMappingById('google-sheets'))] });
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.sinks)
        .set({ enabled: true, verifiedAt: new Date() })
        .where(eq(schema.sinks.id, members.id)),
    );
    const id = await t.db.tenant(ws, async (tx) => {
      const [member] = await tx.insert(schema.members).values({}).returning();
      const [row] = await tx
        .insert(schema.sinkDeliveries)
        .values({
          sinkId: members.id,
          eventId: randomUUID(),
          memberId: member?.id,
          action: 'upsert',
        })
        .returning();
      return row?.id as string;
    });
    const real = Date.now();
    let skew = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => real + skew);
    try {
      let late = true;
      const now = new Date(real + 3_600_000);
      const runtime = {
        connectorFor: connector,
        now: () => now,
        invoke: async (...args: Parameters<typeof sheet.runtime.invoke>) => {
          const outcome = await sheet.runtime.invoke(...args);
          // The read that finds no key returns, then the slot stays busy past the lease.
          if (late && sheet.asked.some((call) => call.url.endsWith(':getByDataFilter')))
            skew = 90_000;
          return outcome;
        },
      } as unknown as SinkRuntime;
      expect(await deliverSink(t.db, ws, id, runtime)).toMatchObject({ status: 'retry_after' });
      const posts = () =>
        sheet.asked.filter((call) => call.method === 'POST').map((call) => call.url);
      // Only the lookup read, which is a POST; nothing is appended.
      expect(posts()).toEqual([expect.stringMatching(/:getByDataFilter$/)]);
      const [held] = await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, id)),
      );
      expect(held).toMatchObject({ status: 'pending', attempts: 0, leasedUntil: null });
      late = false;
      skew = 0;
      const retried = {
        ...runtime,
        now: () => new Date(now.getTime() + 120_000),
      } as SinkRuntime;
      expect(await deliverSink(t.db, ws, id, retried)).toMatchObject({ status: 'sent' });
      expect(posts()).toEqual([
        expect.stringMatching(/:getByDataFilter$/),
        expect.stringMatching(/:getByDataFilter$/),
        expect.stringMatching(/:append$/),
      ]);
    } finally {
      clock.mockRestore();
    }
  });

  it('reports a refused re-check after creating the header as busy, not as a missing key', async () => {
    const { ws, connector, members } = await setup();
    const verifiedAt = new Date(Date.now() - 86_400_000);
    await t.db.tenant(ws, (tx) =>
      tx.update(schema.sinks).set({ verifiedAt }).where(eq(schema.sinks.id, members.id)),
    );
    const sheet = fakeSheets({ ocmgr_members: [] });
    const refused = await verifySink(t.db, ws, members.id, {
      connectorFor: connector,
      invoke: async (...args: Parameters<typeof sheet.runtime.invoke>) =>
        sheet.asked.some((call) => call.method === 'PUT')
          ? { ok: false, error: 'capacity' }
          : sheet.runtime.invoke(...args),
    } as unknown as SinkRuntime);
    expect(refused).toMatchObject({ ok: false, details: { retryable: true } });
    const [row] = await t.db.tenant(ws, (tx) =>
      tx.select().from(schema.sinks).where(eq(schema.sinks.id, members.id)),
    );
    expect(row).toMatchObject({ verifiedAt, lastError: null });
  });

  it.each(['redact', 'merge'] as const)(
    'keeps %s recoverable until the ID column is restored and then clears only its own row',
    async (action) => {
      const { ws, connector, members } = await setup();
      const header = sheetHeader(sinkMappingById('google-sheets'));
      const survivor = randomUUID();
      const delivery = await t.db.tenant(ws, async (tx) => {
        await tx
          .update(schema.sinks)
          .set({ enabled: true, verifiedAt: new Date() })
          .where(eq(schema.sinks.id, members.id));
        await tx.insert(schema.members).values({ id: survivor });
        const [member] = await tx
          .insert(schema.members)
          .values(action === 'merge' ? { status: 'tombstone', mergedInto: survivor } : {})
          .returning();
        const [row] = await tx
          .insert(schema.sinkDeliveries)
          .values({
            sinkId: members.id,
            eventId: randomUUID(),
            memberId: member?.id,
            action,
          })
          .returning();
        return row;
      });
      if (!delivery?.memberId) throw new Error('missing test member');
      const row = header.map((field) => (field === 'member_id' ? delivery.memberId : 'target'));
      const other = header.map((field) => (field === 'member_id' ? survivor : 'untouched'));
      const sheet = fakeSheets({ ocmgr_members: [header, row, other] });
      const grid = sheet.tabs.ocmgr_members;
      if (!grid) throw new Error('missing tab');
      for (const [i, r] of grid.entries()) r.unshift(i ? 'manual' : 'Notes');
      const runtime = {
        connectorFor: connector,
        invoke: sheet.runtime.invoke,
      } as unknown as SinkRuntime;
      expect(await deliverSink(t.db, ws, delivery.id, runtime)).toMatchObject(
        action === 'redact'
          ? { status: 'retry_after', seconds: 3600, sweepWakes: true }
          : { status: 'retry_after', seconds: 60 },
      );
      const [held] = await t.db.tenant(ws, (tx) =>
        tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, delivery.id)),
      );
      expect(held).toMatchObject({
        status: 'pending',
        attempts: action === 'redact' ? 0 : 1,
        leasedUntil: null,
        lastError: expect.stringContaining('header changed'),
      });
      for (const r of grid) r.shift();
      expect(grid).toEqual([header, row, other]);
      expect(
        await deliverSink(t.db, ws, delivery.id, {
          ...runtime,
          now: () => new Date(Date.now() + 3_700_000),
        }),
      ).toMatchObject({ status: 'sent' });
      expect(grid[1]?.[header.indexOf('email')]).toBe('');
      if (action === 'redact') expect(grid[1]?.[header.indexOf('redacted')]).toBe(true);
      else expect(grid[1]?.[header.indexOf('merged_into')]).toBe(survivor);
      expect(grid[2]).toEqual(other);
    },
  );

  it('keeps the attempts of a paced delivery, and lets an erasure past a backfill', async () => {
    const { ws, connector, members } = await setup();
    const sheet = fakeSheets({ ocmgr_members: [sheetHeader(sinkMappingById('google-sheets'))] });
    const runtime = {
      connectorFor: connector,
      invoke: sheet.runtime.invoke,
    } as unknown as SinkRuntime;
    const connectionId = await t.db.tenant(ws, async (tx) => {
      await tx
        .update(schema.sinks)
        .set({ enabled: true, verifiedAt: new Date() })
        .where(eq(schema.sinks.id, members.id));
      const [sink] = await tx.select().from(schema.sinks).where(eq(schema.sinks.id, members.id));
      return sink?.connectionId as string;
    });
    // A backfill already spending this connection's minute.
    const piece = pieceMapping('piece:google-sheets');
    const ctx = {
      connectionId,
      ingestRunId: 'run',
      config: { enabled: true, spreadsheet_id: SPREADSHEET },
      credentials: { access_token: 'ya29.test' },
      now: () => new Date().toISOString(),
    };
    for (let i = 0; i < 40; i++) {
      const out = await invokeSheetAction(ctx, {
        sink: sinkMappingById('google-sheets'),
        piece,
        op: 'upsert',
        key: `backfill-${i}`,
        fields: { member_id: `backfill-${i}` },
        runtime: sheet.runtime,
      });
      if (out.status === 'retry') break;
    }
    const delivery = async (action: 'upsert' | 'redact') =>
      t.db.tenant(ws, async (tx) => {
        const [member] = await tx.insert(schema.members).values({}).returning();
        const [row] = await tx
          .insert(schema.sinkDeliveries)
          .values({ sinkId: members.id, eventId: randomUUID(), memberId: member?.id, action })
          .returning();
        return row?.id as string;
      });
    const read = (id: string) =>
      t.db.tenant(
        ws,
        async (tx) =>
          (
            await tx.select().from(schema.sinkDeliveries).where(eq(schema.sinkDeliveries.id, id))
          )[0],
      );
    const upsert = await delivery('upsert');
    expect(await deliverSink(t.db, ws, upsert, runtime)).toMatchObject({ status: 'retry_after' });
    expect(await read(upsert)).toMatchObject({ status: 'pending', attempts: 0, leasedUntil: null });
    const erasure = await delivery('redact');
    expect((await deliverSink(t.db, ws, erasure, runtime)).status).not.toBe('retry_after');
    expect((await read(erasure))?.status).not.toBe('pending');
  });

  it("refuses a tab whose header is somebody else's, and writes nothing to it", async () => {
    const { ws, connector, members } = await setup();
    const sheet = fakeSheets({ ocmgr_members: [['Name', 'Email']] });
    const runtime = {
      connectorFor: connector,
      invoke: sheet.runtime.invoke,
    } as unknown as SinkRuntime;
    const result = await verifySink(t.db, ws, members.id, runtime);
    expect(result.ok).toBe(false);
    expect(sheet.tabs.ocmgr_members).toEqual([['Name', 'Email']]);
    expect(sheet.asked.every((a) => a.method === 'GET')).toBe(true);
  });
});
