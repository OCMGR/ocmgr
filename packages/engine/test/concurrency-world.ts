/**
 * A small community, a set of real operations on it, and the rules that hold
 * whatever order those operations ran in.
 *
 * `World` seeds people with accounts on several sources. `ops` returns
 * operations as a customer or a worker would start them: through the same
 * engine calls, with ids read *before* the run (so they can be out of date by
 * the time they are used), and with every follow-up going to a queue. `settle`
 * runs the queue and the sweeps until nothing is left, as workers do. `check`
 * then compares the database with what was delivered.
 *
 * Rule names (GR-1, IN-5, ...) are the ones the formal models use.
 */
import { randomUUID } from 'node:crypto';
import type { BackfillPage, Connector } from '@ocmgr/core';
import type { TenantDb, TenantTx } from '@ocmgr/db';
import type { JobContext, JobDefinition } from '@ocmgr/jobs';
import { JobDeferredError } from '@ocmgr/jobs';
import { createPieceConnector, pieceMapping, sinkMappingById } from '@ocmgr/pieces-host';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  seedConnection,
  seedWorkspaceWithPersonalData,
  type TestDatabase,
} from '../../db/test/harness.js';
import { type Interleaver, SimulatedCrash } from '../../db/test/interleave.js';
import { backfillPageJob } from '../src/backfill-jobs.js';
import { createConnection } from '../src/connections.js';
import { inboundJobs } from '../src/inbound-jobs.js';
import * as E from '../src/index.js';
import { pipelineJobs } from '../src/pipeline-jobs.js';
import { redactMember } from '../src/redact.js';
import { segmentJobs, singleWorkspaceSegmentRuntime } from '../src/segment-jobs.js';
import { createSink, type SinkRuntime, updateSink, verifySink } from '../src/sinks.js';
import { sinkJobs } from '../src/sinks-jobs.js';

const by = { type: 'user' as const, id: 'tester' };

/** One account. Two with one token are the same account read by two connections. */
interface Person {
  n: number;
  /** Appears in every value this account carries, and nowhere else. */
  token: string;
  source: 'slack' | 'github' | 'discourse';
  connection: string;
  externalId: string;
  /** What the source last said about them. */
  profile: { field: string; value: string }[];
  /** External ids of the activities the intake accepted. */
  accepted: Set<string>;
  /** Activities from before Datum was connected, which only an import brings. */
  history: string[];
  /** Everything a connector could have written: also what a stopped request sent. */
  sent: Set<string>;
}

interface Queued {
  jobId: string;
  job: JobDefinition<never>;
  payload: unknown;
  runAt: number;
  attempts: number;
}

export interface Problem {
  rule: string;
  detail: unknown;
}
export interface Op {
  name: string;
  run: () => Promise<unknown>;
}

const message = (error: unknown): string => {
  const e = error as Error & { cause?: Error };
  return `${e?.name}: ${String(e?.message).slice(0, 160)}${e?.cause ? ` | ${e.cause.message?.slice(0, 200)}` : ''}`;
};

const warehouseConnector = createPieceConnector(
  pieceMapping('postgres'),
  {},
) as unknown as Connector;
const warehouseColumns = sinkMappingById('postgres').fields.map((f) => f.to);

export class World {
  readonly people: Person[] = [];
  readonly problems: Problem[] = [];
  /** Every operation started, and how it ended. */
  readonly log: string[] = [];
  private queue: Queued[] = [];
  private clock = 0;
  private serial = 0;
  private readonly groups: string[] = [];
  private readonly pipeline = pipelineJobs();
  private readonly sentJobs = new Set<string>();
  /** Keys of the running jobs whose queue runs one of a key at a time. */
  private readonly running = new Set<string>();
  /** A customer's members table, when this world has one. */
  private warehouse: string | undefined;
  private sinks: ReturnType<typeof sinkJobs> | undefined;
  /** Refuses nothing and loses no answer while the run settles. */
  private calm = true;
  private readonly backfill: ReturnType<typeof backfillPageJob>;
  private readonly inbound: ReturnType<typeof inboundJobs>;
  private readonly segments: ReturnType<typeof segmentJobs>;

  private constructor(
    readonly ws: string,
    private readonly t: TestDatabase,
    private readonly i: Interleaver,
    private readonly random: () => number,
    private readonly tag: string,
  ) {
    this.segments = segmentJobs(singleWorkspaceSegmentRuntime(i.db, ws));
    this.backfill = backfillPageJob({
      connectorFor: (row) => this.source(row),
      credentialsFor: () => ({}),
      onDerived: async (ctx, workspaceId) => {
        await ctx.enqueue(this.pipeline.derived, { workspaceId });
      },
      onIdentities: async (ctx, workspaceId, ids) => {
        for (const identityId of ids)
          await ctx.enqueue(this.pipeline.matchIdentity, { workspaceId, identityId });
      },
    });
    this.inbound = inboundJobs({
      merge: 'on',
      // The stored delivery is already the mapped page.
      prepare: async ({ row, connection, runId }) => {
        const page = structuredClone(row.payload) as {
          fragments: Record<string, unknown>[];
          activities: Record<string, unknown>[];
        };
        const at = { connectionId: connection.id, ingestRunId: runId };
        return {
          page: {
            fragments: page.fragments.map((f) => ({ ...f, ...at })),
            activities: page.activities.map((a) => ({ ...a, ...at })),
          } as never,
        };
      },
      inspectDispatch: async (tx) => ({ derivedDirty: await this.dirty(tx), routes: false }),
      // What the worker's dispatcher sends (packages/cli/src/worker.ts).
      dispatch: async (ctx, workspaceId, effects) => {
        if (effects.dispatchInspection?.derivedDirty)
          await ctx.enqueue(this.pipeline.derived, { workspaceId });
        for (const identityId of new Set([
          ...effects.identityIds,
          ...(effects.rematchIdentityIds ?? []),
        ]))
          await ctx.enqueue(this.pipeline.matchIdentity, { workspaceId, identityId });
      },
    });
  }

