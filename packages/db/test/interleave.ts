/**
 * Run several database operations together in an order a seed decides.
 *
 * Ordinary concurrency tests start two operations and hope the timing hits the
 * window. Here every statement an operation sends waits for its turn, one
 * statement runs at a time, and a seeded generator picks whose turn is next.
 * The operations, the engine code and Postgres (locks, snapshots, triggers) are
 * all real; only the order is ours. The same seed gives the same order, so a
 * failure found by a long random run is a one-line regression test.
 *
 * A statement that waits for a lock is left waiting while the others go on, as
 * it would be in production, and rejoins when Postgres lets it through.
 *
 * An operation can also be stopped partway (`crash`): its session is cut before
 * or after one statement and nothing it does afterwards reaches the database,
 * which is what a killed worker looks like from the database's side.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';
import { createDb, type TenantDb } from '../src/tenant.js';

/** Small, seedable and good enough to choose orders (mulberry32). */
export function seededRandom(seed: number): () => number {
  let state = seed | 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let x = Math.imul(state ^ (state >>> 15), 1 | state);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/** What a stopped operation's own code sees. The operation is over either way. */
export class SimulatedCrash extends Error {
  constructor() {
    super('Connection terminated: the test stopped this operation');
    this.name = 'SimulatedCrash';
  }
}

export interface CrashPoint {
  /** Index of the operation to stop. */
  op: number;
  /** Which of its statements, from 0. */
  statement: number;
  /**
   * `before`: the statement never reaches Postgres. `after`: it ran, and the
   * answer was lost, which for a COMMIT means the work is saved.
   */
  when: 'before' | 'after';
}

export interface InterleaveOptions {
  seed: number;
  /**
   * How often the turn passes to another operation, 0 to 1. Most races need a
   * long run of one operation and then one badly placed switch, so low values
   * find different faults from high ones. Taken from the seed when absent.
   */
  switchRate?: number;
  crash?: CrashPoint;
  /** Stop waiting after this long; a run that needs it is a hang. */
  timeoutMs?: number;
}

export interface InterleaveResult<T> {
  results: PromiseSettledResult<T>[];
  /** One line per statement, in the order they were allowed to start. */
  trace: string[];
  /** Statements each operation sent: the range a crash point can use. */
  statements: number[];
  /** Operations that a crash point stopped. */
  crashed: boolean[];
}

interface Turn {
  client: pg.PoolClient;
  text: string;
  go: () => void;
}
interface Operation {
  index: number;
  waiting: Turn[];
  /** Sent and not answered, by session. */
  running: Map<pg.PoolClient, { blocked: boolean }>;
  statements: number;
  dead: boolean;
  done: boolean;
}
interface Run {
  options: InterleaveOptions;
  operations: Operation[];
  trace: string[];
  wake: () => void;
}
interface Slot {
  run: Run;
  operation: Operation;
}

const LOCK_PROBE_MS = 4;
/** How long an operation may do no database work before the others go on without it. */
const QUIET_MS = 40;

const label = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, 140);
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class Interleaver {
  readonly pool: pg.Pool;
  readonly db: TenantDb;
  private readonly slot = new AsyncLocalStorage<Slot>();

  /**
   * `url` is the application's connection string; `admin` a superuser pool on
   * the same database, used only to see which sessions wait for a lock.
   */
  constructor(
    url: string,
    private readonly admin: pg.Pool,
    max = 24,
  ) {
    this.pool = new pg.Pool({ connectionString: url, max });
    this.db = createDb(this.pool);
    // After createDb's own listener, so this wraps the statement naming too.
    this.pool.on('connect', (client) => this.instrument(client));
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  /**
   * Also decide the turns of another pool, one that the code under test was
   * given. Call it before that pool makes its first connection.
   */
  gate(pool: pg.Pool): void {
    pool.on('connect', (client) => this.instrument(client));
    const direct = pool.query.bind(pool) as (...args: unknown[]) => unknown;
    // A pool's own query() uses callbacks, which would pass the gate untouched.
    const gated = async (...args: unknown[]) => {
      const client = await pool.connect();
      try {
        const answer = await (client.query as (...args: unknown[]) => Promise<unknown>)(...args);
        client.release();
        return answer;
      } catch (error) {
        client.release(error instanceof SimulatedCrash);
        throw error;
      }
    };
    Object.defineProperty(pool, 'query', {
      configurable: true,
      writable: true,
      value: (...args: unknown[]) =>
        this.slot.getStore() === undefined || typeof args.at(-1) === 'function'
          ? direct(...args)
          : gated(...args),
    });
  }

  /** True inside an operation that has been stopped: a fake provider asks this. */
  stopped(): boolean {
    return this.slot.getStore()?.operation.dead === true;
  }

  private instrument(client: pg.PoolClient): void {
    const send = client.query.bind(client) as (...args: unknown[]) => unknown;
    const gated = (...args: unknown[]): unknown => {
      const slot = this.slot.getStore();
      const callback = args.at(-1);
      // Outside a run (seeding, checks), or not a promise caller: untouched.
      if (slot === undefined || typeof callback === 'function') return send(...args);
      return this.statement(slot, client, send, args);
    };
    Object.defineProperty(client, 'query', { value: gated, configurable: true, writable: true });
  }

  private async statement(
    { run, operation }: Slot,
    client: pg.PoolClient,
    send: (...args: unknown[]) => unknown,
    args: unknown[],
  ): Promise<unknown> {
    if (operation.dead) throw new SimulatedCrash();
    const first = args[0] as string | { text?: string };
    const text = label(typeof first === 'string' ? first : (first.text ?? ''));
    await new Promise<void>((go) => {
      operation.waiting.push({ client, text, go });
      run.wake();
    });
    if (operation.dead) throw new SimulatedCrash();
    const at = operation.statements++;
    const crash = run.options.crash;
    const crashHere = crash?.op === operation.index && crash.statement === at;
    if (crashHere && crash.when === 'before') await this.stop(run, operation, client);
    operation.running.set(client, { blocked: false });
    try {
      const answer = await (send(...args) as Promise<unknown>);
      if (crashHere) await this.stop(run, operation, client);
      // Stopped while this statement of a second session was in flight.
      if (operation.dead) throw new SimulatedCrash();
      return answer;
    } finally {
      operation.running.delete(client);
      run.wake();
    }
  }

  /** Cut every session the operation holds, and wait until Postgres has noticed. */
  private async stop(run: Run, operation: Operation, client: pg.PoolClient): Promise<never> {
    await this.cut(run, operation, client);
    throw new SimulatedCrash();
  }

  private async cut(run: Run, operation: Operation, client?: pg.PoolClient): Promise<void> {
    operation.dead = true;
    run.trace.push(`${operation.index} ** stopped`);
    const sessions = new Set([
      ...(client ? [client] : []),
      ...operation.running.keys(),
      ...operation.waiting.map((turn) => turn.client),
    ]);
    const pids = [...sessions].map((c) => (c as unknown as { processID: number }).processID);
    for (const session of sessions) session.connection.stream.destroy();
    for (const turn of operation.waiting.splice(0)) turn.go();
    for (;;) {
      const { rowCount } = await this.admin.query(
        'select pg_terminate_backend(pid) from pg_stat_activity where pid = any($1)',
        [pids],
      );
      if (!rowCount) break;
      await sleep(2);
    }
  }

  async run<T>(
    work: readonly (() => Promise<T>)[],
    options: InterleaveOptions,
  ): Promise<InterleaveResult<T>> {
    const random = seededRandom(options.seed);
    const rate = options.switchRate ?? ([0.05, 0.2, 0.5, 0.9][Math.floor(random() * 4)] as number);
    let changed = false;
    let notify = () => {};
    const run: Run = {
      options,
      trace: [],
      operations: work.map((_, index) => ({
        index,
        waiting: [],
        running: new Map(),
        statements: 0,
        dead: false,
        done: false,
      })),
      wake: () => {
        changed = true;
        notify();
      },
    };
    const settled = Promise.allSettled(
      work.map((operationWork, index) => {
        const operation = run.operations[index] as Operation;
        return this.slot.run({ run, operation }, async () => {
          try {
            return await operationWork();
          } finally {
            operation.done = true;
            run.wake();
          }
        });
      }),
    );
    /** Resolves on the next change, or after `ms`. True when something changed. */
    const change = async (ms: number) => {
      if (!changed)
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, ms);
          notify = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      notify = () => {};
      const did = changed;
      changed = false;
      return did;
    };
    const deadline = Date.now() + (options.timeoutMs ?? 60_000);
    let last = -1;
    while (run.operations.some((operation) => !operation.done)) {
      if (Date.now() > deadline) {
        const steps = run.trace.slice(-30).join('\n');
        // Nothing of this run may go on into the next one, or hold its locks.
        for (const operation of run.operations) if (!operation.done) await this.cut(run, operation);
        throw new Error(`The operations did not finish. Last steps:\n${steps}`);
      }
      // Everything the last step allowed has to come to rest first: each
      // operation finished, waiting for its turn, or waiting for a lock.
      const quietSince = Date.now();
      for (;;) {
        const busy = run.operations.filter(
          (o) =>
            !o.done &&
            (o.running.size > 0
              ? [...o.running.values()].some((statement) => !statement.blocked)
              : o.waiting.length === 0),
        );
        if (busy.length === 0) break;
        const sent = busy.some((o) => o.running.size > 0);
        if (await change(sent ? LOCK_PROBE_MS : QUIET_MS)) continue;
        if (sent) await this.findBlocked(run);
        // In a timer or a fake provider call: let the others go on.
        else if (Date.now() - quietSince >= QUIET_MS) break;
      }
      // A step may have released a lock: those statements finish by themselves,
      // before anyone else moves, so the order never depends on how fast they are.
      if (await this.findBlocked(run)) continue;
      const ready = run.operations.filter((o) =>
        o.waiting.some((turn) => !o.running.has(turn.client)),
      );
      if (ready.length === 0) {
        await change(LOCK_PROBE_MS);
        continue;
      }
      const same = ready.find((o) => o.index === last);
      const next =
        same !== undefined && random() >= rate
          ? same
          : (ready[Math.floor(random() * ready.length)] as Operation);
      last = next.index;
      const position = next.waiting.findIndex((turn) => !next.running.has(turn.client));
      const [turn] = next.waiting.splice(position, 1) as [Turn];
      run.trace.push(`${next.index} ${turn.text}`);
      next.running.set(turn.client, { blocked: false });
      changed = false;
      turn.go();
    }
    return {
      results: await settled,
      trace: run.trace,
      statements: run.operations.map((o) => o.statements),
      crashed: run.operations.map((o) => o.dead),
    };
  }

  /** Re-read which sent statements wait for a lock. True when one stopped waiting. */
  private async findBlocked(run: Run): Promise<boolean> {
    const sent = run.operations.flatMap((o) => [...o.running]);
    if (sent.length === 0) return false;
    const pid = (client: pg.PoolClient) => (client as unknown as { processID: number }).processID;
    const { rows } = await this.admin.query<{ pid: number }>(
      `select pid from unnest($1::int[]) as pid where cardinality(pg_blocking_pids(pid)) > 0`,
      [sent.map(([client]) => pid(client))],
    );
    const blocked = new Set(rows.map((row) => row.pid));
    let released = false;
    for (const [client, statement] of sent) {
      const now = blocked.has(pid(client));
      if (statement.blocked && !now) released = true;
      statement.blocked = now;
    }
    return released;
  }
}
