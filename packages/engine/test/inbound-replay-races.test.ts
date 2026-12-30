/**
 * A replayed webhook against an erasure and against an import of the same
 * person. Each order is forced: one side is held at a named statement while
 * the other runs into its locks, so a pass does not depend on timing.
 */
import { randomBytes } from 'node:crypto';
import type { BackfillPage, Connector, ConnectorContext } from '@ocmgr/core';
import { createDb, schema, type TenantDb, type TenantTx } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { runBackfill } from '../src/backfill.js';
import { createConnection, prepareConnectionCreate } from '../src/connections.js';
import { processInbound, recordInbound, replayInbound } from '../src/inbound.js';
import { PieceStateConflictError, readPieceStore } from '../src/piece-store.js';
import { redactMember } from '../src/redact.js';

const OLD = '2026-11-01T10:00:00.000Z';
const NEW = '2026-11-02T10:00:00.000Z';
/** Every value about the person carries this word; nothing else does. */
const PRIVATE = 'raceprivate';
const person = { id: 'p', name: `Old ${PRIVATE}`, email: `${PRIVATE}@example.test` };
const bystander = { id: 'b', name: 'Bystander', email: 'bystander@example.test' };
const post = (id: string, userId: string) => ({ id, userId, type: 'post', occurredAt: OLD });

