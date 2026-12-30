/**
 * Imports of one source that overlap: queued page chains, imports run at a
 * terminal, a restart from the beginning, and workers stopped partway, in
 * orders a seed decides (packages/db/test/interleave.ts).
 *
 * The source changes while they run. Whoever asks for a full import after its
 * last change must end with everything the source has (rules BF-1 to BF-3).
 *
 * In half of the orders the source is also read on a schedule, and somebody
 * pauses, resumes or edits it meanwhile (BF-4 and BF-5).
 *
 * For a longer search: CONCURRENCY_SEEDS=1000-1400, as in
 * concurrency-graph.test.ts.
 */
import { randomUUID } from 'node:crypto';
import type { BackfillPage, Connector } from '@ocmgr/core';
import type { TenantDb } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  type InterleaveOptions,
  Interleaver,
  SimulatedCrash,
  seededRandom,
} from '../../db/test/interleave.js';
import { runBackfill } from '../src/backfill.js';
import { backfillPageJob } from '../src/backfill-jobs.js';
import { createConnection, prepareConnectionCreate, updateConnection } from '../src/connections.js';
import { pieceJobs } from '../src/piece-jobs.js';

const range = process.env.CONCURRENCY_SEEDS?.split('-').map(Number);
const FIRST = range?.[0] ?? 1;
const LAST = range?.[1] ?? range?.[0] ?? 25;
const LIMIT_MS = Number(process.env.CONCURRENCY_SECONDS ?? 600) * 1000;

/** People on numbered pages. An edit gives everybody a new name. */
class Source {
  version = 1;
  constructor(readonly pages: number) {}
  name(page: number, version = this.version) {
    return `Person ${page} v${version}`;
  }
  connector(polled = false): Connector {
    return {
      name: 'generic',
      source: 'generic',
      ...(polled
        ? {
            durableState: true,
            polling: { intervalMinutes: 60, defaultEnabled: true, walk: 'reconciliation' as const },
          }
        : {}),
      setup: { inputs: [], humanSteps: [], verify: { description: 'fixture' } },
      configSchema: z.object({ note: z.number().optional() }),
      cursorSchema: z.object({ page: z.number() }),
      verify: async () => ({ ok: true, message: 'fixture', details: {} }),
      discover: async () => ({}),
      backfill: async (ctx, cursor): Promise<BackfillPage> => {
        const page = (cursor as { page: number } | null)?.page ?? 0;
        const at = {
          connectionId: ctx.connectionId,
          ingestRunId: ctx.ingestRunId,
          source: 'generic' as const,
        };
        const observed = new Date(Date.now() - 86_400_000 + this.version * 1000).toISOString();
        return {
          fragments: [
            {
              ...at,
              externalId: `person-${page}`,
              field: 'name',
              value: this.name(page),
              verified: false,
              observedAt: observed,
            },
          ],
          activities: [
            {
              ...at,
              externalId: `post-${page}`,
              identityExternalId: `person-${page}`,
              type: 'post',
              occurredAt: observed,
              payload: {},
            },
          ],
          nextCursor: page + 1 < this.pages ? { page: page + 1 } : null,
          ...(polled ? { pieceStore: { read: Number(ctx.pieceStore?.read ?? 0) + 1 } } : {}),
          stats: {},
        } as BackfillPage;
      },
    };
  }
}