  /** Two accounts to a page, with everything the source knows about them. */
  private source(row: { config: Record<string, unknown> }): Connector {
    return {
      name: 'fixture',
      source: 'generic',
      setup: { inputs: [], humanSteps: [], verify: { description: 'fixture' } },
      configSchema: z.record(z.string(), z.unknown()),
      cursorSchema: z.object({ page: z.number() }),
      verify: async () => ({ ok: true, message: '', details: row.config }),
      discover: async () => ({}),
      backfill: async (ctx, cursor) => {
        const page = (cursor as { page: number } | null)?.page ?? 0;
        const listed = this.people.filter((p) => p.connection === ctx.connectionId);
        const at = { connectionId: ctx.connectionId, ingestRunId: ctx.ingestRunId };
        const here = listed.slice(page * 2, page * 2 + 2);
        for (const person of here) for (const id of person.history) person.sent.add(id);
        return {
          fragments: here.flatMap((p) => p.profile.map((f) => ({ ...f, ...at }))),
          activities: here.flatMap((p) =>
            [...p.history, ...p.accepted].map((id) => ({ ...this.activity(p, id), ...at })),
          ),
          nextCursor: listed.length > page * 2 + 2 ? { page: page + 1 } : null,
          stats: {},
        } as unknown as BackfillPage;
      },
    };
  }

  private activity(person: Person, externalId: string) {
    return {
      source: person.source,
      externalId,
      identityExternalId: person.externalId,
      type: 'message',
      occurredAt: '2026-03-01T00:00:00.000Z',
      payload: { title: `Title ${person.token}`, url: `https://x.example/${person.token}` },
    };
  }

  static async create(
    t: TestDatabase,
    i: Interleaver,
    random: () => number,
    tag: string,
    options: { warehouse?: boolean } = {},
  ): Promise<World> {
    const ws = await seedWorkspaceWithPersonalData(t.system);
    const world = new World(ws, t, i, random, tag);
    // Two connections read GitHub, so one account can be known twice.
    const sources = ['slack', 'github', 'discourse', 'github'] as const;
    const connections = await i.db.tenant(ws, async (tx) => {
      const ids: string[] = [];
      for (const source of sources) ids.push(await seedConnection(tx, source));
      return ids;
    });
    const count = 3 + world.below(4);
    for (let n = 0; n < count; n++) {
      const at = world.below(3);
      const token = `zq${tag}w${n}z`;
      const account = (connection: string): Person => ({
        n,
        token,
        source: sources[at] as Person['source'],
        connection,
        externalId: `ext-${tag}-${n}`,
        profile: [],
        accepted: new Set(),
        history: Array.from({ length: world.below(2) }, () => `old-${tag}-${world.serial++}`),
        sent: new Set(),
      });
      world.people.push(account(connections[at] as string));
      if (at === 1 && world.random() < 0.5) world.people.push(account(connections[3] as string));
    }
    await world.tenant(async (tx) => {
      await E.createTag(tx, { name: 'vip', actor: by });
      await E.createSegment(tx, { name: 'Hand picked' });
      const filters: [string, unknown][] = [
        ['Busy', { field: 'activity.count', op: 'gte', value: 2, where: { types: ['message'] } }],
        ['Two accounts', { field: 'contact.identity_count', op: 'gte', value: 2 }],
        ['Tagged', { field: 'contact.tags', op: 'any_of', value: ['vip'] }],
        [
          'Busy at a company',
          {
            all: [
              { field: 'activity.count', op: 'gte', value: 2, where: { types: ['message'] } },
              { field: 'organisation.member_count', op: 'gte', value: 2 },
            ],
          },
        ],
        ['No company', { field: 'contact.has_organisation', op: 'is', value: false }],
      ];
      for (const [name, filter] of filters)
        await E.createSegment(tx, { name, definition: { filter } } as never);
    });
    if (options.warehouse) await world.openWarehouse();
    // Most people are known before the run; the rest arrive during it.
    for (const person of world.people)
      if (world.random() < 0.8) await world.deliver(person, world.below(3)).run();
    await world.settle();
    return world;
  }

  /** A members table in somebody's Postgres, written by the real statements. */
  private runtime(): SinkRuntime {
    const turn = () => this.tenant((tx) => tx.execute(sql`select 1`));
    return {
      connectorFor: () => warehouseConnector,
      now: this.now,
      invoke: async (_mapping, { propsValue }) => {
        const trouble = this.calm ? 1 : this.random();
        // The call takes a while: others act before it arrives and after.
        if (!this.calm) await turn();
        if (trouble < 0.08) return { ok: false, error: 'http', httpStatus: 503 };
        const { rows } = await this.t.superuser.query(
          String(propsValue.query),
          propsValue.args as unknown[],
        );
        if (!this.calm) await turn();
        // Written, and the answer never came.
        if (trouble < 0.2) return { ok: false, error: 'timeout' };
        return { ok: true, result: rows, store: {} };
      },
    };
  }

