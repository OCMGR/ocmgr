/**
 * Replay of what a destination missed, in orders a seed decides
 * (packages/db/test/interleave.ts): people switch the destination off and on,
 * events are recorded and published, and the catch-up runs, all at once, while
 * Outpost delivers, fails and retries. An operation can stop partway and an
 * answer can be lost. Then the destination goes on, everything finishes, and:
 *
 * - every event arrived, unless a person skipped it;
 * - an event that a person skipped never arrived;
 * - an event arrived twice only if it was still being published during an
 *   outage (models/README.md, "What the model leaves out");
 * - no delivery still waits to be sent;
 * - nothing was sent about an erased person, in any later round.
 *
 * For a longer search: CONCURRENCY_SEEDS=1000-1400.
 */
import { randomUUID } from 'node:crypto';
import { schema, wholeScope } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { Interleaver, SimulatedCrash, seededRandom } from '../../db/test/interleave.js';
import {
  type AttemptView,
  DestinationConfigError,
  type DestinationView,
} from '../src/destinations.js';
import { discoverDestinationHolds, processHeldPage, setDestinationHeld } from '../src/held.js';
import { recordEvent } from '../src/log.js';
import type { EventsClient, PublishInput } from '../src/outpost.js';
import { publishEvent } from '../src/publish.js';
import { redactOutboundEvents } from '../src/redaction.js';

const range = process.env.CONCURRENCY_SEEDS?.split('-').map(Number);
const FIRST = range?.[0] ?? 1;
const LAST = range?.[1] ?? range?.[0] ?? 40;
const LIMIT_MS = Number(process.env.CONCURRENCY_SECONDS ?? 600) * 1000;
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const TOPIC = 'member.created';
const PRIVATE = 'heldprivate';
const actor = { type: 'system' as const };
const eventOf = (id: string) => id.replace(/^held_[0-9a-f-]{36}_/, '');
/** An ISO time moved back by whole milliseconds; any microseconds stay. */
const earlier = (at: string, ms: number) =>
  `${new Date(Date.parse(at) - ms).toISOString().slice(0, -1)}${at.replace(/^.*\.\d{3}|Z$/g, '')}Z`;

/**
 * Outpost 1.11.1 as this code sees it. A publish that matches nothing leaves no
 * trace, a delivery or a retry that comes due while the destination is off is
 * dropped without one, an ID is refused for an hour, and an attempt reaches the
 * history up to ten seconds late. Outpost writes it up to five minutes late when
 * its log store is down, which no order here has (models/README.md).
 */
class Outpost {
  private d: DestinationView = {
    id: 'one',
    type: 'webhook',
    topics: [TOPIC],
    disabledAt: null,
    createdAt: new Date(Date.now() - 30 * 24 * HOUR).toISOString(),
    target: 'https://example.test',
    config: {},
    recentFailures: 0,
    lastAttemptStatus: null,
  };
  private fence: string | null = null;
  private keys = new Map<string, number>();
  private tasks: { id: string; attempt: number; due: number }[] = [];
  private log: (AttemptView & { time: string; shown: number })[] = [];
  /** Ordinary publishes this destination took, by event. */
  accepted = new Map<string, number>();
  broken = false;
  /** Members erased before the work now running began. */
  erased = new Set<string>();
  leaks: string[] = [];
  /** Chance of a lost answer, and of a refused call. */
  trouble = 0;

  constructor(
    private readonly random: () => number,
    private readonly stopped: () => boolean,
    readonly workspaceId: string,
  ) {}

  /** A call: it can fail before it does anything, or its answer can be lost. */
  private async call<T>(work: () => T, changes = false): Promise<T> {
    if (this.stopped()) throw new SimulatedCrash();
    if (changes && this.random() < this.trouble) throw new Error('Outpost is not answering');
    const answer = work();
    if (changes && this.random() < this.trouble) throw new Error('The answer was lost');
    return answer;
  }