describe.skipIf(databaseUrl() === null)('overlapping imports of one source', () => {
  let t: TestDatabase;
  let i: Interleaver;
  beforeAll(async () => {
    t = await freshDatabase();
    i = new Interleaver(t.url, t.superuser);
    // Every move of a saved position, in the order they were made.
    await t.superuser.query(`
      create table position_moves
        (n bigserial, connection_id uuid, was int, now int, status text, run uuid);
      create table statuses (n bigserial, connection_id uuid, status text);
      create function note_status() returns trigger language plpgsql security definer as $$
      begin
        insert into public.statuses (connection_id, status) values (new.id, new.status);
        return new;
      end $$;
      create trigger note_status after update on connections for each row
        when (old.status is distinct from new.status) execute function note_status();
      create function note_position() returns trigger language plpgsql security definer as $$
      begin
        insert into public.position_moves (connection_id, was, now, status, run) values
          (new.id, (old.backfill_cursor->>'page')::int, (new.backfill_cursor->>'page')::int,
           new.status, new.cursor_run_id);
        return new;
      end $$;
      create trigger note_position after update on connections for each row
        when (old.backfill_cursor is distinct from new.backfill_cursor)
        execute function note_position();
    `);
  });
  afterAll(async () => {
    await i?.close();
    await t?.close();
  });

  async function scenario(seed: number) {
    const random = seededRandom(seed);
    const below = (n: number) => Math.floor(random() * n);
    const source = new Source(3 + below(4));
    const polled = seed % 2 === 0;
    const connector = source.connector(polled);
    const ws = await seedWorkspace(t.system);
    const input = await prepareConnectionCreate({ kind: 'generic', config: {} }, connector);
    const { id } = await t.db.tenant(ws, (tx) => createConnection(tx, input, connector));
    const log: string[] = [];
    const problems: unknown[] = [];

    const job = backfillPageJob({ connectorFor: () => connector, credentialsFor: () => ({}) });
    type Entry = { jobId: string; payload: Record<string, unknown>; attempts: number };
    const queue: Entry[] = [];
    const sent = new Set<string>();
    const scheduled = new Set<string>();
    const send = (payload: Record<string, unknown>, jobId: string = randomUUID()) => {
      // pg-boss ignores a second send of one id.
      if (sent.has(jobId)) return;
      sent.add(jobId);
      if (payload.scheduled === true) scheduled.add(jobId);
      queue.push({
        jobId,
        payload: { workspaceId: ws, connectionId: id, ...payload },
        attempts: 0,
      });
    };
    // The queue's policy: one active page per connection.
    let active = false;
    const workOne = async () => {
      const entry = active ? undefined : queue.shift();
      if (entry === undefined) return false;
      active = true;
      const ctx: JobContext = {
        jobId: entry.jobId,
        jobName: job.name,
        db: i.db as TenantDb,
        now: () => new Date(),
        log: () => {},
        enqueue: async (_job, payload, options) => {
          if (i.stopped()) throw new SimulatedCrash();
          send(payload as never, options?.id);
          return randomUUID();
        },
      };
      try {
        await job.run(job.schema.parse(entry.payload), ctx);
        log.push(`  page of ${JSON.stringify(entry.payload.cursor)} done`);
      } catch (error) {
        const stopped = i.stopped();
        log.push(`  page failed: ${(error as Error).message}`);
        if (stopped || entry.attempts < 8)
          queue.unshift({ ...entry, attempts: entry.attempts + (stopped ? 0 : 1) });
        else problems.push({ rule: 'page gave up', detail: (error as Error).message });
        if (stopped) throw error;
      } finally {
        active = false;
      }
      return true;
    };
    const drain = async () => {
      for (let n = 0; n < 200; n++) if (!(await workOne())) return;
      problems.push({ rule: 'LV-4 import never ends' });
    };
    const { sweep } = pieceJobs({
      connectorFor: () => connector,
      dispatch: async () => {},
      nativeBackfill: job as never,
    });
    /** The scheduler, a day later than its last pass so that the source is due. */
    let clock = Date.now();
    const schedule = async (db: TenantDb = i.db as TenantDb) => {
      clock += 86_400_000;
      await sweep.run({}, {
        db,
        now: () => new Date(clock),
        log: () => {},
        enqueue: async (_job: unknown, payload: Record<string, unknown>) => {
          if (i.stopped()) throw new SimulatedCrash();
          if (payload.connectionId === id) send(payload);
          return randomUUID();
        },
      } as never);
    };
    const edit = (change: { status?: 'active' | 'paused'; note?: number }) =>
      i.db.tenant(ws, (tx) =>
        updateConnection(tx, {
          connectionId: id,
          config: change.note === undefined ? {} : { note: change.note },
          ...(change.status === undefined ? {} : { status: change.status }),
          connectorFor: () => connector,
        }),
      );
    const terminal = (options: { cursor?: unknown; pages?: number }) =>
      runBackfill(i.db, ws, id, connector, {}, options);

    // A walk that is somewhere in the middle, or finished, or never started.
    const before = random() < 0.7 ? 0 : 1 + below(2);
    if (before === 0) await terminal({ pages: 1 + below(source.pages - 1) });
    if (before === 1) await terminal({});
    source.version += 1;

    // Whoever starts at the beginning now reads everything the source has.
    const restart = random() < 0.5 ? 'queued' : 'terminal';
    const ops: { name: string; run: () => Promise<unknown> }[] = [];
    if (restart === 'queued') send({ cursor: null });
    else ops.push({ name: 'restart at a terminal', run: () => terminal({ cursor: null }) });
    const others = 1 + below(2);
    for (let n = 0; n < others; n++) {
      const kind = below(3);
      if (kind === 0) send(random() < 0.5 ? {} : { scheduled: false });
      else if (kind === 1) {
        const pages = 1 + below(3);
        ops.push({ name: `resume ${pages} at a terminal`, run: () => terminal({ pages }) });
      } else ops.push({ name: 'resume all at a terminal', run: () => terminal({}) });
    }
    // What the person at the settings page left it on.
    let wanted: 'active' | 'paused' | undefined = 'active';
    if (polled) {
      // Sweeps of other orders' sources would only cost time.
      await t.superuser.query(
        "update piece_states set next_poll_at = 'infinity' where connection_id <> $1",
        [id],
      );
      if (random() < 0.7) ops.push({ name: 'schedule', run: () => schedule() });
      if (random() < 0.8) send({ scheduled: true });
      const changes = Array.from({ length: 1 + below(3) }, (_, n) =>
        random() < 0.2
          ? { note: n }
          : { status: n % 2 ? ('active' as const) : ('paused' as const) },
      );
      ops.push({
        name: `person ${changes.map((change) => change.status ?? 'edits').join(', ')}`,
        run: async () => {
          for (const change of changes) {
            if (change.status) wanted = undefined;
            await edit(change);
            if (change.status) wanted = change.status;
          }
        },
      });
    }
    if (random() < 0.5) queue.reverse();
    if (queue.length)
      ops.push({
        name: 'worker',
        run: async () => {
          const turns = 1 + below(8);
          for (let n = 0; n < turns; n++) await workOne();
        },
      });
    log.push(`-- ${source.pages} pages; together: ${ops.map((op) => op.name).join(' | ')}`);
    const crash: Partial<InterleaveOptions> =
      random() < 0.3
        ? {
            crash: {
              op: below(ops.length),
              statement: below(90),
              when: random() < 0.5 ? ('before' as const) : ('after' as const),
            },
          }
        : {};
    const { results, trace } = await i.run(
      ops.map((op) => op.run),
      { ...crash, seed },
    );
    let restarted = true;
    // A stop, an edit or another import's checkpoint ends an import, which says so.
    const refused = /stopped during backfill|configuration changed (during|while)|state changed/i;
    for (const [n, result] of results.entries()) {
      if (result.status === 'fulfilled') continue;
      log.push(`${ops[n]?.name}: ${String(result.reason)}`);
      // Only the session that was cut may fail.
      if (crash.crash?.op !== n && !(polled && refused.test(String(result.reason))))
        problems.push({ rule: 'an import failed', detail: String(result.reason) });
      // The person sees a failed restart and runs it again; a stopped worker resumes.
      if (ops[n]?.name === 'restart at a terminal') restarted = false;
    }
    await drain();
    if (!restarted) await terminal({ cursor: null });

    const { rows } = await t.superuser.query<{
      external_id: string;
      name: string | null;
      posts: number;
    }>(
      `select i.external_id,
         (select o.value from observations o where o.identity_id = i.id and o.field = 'name'
          order by o.observed_at desc limit 1) as name,
         (select count(*)::int from activity_events a where a.identity_id = i.id) as posts
       from identities i where i.workspace_id = $1 order by 1`,
      [ws],
    );
    const expected = Array.from({ length: source.pages }, (_, page) => ({
      external_id: `person-${page}`,
      name: source.name(page),
      posts: 1,
    }));
    if (JSON.stringify(rows) !== JSON.stringify(expected))
      problems.push({
        rule: 'BF-3 a full import missed pages',
        stored: rows.map((r) => `${r.external_id}: ${r.name}, ${r.posts}`),
      });
    // A position goes back to the start, or on by the one page just read.
    const moves = await t.superuser.query<{ was: number | null; now: number | null }>(
      'select was, now from position_moves where connection_id = $1 order by n',
      [id],
    );
    const skips = moves.rows.filter(
      ({ was, now }) => now !== 1 && (now ?? source.pages) !== (was ?? 0) + 1,
    );
    if (skips.length)
      problems.push({ rule: 'BF-1 the saved position skipped pages', moves: moves.rows });
    if (polled) {
      const status = async () =>
        (
          await t.superuser.query<{ status: string }>(
            'select status from connections where id = $1',
            [id],
          )
        ).rows[0]?.status;
      if (wanted !== undefined && (await status()) !== wanted)
        problems.push({ rule: 'BF-5 a pause or resume was undone', wanted, is: await status() });
      const { rows: automatic } = await t.superuser.query<{ job: string }>(
        `select r.queued_page_id as job from position_moves m join ingest_runs r on r.id = m.run
         where m.connection_id = $1 and m.status = 'paused'`,
        [id],
      );
      if (automatic.some((page) => scheduled.has(page.job)))
        problems.push({ rule: 'BF-4 a scheduled page was saved during a pause' });
      // Resumed, the next scheduled read finishes what was open and the one after reads it all.
      await edit({ status: 'active' });
      source.version += 1;
      for (let n = 0; n < 2; n++) {
        await schedule();
        await drain();
      }
      const { rows: old } = await t.superuser.query<{ external_id: string }>(
        `select i.external_id from identities i where i.workspace_id = $1 and not exists
           (select 1 from observations o where o.identity_id = i.id and o.field = 'name'
              and o.value = 'Person ' || split_part(i.external_id, '-', 2) || ' v' || $2)`,
        [ws, String(source.version)],
      );
      if (old.length) problems.push({ rule: 'BF-5 a resumed source is not read again', old });
      if (queue.length || (await status()) !== 'active')
        problems.push({ rule: 'LV-4 a resumed source is not at rest', status: await status() });
    }
    return { seed, problems, log, trace };
  }

  /** The page in progress is held at the source while `meanwhile` runs. */
  async function overtaken(meanwhile: (run: (o: object) => Promise<unknown>) => Promise<unknown>) {
    const source = new Source(6);
    const connector = source.connector();
    const ws = await seedWorkspace(t.system);
    const input = await prepareConnectionCreate({ kind: 'generic', config: {} }, connector);
    const { id } = await t.db.tenant(ws, (tx) => createConnection(tx, input, connector));
    const run = (options: object) => runBackfill(t.db, ws, id, connector, {}, options);
    const position = async () =>
      (
        await t.superuser.query<{ cursor: unknown }>(
          'select backfill_cursor as cursor from connections where id = $1',
          [id],
        )
      ).rows[0]?.cursor;
    const runWith = (read: (page: number) => Promise<unknown>, options: object) =>
      runBackfill(
        t.db,
        ws,
        id,
        {
          ...connector,
          backfill: async (ctx, cursor) => {
            const page = await connector.backfill(ctx, cursor);
            await read((cursor as { page: number } | null)?.page ?? 0);
            return page;
          },
        },
        {},
        options,
      );
    const held = (options: object) => runWith(() => meanwhile(run), { ...options, pages: 1 });
    /** `meanwhile` runs once this import has read the connection, before it is registered. */
    const readFirst = async (options: object) => {
      let first = true;
      const db = {
        ...t.db,
        tenant: async (...args: Parameters<TenantDb['tenant']>) => {
          const read = await t.db.tenant(...args);
          if (first) {
            first = false;
            await meanwhile(run);
          }
          return read;
        },
      } as TenantDb;
      return runBackfill(db, ws, id, connector, {}, options);
    };
    return { run, runWith, held, readFirst, position };
  }

  it('keeps the position of an import that restarted while a page was read', async () => {
    const f = await overtaken((run) => run({ cursor: null, pages: 1 }));
    await f.run({ pages: 4 });
    await f.held({});
    // Page 5 here would make the restarted import skip pages 1 to 4.
    expect(await f.position()).toEqual({ page: 1 });
  });

  it('restarts although another import moved the position meanwhile', async () => {
    const f = await overtaken((run) => run({ pages: 1 }));
    await f.run({ pages: 3 });
    await f.held({ cursor: null });
    expect(await f.position()).toEqual({ page: 1 });
  });

  it('keeps a restart that began after an import from a named page', async () => {
    const f = await overtaken((run) => run({ cursor: null, pages: 1 }));
    await f.held({ cursor: { page: 4 } });
    expect(await f.position()).toEqual({ page: 1 });
  });

  it('keeps a restart that began after an import from a named page was asked for', async () => {
    const f = await overtaken((run) => run({ cursor: null, pages: 1 }));
    await f.readFirst({ cursor: { page: 4 }, pages: 1 });
    expect(await f.position()).toEqual({ page: 1 });
  });

  it('keeps a restart that began before a failed import from a named page was retried', async () => {
    const f = await overtaken(async () => {});
    const queued = randomUUID();
    const job = { cursor: { page: 4 }, pages: 1, queuedPageId: queued, queuedWalkId: queued };
    const refused = f.runWith(() => Promise.reject(new Error('the source is down')), job);
    await expect(refused).rejects.toThrow('the source is down');
    await f.run({ cursor: null, pages: 1 });
    await f.run(job);
    expect(await f.position()).toEqual({ page: 1 });
  });

  it('takes the position from an import that began earlier and is still going', async () => {
    const queued = randomUUID();
    const page = { pages: 1, queuedWalkId: queued };
    const f = await overtaken((run) => run({ ...page, continuation: true }));
    await f.run({ ...page, cursor: null });
    // Each queued page is a run of its own: the walk is older, this page of it is not.
    await f.held({ cursor: { page: 4 } });
    expect(await f.position()).toEqual({ page: 5 });
  });

  it('finishes when one page of the same import was saved by somebody else first', async () => {
    const f = await overtaken((run) => run({ pages: 1 }));
    await f.run({ pages: 1 });
    let once = true;
    await f.runWith(async () => {
      if (!once) return;
      once = false;
      await f.run({ pages: 1 });
    }, {});
    expect(await f.position()).toBeNull();
  });

  it('leaves a finished import finished when one page was read during it', async () => {
    const f = await overtaken(async () => {});
    const gate = () => {
      let open!: () => void;
      const opened = new Promise<void>((resolve) => {
        open = resolve;
      });
      return { open, opened };
    };
    const [second, resumed, finished] = [gate(), gate(), gate()];
    // One run saves every position of a full import, so its id never changes.
    const full = f.runWith(async (page) => {
      if (page !== 1) return;
      second.open();
      await resumed.opened;
    }, {});
    await second.opened;
    const one = f.runWith(
      async () => {
        resumed.open();
        await finished.opened;
      },
      { pages: 1 },
    );
    await full;
    finished.open();
    await one;
    expect(await f.position()).toBeNull();
  });

  it('leaves everything the source has', async () => {
    const started = Date.now();
    const failures: unknown[] = [];
    let ran = 0;
    for (let seed = FIRST; seed <= LAST && Date.now() - started < LIMIT_MS; seed++) {
      const { trace: _trace, ...result } = await scenario(seed);
      ran += 1;
      if (result.problems.length) failures.push(result);
    }
    if (range)
      process.stderr.write(
        `${ran} seeds, ${failures.length} with problems\n${JSON.stringify(failures.slice(0, 4), null, 1)}\n`,
      );
    expect(failures).toEqual([]);
  }, 900_000);
});