  private async openTable(name: string): Promise<string> {
    await this.t.superuser.query(
      `create table ${name} (${warehouseColumns.map((c) => `"${c}" text`).join(', ')},
       primary key (member_id), version text, redacted boolean, merged boolean)`,
    );
    const runtime = this.runtime();
    const { id } = await this.tenant(async (tx) => {
      const connection = await createConnection(
        tx,
        {
          kind: 'piece:postgres',
          config: { host: 'warehouse.example', database: 'community', table: name },
          credentials: { user: 'test', password: 'test' },
        },
        warehouseConnector,
      );
      return createSink(tx, {
        name,
        mapping: 'postgres',
        connectionId: connection.id,
        config: { mark_merges: true },
      });
    });
    const verified = await verifySink(this.i.db, this.ws, id, runtime);
    if (!verified.ok) throw new Error(`warehouse: ${JSON.stringify(verified)}`);
    await this.tenant((tx) => updateSink(tx, id, { enabled: true }));
    return id;
  }

  private async openWarehouse(): Promise<void> {
    this.sinks = sinkJobs(this.runtime());
    this.warehouse = `far_${this.tag}`;
    await this.openTable(this.warehouse);
  }

  /**
   * SK-2, SK-4 to SK-6: the customer's table says what a fresh copy says about
   * everybody who is here, and nothing about anybody who is not.
   */
  private async checkWarehouse(erased: readonly string[]): Promise<void> {
    if (this.warehouse === undefined || this.sinks === undefined) return;
    const bad = (rule: string, detail: unknown) => this.problems.push({ rule, detail });
    for (const row of await this.rows(
      `select action, status, attempts, last_error, member_id from sink_deliveries
       where workspace_id = $1 and status not in ('sent', 'skipped')`,
    ))
      bad('SK-7 delivery never finished', row);
    const fresh = `${this.warehouse}_fresh`;
    const id = await this.openTable(fresh);
    await this.context().enqueue(this.sinks.backfillPage, {
      workspaceId: this.ws,
      sinkId: id,
    });
    await this.settle();
    const read = async (table: string) =>
      new Map(
        (
          await this.t.superuser.query<Record<string, unknown> & { member_id: string }>(
            `select * from ${table}`,
          )
        ).rows.map(
          // Which of a person's organisations is named goes by how many others are
          // in each, so it can change with nothing to say about the person.
          ({
            version: _version,
            organisation_name: _name,
            organisation_domain: _domain,
            organisation_github: _github,
            ...row
          }) => [row.member_id, row],
        ),
      );
    const [have, want] = [await read(this.warehouse), await read(fresh)];
    const active = new Set(
      (
        await this.rows<{ id: string }>(
          `select id from members where workspace_id = $1 and status = 'active'`,
        )
      )
        .map((m) => m.id)
        .filter((id) => !erased.includes(id)),
    );
    for (const member of active)
      if (JSON.stringify(have.get(member)) !== JSON.stringify(want.get(member)))
        bad('SK-2 the warehouse row is not the latest', {
          have: have.get(member),
          want: want.get(member),
        });
    for (const [member, row] of have) {
      if (active.has(member)) continue;
      const said = Object.entries(row).filter(
        ([k, v]) => !['member_id', 'redacted', 'merged'].includes(k) && v !== null && v !== '',
      );
      if (row.merged !== true && row.redacted !== true)
        bad('SK-6 a merged or erased person is still a live row', row);
      else if (erased.includes(member) && row.redacted !== true)
        bad('SK-5 an erased person is not marked', row);
      else if (row.redacted === true && said.length) bad('SK-5 an erased row says something', row);
    }
  }

  private tenant<T>(fn: (tx: TenantTx) => Promise<T>): Promise<T> {
    return this.i.db.tenant(this.ws, fn);
  }
  private below(n: number): number {
    return Math.floor(this.random() * n);
  }
  private pick<T>(from: readonly T[]): T {
    return from[this.below(from.length)] as T;
  }
  private async rows<T extends object>(text: string, ...values: unknown[]): Promise<T[]> {
    return (await this.t.superuser.query<T>(text, [this.ws, ...values])).rows;
  }
  private async dirty(tx: TenantTx): Promise<boolean> {
    const { rows } = await tx.execute<{ dirty: boolean }>(
      sql`select exists(select from members where derived_dirty_at is not null) as dirty`,
    );
    return rows[0]?.dirty === true;
  }
  private now = () => new Date(Date.now() + this.clock);

  // -- the queue ------------------------------------------------------------

  private context(jobId: string = randomUUID()): JobContext {
    return {
      jobId,
      jobName: 'test',
      db: this.i.db as TenantDb,
      now: this.now,
      log: (text, fields) => {
        if (/failed/.test(text)) this.log.push(`  ${text} ${JSON.stringify(fields)}`);
      },
      enqueue: async (job, payload, options) => {
        // A stopped worker sends nothing more.
        if (this.i.stopped()) throw new SimulatedCrash();
        // A second send of one id is ignored, as pg-boss does.
        const id = options?.id ?? randomUUID();
        if (this.sentJobs.has(id)) return null;
        // `short` keeps one waiting job for a key, `exclusive` one in any state.
        const { policy, key } = this.keyOf(job as never, payload);
        if (
          (policy === 'exclusive' && this.running.has(key)) ||
          (['short', 'exclusive'].includes(policy) &&
            this.queue.some(
              (q) =>
                (policy === 'exclusive' || q.attempts === 0) &&
                this.keyOf(q.job, q.payload).key === key,
            ))
        )
          return null;
        this.sentJobs.add(id);
        const after =
          options?.startAfter instanceof Date
            ? (options.startAfter.getTime() - this.now().getTime()) / 1000
            : typeof options?.startAfter === 'number'
              ? options.startAfter
              : 0;
        this.queue.push({
          jobId: id,
          job: job as never,
          payload,
          runAt: this.now().getTime() + after * 1000,
          attempts: 0,
        });
        return id;
      },
    };
  }