  readonly client = {
    destination: () => this.call(() => this.d),
    disabledDestinations: async (ws: string) =>
      ws === this.workspaceId && this.d.disabledAt ? [this.d] : [],
    setDestinationFence: (_ws: string, _id: string, at: string | null) =>
      this.call(() => {
        this.fence = at;
      }, true),
    setDestinationEnabled: (_ws: string, _id: string, enabled: boolean) =>
      this.call(() => {
        if (enabled) this.d = { ...this.d, disabledAt: null };
        else if (!this.d.disabledAt) this.d = { ...this.d, disabledAt: new Date().toISOString() };
        return this.d;
      }, true),
    attempts: (_ws: string, q: Parameters<EventsClient['attempts']>[1]) =>
      this.call(() => ({
        attempts: this.log
          .filter(
            (a) =>
              a.shown <= Date.now() &&
              (!q.status || a.status === q.status) &&
              (!q.eventIds || q.eventIds.includes(a.eventId)) &&
              (!q.since || Date.parse(a.time) >= new Date(q.since).getTime()),
          )
          .sort((a, b) => a.time.localeCompare(b.time) * (q.oldestFirst ? 1 : -1)),
      })),
    publish: (input: PublishInput) =>
      this.call(() => {
        if (input.topic !== TOPIC) return { duplicate: false, destinationIds: [] };
        const body = JSON.stringify(input.data);
        for (const id of this.erased)
          if (body.includes(id) && body.includes(PRIVATE)) this.leaks.push(input.id);
        if (this.d.disabledAt || (this.fence !== null && input.createdAt < this.fence))
          return { duplicate: false, destinationIds: [] };
        if ((this.keys.get(input.id) ?? 0) > Date.now() - HOUR)
          return { duplicate: true, destinationIds: [] };
        this.keys.set(input.id, Date.now());
        if (!input.id.startsWith('held_')) this.accepted.set(input.id, Date.now());
        this.tasks.push({ id: input.id, attempt: 1, due: Date.now() });
        return { duplicate: false, destinationIds: ['one'] };
      }, true),
  } as unknown as EventsClient;

  get off() {
    return this.d.disabledAt !== null;
  }
  /** Run the next task that is due by `until`. False when there is none. */
  step(until = Date.now()): boolean {
    const [task] = this.tasks.filter((x) => x.due <= until).sort((a, b) => a.due - b.due);
    if (!task) return false;
    this.tasks.splice(this.tasks.indexOf(task), 1);
    if (this.d.disabledAt) return true;
    const at = Math.max(task.due, Date.now());
    const failed = this.broken;
    this.log.push({
      id: randomUUID(),
      eventId: task.id,
      destinationId: 'one',
      topic: TOPIC,
      status: failed ? 'failed' : 'success',
      time: new Date(at).toISOString(),
      code: failed ? '500' : '200',
      attemptNumber: task.attempt,
      manual: false,
      shown: at + this.random() * 10 * SECOND,
    });
    if (failed && task.attempt < 11)
      this.tasks.push({
        id: task.id,
        attempt: task.attempt + 1,
        due: at + 30 * SECOND * 2 ** (task.attempt - 1),
      });
    return true;
  }
  /** Time goes on: everything Outpost knows is this much older. */
  pass(ms: number) {
    while (this.step(Date.now() + ms));
    for (const a of this.log) {
      a.time = earlier(a.time, ms);
      a.shown -= ms;
    }
    for (const task of this.tasks) task.due -= ms;
    for (const map of [this.keys, this.accepted]) for (const [id, at] of map) map.set(id, at - ms);
    if (this.d.disabledAt) this.d = { ...this.d, disabledAt: earlier(this.d.disabledAt, ms) };
    if (this.fence) this.fence = earlier(this.fence, ms);
  }
  /** Events that arrived on their own, and through a catch-up. */
  get reached() {
    const ids = this.log.filter((a) => a.status === 'success').map((a) => a.eventId);
    const caughtUp = ids.filter((id) => id.startsWith('held_')).length;
    return { directly: ids.length - caughtUp, caughtUp };
  }
  arrivals(event: string) {
    return this.log.filter((a) => a.status === 'success' && eventOf(a.eventId) === event);
  }
  history(event: string) {
    return this.log
      .filter((a) => eventOf(a.eventId) === event)
      .map((a) => `${a.time} ${a.status} ${a.eventId}`);
  }
}

