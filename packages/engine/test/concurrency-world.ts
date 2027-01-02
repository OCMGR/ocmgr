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
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { type BackfillPage, type Connector, MessageDeliveryError } from '@ocmgr/core';
import { lockWorkspace, type TenantDb, type TenantTx } from '@ocmgr/db';
import { createRoutine, deliverRoutine, scanRoutineEvents, sweepRoutines } from '@ocmgr/events';
import type { JobContext, JobDefinition } from '@ocmgr/jobs';
import { defineSystemJob, JobDeferredError } from '@ocmgr/jobs';
import { createPieceConnector, pieceMapping, sinkMappingById } from '@ocmgr/pieces-host';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { amplitudeConnector } from '../../connectors/registry/src/amplitude.js';
import {
  seedConnection,
  seedWorkspaceWithPersonalData,
  type TestDatabase,
} from '../../db/test/harness.js';
import { type Interleaver, SimulatedCrash } from '../../db/test/interleave.js';
import { backfillPageJob } from '../src/backfill-jobs.js';
import {
  connectionActivated,
  connectionNeedsReauth,
  HELD_UNTIL_ACTIVE,
  statusAfterAuthorization,
} from '../src/connection-activation.js';
import { createConnection, updateConnection } from '../src/connections.js';
import { inboundJobs } from '../src/inbound-jobs.js';
import * as E from '../src/index.js';
import { pipelineJobs } from '../src/pipeline-jobs.js';
import { redactMember } from '../src/redact.js';
import { ROUTING_RECONNECT_ERROR } from '../src/routing/shared.js';
import { ChannelPacer, loadDeliverySubject, membersWithRecentCards } from '../src/routing.js';
import { routingJobs } from '../src/routing-jobs.js';
import { buildRoutingMessage } from '../src/routing-message.js';
import { segmentJobs, singleWorkspaceSegmentRuntime } from '../src/segment-jobs.js';
import { createSink, type SinkRuntime, updateSink, verifySink } from '../src/sinks.js';
import { sinkJobs } from '../src/sinks-jobs.js';
import { AttentionDesk, REVIEWER } from './concurrency-attention.js';
import { EnrichDesk } from './concurrency-enrich.js';
import { checkLabels, watchLabels } from './concurrency-labels.js';
import { LinkDesk, type Signup } from './concurrency-links.js';
import { MigrationDesk } from './concurrency-migration.js';
import { OutcomeDesk } from './concurrency-outcomes.js';
import { SetDesk } from './concurrency-sets.js';
import { FarAnalytics } from './far-analytics.js';
import { FarCrm } from './far-crm.js';
import { FarSlack } from './far-slack.js';

/** What the Claude routine in these worlds is started for. */
const ROUTINE_TOPICS = ['member.merged', 'member.redacted', 'segment.member_entered'] as const;
/** Rows waiting for a connection to work again say so with a time this late. */
const HELD = `'${HELD_UNTIL_ACTIVE.toISOString()}'::timestamptz`;
const PUBLIC_URL = 'https://datum.example';
const by = { type: 'user' as const, id: 'tester' };

/** Every operation, and how often chance picks it. */
const WEIGHTS = {
  deliver: 27,
  import: 5,
  pause: 4,
  configure: 3,
  worker: 14,
  merge: 7,
  // The third seed's, which is the first with a warehouse.
  'sink sweep': 6,
  unmerge: 6,
  split: 4,
  'bulk unmerge': 2,
  'undo bulk': 2,
  review: 3,
  note: 1,
  field: 1,
  tag: 2,
  untag: 1,
  'hand pick': 1,
  fact: 2,
  lend: 6,
  'match all': 1,
  'rebuild profiles': 1,
  'rebuild organisations': 1,
  erase: 8,
  alias: 1,
  unalias: 1,
  exclude: 1,
  restore: 1,
  refilter: 1,
  'delete vip': 1,
  'create vip': 1,
  // These need tracked links.
  click: 14,
  'sign up': 14,
  link: 5,
  trust: 4,
  credit: 4,
  // And this one outcomes.
  outcome: 8,
  // And this one an enrichment provider.
  enrich: 10,
  // And this one a Common Room migration.
  migrate: 22,
  'organisation set': 4,
  attention: 10,
  'hand pick remove': 1,
};
export type Kind = keyof typeof WEIGHTS;
export const LINK_KINDS: readonly Kind[] = ['click', 'sign up', 'link', 'trust', 'credit'];
export const KINDS = Object.keys(WEIGHTS) as Kind[];
/** Six times as likely in a world about labels: elsewhere they seldom meet an undo. */
const LABEL_KINDS: readonly Kind[] = [
  ...(['merge', 'unmerge', 'split', 'bulk unmerge', 'undo bulk'] as const),
  ...(['note', 'field', 'tag', 'untag', 'hand pick', 'hand pick remove'] as const),
];