  /** The queue's own rule for one key, as pg-boss keeps it. */
  private keyOf(job: JobDefinition<never>, payload: unknown): { policy: string; key: string } {
    const { singletonKey } = job.sendOptions?.(payload as never) ?? {};
    const policy = singletonKey === undefined ? 'standard' : (job.queue?.policy ?? 'standard');
    return { policy, key: `${job.name} ${singletonKey}` };
  }

  private blocked(entry: Queued): boolean {
    const { policy, key } = this.keyOf(entry.job, entry.payload);
    return ['singleton', 'exclusive'].includes(policy) && this.running.has(key);
  }

  /** One job, as the runner runs it: a failure is retried, a crash is too. */
  private async work(entry: Queued): Promise<void> {
    const ctx = this.context(entry.jobId);
    const job = entry.job as JobDefinition<unknown>;
    const { key } = this.keyOf(entry.job, entry.payload);
    this.running.add(key);
    try {
      const payload = job.schema.parse(entry.payload);
      if (job.tenant) await this.i.db.tenant(this.ws, (tx) => job.run(tx, payload as never, ctx));
      else await job.run(payload, ctx);
    } catch (error) {
      if (error instanceof JobDeferredError && !this.i.stopped()) {
        await error.requeue();
        return;
      }
      const limit = job.queue?.retryLimit ?? 2;
      if (this.i.stopped() || entry.attempts < limit) {
        this.log.push(`  job ${job.name} attempt ${entry.attempts}: ${message(error)}`);
        this.queue.push({
          ...entry,
          attempts: entry.attempts + (this.i.stopped() ? 0 : 1),
          runAt: this.now().getTime() + 15_000,
        });
      } else this.problems.push({ rule: `job ${job.name} gave up`, detail: message(error) });
      if (this.i.stopped()) throw error;
    } finally {
      this.running.delete(key);
    }
  }

  /** Run every job and sweep until nothing is left, moving the clock on. */
  async settle(): Promise<void> {
    this.calm = true;
    await this.drain();
  }

  private async drain(): Promise<void> {
    for (let round = 0; round < 600; round++) {
      if (this.queue.length === 0) {
        const waiting = await this.rows<{ id: string; at: Date | null }>(
          `select id, next_attempt_at as at from inbound_events
           where workspace_id = $1 and dispatched_at is null and status <> 'failed'`,
        );
        for (const receipt of waiting) {
          if (receipt.at && receipt.at > this.now())
            this.clock = receipt.at.getTime() - Date.now() + 1;
          await this.context().enqueue(
            this.inbound.process as never,
            {
              workspaceId: this.ws,
              id: receipt.id,
            } as never,
          );
        }
        if (await this.tenant((tx) => this.dirty(tx)))
          await this.context().enqueue(this.pipeline.derived, { workspaceId: this.ws });
        if (this.queue.length === 0) {
          const before = this.clock;
          await this.segments.sweep.run({}, this.context());
          this.clock = before;
        }
        if (this.queue.length === 0 && this.sinks) {
          await this.sinks.sweep.run({ workspaceId: this.ws, prune: false }, this.context());
          const [owed] = await this.rows<{ at: Date | null }>(
            `select min(greatest(next_attempt_at, leased_until)) as at from sink_deliveries
             where workspace_id = $1 and status = 'pending' having count(*) > 0`,
          );
          // Recovery looks at rows half a minute old, and at a dead worker's
          // once its lease ends.
          if (owed && this.queue.length === 0) {
            this.clock += 60_000;
            if (owed.at && owed.at > this.now()) this.clock = owed.at.getTime() - Date.now() + 1;
            continue;
          }
        }
        if (this.queue.length === 0) return;
      }
      this.queue.sort((a, b) => a.runAt - b.runAt);
      const next = this.queue.shift() as Queued;
      if (next.runAt > this.now().getTime()) this.clock = next.runAt - Date.now() + 1;
      await this.work(next);
    }
    this.problems.push({
      rule: 'LV-4 work never settles',
      detail: this.queue.slice(0, 5).map((q) => [(q.job as { name: string }).name, q.payload]),
    });
    this.queue = [];
  }

  // -- operations -----------------------------------------------------------