describe.skipIf(databaseUrl() === null)('held replay in random orders', () => {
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
    const ws = await seedWorkspace(t.system);
    // Without this, publishing takes no event at all.
    await t.superuser.query(
      `insert into workspace_settings (workspace_id, events_delivery_since)
       values ($1, now() - interval '30 days')
       on conflict (workspace_id) do update set events_delivery_since = excluded.events_delivery_since`,
      [ws],
    );
    const run = <T>(fn: Parameters<typeof t.db.tenant<T>>[1]) => i.db.tenant(ws, fn);
    const remote = new Outpost(random, () => i.stopped(), ws);
    const { client } = remote;
    const log: string[] = [];
    const problems: unknown[] = [];
    const members = new Map<string, string>();

    const record = async (n: number) => {
      const added = await run(async (tx) => {
        const made: [string, string][] = [];
        for (let k = 0; k < n; k++) {
          const memberId = randomUUID();
          const { id } = await recordEvent(tx, {
            topic: TOPIC,
            data: { member_id: memberId, sources: ['github'], profile: { name: PRIVATE } },
          });
          made.push([id, memberId]);
        }
        return made;
      });
      for (const [id, memberId] of added) members.set(id, memberId);
    };
    const unpublished = async () =>
      (
        await t.superuser.query<{ id: string }>(
          `select id from outbound_publications where workspace_id = $1 and published_at is null
           order by created_at, id`,
          [ws],
        )
      ).rows.map((row) => row.id);
    const publish = async (ids: string[]) => {
      for (const id of ids) await publishEvent(run, ws, id, client);
    };
    const catchUp = async () => {
      await discoverDestinationHolds(i.db, client);
      const holds = await run((tx) => tx.select().from(schema.destinationHolds));
      for (const hold of holds)
        for (let n = 0; n < 20; n++)
          if (!(await processHeldPage(run, client, ws, hold.id, () => new Date()))) break;
    };
    const toggle = (enabled: boolean, choice?: 'deliver' | 'skip') =>
      setDestinationHeld(run, client, ws, 'one', enabled, actor, choice);
    const erase = async (memberId: string) => {
      await i.db.redactor(ws, (tx) =>
        redactOutboundEvents(tx, wholeScope([memberId]), [], new Date()),
      );
      return memberId;
    };

    const columns: Record<string, string[]> = {
      destination_holds: ['disabled_at', 'since', 'enabled_at', 'decided_at'],
      destination_held_deliveries: ['created_at', 'first_sent_at'],
      outbound_events: ['created_at'],
      outbound_publications: ['created_at', 'published_at'],
      event_commits: ['created_at'],
    };
    const shift = async (ms: number) => {
      remote.pass(ms);
      for (const [table, names] of Object.entries(columns))
        await t.superuser.query(
          `update ${table} set ${names.map((name) => `${name} = ${name} - $2::interval`)}
           where workspace_id = $1`,
          [ws, `${ms} milliseconds`],
        );
    };
    /** The minutely job, which may find the destination off again. */
    const work = async () => {
      for (let tries = 0; ; tries++)
        try {
          return await catchUp();
        } catch (error) {
          if (error instanceof DestinationConfigError) return;
          if (tries < 20) continue;
          problems.push({ rule: 'the catch-up keeps failing', detail: String(error) });
          return;
        }
    };
    /** Time goes on, with the workers alive. */
    const pass = async (ms: number) => {
      const first = Math.min(ms, 30 * SECOND);
      await shift(first);
      await work();
      if (ms > first) {
        await shift(ms - first);
        await work();
      }
    };

    const rounds = 2 + below(3);
    for (let round = 0; round < rounds; round++) {
      remote.broken = random() < 0.35;
      remote.trouble = random() < 0.3 ? 0.15 : 0;
      const waiting = await unpublished();
      const known = [...members.values()].filter((id) => !remote.erased.has(id));
      const ops: { name: string; run: () => Promise<unknown> }[] = [];
      const add = (name: string, work: () => Promise<unknown>) => ops.push({ name, run: work });
      const first = remote.off ? 'on' : 'off';
      const count = 3 + below(3);
      for (let n = 0; n < count; n++) {
        const kind = n === 0 && random() < 0.8 ? first : undefined;
        const pick = below(16);
        if (kind === 'off' || (!kind && pick < 2)) add('off', () => toggle(false));
        else if (kind === 'on' || pick < 5) {
          const choice = ([undefined, 'deliver', 'deliver', 'skip'] as const)[below(4)];
          add(`on ${choice ?? '(not asked)'}`, () => toggle(true, choice));
        } else if (pick < 8) {
          const events = 1 + below(3);
          add(`record ${events}`, () => record(events));
        } else if (pick < 11) {
          const some = waiting.filter(() => random() < 0.8);
          add(`publish ${some.length}`, () => publish(some));
        } else if (pick < 14) add('catch up', catchUp);
        else if (pick < 15 && known.length) {
          const memberId = known[below(known.length)] as string;
          add('erase', () => erase(memberId));
        } else {
          const steps = 1 + below(6);
          add(`deliver ${steps}`, async () => {
            for (let k = 0; k < steps; k++) {
              // A statement, so that the seed also decides when Outpost works.
              await run((tx) =>
                tx.select({ id: schema.destinationHolds.id }).from(schema.destinationHolds),
              );
              remote.step();
            }
          });
        }
      }
      log.push(
        `-- ${ops.map((op) => op.name).join(' | ')}${remote.broken ? ', endpoint broken' : ''}`,
      );
      const crash =
        random() < 0.3
          ? {
              crash: {
                op: below(ops.length),
                statement: below(40),
                when: random() < 0.5 ? ('before' as const) : ('after' as const),
              },
            }
          : {};
      const { results } = await i.run(
        ops.map((op) => op.run),
        { ...crash, seed: seed * 100 + round },
      );
      for (const [n, result] of results.entries()) {
        if (result.status === 'fulfilled') {
          if (ops[n]?.name === 'erase') remote.erased.add(result.value as string);
          continue;
        }
        const { reason } = result;
        log.push(`  ${ops[n]?.name}: ${String(reason).slice(0, 160)}`);
        const expected =
          reason instanceof DestinationConfigError ||
          crash.crash?.op === n ||
          /not answering|answer was lost/.test(String(reason));
        if (!expected) problems.push({ rule: 'an operation failed', detail: String(reason) });
      }
      // What a stopped operation saved before it was stopped.
      const { rows } = await t.superuser.query<{ id: string; member_id: string; gone: boolean }>(
        `select id, payload->>'member_id' as member_id, redacted_at is not null as gone
         from outbound_events where workspace_id = $1 and topic = $2`,
        [ws, TOPIC],
      );
      for (const row of rows) {
        members.set(row.id, row.member_id);
        if (row.gone) remote.erased.add(row.member_id);
      }
      const time = [0, 5 * SECOND, 40 * SECOND, 3 * MINUTE, 20 * MINUTE, 2 * HOUR][below(6)] ?? 0;
      log.push(`  ${time / SECOND} seconds pass`);
      if (time) await pass(time);
    }

    // The endpoint works, somebody switches the destination on, and all work ends.
    remote.broken = false;
    remote.trouble = 0;
    for (let tries = 0; remote.off; tries++) {
      const [last] = await run((tx) =>
        tx
          .select()
          .from(schema.destinationHolds)
          .where(eq(schema.destinationHolds.destinationId, 'one')),
      ).then((rows) => rows.sort((a, b) => b.disabledAt.getTime() - a.disabledAt.getTime()));
      const choice = last && !last.enabledAt ? last.choice : null;
      await toggle(true, choice ?? 'deliver');
      if (tries > 3) throw new Error('The destination stays off');
    }
    for (const id of await unpublished()) {
      const { status } = await publishEvent(run, ws, id, client);
      if (status !== 'published') problems.push({ rule: 'not published at the end', id, status });
    }
    for (const minutes of [1, 5, 15, 60, 300, 600]) await pass(minutes * MINUTE);

    const { rows: events } = await t.superuser.query<{ id: string; at: Date }>(
      'select id, created_at as at from outbound_events where workspace_id = $1 and topic = $2 order by created_at',
      [ws, TOPIC],
    );
    const holds = await run((tx) => tx.select().from(schema.destinationHolds));
    const receipts = await run((tx) => tx.select().from(schema.destinationHeldDeliveries));
    const skipped = holds.filter((h) => h.choice === 'skip' && h.decidedAt);
    for (const row of receipts)
      if (['held', 'cancelled', 'sending'].includes(row.state))
        problems.push({ rule: 'still waiting', event: row.eventId, state: row.state });
    for (const { id, at } of events) {
      const count = remote.arrivals(id).length;
      const mine = receipts.filter((r) => r.eventId === id);
      const report = (rule: string) =>
        problems.push({
          rule,
          event: id,
          at,
          history: remote.history(id),
          receipts: mine.map((r) => `${r.state} ${r.holdId}`),
        });
      const wanted = !skipped.some((h) => at < (h.decidedAt as Date));
      // Sent once, and never known: the code says so instead of guessing.
      const uncertain = mine.some((r) => r.state === 'uncertain');
      if (count === 0 && wanted && !uncertain) report('lost');
      if (count > 0 && skipped.some((h) => at > h.disabledAt && at < (h.decidedAt as Date)))
        report('arrived after a skip');
      const published = remote.accepted.get(id) ?? 0;
      const during = holds.some(
        (h) => h.enabledAt && at < h.enabledAt && published >= h.disabledAt.getTime(),
      );
      if (count > 1 && !during) report('arrived twice');
    }
    if (remote.leaks.length) problems.push({ rule: 'sent after an erasure', ids: remote.leaks });
    if (problems.length)
      log.push(
        ...holds.map(
          (h) =>
            `hold ${h.id} since ${h.since.toISOString()} off ${h.disabledAt.toISOString()} decided ${h.decidedAt?.toISOString()} on ${h.enabledAt?.toISOString()} ${h.choice}`,
        ),
      );
    return {
      seed,
      events: events.length,
      holds: holds.length,
      ...remote.reached,
      problems,
      log,
    };
  }

  it('loses nothing, repeats nothing and sends nothing that was skipped', async () => {
    const started = Date.now();
    const failures: unknown[] = [];
    let [ran, events, holds, directly, caughtUp] = [0, 0, 0, 0, 0];
    for (let seed = FIRST; seed <= LAST && Date.now() - started < LIMIT_MS; seed++) {
      const result = await scenario(seed);
      ran += 1;
      events += result.events;
      holds += result.holds;
      directly += result.directly;
      caughtUp += result.caughtUp;
      if (result.problems.length) failures.push(result);
    }
    if (range)
      process.stderr.write(
        `${ran} seeds, ${events} events, ${holds} outages, ${directly} arrived directly, ${caughtUp} in a catch-up, ${failures.length} with problems\n${JSON.stringify(failures.slice(0, 8), null, 1)}\n`,
      );
    expect(failures).toEqual([]);
    // The orders are worth something only if outages and events meet, and if
    // events arrive in both ways.
    expect(events).toBeGreaterThan(ran);
    expect(holds).toBeGreaterThan(ran / 2);
    expect(directly).toBeGreaterThan(ran / 2);
    expect(caughtUp).toBeGreaterThan(ran / 4);
  }, 900_000);
});