/** One account. Two with one token are the same account read by two connections. */
interface Person {
  n: number;
  /** Appears in every value this account carries, and nowhere else. */
  token: string;
  source: 'slack' | 'github' | 'discourse' | 'csv';
  connection: string;
  externalId: string;
  /** What the source last said about them. */
  profile: { field: string; value: string }[];
  /** External ids of the activities the intake accepted. */
  accepted: Set<string>;
  /** Activities from before Datum was connected, which only an import brings. */
  history: string[];
  /** Those of them that are sign-ups, with what the source said about each. */
  signups: Map<string, Signup>;
  /** When they posted, in a world that measures what came after what. */
  posted: Map<string, string>;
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
const crmConnector = createPieceConnector(pieceMapping('hubspot'), {}) as unknown as Connector;
const analyticsConnector = amplitudeConnector as unknown as Connector;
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
  /** Everything that can be paused or signed out: sources, Slack, the CRM and so on. */
  private connections: { id: string; name: string }[] = [];
  /** Every value somebody typed as a fact, and who had one taken off again. */
  private readonly typed: string[] = [];
  private readonly lenders: string[] = [];
  private aliased: { canonical: string; alias: string } | undefined;
  private excluded: string | undefined;
  /** When things happen in this world: after its rules were made, near enough. */
  private readonly began = new Date().toISOString();
  private readonly pipeline = pipelineJobs({
    relabel: (tx, ctx, _workspaceId, ids) => this.relabel(tx, ctx, ids),
  });
  private slack: FarSlack | undefined;
  private readonly routing = routingJobs({
    publicUrl: PUBLIC_URL,
    pacer: new ChannelPacer(0),
    posterFor: async () => (this.slack ? { poster: this.slack } : { skip: 'no Slack' }),
    workspacesWithSegmentRules: async () => [this.ws],
  });
  private readonly sentJobs = new Set<string>();
  /** Keys of the running jobs whose queue runs one of a key at a time. */
  private readonly running = new Set<string>();
  /** A customer's members table, when this world has one. */
  private warehouse: string | undefined;
  private links: LinkDesk | undefined;
  private outcomes: OutcomeDesk | undefined;
  private enrichment: EnrichDesk | undefined;
  private migration: MigrationDesk | undefined;
  private sets: SetDesk | undefined;
  private attention: AttentionDesk | undefined;
  private handPicked = '';
  private labelled = false;
  private sinks: ReturnType<typeof sinkJobs> | undefined;
  /** Every start a Claude routine accepted, by the event it was for. */
  private runs: Map<string, { answered: boolean }[]> | undefined;
  /** `routine.deliver` and `routine.sweep` as the worker has them, with our own transport. */
  private readonly routineDeliver = defineSystemJob({
    name: 'routine.deliver',
    schema: z.object({ deliveryId: z.string() }),
    queue: { policy: 'short', retryLimit: 0 },
    sendOptions: (payload) => ({ singletonKey: payload.deliveryId }),
    run: ({ deliveryId }) =>
      deliverRoutine((fn) => this.tenant(fn), deliveryId, {
        fetch: this.fire,
        now: this.now(),
      }),
  });
  /** Product analytics projects by the key each one is written with. */
  private readonly projects = new Map<string, FarAnalytics>();
  /** CRM accounts by the token each one is written with. */
  /** Imports that ran out of tries while their source was signed out. */
  private readonly refused: Queued[] = [];
  private readonly crms = new Map<string, FarCrm>();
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
      onActivityEvents: async (ctx, _workspaceId, ids) => this.route(ctx, ids),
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
        await this.route(ctx, effects.activityIds);
        for (const identityId of new Set([
          ...effects.identityIds,
          ...(effects.rematchIdentityIds ?? []),
        ]))
          await ctx.enqueue(this.pipeline.matchIdentity, { workspaceId, identityId });
      },
    });
  }

  /** Pause or resume a connection, as its settings page does. */
  private turn(
    connectionId: string,
    status: 'active' | 'paused' | undefined,
    config: Record<string, unknown> = {},
  ): Promise<unknown> {
    return this.tenant((tx) =>
      updateConnection(tx, {
        connectionId,
        config,
        ...(status === undefined ? {} : { status }),
        actor: by,
        connectorFor: (row) => {
          const name = String(row.config.connector ?? row.kind);
          const theirs: Record<string, Connector> = {
            'piece:postgres': warehouseConnector,
            'piece:hubspot': crmConnector,
            amplitude: analyticsConnector,
          };
          return theirs[name] ?? { ...this.source(row), name };
        },
      }),
    );
  }

  /** Somebody signs in to the service again, which ends a stop unless it was a pause. */
  private reconnect(connectionId: string): Promise<unknown> {
    return this.tenant(async (tx) => {
      await lockWorkspace(tx, 'exclusive');
      await tx.execute(sql`update connections set status = ${statusAfterAuthorization}
        where id = ${connectionId}::uuid`);
      await connectionActivated(tx, connectionId);
    });
  }

  /** Every connection works again. */
  private async resume(): Promise<void> {
    const at = (status: string) =>
      this.rows<{ id: string }>(
        `select id from connections where workspace_id = $1 and status = $2`,
        status,
      );
    for (const { id } of await at('needs_reauth')) await this.reconnect(id);
    this.queue.push(...this.refused.splice(0));
    for (const { id } of await at('paused')) await this.turn(id, 'active');
    const stopped = await this.rows(
      `select id, status from connections where workspace_id = $1 and status <> 'active'`,
    );
    if (stopped.length)
      this.problems.push({ rule: 'BF-5 a connection stays stopped', detail: stopped });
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
      occurredAt: person.posted.get(externalId) ?? this.began,
      ref: `https://x.example/${externalId}`,
      payload: { title: `Title ${person.token}`, url: `https://x.example/${person.token}` },
      ...person.signups.get(externalId),
    };
  }

  static async create(
    t: TestDatabase,
    i: Interleaver,
    random: () => number,
    tag: string,
    options: {
      warehouse?: boolean;
      analytics?: boolean;
      crm?: boolean;
      slack?: boolean;
      routine?: boolean;
      links?: boolean;
      outcomes?: boolean;
      enrichment?: boolean;
      migration?: boolean;
      labels?: boolean;
      sets?: boolean;
      attention?: boolean;
    } = {},
  ): Promise<World> {
    const ws = await seedWorkspaceWithPersonalData(t.system);
    const world = new World(ws, t, i, random, tag);
    // Two connections read GitHub, so one account can be known twice.
    const sources = ['slack', 'github', 'discourse', 'csv', 'github'] as const;
    const connections = await i.db.tenant(ws, async (tx) => {
      const ids: string[] = [];
      for (const source of sources) ids.push(await seedConnection(tx, source));
      // Files somebody picks in the browser, sent as batches of rows.
      await tx.execute(sql`update connections
        set config = '{"connector": "csv", "browserUpload": true}' where id = ${ids[3]}::uuid`);
      return ids;
    });
    const count = 3 + world.below(4);
    for (let n = 0; n < count; n++) {
      const at = world.below(4);
      const token = `zq${tag}w${n}z`;
      const account = (connection: string): Person => ({
        n,
        token,
        source: sources[at] as Person['source'],
        connection,
        externalId: `ext-${tag}-${n}`,
        profile: [],
        accepted: new Set(),
        signups: new Map(),
        posted: new Map(),
        // Nothing imports a file again but the person who has it.
        history:
          at === 3
            ? []
            : Array.from({ length: world.below(2) }, () => `old-${tag}-${world.serial++}`),
        sent: new Set(),
      });
      world.people.push(account(connections[at] as string));
      if (at === 1 && world.random() < 0.5) world.people.push(account(connections[4] as string));
    }
    await world.tenant(async (tx) => {
      await E.createTag(tx, { name: 'vip', actor: by });
      world.handPicked = (await E.createSegment(tx, { name: 'Hand picked' })).id;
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
    if (options.slack) await world.openSlack();
    if (options.routine) await world.openRoutine();
    if (options.warehouse) await world.openWarehouse();
    if (options.analytics) await world.openProject('live');
    if (options.crm) await world.openCrm('live-crm');
    const others = async () => {
      if (!world.calm) await world.tenant((tx) => tx.execute(sql`select 1`));
      return !world.calm;
    };
    if (options.enrichment) {
      world.enrichment = new EnrichDesk(i.db as TenantDb, t.superuser, ws, random, others);
      await world.enrichment.open();
    }
    if (options.migration) {
      world.migration = new MigrationDesk(i.db as TenantDb, t.superuser, ws, tag, random, others);
      await world.migration.open(await world.tenant((tx) => seedConnection(tx, 'csv')));
    }
    world.connections = await world.rows(
      `select id, coalesce(config->>'connector', kind::text) as name from connections
       where workspace_id = $1 order by created_at, id`,
    );
    if (options.attention) {
      world.attention = new AttentionDesk(i.db, ws, `zq${tag}reviewz`);
      await world.attention.open();
    }
    // Most people are known before the run; the rest arrive during it.
    for (const person of world.people)
      if (world.random() < 0.8) await world.deliver(person, world.below(3)).run();
    await world.settle();
    if (options.outcomes) {
      world.outcomes = new OutcomeDesk(i.db as TenantDb, t.superuser, ws, random);
      await world.outcomes.open();
    }
    if (options.links) {
      world.links = new LinkDesk(i.db as TenantDb, t.superuser, ws, tag, random);
      await world.links.open(connections);
      for (let n = 0; n < 6; n++) await (n % 2 ? await world.signUp() : world.links.click()).run();
      await world.settle();
    }
    if (options.labels) await world.seedLabels();
    world.labelled = options.labels ?? false;
    if (options.sets) {
      world.sets = new SetDesk(i.db, ws);
      await world.sets.create(1).run();
    }
    await world.attention?.cycle(
      () => world.evaluateAttention(),
      (rule, detail) => world.problems.push({ rule, detail }),
    );
    return world;
  }

  /** Most people have labels, and one merge hides some, before the first burst. */
  private async seedLabels() {
    const people = await this.rows<{ member_id: string }>(
      `
      select member_id from identities where workspace_id=$1
      group by member_id having bool_and(external_id<>$2) order by min(external_id)`,
      REVIEWER,
    );
    for (const [n, { member_id: memberId }] of people.entries()) {
      const token = `before ${this.tag} ${n}`;
      // Both merging members get a note, a tag and a hand-picked membership.
      const has = () => n < 2 || this.random() < 0.5;
      const [note, tag, picked] = [has(), has(), has()];
      // Sample custom values independently for each member.
      const field = this.random() < 0.6;
      await this.tenant(async (tx) => {
        const target = { targetType: 'member' as const, targetId: memberId };
        if (note)
          await E.addNote(tx, { ...target, body: `note ${token}`, requestId: randomUUID() }, by);
        if (tag) await E.tagMember(tx, { memberId, tag: 'vip', actor: by });
        if (field)
          await E.setCustomField(tx, { memberId, field: 'plan', value: `cv ${token}`, actor: by });
        if (picked)
          await E.addToSegment(tx, { segment: this.handPicked, memberIds: [memberId], actor: by });
      });
    }
    // An erasure allows for clocks 100 ms apart. Labels from just before the
    // merge would count as written during it.
    await sleep(150);
    const [memberId, otherMemberId] = people.map((p) => p.member_id);
    if (!memberId || !otherMemberId) return;
    const { memberId: joined } = await this.changed(
      await this.tenant((tx) =>
        E.mergeMembers(tx, { memberId, otherMemberId, overrideAssertion: true, actor: by }),
      ),
    );
    // A new value replaces the one that shows, and never the one that waits.
    if (this.random() < 0.5)
      await this.tenant((tx) =>
        E.setCustomField(tx, {
          memberId: joined,
          field: 'plan',
          value: `cv after ${this.tag}`,
          actor: by,
        }),
      );
  }

  /** Somebody else's systems, written by the real statements and requests. */
  private runtime(): SinkRuntime {
    const turn = () => this.tenant((tx) => tx.execute(sql`select 1`));
    return {
      connectorFor: ({ kind }) =>
        kind === 'amplitude'
          ? analyticsConnector
          : kind === 'piece:hubspot'
            ? crmConnector
            : warehouseConnector,
      now: this.now,
      invoke: async (_mapping, { propsValue, auth }) => {
        const trouble = this.calm ? 1 : this.random();
        // The call takes a while: others act before it arrives and after.
        if (!this.calm) await turn();
        if (trouble < 0.08) return { ok: false, error: 'http', httpStatus: 503 };
        const crm = [...this.crms].find(([token]) => JSON.stringify(auth).includes(`"${token}"`));
        const result = crm
          ? crm[1].receive(propsValue)
          : (await this.t.superuser.query(String(propsValue.query), propsValue.args as unknown[]))
              .rows;
        if (!this.calm) await turn();
        // Written, and the answer never came.
        if (trouble < 0.2) return { ok: false, error: 'timeout' };
        return { ok: true, result, store: {} };
      },
      amplitudeFetch: async (input, init) => {
        const trouble = this.calm ? 1 : this.random();
        if (!this.calm) await turn();
        if (trouble < 0.08) return Response.json({}, { status: 503 });
        const body = String(init?.body ?? '');
        const key =
          new URLSearchParams(body).get('api_key') ??
          /"api_key":"(\w+)"/.exec(body)?.[1] ??
          atob(new Headers(init?.headers).get('authorization')?.slice(6) ?? '').split(':')[0];
        const project = this.projects.get(key as string);
        if (!project) throw new Error(`No analytics project for ${key}`);
        const answer = project.receive(new URL(String(input)).pathname, body);
        if (!this.calm) await turn();
        // Accepted, and the answer never came.
        if (trouble < 0.2) throw new Error('socket hang up');
        return Response.json(answer);
      },
    };
  }

  // -- Slack ----------------------------------------------------------------

  private async route(ctx: JobContext, ids: readonly string[]): Promise<void> {
    if (!this.slack) return;
    for (const activityId of ids)
      await ctx.enqueue(this.routing.evaluate, { workspaceId: this.ws, activityId });
  }

  private async relabel(tx: TenantTx, ctx: JobContext, ids: readonly string[]): Promise<void> {
    if (!this.slack) return;
    for (const memberId of await membersWithRecentCards(tx, ids))
      await ctx.enqueue(this.routing.relabel, { workspaceId: this.ws, memberId });
  }

  /** What the API does after somebody's merge, undo or split has committed. */
  private async changed<T extends object>(result: T): Promise<T> {
    const { memberId, merged, members, a, b } = result as Record<string, unknown> & {
      merged?: string[];
      members?: string[];
      a?: { memberId?: string };
      b?: { memberId?: string };
    };
    const ids = [memberId, ...(merged ?? []), ...(members ?? []), a?.memberId, b?.memberId].filter(
      (id): id is string => typeof id === 'string',
    );
    if (this.slack && ids.length)
      await this.tenant((tx) => this.relabel(tx, this.context(), [...new Set(ids)]));
    return result;
  }

  /** A rule for each source, and one for who is tagged. */
  private async openSlack(): Promise<void> {
    const turn = () => this.tenant((tx) => tx.execute(sql`select 1`));
    this.slack = new FarSlack(async (said, accept) => {
      const trouble = this.calm ? 1 : this.random();
      if (this.calm) {
        // Everything started has ended, so an erasure this could see is over.
        const gone = await this.rows<{ external_id: string }>(
          `select i.external_id from identities i join audit_events a
             on a.workspace_id = i.workspace_id and a.action = 'member.redacted'
            and a.subjects->'identityIds' ? i.id::text where i.workspace_id = $1`,
        );
        for (const person of this.people)
          if (gone.some((i) => i.external_id === person.externalId) && said.includes(person.token))
            this.problems.push({
              rule: 'RO-3 a card about an erased person was sent',
              detail: said,
            });
      } else await turn();
      if (trouble < 0.08) throw new MessageDeliveryError('internal_error', 'try again', true);
      if (trouble < 0.12) throw new MessageDeliveryError('ratelimited', 'slow down', true, 3);
      accept();
      if (!this.calm) await turn();
      // Posted, and the answer never came.
      if (trouble < 0.2) throw new MessageDeliveryError('timeout', 'no answer', true);
    });
    await this.tenant(async (tx) => {
      const connection = await seedConnection(tx, 'slack');
      const to = { destinationConnectionId: connection, destinationChannelId: 'C0CARDS01' };
      for (const source of ['slack', 'github', 'discourse', 'csv'] as const)
        await E.createRoutingRule(tx, {
          name: `From ${source}`,
          source,
          eventTypes: ['message'],
          enabled: true,
          ...to,
        } as never);
      await E.createRoutingRule(tx, {
        name: 'Tagged',
        eventTypes: ['segment.entered', 'segment.left'],
        filter: { segment: 'Tagged' },
        enabled: true,
        ...to,
      } as never);
    });
  }

  /**
   * RO-1: everything that was accepted has its card, and one card, unless an
   * answer was lost. RO-4: a card is about whoever holds the account now.
   */
  private async checkSlack(gone: ReadonlySet<string>): Promise<void> {
    if (!this.slack) return;
    const bad = (rule: string, detail: unknown) => this.problems.push({ rule, detail });
    const deliveries = await this.rows<{
      id: string;
      status: string;
      error: string | null;
      slack_ts: string | null;
      attempts: number;
      activity: string | null;
      account: string | null;
      member_id: string | null;
    }>(
      `select d.id, d.status, d.error, d.slack_ts, d.attempts, d.member_id,
         a.external_id as activity, i.external_id as account
       from deliveries d left join activity_events a on a.id = d.activity_id
       left join identities i on i.id = a.identity_id where d.workspace_id = $1`,
    );
    const stopped = this.log.some((line) => line.endsWith(': stopped'));
    // `ocmgr match` edits no cards, and a request that was stopped asks for none.
    // Nor can a card be edited while Slack is signed out.
    const edited =
      !stopped && !this.log.some((line) => /^(match all|pause slack as signed out)/.test(line));
    for (const row of deliveries) {
      if (row.account !== null && gone.has(row.account)) continue;
      const about = await this.tenant((tx) =>
        loadDeliverySubject(tx, row.id, { publicUrl: PUBLIC_URL }),
      );
      const erased = await this.rows(
        `select 1 from audit_events where workspace_id = $1 and action = 'member.redacted'
           and subjects->>'memberId' = $2`,
        about.subject.member.id,
      );
      if (erased.length) continue;
      if (row.status !== 'sent') {
        bad('RO-1 a card was never posted', row);
        continue;
      }
      if (row.activity !== null) {
        const mine = this.slack.cards.filter(
          ({ said }) =>
            said.includes(`https://x.example/${row.activity}|`) ||
            said.includes(`https://x.example/${row.activity}"`),
        );
        if (mine.length === 0) bad('RO-1 no card for an activity', row);
        if (!stopped && mine.filter(({ lost }) => !lost).length > 1)
          bad('RO-1 one activity has two cards', { row, mine });
      }
      const card = this.slack.cards.find(({ ts }) => ts === row.slack_ts);
      if (!card) bad('RO-1 the card on record is not in Slack', row);
      else if (edited && !card.said.includes(about.subject.memberUrl as string))
        bad('RO-4 a card names somebody else', {
          row,
          card,
          now: buildRoutingMessage(about.subject),
        });
    }
    for (const person of this.people)
      if (!gone.has(person.externalId))
        for (const id of person.accepted)
          if (!person.signups.has(id) && !deliveries.some(({ activity }) => activity === id))
            bad('RO-1 no rule looked at an activity', id);
  }

  // -- a Claude routine -----------------------------------------------------

  private readonly fire = (async (_url: unknown, init?: RequestInit) => {
    const turn = () => this.tenant((tx) => tx.execute(sql`select 1`));
    const trouble = this.calm ? 1 : this.random();
    if (!this.calm) await turn();
    if (trouble < 0.1) return new Response(null, { status: 503 });
    const event = /data\.event_id: ([\w-]+)/.exec(String(init?.body))?.[1] as string;
    const run = { answered: false };
    this.runs?.set(event, [...(this.runs.get(event) ?? []), run]);
    if (!this.calm) await turn();
    // Started, and the answer never came.
    if (trouble < 0.2) throw new Error('socket hang up');
    run.answered = true;
    return Response.json({ claude_code_session_url: 'https://claude.ai/code/session_TEST' });
  }) as typeof fetch;

  private async openRoutine(): Promise<void> {
    this.runs = new Map();
    await this.tenant((tx) =>
      createRoutine(
        tx,
        {
          type: 'claude_routine',
          topics: [...ROUTINE_TOPICS],
          config: { url: 'https://api.anthropic.com/v1/claude_code/routines/trig_TEST/fire' },
          credentials: { token: 'token' },
        },
        by,
      ),
    );
  }

  private async sweepRoutine(): Promise<void> {
    for (;;) {
      const { more } = await this.tenant((tx) => scanRoutineEvents(tx, this.now()));
      if (!more) break;
    }
    for (const { id, startAfter } of await this.tenant((tx) => sweepRoutines(tx, this.now())))
      await this.context().enqueue(
        this.routineDeliver,
        { deliveryId: id },
        startAfter === undefined ? {} : { startAfter },
      );
  }

  /**
   * RO-2: a routine is started once for each event it asked for, never twice,
   * and not at all only when the event was erased or an answer was lost.
   */
  private async checkRoutine(): Promise<void> {
    if (!this.runs) return;
    const bad = (rule: string, detail: unknown) => this.problems.push({ rule, detail });
    for (const [event, runs] of this.runs)
      if (runs.length > 1) bad('RO-2 a routine was started twice', { event, runs });
    for (const row of await this.rows<{
      id: string;
      topic: string;
      redacted: boolean;
      status: string | null;
      code: string | null;
    }>(
      `select e.id, e.topic, e.redacted_at is not null as redacted, d.status, d.error_code as code
       from outbound_events e left join routine_deliveries d on d.event_id = e.id::text
       where e.workspace_id = $1 and e.topic = any($2::text[])
         and e.created_at >= (select min(coalesce(enabled_at, created_at)) from routine_destinations
                              where workspace_id = $1)`,
      ROUTINE_TOPICS,
    )) {
      const ran = this.runs.get(row.id)?.length ?? 0;
      const ok =
        (row.status === 'success' && ran === 1) ||
        (row.status === 'skipped' && row.code === 'redacted' && row.redacted && ran === 0) ||
        // The answer was lost, or the worker that asked was stopped.
        (row.status === 'failed' && row.code === 'outcome_unknown');
      if (!ok) bad('RO-2 an event did not start the routine', { ...row, ran });
    }
  }

  /** A product analytics project, keyed on our own member ID. */
  private async openProject(name: string): Promise<string> {
    this.sinks ??= sinkJobs(this.runtime());
    this.projects.set(name, new FarAnalytics());
    return this.tenant(async (tx) => {
      const connection = await createConnection(
        tx,
        {
          kind: 'amplitude',
          config: { connector: 'amplitude', region: 'eu' },
          credentials: { apiKey: name, secretKey: 'secret' },
        },
        analyticsConnector,
      );
      const { id } = await createSink(tx, {
        name,
        mapping: 'amplitude',
        connectionId: connection.id,
        config: { user_key: 'member_id' },
      });
      await tx.execute(sql`update sinks set verified_at = now() where id = ${id}::uuid`);
      await updateSink(tx, id, { enabled: true });
      return id;
    });
  }

  /** Members with the team tag: the reviewer, and whoever is merged with them. */
  private async staff(): Promise<Set<string>> {
    const rows = await this.rows<{ id: string }>(
      `select mt.member_id as id from member_tags mt join tags t on t.id = mt.tag_id
       where t.workspace_id = $1 and lower(t.name) = 'team' and t.deleted_at is null`,
    );
    return new Set(rows.map((r) => r.id));
  }

  /**
   * SK-2, SK-4, SK-5 in product analytics: everybody who is here has the
   * properties a fresh copy gives them, only an erased person's users were
   * deleted, and nothing was sent to one of those afterwards.
   */
  private async checkProject(erased: ReadonlySet<string>): Promise<void> {
    const live = this.projects.get('live');
    if (live === undefined || this.sinks === undefined) return;
    const bad = (rule: string, detail: unknown) => this.problems.push({ rule, detail });
    const theirs = new Set(
      (
        await this.rows<{ member: string }>(
          `select distinct m.member_id as member from identity_moves m
           join identities i on i.id = m.identity_id
           where i.workspace_id = $1 and (i.member_id = any($2::uuid[]) or i.id::text in (
             select jsonb_array_elements_text(a.subjects->'identityIds') from audit_events a
             where a.workspace_id = $1 and a.action = 'member.redacted'))`,
          [...erased],
        )
      ).map((row) => row.member),
    );
    for (const id of live.deleted)
      if (!theirs.has(id)) bad("ER-3 somebody else's analytics user was deleted", id);
    for (const id of live.lateWrites) bad('SK-5 sent to a deleted analytics user', id);
    for (const id of erased)
      if (live.users.has(id)) bad('SK-5 an erased person is still an analytics user', id);
    const seen = new Map<unknown, string>();
    for (const [insertId, event] of live.events) {
      const activity = event.event_properties?.ocmgr_activity_id;
      if (seen.has(activity)) bad('SK-4 one activity was counted twice', event);
      seen.set(activity, insertId);
    }
    const id = await this.openProject('fresh');
    await this.context().enqueue(this.sinks.backfillPage, { workspaceId: this.ws, sinkId: id });
    await this.settle();
    const fresh = this.projects.get('fresh') as FarAnalytics;
    const said = (user: Record<string, unknown> | undefined) =>
      JSON.stringify(Object.entries(user ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)));
    for (const [member, want] of fresh.users)
      if (!live.deleted.has(member) && said(live.users.get(member)) !== said(want))
        bad('SK-2 the analytics user is not the latest', {
          member,
          have: live.users.get(member),
          want,
        });
    // Staff are not sent. One who was sent before a merge made them staff stays there.
    const staff = await this.staff();
    for (const [member, have] of live.users)
      if (!fresh.users.has(member) && !have.ocmgr_merged_into && !staff.has(member))
        bad('SK-6 a member who is not here is still a live analytics user', { member, have });
    // An activity sent under a user who was deleted went with that user: two
    // people merged by mistake share one, and the vendor deletes all of it.
    const deleted = new Set<unknown>(
      (
        await this.rows<{ activity_id: string }>(
          `select d.activity_id from sink_deliveries d join sinks s on s.id = d.sink_id
           where d.workspace_id = $1 and s.name = 'live' and d.activity_id is not null
             and d.attempts > 0 and d.far_id = any($2::text[])`,
          [...live.deleted],
        )
      ).map((row) => row.activity_id),
    );
    for (const event of fresh.events.values()) {
      const activity = event.event_properties?.ocmgr_activity_id;
      if (!seen.has(activity) && !live.deleted.has(event.user_id) && !deleted.has(activity))
        bad('SK-1 an activity never reached analytics', {
          activity,
          sent: await this.rows(
            `select d.sequence, d.action, d.status, d.last_error, d.member_id, d.activity_id,
               d.attempts, d.far_id, d.created_at, d.sent_at
             from sink_deliveries d join sinks s on s.id = d.sink_id
             where d.workspace_id = $1 and s.name = 'live' order by d.sequence`,
          ),
        });
    }
  }

  private async openCrm(name: string): Promise<string> {
    this.sinks ??= sinkJobs(this.runtime());
    this.crms.set(name, new FarCrm());
    return this.tenant(async (tx) => {
      const connection = await createConnection(
        tx,
        {
          kind: 'piece:hubspot',
          config: { connector: 'piece:hubspot' },
          credentials: { access_token: name },
        },
        crmConnector,
      );
      const { id } = await createSink(tx, {
        name,
        mapping: 'hubspot',
        connectionId: connection.id,
      });
      await tx.execute(sql`update sinks set verified_at = now() where id = ${id}::uuid`);
      await updateSink(tx, id, { enabled: true });
      return id;
    });
  }

  /**
   * SK-2, SK-5, SK-6 in a CRM: every property a fresh copy writes is the same
   * in the live one, a merged-away contact points at the survivor, and an
   * erased person's says nothing.
   */
  private async checkCrm(erased: readonly string[]): Promise<void> {
    const live = this.crms.get('live-crm');
    if (live === undefined || this.sinks === undefined) return;
    const bad = (rule: string, detail: unknown) => this.problems.push({ rule, detail });
    const id = await this.openCrm('fresh-crm');
    await this.context().enqueue(this.sinks.backfillPage, { workspaceId: this.ws, sinkId: id });
    await this.settle();
    const fresh = this.crms.get('fresh-crm') as FarCrm;
    if (live.lost.length > 0) bad('SK-8 the CRM lost what staff typed', live.lost);
    for (const [member, written] of fresh.contacts) {
      const want = live.datums(member, written);
      // What staff typed is theirs until Datum has a value of its own to write.
      const have = live.datums(member, live.contacts.get(member) ?? {});
      const { company: _company, ...said } = want;
      // A copy made moments after an erasure can be blanked first, so a property
      // set to nothing and one never set are the same.
      if (Object.entries(said).some(([name, value]) => (have[name] ?? '') !== (value ?? '')))
        bad('SK-2 the CRM contact is not the latest', { member, have, want });
      // Whatever else a fresh copy would not write was Datum's, and came from
      // somebody who has since been split off.
      const left = Object.entries(have).filter(([name, v]) => v !== '' && !(name in want));
      if (left.length > 0) bad('SK-8 the CRM kept what an undone merge took away', { left, want });
    }
    for (const [member, contact] of live.contacts) {
      if (fresh.contacts.has(member)) continue;
      const have = live.datums(member, contact);
      const { ocmgr_member_id: _key, ocmgr_merged_into: into, ...rest } = have;
      const said = Object.values(rest).some((value) => value !== '');
      if (erased.includes(member) && (said || into))
        bad('SK-5 an erased contact says something', have);
      else if (said && !into) bad('SK-6 a member who is not here is still a live contact', have);
    }
  }

  /** The customer's staff edit a contact: something new, or what Datum once wrote there. */
  private staffEdit(): void {
    const crm = this.crms.get('live-crm');
    const contacts = [...(crm?.contacts ?? [])].filter(([, contact]) => contact.ocmgr_name);
    if (crm === undefined || contacts.length === 0 || this.random() < 0.4) return;
    const [id] = this.pick(contacts);
    const name = this.pick(['email', 'company', 'jobtitle']);
    const before = crm.before(id, name);
    const value =
      before.length > 0 && this.random() < 0.5
        ? this.pick([...before])
        : `typed-${this.serial++}@staff.example`;
    if (crm.type(id, name, value)) this.log.push(`staff type ${name} = ${value}`);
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
    this.sinks ??= sinkJobs(this.runtime());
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
        if (/failed|could not edit/.test(text))
          this.log.push(`  ${text} ${JSON.stringify(fields)}`);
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
      // The product retries this obsolete refresh for nothing today. Pull request 324 ends that.
      if (
        job.name === 'organisation_set.refresh' &&
        error instanceof E.OrganisationSetNotFoundError &&
        error.id === (entry.payload as { setId: string }).setId &&
        (
          await this.rows(
            'select 1 from organisation_sets where workspace_id=$1 and id=$2 and deleted_at is not null',
            error.id,
          )
        ).length
      )
        return;
      const limit = job.queue?.retryLimit ?? 2;
      if (this.i.stopped() || entry.attempts < limit) {
        this.log.push(`  job ${job.name} attempt ${entry.attempts}: ${message(error)}`);
        this.queue.push({
          ...entry,
          attempts: entry.attempts + (this.i.stopped() ? 0 : 1),
          runAt: this.now().getTime() + 15_000,
        });
      } else if (/ waiting to be reauthorised, so a backfill /.test(message(error)))
        // The failed job says so, and whoever reconnects it imports again.
        this.refused.push({ ...entry, attempts: 0 });
      else this.problems.push({ rule: `job ${job.name} gave up`, detail: message(error) });
      if (this.i.stopped()) throw error;
    } finally {
      this.running.delete(key);
    }
  }

  /** An idle worker can take this tick now. Otherwise it waits for the worker. */
  private async evaluateAttention() {
    if (!this.attention) return;
    const { job } = this.attention;
    await this.context().enqueue(job, {});
    const at = this.queue.findIndex((q) => q.job.name === job.name && !this.blocked(q));
    if (at >= 0) await this.work(this.queue.splice(at, 1)[0] as Queued);
  }

  /** Run every job and sweep until nothing is left, moving the clock on. */
  async settle(): Promise<void> {
    this.calm = true;
    // Work is held while its connection is paused, however long the clock runs.
    if (this.random() < 0.3) await this.drain();
    await this.resume();
    await this.drain();
    await this.outcomes?.settle();
    if (this.migration) await this.migrated(this.migration);
    if (this.links) {
      await this.links.sweep();
      await this.links.age();
    }
    await this.attention?.settle(() => this.evaluateAttention());
  }

  /** The import is over: match, rebuild and refresh, as its guide says. */
  private async migrated(migration: MigrationDesk): Promise<void> {
    await migration.finish(
      (rule, detail) => this.problems.push({ rule, detail }),
      this.log.some((line) => /^migrate.*: stopped$/.test(line)),
    );
    await this.tenant((tx) => E.matchIdentities(tx, 'all'));
    await this.tenant((tx) => E.recomputeProfiles(tx, 'all', { membershipChanged: true }));
    await this.refresh();
    await this.drain();
  }

  private async drain(): Promise<void> {
    for (let round = 0; round < 600; round++) {
      if (this.queue.length === 0) {
        const waiting = await this.rows<{ id: string; at: Date | null }>(
          `select id, next_attempt_at as at from inbound_events
           where workspace_id = $1 and dispatched_at is null and status <> 'failed'
             and coalesce(next_attempt_at, now()) < ${HELD}`,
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
        if (this.queue.length === 0) await this.sets?.sweep(this.context());
        if (this.queue.length === 0 && this.enrichment) {
          await this.sweepEnrichment();
          const [next] = await this.enrichment.waiting(this.now());
          if (next && this.queue.length === 0) {
            this.clock = Math.max(this.clock, next.at.getTime() - Date.now() + 1);
            continue;
          }
        }
        if (this.queue.length === 0 && this.slack) {
          await this.routing.segmentSweep.run({ workspaceId: this.ws }, this.context());
          const [owed] = await this.rows(
            `select 1 from deliveries where workspace_id = $1 and status = 'pending'
               and error is distinct from '${ROUTING_RECONNECT_ERROR}' limit 1`,
          );
          // A card nothing will post is offered again after an hour and a quarter.
          if (owed && this.queue.length === 0) {
            this.clock += 76 * 60_000;
            continue;
          }
        }
        if (this.queue.length === 0 && this.runs) {
          await this.sweepRoutine();
          const [owed] = await this.rows(
            `select 1 from routine_deliveries
             where workspace_id = $1 and status in ('pending', 'sending') limit 1`,
          );
          // A routine takes thirty starts an hour.
          if (owed && this.queue.length === 0) {
            this.clock += 20 * 60_000;
            continue;
          }
        }
        if (this.queue.length === 0 && this.sinks) {
          await this.sinks.sweep.run({ workspaceId: this.ws, prune: false }, this.context());
          const [owed] = await this.rows<{ at: Date | null }>(
            `select min(greatest(next_attempt_at, leased_until)) as at from sink_deliveries
             where workspace_id = $1 and status = 'pending'
               and coalesce(next_attempt_at, now()) < ${HELD} having count(*) > 0`,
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

  /** `enrichment.sweep`: queue the lookups that are due. */
  private async sweepEnrichment(): Promise<void> {
    const { enrichment } = this;
    if (enrichment === undefined) return;
    for (const { at, ...payload } of await enrichment.waiting(this.now()))
      if (at <= this.now()) await this.context().enqueue(enrichment.jobs.process, payload);
  }

  // -- operations -----------------------------------------------------------

  /** Somebody signs up for an event or sends a form, and the source says so. */
  private async signUp(): Promise<Op> {
    const links = this.links as LinkDesk;
    const opened = this.random() < 0.7 ? await links.clickers() : [];
    const chosen = this.people.filter((p) => opened.includes(p.externalId));
    const some = chosen.length ? chosen : this.people;
    const near = some.filter((p) => links.leadsTo(p.connection));
    const person = this.pick(near.length && this.random() < 0.7 ? near : some);
    const signup = await links.signup(person.connection);
    const id = `sign-${this.tag}-${person.n}-${this.serial++}`;
    person.signups.set(id, signup);
    const said = Object.keys(signup.attribution ?? {}).slice(1);
    return this.deliver(person, 0, id, `sign up ${person.n} ${signup.type} ${said}`);
  }

  /** A webhook: stored, then processed by whichever worker gets there first. */
  private deliver(person: Person, count: number, signup?: string, name?: string): Op {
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
    const activities = Array.from({ length: count }, () => {
      const id = `act-${this.tag}-${person.n}-${this.serial++}`;
      if (this.outcomes) person.posted.set(id, new Date(Date.now() + this.serial).toISOString());
      return this.activity(person, id);
    });
    if (signup !== undefined) activities.push(this.activity(person, signup));
    const raw = Buffer.from(
      // GitHub deliveries that name no repository are housekeeping and are not kept.
      JSON.stringify({ repository: { name: 'app' }, fragments, activities }),
    );
    const eventId = `delivery-${this.tag}-${this.serial++}`;
    return {
      name: name ?? `deliver ${person.n} (${count})`,
      run: async () => {
        person.profile = fragments;
        for (const activity of activities) person.sent.add(activity.externalId);
        const receipt =
          person.source === 'csv'
            ? await this.upload(person, eventId, fragments, activities)
            : await this.tenant((tx) =>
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

  /**
   * One batch of a file. The browser sends it again when no answer comes, and a
   * second tab reads the same file at another moment: one delivery all the same.
   */
  private async upload(
    person: Person,
    name: string,
    fragments: object[],
    activities: object[],
  ): Promise<{ inbound_event_id: string }> {
    const send = (observedAt: string) =>
      this.tenant((tx) =>
        E.importCsvBatch(
          tx,
          {
            id: person.connection,
            batchId: createHash('sha256').update(name).digest('hex'),
            observedAt,
            file: 'people.csv',
            headers: ['id'],
            rows: [[person.externalId]],
          },
          by,
          (_config, _input, at) => ({
            columns: [],
            fragments: fragments.map((f) => ({ ...f, ...at })) as never,
            activities: activities.map((a) => ({
              ...a,
              connectionId: at.connectionId,
              ingestRunId: at.ingestRunId,
            })) as never,
            labels: [],
            stats: { identities: 1 },
          }),
        ),
      );
    const read = Date.now() - 60_000;
    const again = this.random() < 0.6;
    const sent = await Promise.allSettled([
      send(new Date(read).toISOString()),
      ...(again ? [send(new Date(read + 1000).toISOString())] : []),
    ]);
    const receipts = sent.map((one) => {
      if (one.status === 'rejected') throw one.reason;
      return one.value;
    });
    const [first] = receipts as [(typeof receipts)[number]];
    if (receipts.some((one) => one.inbound_event_id !== first.inbound_event_id))
      this.problems.push({ rule: 'IN-1 one batch of a file is two deliveries', detail: receipts });
    return { inbound_event_id: first.inbound_event_id as string };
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

  /** A few operations to start together. `turn` says which one is certain. */
  async ops(count: number, turn: number): Promise<Op[]> {
    this.calm = false;
    this.staffEdit();
    const known = await this.rows<{
      id: string;
      member_id: string;
      external_id: string;
      picked: boolean;
    }>(
      `select id, member_id, external_id, exists(select from segment_members s
        where s.member_id=i.member_id and s.segment_id=$2) as picked
       from identities i where workspace_id = $1 order by external_id`,
      this.handPicked,
    );
    const open = await this.rows<{ id: string }>(
      `select l.id from links l where l.workspace_id = $1 and l.removed_at is null
       order by l.created_at, l.a_identity_id`,
    );
    const review = await this.rows<{ id: string }>(
      `select id from review_items where workspace_id = $1 and status = 'open' order by created_at`,
    );
    const segment = this.handPicked;
    const sets = (await this.sets?.choices()) ?? [];
    const write = (name: string, fn: (tx: TenantTx) => Promise<unknown>): Op => ({
      name,
      run: () => this.tenant(fn),
    });
    const regroup = (name: string, fn: (tx: TenantTx) => Promise<object>): Op => ({
      name,
      run: async () => this.changed(await this.tenant(fn)),
    });
    const label = (id: string) => known.findIndex((k) => k.member_id === id);
    const trust = await this.links?.trust();
    const migrate = await this.migration?.op();
    const signups = this.links ? await Promise.all([this.signUp(), this.signUp()]) : [];
    /** Undefined when there is nothing here for it to act on. */
    const build = (kind: Kind): Op | undefined => {
      if (kind === 'deliver') return this.deliver(this.pick(this.people), 1 + this.below(2));
      if (kind === 'import') {
        const connectionId = this.pick(this.people.filter((p) => p.source !== 'csv'))?.connection;
        if (connectionId === undefined) return undefined;
        const cursor = this.random() < 0.6 ? { cursor: null } : {};
        return {
          name: `import ${this.people.filter((p) => p.connection === connectionId).map((p) => p.n)}`,
          run: () =>
            this.context().enqueue(this.backfill, {
              workspaceId: this.ws,
              connectionId,
              deferrals: 0,
              ...cursor,
            }),
        };
      }
      if (kind === 'click') return this.links?.click();
      if (kind === 'link') return this.links?.desk();
      if (kind === 'trust') return trust;
      if (kind === 'outcome')
        return this.random() < 0.8 ? this.outcomes?.measure() : this.outcomes?.edit();
      if (kind === 'sign up') return signups.pop();
      if (kind === 'migrate') return migrate;
      if (kind === 'organisation set')
        return this.sets?.op(sets, this.below(sets.length), this.random());
      if (kind === 'attention')
        return this.attention?.op(this.below(9), this.below(2), () => this.evaluateAttention());
      if (kind === 'credit') {
        const { links } = this;
        if (links === undefined) return undefined;
        return this.random() < 0.7
          ? { name: 'credit sweep', run: () => links.sweep() }
          : { name: 'credit rebuild', run: () => links.rebuild() };
      }
      if (kind === 'enrich') {
        const { enrichment } = this;
        if (enrichment === undefined || known.length === 0) return undefined;
        const { member_id } = this.pick(known);
        return this.random() < 0.7
          ? enrichment.ask(member_id, label(member_id))
          : { name: 'enrich sweep', run: () => this.sweepEnrichment() };
      }
      if (kind === 'configure') {
        const person = this.pick(this.people);
        const settings = { note: this.serial++ };
        return {
          name: `configure ${person.source}`,
          run: () => this.turn(person.connection, undefined, settings),
        };
      }
      if (kind === 'pause') {
        const paused = this.pick(this.connections);
        const back = this.random() < 0.5;
        const lost = this.random() < 0.4;
        return {
          name: `pause ${paused.name}${lost ? ' as signed out' : ''}${back ? ' and back' : ''}`,
          run: async () => {
            if (lost) await this.tenant((tx) => connectionNeedsReauth(tx, paused.id));
            else await this.turn(paused.id, 'paused');
            if (back) await (lost ? this.reconnect(paused.id) : this.turn(paused.id, 'active'));
          },
        };
      }
      if (kind === 'worker') return this.worker((this.sinks ? 3 : 1) + this.below(4));
      if (kind === 'sink sweep' && this.runs && (!this.sinks || this.random() < 0.5))
        return { name: 'routine sweep', run: () => this.sweepRoutine() };
      if (kind === 'sink sweep') {
        if (!this.sinks) return undefined;
        const { sweep } = this.sinks;
        return {
          name: 'sink sweep',
          run: () => sweep.run({ workspaceId: this.ws, prune: false }, this.context()),
        };
      }
      if (known.length < 2) return undefined;
      const a = this.pick(known);
      const memberId = a.member_id;
      const allowRelink = this.random() < 0.5;
      const undo = { by, reason: 'x', allowPinned: true, allowRelink };
      // Not a person's token: a split leaves what was said about the member
      // with whoever keeps it, so `check` follows the value instead.
      const token = `said${this.tag}x${this.serial++}z`;
      const fact = async () => {
        const [field, value] =
          this.random() < 0.7 ? ['title', `Boss ${token}`] : ['email', `it@${token}.example`];
        this.typed.push(token);
        await this.tenant((tx) =>
          E.addIdentityFragment(tx, {
            memberId,
            source: 'manual',
            field,
            value,
            actor: by,
          } as never),
        );
        return value;
      };
      const settings = this.settings(write);
      if (kind in settings) return settings[kind as keyof typeof settings];
      switch (kind) {
        case 'merge': {
          const others = known.filter((k) => k.member_id !== memberId);
          if (others.length === 0) return undefined;
          const other = this.pick(others).member_id;
          const overrideAssertion = this.random() < 0.7;
          return regroup(`merge ${label(memberId)} ${label(other)}`, (tx) =>
            E.mergeMembers(tx, { memberId, otherMemberId: other, overrideAssertion, actor: by }),
          );
        }
        case 'unmerge': {
          if (open.length === 0) return undefined;
          const link = this.pick(open).id;
          return regroup('unmerge', (tx) => E.unmergeLink(tx, link, undo));
        }
        case 'split':
          return regroup(`split ${a.external_id}`, (tx) =>
            E.splitMemberIdentity(tx, a.id, {
              by,
              reason: 'x',
              allowPinned: true,
              neverAgain: allowRelink,
            }),
          );
        case 'bulk unmerge':
          return regroup('bulk unmerge', async (tx) => {
            const filter = { member: memberId };
            const result = await E.bulkUnmerge(tx, { filter, ...undo } as never);
            if (result.groupId) this.groups.push(result.groupId);
            return result;
          });
        case 'undo bulk': {
          const group = this.groups.at(-1);
          if (group !== undefined)
            return regroup('undo bulk', (tx) => E.undoGroup(tx, group, { by }));
          const linked = known.find((k) =>
            known.some((o) => o !== k && o.member_id === k.member_id),
          );
          if (linked === undefined) return undefined;
          // Nobody has undone one yet: do that first, as two requests.
          return {
            name: 'undo bulk',
            run: async () => {
              const filter = { member: linked.member_id };
              const { groupId } = await this.changed(
                await this.tenant((tx) => E.bulkUnmerge(tx, { filter, ...undo } as never)),
              );
              if (groupId)
                await this.changed(await this.tenant((tx) => E.undoGroup(tx, groupId, { by })));
            },
          };
        }
        case 'review': {
          if (review.length === 0) return undefined;
          const reviewItemId = this.pick(review).id;
          const decision = this.pick(['merge', 'not_same', 'skip'] as const);
          return regroup(`review ${decision}`, (tx) =>
            E.resolveReviewItem(tx, { reviewItemId, decision, by, reason: 'x' } as never),
          );
        }
        case 'note': {
          const requestId = randomUUID();
          return write(`note ${label(memberId)}`, (tx) =>
            E.addNote(
              tx,
              { targetType: 'member', targetId: memberId, body: `note ${token}`, requestId },
              by,
            ),
          );
        }
        case 'field':
          return write(`field ${label(memberId)}`, (tx) =>
            E.setCustomField(tx, { memberId, field: 'plan', value: `cv ${token}`, actor: by }),
          );
        case 'tag':
          return write(`tag ${label(memberId)}`, (tx) =>
            E.tagMember(tx, { memberId, tag: 'vip', actor: by }),
          );
        case 'untag':
          return write(`untag ${label(memberId)}`, async (tx) => {
            // Only this request's delete is an untag. A merge deletes rows too.
            await tx.execute(sql`select set_config('world.untag','yes',true)`);
            return E.untagMember(tx, { memberId, tag: 'vip' });
          });
        case 'hand pick':
        case 'hand pick remove': {
          const remove = kind === 'hand pick remove';
          const target = this.pick(known.filter((i) => i.picked === remove));
          if (!target) return undefined;
          const change = remove ? E.removeFromSegment : E.addToSegment;
          return write(`${kind} ${label(target.member_id)}`, async (tx) => {
            const result = await change(tx, { segment, memberIds: [target.member_id], actor: by });
            return 'added' in result ? result.added : result.removed;
          });
        }
        case 'fact':
          return { name: `fact ${label(memberId)}`, run: fact };
        case 'lend': {
          // Typed on the wrong person and taken off again: a member of its own,
          // or, half the time, moved on to the right one.
          const others = known.filter((k) => k.member_id !== memberId);
          const right =
            others.length && this.random() < 0.5 ? this.pick(others).member_id : undefined;
          return {
            name: `lend ${label(memberId)}`,
            run: async () => {
              const value = await fact();
              this.lenders.push(memberId);
              const { carrier, ...undone } = await this.tenant(async (tx) => {
                const { rows } = await tx.execute<{ link: string; carrier: string }>(sql`
                  select l.id as link, o.identity_id as carrier from observations o
                  join links l on l.removed_at is null
                    and o.identity_id in (l.a_identity_id, l.b_identity_id)
                  where o.value = ${value} order by l.created_at limit 1`);
                const result = rows[0] ? await E.unmergeLink(tx, rows[0].link, undo) : {};
                return { ...result, carrier: rows[0]?.carrier };
              });
              await this.changed(undone);
              if (carrier === undefined || right === undefined) return;
              const joined = await this.tenant(async (tx) => {
                const { rows } = await tx.execute<{ id: string }>(
                  sql`select member_id as id from identities where id = ${carrier}::uuid`,
                );
                const holder = rows[0]?.id as string;
                return holder === right
                  ? {}
                  : E.mergeMembers(tx, {
                      memberId: holder,
                      otherMemberId: right,
                      overrideAssertion: true,
                      actor: by,
                    });
              });
              await this.changed(joined);
            },
          };
        }
        case 'match all':
          // `ocmgr match`, then `ocmgr profiles rebuild`, as the guide says.
          return {
            name: 'match all',
            run: async () => {
              await this.tenant((tx) => E.matchIdentities(tx, 'all'));
              await this.tenant((tx) =>
                E.recomputeProfiles(tx, 'all', { membershipChanged: true }),
              );
              await this.links?.rebuild();
            },
          };
        case 'rebuild profiles':
          return write('rebuild profiles', (tx) => E.recomputeProfiles(tx, 'all'));
        case 'rebuild organisations':
          return write('rebuild organisations', (tx) => E.rebuildOrganisations(tx));
        case 'erase': {
          // Somebody whose correction went elsewhere has more to be found.
          const whom = this.lenders.length ? (this.lenders.pop() as string) : memberId;
          return {
            name: `erase ${label(whom)}`,
            run: () =>
              redactMember(this.i.db, this.ws, { memberId: whom, reason: 'test', actor: by }),
          };
        }
        default:
          return undefined;
      }
    };
    // One operation goes by the seed's number, so that a short run tries them
    // all, and the rest by chance.
    const ops = [build(KINDS[turn % KINDS.length] as Kind)].filter((op) => op !== undefined);
    if (this.lenders.length && this.random() < 0.6) ops.push(build('erase') as Op);
    const often = process.env.CONCURRENCY_OFTEN as Kind | undefined;
    if (often) ops.push(...[build(often)].filter((op) => op !== undefined));
    const chances = KINDS.flatMap((kind) =>
      Array<Kind>(WEIGHTS[kind] * (this.labelled && LABEL_KINDS.includes(kind) ? 6 : 1)).fill(kind),
    );
    while (ops.length < count) {
      const op = build(this.pick(chances));
      if (op) ops.push(op);
    }
    // A refresh already offered to a worker can race a change or a deletion.
    if (sets[0] && ops.some((op) => op.name.startsWith('worker ')))
      await this.sets?.enqueue(this.context(), sets[0].id);
    return ops;
  }

  /** A change to what everybody is judged by, rather than to one person. */
  private settings(write: (name: string, fn: (tx: TenantTx) => Promise<unknown>) => Op) {
    const domain = () => `domain:${this.pick(['alpha', 'beta', 'gamma'])}${this.tag}.example`;
    const one = domain();
    const two = domain();
    const filter = this.pick([
      { field: 'contact.tags', op: 'any_of', value: ['vip'] },
      { field: 'contact.has_organisation', op: 'is', value: true },
      { field: 'organisation.member_count', op: 'gte', value: 2 },
      { field: 'contact.identity_count', op: 'gte', value: 2 },
    ]);
    const pair = this.aliased ?? { canonical: one, alias: two };
    const back = this.excluded ?? one;
    return {
      alias: write(`alias ${one} ${two}`, async (tx) => {
        await E.aliasOrganisation(tx, { canonical: one, alias: two, actor: by });
        this.aliased = { canonical: one, alias: two };
      }),
      // With none to take back yet, one is made first, as two requests.
      unalias: {
        name: `unalias ${pair.canonical} ${pair.alias}`,
        run: async () => {
          if (!this.aliased)
            await this.tenant((tx) => E.aliasOrganisation(tx, { ...pair, actor: by }));
          await this.tenant((tx) => E.unaliasOrganisation(tx, { ...pair, actor: by }));
        },
      },
      exclude: write(`exclude ${one}`, async (tx) => {
        await E.excludeOrganisation(tx, { id: one, reason: 'x' } as never, by);
        this.excluded = one;
      }),
      restore: {
        name: `restore ${back}`,
        run: async () => {
          if (!this.excluded)
            await this.tenant((tx) =>
              E.excludeOrganisation(tx, { id: back, reason: 'x' } as never, by),
            );
          await this.tenant((tx) => E.restoreOrganisation(tx, { id: back } as never, by));
        },
      },
      refilter: write(`refilter to ${filter.field}`, (tx) =>
        E.updateSegment(tx, {
          segment: 'Two accounts',
          definition: { filter },
          actor: by,
        } as never),
      ),
      'delete vip': write('delete vip', (tx) => E.deleteTag(tx, { tag: 'vip', actor: by })),
      'create vip': write('create vip', (tx) => E.createTag(tx, { name: 'vip', actor: by })),
    };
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
        const noop = name.startsWith('hand pick ') && result.value === 0;
        this.log.push(`${name}: ${noop ? 'unchanged' : 'done'}`);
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

    await checkLabels(this.t, this.ws, this.handPicked, memberOf, erased, bad);
    await this.sets?.check(bad);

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
    for (const row of await this.rows(
      `select action, status, attempts, last_error, member_id from sink_deliveries
       where workspace_id = $1 and status not in ('sent', 'skipped')`,
    ))
      bad('SK-7 delivery never finished', row);
    await this.checkWarehouse([...erased]);
    await this.checkProject(erased);
    await this.checkCrm([...erased]);
    await this.checkSlack(new Set(gone.map((p) => p.externalId)));
    await this.checkRoutine();
    if (this.links) {
      for (const [basis, n] of Object.entries(await this.links.credited()))
        this.log.push(`credited by ${basis}: ${n}`);
      await this.links.check(bad);
    }
    if (this.outcomes) {
      await this.outcomes.check(bad);
      for (const [what, n] of Object.entries(await this.outcomes.measured()))
        this.log.push(`outcome of ${what}: ${n}`);
    }
    if (this.enrichment) {
      const addresses = gone.flatMap((p) =>
        ['alpha', 'beta', 'gamma'].map((c) => `${p.token}@${c}${this.tag}.example`),
      );
      await this.enrichment.check(addresses, bad);
      for (const [what, n] of Object.entries(await this.enrichment.answered()))
        this.log.push(`enrichment ${what}: ${n}`);
    }
    const tokens = gone.map((p) => p.token);
    if (this.attention && all.some((i) => i.external_id === REVIEWER && erased.has(i.member_id)))
      tokens.push(this.attention.token);
    if (this.migration) {
      for (const { external, token } of this.migration.tokens())
        if (all.some((i) => i.external_id === external && erased.has(i.member_id)))
          tokens.push(token);
      const regrouped = /^(unmerge|bulk unmerge|undo bulk|split|lend|review)/;
      await this.migration.check(
        erased,
        this.log.some((line) => regrouped.test(line)),
        bad,
      );
      for (const [what, n] of Object.entries(await this.migration.imported()))
        this.log.push(`migration ${what}: ${n}`);
    }
    // The scan covers the stored attention rows too. Also check what a reader sees.
    await this.attention?.check(bad, [
      ...tokens,
      ...erased,
      ...all.flatMap((i) => (erased.has(i.member_id) ? [i.id, i.external_id] : [])),
    ]);
    if (tokens.length) await this.scan(tokens);
    await this.checkFacts();
    await this.checkBystanders(erased, new Set(gone.map((p) => p.externalId)));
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
    // What an instance asks of its own data every day agrees that nothing is wrong.
    for (const { rule, broken, ids } of await E.checkData(this.t.db, this.ws))
      if (broken !== 0) bad(`data check: ${rule}`, ids);
    if (await this.tenant((tx) => E.keysNeedRebuild(tx))) bad('DV-4 keys missing', null);

    // DV-1: a full rebuild changes nothing. A full match that was stopped before
    // its profile rebuild leaves that to the operator who runs both.
    if (this.log.some((line) => /^match all.*stopped/.test(line))) return;
    const before = await this.derived();
    await this.tenant(async (tx) => {
      await E.recomputeProfiles(tx, 'all');
      await E.rebuildOrganisations(tx);
    });
    await this.refresh();
    const after = await this.derived();
    for (const part of ['profiles', 'organisations', 'segments'] as const)
      if (JSON.stringify(before[part]) !== JSON.stringify(after[part]))
        bad(`DV-1 ${part} differ from a rebuild`, {
          stored: before[part].filter((r) => !after[part].includes(r)),
          rebuilt: after[part].filter((r) => !before[part].includes(r)),
        });

    // IN-4: a person the matcher would join was joined. An undo that allows
    // the pair again waits for their next delivery, so runs with one say nothing.
    if (this.log.some((line) => /^(unmerge|bulk unmerge|undo bulk|split|lend)/.test(line))) return;
    const again = await this.tenant((tx) => E.matchIdentities(tx, 'all'));
    if (again.links.total > 0) bad('IN-4 a match was missed', again.links);
  }

  /** ER-1: a typed fact an erasure emptied is quoted nowhere, whoever carried it. */
  private async checkFacts(): Promise<void> {
    const kept = await this.rows<{ value: string }>(
      `select o.value from observations o join identities i on i.id = o.identity_id
       join connections c on c.id = i.connection_id
       where o.workspace_id = $1 and c.name = 'manual' and o.value is not null`,
    );
    const emptied = this.typed.filter((token) => !kept.some(({ value }) => value.includes(token)));
    if (emptied.length) await this.scan(emptied);
  }

  /**
   * ER-3: an erasure cleared nothing that was said about somebody else while
   * they held nothing of the erased person's: neither an account of theirs, nor
   * a typed fact the erasure emptied. `identity_moves` says who held what, when.
   */
  private async checkBystanders(erased: Set<string>, gone: Set<string>): Promise<void> {
    const moves = await this.rows<{
      identity: string;
      external: string;
      now_on: string;
      member: string;
      began: Date;
      at: Date;
      emptied: Date | null;
    }>(
      `select m.identity_id as identity, i.external_id as external, i.member_id as now_on,
         m.member_id as member, m.began, m.at,
         (select min(o.created_at) from observations o
          where o.identity_id = i.id and o.redacted_at is not null) as emptied
       from identity_moves m join identities i on i.id = m.identity_id
       where i.workspace_id = $1 order by m.n`,
    );
    // The application's and the database's clocks may differ by this much.
    const slack = 250;
    const spans: { member: string; from: number; to: number; account: boolean }[] = [];
    moves.forEach((move, n) => {
      const account = erased.has(move.now_on) || gone.has(move.external);
      if (!account && move.emptied === null) return;
      const next = moves.slice(n + 1).find((later) => later.identity === move.identity);
      const from = Math.max(move.began.getTime(), account ? 0 : (move.emptied as Date).getTime());
      const to = next ? next.at.getTime() : Number.POSITIVE_INFINITY;
      spans.push({ member: move.member, from: from - slack, to: to + slack, account });
    });
    const held = (member: string, at: Date, accounts: boolean) =>
      spans.some(
        (s) =>
          s.member === member &&
          (s.account || !accounts) &&
          s.from <= at.getTime() &&
          at.getTime() <= s.to,
      );
    const bad = (rule: string, detail: unknown) => this.problems.push({ rule, detail });
    // One written late in the undo that ended the span is dated by its start,
    // and the split itself says whom it let go.
    for (const event of await this.rows<{
      topic: string;
      member: string;
      at: Date;
      occurred: Date;
      let_go: string[] | null;
    }>(
      `select e.topic, m.id as member, e.created_at as at,
         e.occurred_at as occurred, e.payload->'new_member_ids' as let_go from outbound_events e
       join members m on m.id::text = e.payload->>'member_id' and m.status = 'active'
       where e.workspace_id = $1 and e.redacted_at is not null
         and (e.topic like 'member.%' or e.topic like 'segment.member_%')`,
    ))
      if (
        !erased.has(event.member) &&
        !event.let_go?.some((id) => erased.has(id)) &&
        ![event.at, event.occurred].some((at) => held(event.member, at, false))
      )
        bad("ER-3 somebody else's event was cleared", event);
    for (const fact of await this.rows<{ identity: string; now_on: string; at: Date }>(
      `select o.identity_id as identity, i.member_id as now_on, o.created_at as at
       from observations o join identities i on i.id = o.identity_id
       where o.workspace_id = $1 and o.redacted_at is not null and i.external_id <> all($2::text[])`,
      [...gone],
    )) {
      if (erased.has(fact.now_on)) continue;
      const then = moves.filter(
        (m) => m.identity === fact.identity && m.began.getTime() - slack <= fact.at.getTime(),
      );
      if (!then.some((m) => held(m.member, fact.at, true)))
        bad("ER-3 somebody else's fact was emptied", fact);
    }
  }

  /** Every account's move from one member to another, as the database saw it. */
  static async watch(t: TestDatabase): Promise<void> {
    await t.superuser.query(`
      create table identity_moves
        (n bigserial, workspace_id uuid, identity_id uuid, member_id uuid, began timestamptz, at timestamptz);
      create function note_move() returns trigger language plpgsql security definer as $$
      begin
        insert into public.identity_moves (workspace_id, identity_id, member_id, began, at)
        values (new.workspace_id, new.id, new.member_id, now(), clock_timestamp());
        return new;
      end $$;
      create trigger note_first after insert on identities for each row
        execute function note_move();
      create trigger note_move after update of member_id on identities for each row
        when (old.member_id is distinct from new.member_id) execute function note_move();
    `);
    await watchLabels(t);
    await OutcomeDesk.watch(t);
    await SetDesk.watch(t);
  }

  /** Walk every filter. One naming a deleted tag cannot be, and keeps who was in it. */
  private async refresh(): Promise<void> {
    for (const { id } of await this.segmentIds())
      await this.tenant((tx) => E.refreshSegment(tx, id)).catch((error) => {
        if (!/is archived/.test(message(error))) throw error;
      });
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
    const quoted = new RegExp(tokens.join('|'), 'i');
    for (const project of this.projects.values())
      for (const kept of [...project.users, ...project.events])
        if (quoted.test(JSON.stringify(kept)))
          found.rows.push({ tbl: 'analytics', row: JSON.stringify(kept).slice(0, 500) });
    for (const crm of this.crms.values())
      for (const [id, contact] of crm.contacts) {
        const kept = JSON.stringify([id, crm.datums(id, contact)]);
        if (quoted.test(kept)) found.rows.push({ tbl: 'the CRM', row: kept.slice(0, 500) });
      }
    for (const { tbl, row } of found.rows)
      this.problems.push({ rule: `ER-1 erased value in ${tbl}`, detail: row });
  }
}