  /** A webhook: stored, then processed by whichever worker gets there first. */
  private deliver(person: Person, count: number): Op {
    const at = new Date(
      Date.now() - (this.below(9) * 30 + 1 + this.below(27)) * 86_400_000,
    ).toISOString();
    const fact = (field: string, value: string, verified = false) => ({
      source: person.source,
      externalId: person.externalId,
      field,
      value,
      verified,
      observedAt: at,
    });
    const company = this.pick(['alpha', 'beta', 'gamma']);
    const fragments = [
      fact('name', `Name ${person.token}`),
      fact('email', `${person.token}@${company}${this.tag}.example`, this.random() < 0.8),
      fact('handle', `h-${person.token}`),
      // A pair of people who really are one: the matcher links these itself.
      ...(person.n < 4 && this.random() < 0.6
        ? [fact('email', `pair${person.n % 2}@pair${this.tag}.example`, true)]
        : []),
      ...(this.random() < 0.3 ? [fact('company', `Co ${person.token}`)] : []),
    ];
    const activities = Array.from({ length: count }, () =>
      this.activity(person, `act-${this.tag}-${person.n}-${this.serial++}`),
    );
    const raw = Buffer.from(
      // GitHub deliveries that name no repository are housekeeping and are not kept.
      JSON.stringify({ repository: { name: 'app' }, fragments, activities }),
    );
    const eventId = `delivery-${this.tag}-${this.serial++}`;
    return {
      name: `deliver ${person.n} (${count})`,
      run: async () => {
        person.profile = fragments;
        for (const activity of activities) person.sent.add(activity.externalId);
        const receipt = await this.tenant((tx) =>
          E.recordInbound(tx, {
            connectionId: person.connection,
            providerEventId: eventId,
            raw,
            verified: true,
            rememberDelivery: true,
          }),
        );
        for (const activity of activities) person.accepted.add(activity.externalId);
        await this.context().enqueue(
          this.inbound.process as never,
          {
            workspaceId: this.ws,
            id: receipt.inbound_event_id,
          } as never,
        );
      },
    };
  }

  /** A worker taking jobs as they come. */
  private worker(jobs: number): Op {
    return {
      name: `worker (${jobs})`,
      run: async () => {
        for (let n = 0; n < jobs; n++) {
          const due = this.queue.findIndex(
            (q) => q.runAt <= this.now().getTime() + 6_000 && !this.blocked(q),
          );
          if (due === -1) {
            // Nothing yet: look again after the others have moved.
            await this.tenant((tx) => tx.execute(sql`select 1`));
            continue;
          }
          const [entry] = this.queue.splice(due, 1) as [Queued];
          this.log.push(`  worker took ${(entry.job as { name: string }).name}`);
          await this.work(entry);
        }
      },
    };
  }

  /** A few operations to start together. */
  async ops(count: number): Promise<Op[]> {
    this.calm = false;
    const known = await this.rows<{ id: string; member_id: string; external_id: string }>(
      'select id, member_id, external_id from identities where workspace_id = $1 order by external_id',
    );
    const open = await this.rows<{ id: string }>(
      `select l.id from links l where l.workspace_id = $1 and l.removed_at is null
       order by l.created_at, l.a_identity_id`,
    );
    const review = await this.rows<{ id: string }>(
      `select id from review_items where workspace_id = $1 and status = 'open' order by created_at`,
    );
    const segment = (
      await this.rows<{ id: string }>(
        `select id from segments where workspace_id = $1 and name = 'Hand picked'`,
      )
    )[0]?.id as string;
    const ops: Op[] = [];
    const write = (name: string, fn: (tx: TenantTx) => Promise<unknown>): Op => ({
      name,
      run: () => this.tenant(fn),
    });
    const label = (id: string) => known.findIndex((k) => k.member_id === id);
    while (ops.length < count) {
      const x = this.random();
      if (x < 0.27 || known.length < 2) {
        ops.push(this.deliver(this.pick(this.people), 1 + this.below(2)));
        continue;
      }
      if (x < 0.32) {
        const connectionId = this.pick(this.people).connection;
        const cursor = this.random() < 0.6 ? { cursor: null } : {};
        ops.push({
          name: `import ${this.people.filter((p) => p.connection === connectionId).map((p) => p.n)}`,
          run: () =>
            this.context().enqueue(this.backfill, {
              workspaceId: this.ws,
              connectionId,
              deferrals: 0,
              ...cursor,
            }),
        });
        continue;
      }
      if (x < 0.5) {
        if (this.sinks && this.random() < 0.5) {
          const { sweep } = this.sinks;
          ops.push({
            name: 'sink sweep',
            run: () => sweep.run({ workspaceId: this.ws, prune: false }, this.context()),
          });
        }
        ops.push(this.worker((this.sinks ? 3 : 1) + this.below(4)));
        continue;
      }
      if (this.random() < 0.15) {
        ops.push(this.setting(write));
        continue;
      }
      const a = this.pick(known);
      const b = this.pick(known);
      const allowRelink = this.random() < 0.5;
      if (x < 0.57) {
        if (a.member_id === b.member_id) continue;
        const overrideAssertion = this.random() < 0.7;
        ops.push(
          write(`merge ${label(a.member_id)} ${label(b.member_id)}`, (tx) =>
            E.mergeMembers(tx, {
              memberId: a.member_id,
              otherMemberId: b.member_id,
              overrideAssertion,
              actor: by,
            }),
          ),
        );
      } else if (x < 0.65) {
        if (open.length === 0) continue;
        const link = this.pick(open).id;
        ops.push(
          write('unmerge', (tx) =>
            E.unmergeLink(tx, link, { by, reason: 'x', allowPinned: true, allowRelink }),
          ),
        );
      } else if (x < 0.7)
        ops.push(
          write(`split ${a.external_id}`, (tx) =>
            E.splitMemberIdentity(tx, a.id, {
              by,
              reason: 'x',
              allowPinned: true,
              neverAgain: allowRelink,
            }),
          ),
        );
      else if (x < 0.73)
        ops.push(
          write('bulk unmerge', async (tx) => {
            const result = await E.bulkUnmerge(tx, {
              filter: { member: a.member_id },
              by,
              reason: 'x',
              allowPinned: true,
              allowRelink,
            } as never);
            if (result.groupId) this.groups.push(result.groupId);
          }),
        );
      else if (x < 0.75) {
        const group = this.groups.at(-1);
        if (group === undefined) continue;
        ops.push(write('undo bulk', (tx) => E.undoGroup(tx, group, { by })));
      } else if (x < 0.78) {
        if (review.length === 0) continue;
        const reviewItemId = this.pick(review).id;
        const decision = this.pick(['merge', 'not_same', 'skip'] as const);
        ops.push(
          write(`review ${decision}`, (tx) =>
            E.resolveReviewItem(tx, { reviewItemId, decision, by, reason: 'x' } as never),
          ),
        );
      } else if (x < 0.87) {
        // Not a person's token: a split leaves what was said about the member
        // with whoever keeps it, so `check` follows the member instead.
        const token = `said${this.serial++}`;
        const memberId = a.member_id;
        const requestId = randomUUID();
        ops.push(
          this.pick([
            write(`note ${label(memberId)}`, (tx) =>
              E.addNote(
                tx,
                { targetType: 'member', targetId: memberId, body: `note ${token}`, requestId },
                by,
              ),
            ),
            write(`field ${label(memberId)}`, (tx) =>
              E.setCustomField(tx, { memberId, field: 'plan', value: `cv ${token}`, actor: by }),
            ),
            write(`tag ${label(memberId)}`, (tx) =>
              E.tagMember(tx, { memberId, tag: 'vip', actor: by }),
            ),
            write(`untag ${label(memberId)}`, (tx) => E.untagMember(tx, { memberId, tag: 'vip' })),
            write(`hand pick ${label(memberId)}`, (tx) =>
              E.addToSegment(tx, { segment, memberIds: [memberId], actor: by }),
            ),
            write(`fact ${label(memberId)}`, (tx) =>
              E.addIdentityFragment(tx, {
                memberId,
                source: 'manual',
                field: 'title',
                value: `Boss ${token}`,
                actor: by,
              } as never),
            ),
          ]),
        );
      } else if (x < 0.91)
        ops.push(
          this.pick([
            {
              // `ocmgr match`, then `ocmgr profiles rebuild`, as the guide says.
              name: 'match all',
              run: async () => {
                await this.tenant((tx) => E.matchIdentities(tx, 'all'));
                await this.tenant((tx) =>
                  E.recomputeProfiles(tx, 'all', { membershipChanged: true }),
                );
              },
            },
            write('rebuild profiles', (tx) => E.recomputeProfiles(tx, 'all')),
            write('rebuild organisations', (tx) => E.rebuildOrganisations(tx)),
          ]),
        );
      else {
        const memberId = a.member_id;
        ops.push({
          name: `erase ${label(memberId)}`,
          run: () => redactMember(this.i.db, this.ws, { memberId, reason: 'test', actor: by }),
        });
      }
    }
    return ops;
  }

