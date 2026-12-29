/**
 * Imports of one source that overlap: queued page chains, imports run at a
 * terminal, a restart from the beginning, and workers stopped partway, in
 * orders a seed decides (packages/db/test/interleave.ts).
 *
 * The source changes while they run. Whoever asks for a full import after its
 * last change must end with everything the source has (rules BF-1 to BF-3).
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
import { Interleaver, SimulatedCrash, seededRandom } from '../../db/test/interleave.js';
import { runBackfill } from '../src/backfill.js';
import { backfillPageJob } from '../src/backfill-jobs.js';
import { createConnection, prepareConnectionCreate } from '../src/connections.js';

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
  connector(): Connector {
    return {
      name: 'generic',
      source: 'generic',
      setup: { inputs: [], humanSteps: [], verify: { description: 'fixture' } },
      configSchema: z.object({}),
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
  });
  afterAll(async () => {
    await i?.close();
    await t?.close();
  });

  async function scenario(seed: number) {
    const random = seededRandom(seed);
    const below = (n: number) => Math.floor(random() * n);
    const source = new Source(3 + below(4));
    const connector = source.connector();
    const ws = await seedWorkspace(t.system);
    const input = await prepareConnectionCreate({ kind: 'generic', config: {} }, connector);
    const { id } = await t.db.tenant(ws, (tx) => createConnection(tx, input, connector));
    const log: string[] = [];
    const problems: unknown[] = [];

    const job = backfillPageJob({ connectorFor: () => connector, credentialsFor: () => ({}) });
    type Entry = { jobId: string; payload: Record<string, unknown>; attempts: number };
    const queue: Entry[] = [];
    const sent = new Set<string>();
    const send = (payload: Record<string, unknown>, jobId: string = randomUUID()) => {
      // pg-boss ignores a second send of one id.
      if (sent.has(jobId)) return;
      sent.add(jobId);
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
    const crash =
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
      { seed, ...crash },
    );
    let restarted = true;
    for (const [n, result] of results.entries()) {
      if (result.status === 'fulfilled') continue;
      log.push(`${ops[n]?.name}: ${String(result.reason)}`);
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
    const held = (options: object) => {
      const backfill = connector.backfill;
      return runBackfill(
        t.db,
        ws,
        id,
        {
          ...connector,
          backfill: async (ctx, cursor) => {
            const page = await backfill(ctx, cursor);
            await meanwhile(run);
            return page;
          },
        },
        {},
        { ...options, pages: 1 },
      );
    };
    return { run, held, position };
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