function gate<T = void>() {
  let release!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

/** A database whose first transaction to run `after` stops before `at`. */
function heldAt(pool: pg.Pool, after: RegExp, at: RegExp) {
  const entered = gate<number>();
  const resume = gate();
  let used = false;
  const bind = <T extends object>(target: T): T => {
    let seen = false;
    return new Proxy(target, {
      get(t, prop, receiver) {
        const value = Reflect.get(t, prop, receiver);
        if (prop === 'query' && typeof value === 'function')
          return async (...args: unknown[]) => {
            const config = args[0] as string | { text?: string };
            const text = typeof config === 'string' ? config : (config?.text ?? '');
            if (after.test(text)) seen = true;
            if (seen && !used && at.test(text)) {
              used = true;
              entered.release((t as unknown as { processID: number }).processID);
              await resume.promise;
            }
            return value.apply(t, args);
          };
        if (prop === 'connect' && typeof value === 'function')
          return async () => bind(await value.call(t));
        return typeof value === 'function' ? value.bind(t) : value;
      },
    });
  };
  const never = new Promise<never>((_resolve, reject) =>
    setTimeout(reject, 20_000, new Error(`no transaction ran ${after} and ${at}`)).unref(),
  );
  never.catch(() => undefined);
  return {
    db: createDb(bind(pool)),
    entered: Promise.race([entered.promise, never]),
    release: () => resume.release(),
  };
}
const COMMIT = /^commit/i;

function connector(pages: (ctx: ConnectorContext, cursor: unknown) => Promise<BackfillPage>) {
  return {
    name: 'generic',
    source: 'generic',
    durableState: true,
    setup: { inputs: [], humanSteps: [], verify: { description: 'fixture' } },
    configSchema: z.object({}),
    cursorSchema: z.unknown(),
    verify: async () => ({ ok: true, message: 'fixture', details: {} }),
    discover: async () => ({}),
    backfill: pages,
  } as unknown as Connector;
}

/** One imported page about `ids`, newer than the webhook. */
function importPage(
  ctx: ConnectorContext,
  ids: string[],
  rest: Partial<BackfillPage> = {},
): BackfillPage {
  const base = {
    connectionId: ctx.connectionId,
    ingestRunId: ctx.ingestRunId,
    source: 'generic' as const,
  };
  return {
    fragments: ids.map((id) => ({
      ...base,
      externalId: `id:${id}`,
      field: 'name' as const,
      value: id === person.id ? `New ${PRIVATE}` : `Imported ${id}`,
      verified: false,
      observedAt: NEW,
    })),
    activities: ids.map((id) => ({
      ...base,
      externalId: `imported-${id}`,
      identityExternalId: `id:${id}`,
      type: 'post',
      occurredAt: OLD,
      payload: {},
    })),
    nextCursor: null,
    stats: {},
    ...rest,
  };
}

describe.skipIf(databaseUrl() === null)('a replayed webhook races', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `races:${randomBytes(32).toString('base64')}`);
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    vi.unstubAllEnvs();
  });

  async function setup(
    pages: Parameters<typeof connector>[0] = async (ctx) => importPage(ctx, ['p']),
  ) {
    const ws = await seedWorkspace(t.system);
    const run = <T>(fn: (tx: TenantTx) => Promise<T>) => t.db.tenant(ws, fn);
    const c = connector(pages);
    const input = await prepareConnectionCreate({ kind: 'generic', config: {} }, c);
    const connection = await run((tx) => createConnection(tx, input, c));
    const receive = (payload: unknown, extra: Partial<Parameters<typeof recordInbound>[1]> = {}) =>
      run((tx) =>
        recordInbound(tx, {
          connectionId: connection.id,
          raw: Buffer.from(JSON.stringify(payload)),
          verified: true,
          now: new Date(OLD),
          ...extra,
        }),
      ).then((r) => r.inbound_event_id);
    const identity = async (id: string) =>
      (
        await run((tx) =>
          tx
            .select()
            .from(schema.identities)
            .where(eq(schema.identities.externalId, `id:${id}`)),
        )
      )[0];
    const receipt = async (id: string) =>
      (
        await run((tx) =>
          tx.select().from(schema.inboundEvents).where(eq(schema.inboundEvents.id, id)),
        )
      )[0];
    const names = async () =>
      (await run((tx) => tx.select().from(schema.memberProfiles)))
        .map((p) => (p.attrs as { name?: string }).name)
        .filter((name) => name !== undefined)
        .sort();
    const activities = async () =>
      (await run((tx) => tx.select().from(schema.activityEvents))).map((a) => a.externalId).sort();
    const replay = async (db: TenantDb, id: string) =>
      (await db.tenant(ws, (tx) => replayInbound(tx, id))).inbound_event_id;
    const process = (db: TenantDb, id: string, now?: () => Date) =>
      processInbound(db, ws, id, undefined, now);
    const erase = (db: TenantDb, memberId: string) =>
      redactMember(db, ws, { memberId, reason: 'race' });
    const importAll = (db: TenantDb = t.db, options: Parameters<typeof runBackfill>[5] = {}) =>
      runBackfill(db, ws, connection.id, c, {}, { now: () => new Date(NEW), ...options });
    return {
      ws,
      run,
      connectionId: connection.id,
      receive,
      identity,
      receipt,
      names,
      activities,
      replay,
      process,
      erase,
      importAll,
    };
  }

  /** Until another session waits for a lock that `pid` holds. */
  const waitedOn = (pid: number) =>
    expect
      .poll(
        async () =>
          (
            await t.superuser.query<{ blocked: boolean }>(
              'select exists(select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))) as blocked',
              [pid],
            )
          ).rows[0]?.blocked,
        { timeout: 10_000 },
      )
      .toBe(true);

  /** Every table of the workspace that still holds something about the person. */
  async function traces(ws: string) {
    const { rows } = await t.superuser.query<{ name: string }>(`
      select c.table_name as name from information_schema.columns c
      join information_schema.tables b using (table_schema, table_name)
      where c.table_schema = 'public' and c.column_name = 'workspace_id' and b.table_type = 'BASE TABLE'`);
    const found: string[] = [];
    for (const { name } of rows) {
      const body =
        name === 'inbound_events'
          ? `t::text || coalesce(convert_from(raw_payload, 'UTF8'), '')`
          : 't::text';
      const hit = await t.superuser.query(
        `select 1 from "${name}" t where workspace_id = $1 and ${body} ilike $2 limit 1`,
        [ws, `%${PRIVATE}%`],
      );
      if (hit.rowCount) found.push(name);
    }
    return found.sort();
  }

  describe.each([
    ['alone', false],
    ['with a bystander', true],
  ])('an erasure, the person %s in the webhook', (_label, mixed) => {
    const payload = {
      users: [person, ...(mixed ? [bystander] : [])],
      activities: [post('one', 'p'), ...(mixed ? [post('two', 'b')] : [])],
    };
    async function known() {
      const s = await setup();
      const original = await s.receive(payload);
      await s.process(t.db, original);
      const target = await s.identity('p');
      if (!target) throw new Error('Missing person');
      expect(await traces(s.ws)).toContain('inbound_events');
      return { ...s, original, memberId: target.memberId };
    }
    async function onlyBystander(s: Awaited<ReturnType<typeof known>>) {
      expect(await traces(s.ws)).toEqual([]);
      expect(await s.names()).toEqual(mixed ? ['Bystander'] : []);
    }

    it('the replay is accepted while the erasure waits', async () => {
      const s = await known();
      const held = heldAt(t.pool, /^insert into "inbound_events"/, COMMIT);
      const replaying = s.replay(held.db, s.original);
      const pid = await held.entered;
      const erasing = s.erase(t.db, s.memberId);
      await waitedOn(pid).finally(held.release);
      const copy = await replaying;
      await erasing;
      await onlyBystander(s);
      await s.process(t.db, copy);
      await onlyBystander(s);
    });

    it('the erasure commits while the replay waits', async () => {
      const s = await known();
      const held = heldAt(t.pool, /^update "inbound_events"/, COMMIT);
      const erasing = s.erase(held.db, s.memberId);
      const pid = await held.entered;
      const replaying = s.replay(t.db, s.original).then(
        (id) => id,
        (error: Error) => error.message,
      );
      await waitedOn(pid).finally(held.release);
      await erasing;
      const copy = await replaying;
      if (mixed) await s.process(t.db, copy);
      else expect(copy).toMatch(/erased on a redaction request/);
      await onlyBystander(s);
    });

    it('the replayed page commits while the erasure waits', async () => {
      const s = await known();
      const copy = await s.replay(t.db, s.original);
      const held = heldAt(t.pool, /^insert into "ingest_runs"/, COMMIT);
      const processing = s.process(held.db, copy);
      const pid = await held.entered;
      const erasing = s.erase(t.db, s.memberId);
      await waitedOn(pid).finally(held.release);
      await Promise.all([processing, erasing]);
      await onlyBystander(s);
      await s.process(t.db, copy);
      await onlyBystander(s);
    });

    it('the erasure commits while the replayed page waits', async () => {
      const s = await known();
      const copy = await s.replay(t.db, s.original);
      const held = heldAt(t.pool, /^update "inbound_events"/, COMMIT);
      const erasing = s.erase(held.db, s.memberId);
      const pid = await held.entered;
      const processing = s.process(t.db, copy);
      await waitedOn(pid).finally(held.release);
      await Promise.all([processing, erasing]);
      await onlyBystander(s);
      await s.process(t.db, copy);
      await onlyBystander(s);
    });

    it('the replay arrives between the two transactions of the erasure', async () => {
      const s = await known();
      const waiting = await s.replay(t.db, s.original);
      let between = false;
      const db: TenantDb = {
        ...t.db,
        redactor: async (ws, run) => {
          const result = await t.db.redactor(ws, run);
          between = true;
          return result;
        },
        tenant: async (ws, run) => {
          if (between) {
            between = false;
            await s.process(t.db, waiting);
            const copy = await s.replay(t.db, s.original).catch(() => null);
            if (copy) await s.process(t.db, copy);
          }
          return t.db.tenant(ws, run);
        },
      };
      await s.erase(db, s.memberId);
      await onlyBystander(s);
    });
  });

  /*
   * Not a race. The erasure cannot see whom a delivery with a custom mapping is
   * about, so the replay is erased when it is processed. The failed delivery it
   * was copied from holds the same bytes, and is never processed again.
   */
  it('an erasure also reaches the failed original of a replay that is processed after it', async () => {
    const s = await setup();
    await s.importAll();
    const target = await s.identity('p');
    if (!target) throw new Error('Missing person');
    // The mapping read the wrong key when the delivery arrived.
    const set = (mapping: unknown) =>
      s.run((tx) =>
        tx
          .update(schema.connections)
          .set({ config: { mapping } })
          .where(eq(schema.connections.id, s.connectionId)),
      );
    const custom = (records: string) => ({
      samples: [
        {
          name: 'one',
          stream: 'users',
          json: { key: '1', label: 'Sample' },
          expect: { fragments: [{ externalId: 'id:1', field: 'name', value: 'Sample' }] },
        },
      ],
      id: 'people',
      format: 'json',
      version: 1,
      title: 'People',
      description: 'Fixture',
      source_kind: 'generic',
      streams: {
        users: {
          records,
          external_id: { from: ['id'], fallback: 'drop' },
          unknown_columns: 'ignore',
          columns: {
            id: { aliases: ['id'], pointer: '/key', skip: true },
            name: { aliases: ['name'], pointer: '/label', field: 'name', transform: 'text' },
          },
        },
      },
    });
    await set(custom('/persons'));
    const original = await s.receive({ people: [{ key: person.id, label: person.name }] });
    await s.process(t.db, original).catch(() => undefined);
    expect((await s.receipt(original))?.status).not.toBe('processed');
    await set(custom('/people'));
    const copy = await s.replay(t.db, original);
    await s.erase(t.db, target.memberId);
    await s.process(t.db, copy);
    const kept = async (id: string) =>
      JSON.stringify((await s.receipt(id))?.payload ?? null).includes(PRIVATE);
    expect(await kept(copy)).toBe(false);
    expect(await kept(original)).toBe(false);
  });

  describe('an import', () => {
    const payload = { users: [person], activities: [post('one', 'p')] };
    async function onePerson(s: Awaited<ReturnType<typeof setup>>) {
      expect(await s.run((tx) => tx.select().from(schema.identities))).toHaveLength(1);
      expect(await s.run((tx) => tx.select().from(schema.members))).toHaveLength(1);
      expect(await s.names()).toEqual([`New ${PRIVATE}`]);
      expect(await s.activities()).toHaveLength(2);
    }
    /** A replay whose original never became anything: both sides bring the person first. */
    async function unprocessed(s: Awaited<ReturnType<typeof setup>>) {
      const original = await s.receive(payload);
      await s.run((tx) =>
        tx
          .update(schema.inboundEvents)
          .set({ status: 'failed', error: 'fixture' })
          .where(eq(schema.inboundEvents.id, original)),
      );
      return s.replay(t.db, original);
    }
    /** The queue's part: a deferred delivery runs again when it is due. */
    async function settle(s: Awaited<ReturnType<typeof setup>>, id: string) {
      for (let n = 0; n < 5 && (await s.receipt(id))?.status === 'received'; n++)
        await s.process(t.db, id, () => new Date(Date.now() + 3_600_000)).catch(() => undefined);
      expect(await s.receipt(id)).toMatchObject({ status: 'processed' });
    }

    it('commits the same new person while the replayed page holds it', async () => {
      const s = await setup();
      const copy = await unprocessed(s);
      const held = heldAt(t.pool, /^insert into "ingest_runs"/, COMMIT);
      const processing = s.process(held.db, copy);
      const pid = await held.entered;
      const importing = s.importAll();
      await waitedOn(pid).finally(held.release);
      await Promise.all([processing, importing]);
      await settle(s, copy);
      await onePerson(s);
    });

    it('holds the same new person while the replayed page commits', async () => {
      const s = await setup();
      const copy = await unprocessed(s);
      const held = heldAt(t.pool, /^insert into activity_events/, COMMIT);
      const importing = s.importAll(held.db);
      const pid = await held.entered;
      const processing = s.process(t.db, copy).catch(() => null);
      await waitedOn(pid).finally(held.release);
      await Promise.all([processing, importing]);
      await settle(s, copy);
      await onePerson(s);
    });

    it('goes on from its own page after a replay between two pages', async () => {
      const seen: unknown[] = [];
      let between = async () => {};
      const s = await setup(async (ctx, cursor) => {
        seen.push(cursor ?? null);
        if (!cursor) return importPage(ctx, ['p'], { nextCursor: { page: 2 } });
        await between();
        return importPage(ctx, ['q']);
      });
      const copy = await unprocessed(s);
      between = async () => {
        await s.process(t.db, copy);
      };
      await s.importAll();
      expect(seen).toEqual([null, { page: 2 }]);
      expect(await s.activities()).toHaveLength(3);
      expect(await s.names()).toEqual(['Imported q', `New ${PRIVATE}`]);
    });

    it('keeps its saved state when a replay prepared on the older state commits after it', async () => {
      const s = await setup(async (ctx) =>
        importPage(ctx, ['p'], { pieceStore: { mark: 'import' } }),
      );
      const original = await s.receive(payload, { adapter: 'commonroom-user' });
      const copy = await s.replay(t.db, original);
      let first = true;
      const prepare: Parameters<typeof processInbound>[3] = async (input) => {
        const store = { ...input.pieceStore };
        if (first) {
          first = false;
          await s.importAll();
        }
        return {
          page: {
            fragments: [],
            activities: [
              {
                connectionId: s.connectionId,
                ingestRunId: input.runId,
                source: 'generic',
                externalId: 'webhook',
                identityExternalId: 'id:p',
                type: 'post',
                occurredAt: OLD,
                payload: {},
              },
            ],
            pieceStore: { ...store, seen: 'webhook' },
          },
        } as never;
      };
      const later = () => new Date(Date.now() + 3_600_000);
      await processInbound(t.db, s.ws, copy, prepare).catch(() => null);
      expect((await s.receipt(copy))?.status).toBe('received');
      await processInbound(t.db, s.ws, copy, prepare, later);
      expect((await s.receipt(copy))?.status).toBe('processed');
      expect((await s.run((tx) => readPieceStore(tx, s.connectionId))).store).toMatchObject({
        mark: 'import',
        seen: 'webhook',
      });
      expect(await s.activities()).toEqual(['imported-p', 'webhook']);
    });

    it('is refused, and complete when it runs again, if a replay changed the state under its page', async () => {
      let during = async () => {};
      const s = await setup(async (ctx) => {
        await during();
        return importPage(ctx, ['p'], { pieceStore: { mark: 'import' } });
      });
      const original = await s.receive(payload, { adapter: 'commonroom-user' });
      const copy = await s.replay(t.db, original);
      during = async () => {
        during = async () => {};
        await processInbound(
          t.db,
          s.ws,
          copy,
          async () =>
            ({
              page: { fragments: [], activities: [], pieceStore: { seen: 'webhook' } },
            }) as never,
        );
      };
      await expect(s.importAll()).rejects.toBeInstanceOf(PieceStateConflictError);
      expect(await s.activities()).toEqual([]);
      await s.importAll();
      expect(await s.activities()).toEqual(['imported-p']);
      expect((await s.run((tx) => readPieceStore(tx, s.connectionId))).store).toMatchObject({
        mark: 'import',
      });
    });
  });

  it('an import and an erasure at once, in many timings', async () => {
    const rounds = Number(process.env.OCMGR_REPLAY_RACE_ROUNDS ?? 5);
    const soon = () => new Promise((resolve) => setTimeout(resolve, Math.random() * 60));
    for (let round = 0; round < rounds; round++) {
      const s = await setup();
      const original = await s.receive({
        users: [person, bystander],
        activities: [post('one', 'p'), post('two', 'b')],
      });
      await s.process(t.db, original);
      const target = await s.identity('p');
      if (!target) throw new Error('Missing person');
      const copies: string[] = [];
      const replayed = async () => {
        await soon();
        const copy = await s.replay(t.db, original);
        copies.push(copy);
        await soon();
        await s.process(t.db, copy);
      };
      const results = await Promise.allSettled([
        replayed(),
        replayed(),
        soon().then(() => s.importAll()),
        soon().then(() => s.erase(t.db, target.memberId)),
      ]);
      const unexpected = results.flatMap((r) =>
        r.status === 'rejected' && !/busy|cleanup is pending/i.test(String(r.reason))
          ? [String(r.reason)]
          : [],
      );
      expect(unexpected, `round ${round}`).toEqual([]);
      for (const copy of copies)
        for (let n = 0; n < 5 && (await s.receipt(copy))?.status === 'received'; n++)
          await s
            .process(t.db, copy, () => new Date(Date.now() + 3_600_000))
            .catch(() => undefined);
      expect(await traces(s.ws), `round ${round}`).toEqual([]);
      expect(await s.names(), `round ${round}`).toEqual(['Bystander']);
    }
  }, 300_000);
});