  /** A change to what everybody is judged by, rather than to one person. */
  private setting(write: (name: string, fn: (tx: TenantTx) => Promise<unknown>) => Op): Op {
    const domain = () => `${this.pick(['alpha', 'beta', 'gamma'])}${this.tag}.example`;
    const one = domain();
    const two = domain();
    const filter = this.pick([
      { field: 'contact.tags', op: 'any_of', value: ['vip'] },
      { field: 'contact.has_organisation', op: 'is', value: true },
      { field: 'organisation.member_count', op: 'gte', value: 2 },
      { field: 'contact.identity_count', op: 'gte', value: 2 },
    ]);
    return this.pick([
      write(`alias ${one} ${two}`, (tx) =>
        E.aliasOrganisation(tx, { canonical: `domain:${one}`, alias: `domain:${two}`, actor: by }),
      ),
      write(`unalias ${one} ${two}`, (tx) =>
        E.unaliasOrganisation(tx, {
          canonical: `domain:${one}`,
          alias: `domain:${two}`,
          actor: by,
        }),
      ),
      write(`exclude ${one}`, (tx) =>
        E.excludeOrganisation(tx, { id: `domain:${one}`, reason: 'x' } as never, by),
      ),
      write(`restore ${one}`, (tx) =>
        E.restoreOrganisation(tx, { id: `domain:${one}` } as never, by),
      ),
      write(`refilter to ${filter.field}`, (tx) =>
        E.updateSegment(tx, {
          segment: 'Two accounts',
          definition: { filter },
          actor: by,
        } as never),
      ),
      write('delete vip', (tx) => E.deleteTag(tx, { tag: 'vip', actor: by })),
      write('create vip', (tx) => E.createTag(tx, { name: 'vip', actor: by })),
    ]);
  }

  /** What a caller was told. A refusal is fine; a fault is not. */
  note(ops: readonly Op[], results: readonly PromiseSettledResult<unknown>[], crashed: boolean[]) {
    results.forEach((result, n) => {
      const name = ops[n]?.name as string;
      if (crashed[n]) {
        this.log.push(`${name}: stopped`);
        return;
      }
      if (result.status === 'fulfilled') {
        this.log.push(`${name}: done`);
        return;
      }
      const code = (E.classifyError(result.reason) as { code?: string } | undefined)?.code;
      this.log.push(`${name}: ${code} ${message(result.reason)}`);
      if (code === undefined || code === 'INTERNAL' || code === 'DATABASE')
        this.problems.push({
          rule: `LV-1/2/3 ${name.replace(/ .*/, '')} failed: ${message(result.reason)}`,
          detail: (result.reason as Error).stack?.split('\n').slice(1, 9),
        });
    });
  }

  // -- rules ----------------------------------------------------------------

  async check(): Promise<void> {
    const bad = (rule: string, detail: unknown) => this.problems.push({ rule, detail });
    const all = await this.rows<{
      id: string;
      member_id: string;
      external_id: string;
      connection_id: string;
    }>('select id, member_id, external_id, connection_id from identities where workspace_id = $1');
    const members = new Map(
      (
        await this.rows<{ id: string; status: string; merged_into: string | null }>(
          'select id, status, merged_into from members where workspace_id = $1',
        )
      ).map((m) => [m.id, m]),
    );
    const erasures = await this.rows<{ subjects: Record<string, string[]> & { memberId: string } }>(
      `select subjects from audit_events where workspace_id = $1 and action = 'member.redacted'`,
    );
    const erased = new Set(erasures.map((e) => e.subjects.memberId));
    const memberOf = new Map(all.map((i) => [i.id, i.member_id]));

    // GR-1: the members are exactly the groups the open links make.
    const parent = new Map(all.map((i) => [i.id, i.id]));
    const root = (id: string): string => {
      const up = parent.get(id) as string;
      return up === id ? id : root(up);
    };
    const links = await this.rows<{ a: string; b: string }>(
      `select a_identity_id a, b_identity_id b from links
       where workspace_id = $1 and removed_at is null`,
    );
    for (const link of links) parent.set(root(link.a), root(link.b));
    for (const x of all)
      for (const y of all)
        if (x.id < y.id && (x.member_id === y.member_id) !== (root(x.id) === root(y.id)))
          bad('GR-1 members differ from the links', [x, y]);

    // GR-2: every account is on a live member, and every merged one leads to one.
    const occupied = new Set(all.map((i) => i.member_id));
    for (const id of occupied)
      if (members.get(id)?.status !== 'active') bad('GR-2 account on an inactive member', id);
    for (const m of members.values()) {
      if (m.status === 'active' && !occupied.has(m.id))
        bad('GR-2 active member with no account', m);
      const seen = new Set<string>();
      for (let at: string | null = m.id; at !== null; at = members.get(at)?.merged_into ?? null) {
        if (seen.has(at)) {
          bad('GR-2 merge loop', m);
          break;
        }
        seen.add(at);
      }
    }

    // GR-3: nobody shares a member with somebody they were said not to be.
    for (const pair of await this.rows<{ a: string; b: string }>(
      `select a_identity_id a, b_identity_id b from negative_assertions
       where workspace_id = $1 and revoked_at is null`,
    ))
      if (memberOf.get(pair.a) === memberOf.get(pair.b)) bad('GR-3 "not the same" broken', pair);

    // IN-3: everything accepted was dealt with.
    for (const receipt of await this.rows(
      `select id, status, error, dispatched_at from inbound_events where workspace_id = $1
       and (status not in ('processed', 'ignored') or dispatched_at is null)`,
    ))
      bad('IN-3 delivery not finished', receipt);

    // IN-5, GR-6: live people have exactly the activities that were accepted.
    const acts = await this.rows<{ identity_id: string; external_id: string }>(
      'select identity_id, external_id from activity_events where workspace_id = $1',
    );
    const gone: Person[] = [];
    for (const person of this.people) {
      const everywhere = all.filter((i) => i.external_id === person.externalId);
      const mine = everywhere.filter((i) => i.connection_id === person.connection);
      if (mine.length > 1) bad('IN-5 one account stored twice', mine);
      const identity = mine[0];
      if (identity === undefined) {
        // Also when the other connection's delivery came first and was erased.
        if (person.accepted.size && !everywhere.some((i) => erased.has(i.member_id)))
          bad('IN-3 accepted account missing', person.externalId);
        continue;
      }
      // An erasure reaches the same account on the other connection too.
      if (everywhere.some((i) => erased.has(i.member_id))) {
        gone.push(person);
        continue;
      }
      const have = acts.filter((a) => a.identity_id === identity.id).map((a) => a.external_id);
      if (
        new Set(have).size !== have.length ||
        [...person.accepted].some((id) => !have.includes(id)) ||
        have.some((id) => !person.sent.has(id))
      )
        bad('IN-5 activities differ from what was accepted', {
          person: person.n,
          have,
          accepted: [...person.accepted],
        });
    }

    // ER-1, ER-2: accounts named by an erasure stay on an erased member, and
    // their values are in no table.
    for (const { subjects } of erasures)
      for (const id of subjects.identityIds ?? [])
        if (!erased.has(memberOf.get(id) ?? '')) bad('ER-2 erased account is live again', id);
    await this.checkWarehouse([...erased]);
    if (gone.length) await this.scan(gone.map((p) => p.token));
    for (const left of await this.rows(
      `select 'field' as what, member_id, value::text from member_custom_values
         where workspace_id = $1 and member_id = any($2::uuid[]) and value is not null
       union all select 'note', member_id, body from notes
         where workspace_id = $1 and member_id = any($2::uuid[]) and body <> ''
       union all select 'fact', i.member_id, o.value from observations o
         join identities i on i.id = o.identity_id
         where o.workspace_id = $1 and i.member_id = any($2::uuid[]) and o.value is not null`,
      [...erased],
    ))
      bad('ER-1 value left on an erased member', left);

    // DV-2: an entry, then a leaving, then an entry; the last one is the state.
    // An erasure clears what an event said, so those members' history is not read.
    const moves = await this.rows<{ topic: string; member: string; segment: string | null }>(
      `select e.topic, e.payload->>'member_id' as member, e.payload->>'segment_id' as segment
       from outbound_events e join event_commits c on c.id = e.commit_id
       where e.workspace_id = $1 and e.topic like 'segment.member_%'
       order by c.seq, e.occurred_at, e.created_at`,
    );
    const stored = new Set(
      (
        await this.rows<{ key: string }>(
          `select segment_id || ' ' || member_id as key from segment_memberships
           where workspace_id = $1 and left_at is null`,
        )
      ).map((row) => row.key),
    );
    const last = new Map<string, string>();
    const cleared = new Set(moves.filter((m) => m.segment === null).map((m) => m.member));
    for (const move of moves) {
      if (cleared.has(move.member)) continue;
      const key = `${move.segment} ${move.member}`;
      if (last.get(key) === move.topic) bad(`DV-2 ${move.topic} announced twice`, move);
      if (!last.has(key) && move.topic === 'segment.member_left')
        bad('DV-2 left a segment nobody entered', move);
      last.set(key, move.topic);
    }
    for (const key of new Set([...stored, ...last.keys()])) {
      const member = key.slice(37);
      if (cleared.has(member) || erased.has(member) || members.get(member)?.status !== 'active')
        continue;
      if (stored.has(key) !== (last.get(key) === 'segment.member_entered'))
        bad('DV-2 the last segment event is not the stored membership', {
          key,
          stored: stored.has(key),
          last: last.get(key),
        });
    }
    if (await this.tenant((tx) => this.dirty(tx))) bad('DV-3 dirty mark left', null);
    if (await this.tenant((tx) => E.keysNeedRebuild(tx))) bad('DV-4 keys missing', null);

    // DV-1: a full rebuild changes nothing. A full match that was stopped before
    // its profile rebuild leaves that to the operator who runs both.
    if (this.log.some((line) => /^match all.*stopped/.test(line))) return;
    const before = await this.derived();
    await this.tenant(async (tx) => {
      await E.recomputeProfiles(tx, 'all');
      await E.rebuildOrganisations(tx);
    });
    // A filter naming a deleted tag cannot be walked and keeps who was in it.
    for (const { id } of await this.segmentIds())
      await this.tenant((tx) => E.refreshSegment(tx, id)).catch((error) => {
        if (!/is archived/.test(message(error))) throw error;
      });
    const after = await this.derived();
    for (const part of ['profiles', 'organisations', 'segments'] as const)
      if (JSON.stringify(before[part]) !== JSON.stringify(after[part]))
        bad(`DV-1 ${part} differ from a rebuild`, {
          stored: before[part].filter((r) => !after[part].includes(r)),
          rebuilt: after[part].filter((r) => !before[part].includes(r)),
        });

    // IN-4: a person the matcher would join was joined. An undo that allows
    // the pair again waits for their next delivery, so runs with one say nothing.
    if (this.log.some((line) => /^(unmerge|bulk unmerge|undo bulk|split)/.test(line))) return;
    const again = await this.tenant((tx) => E.matchIdentities(tx, 'all'));
    if (again.links.total > 0) bad('IN-4 a match was missed', again.links);
  }

  private segmentIds() {
    return this.rows<{ id: string }>(
      `select id from segments where workspace_id = $1 and definition ? 'filter'`,
    );
  }

  private async derived() {
    const text = async (query: string) =>
      (await this.rows<{ line: string }>(query)).map((row) => row.line);
    return {
      profiles: await text(
        `select member_id || ' ' || (attrs - 'computedAt')::text as line
         from member_profiles where workspace_id = $1 order by 1`,
      ),
      organisations: await text(
        `select o.key || ' ' || o.member_count || ' ' || coalesce(string_agg(om.member_id::text, ',' order by om.member_id), '') as line
         from organisations o left join organisation_members om on om.organisation_id = o.id
         where o.workspace_id = $1 group by o.key, o.member_count order by 1`,
      ),
      segments: await text(
        `select s.name || ' ' || sm.member_id || ' ' || sm.kind as line from segment_memberships sm
         join segments s on s.id = sm.segment_id
         where sm.workspace_id = $1 and sm.left_at is null order by 1`,
      ),
    };
  }

  private static tables: string | undefined;
  private async scan(tokens: string[]): Promise<void> {
    if (World.tables === undefined) {
      const { rows } = await this.t.superuser.query<{ s: string; r: string }>(
        `select n.nspname s, c.relname r from pg_class c join pg_namespace n on n.oid = c.relnamespace
         where c.relkind in ('r', 'm', 'p') and not c.relispartition
         and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg_%'`,
      );
      World.tables = rows
        .filter(({ r }) => !r.startsWith('far_'))
        .map(
          ({ s, r }) =>
            `select '${s}.${r}' as tbl, left(t::text, 500) as row from "${s}"."${r}" t where t::text ~* $1`,
        )
        .join(' union all ');
    }
    const found = await this.t.superuser.query<{ tbl: string; row: string }>(World.tables, [
      tokens.join('|'),
    ]);
    if (this.warehouse) {
      const far = await this.t.superuser.query<{ tbl: string; row: string }>(
        `select 'warehouse' as tbl, left(t::text, 500) as row from ${this.warehouse} t
         where t::text ~* $1`,
        [tokens.join('|')],
      );
      found.rows.push(...far.rows);
    }
    for (const { tbl, row } of found.rows)
      this.problems.push({ rule: `ER-1 erased value in ${tbl}`, detail: row });
  }
}
