import { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  installPoolFailoverRecovery,
  isDatabaseFailoverError,
  POOL_FAILOVER_COOLDOWN_MS,
  POOL_FAILOVER_PROBE_TIMEOUT_MS,
} from '../src/pool-failover.js';
import { createDb } from '../src/tenant.js';

// Real pg-pool admission, release, idle lists and eviction; no socket or DB.
class WireClient extends EventEmitter {
  _queryable = true;
  _ending = false;
  readyForQuery = true;
  transactionStatus = 'I';
  defaultReadOnly = 'off';
  localDefaultReadOnly = 'off';
  inRecovery = false;
  queries: string[] = [];
  holdProbe = false;
  probeError: Error | undefined;
  completeProbe: (() => void) | undefined;
  error: Error | undefined;
  getTransactionStatus() {
    return this.transactionStatus;
  }
  connect(callback: () => void) {
    callback();
  }
  end = vi.fn((callback?: () => void) => {
    this._ending = true;
    this.emit('end');
    callback?.();
  });
  query(...args: unknown[]) {
    const text = typeof args[0] === 'string' ? args[0] : (args[0] as pg.QueryConfig).text;
    this.queries.push(text);
    const last = args.at(-1);
    const callback =
      typeof last === 'function' ? last : (args[0] as { callback?: unknown })?.callback;
    if (text.startsWith('select pg_catalog.pg_is_in_recovery()')) {
      if (typeof callback !== 'function') throw Error('expected callback probe');
      this.completeProbe = () =>
        callback(this.probeError, {
          rows: [
            {
              in_recovery: this.inRecovery,
              default_read_only:
                this.transactionStatus === 'I' ? this.defaultReadOnly : this.localDefaultReadOnly,
            },
          ],
        });
      if (!this.holdProbe) this.completeProbe();
      return;
    }
    let error = this.error;
    if (/^(rollback|commit)\b/i.test(text)) {
      this.transactionStatus = 'I';
      this.localDefaultReadOnly = 'off';
      error = undefined;
    } else if (/^begin\b/i.test(text)) this.transactionStatus = 'T';
    if (text.includes('set local default_transaction_read_only = on'))
      this.localDefaultReadOnly = 'on';
    if (error && this.transactionStatus === 'T') this.transactionStatus = 'E';
    if (typeof callback === 'function') {
      callback(error, { rows: [] });
      return;
    }
    return error ? Promise.reject(error) : Promise.resolve({ rows: [] });
  }
}
const pools: pg.Pool[] = [];
const fatal = (code = '57P01') => Object.assign(new Error('database failure'), { code });
function pool() {
  const result = new pg.Pool({
    Client: WireClient,
    max: 4,
    idleTimeoutMillis: 0,
  } as unknown as pg.PoolConfig);
  pools.push(result);
  return result;
}
const wire = (client: pg.PoolClient) => client as unknown as WireClient;
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(pools.splice(0).map((pool) => pool.end()));
});

describe('failover classification', () => {
  it.each([
    '57P01',
    '57P02',
    '57P03',
    '25006',
    '08000',
    '08006',
    '08P01',
    'ECONNRESET',
    'ECONNREFUSED',
    'EPIPE',
    'ETIMEDOUT',
  ])('recognises %s through drizzle and batch wrappers', (code) => {
    expect(
      isDatabaseFailoverError(
        new AggregateError([new Error('query failed', { cause: fatal(code) })]),
      ),
    ).toBe(true);
  });
  it('recognises termination messages and ignores ordinary errors and cycles', () => {
    expect(isDatabaseFailoverError(new Error('Connection terminated unexpectedly'))).toBe(true);
    for (const code of ['23505', '42601', '42501', '57014', '25P02'])
      expect(isDatabaseFailoverError(fatal(code))).toBe(false);
    const cycle = { cause: {} };
    cycle.cause = cycle;
    expect(isDatabaseFailoverError(cycle)).toBe(false);
  });
});

it('drains the real idle set once per cooldown, never checked-out clients or another pool', async () => {
  const p = pool(),
    other = pool();
  const borrowed = await p.connect(),
    idle = await p.connect(),
    peer = await other.connect();
  idle.release();
  peer.release();
  // Covers clients already present when pg-boss exposes its adapter.
  installPoolFailoverRecovery(p);
  installPoolFailoverRecovery(p);
  const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
  p.emit('error', fatal());
  expect(wire(idle).end).toHaveBeenCalledTimes(1);
  expect(wire(borrowed).end).not.toHaveBeenCalled();
  expect(wire(peer).end).not.toHaveBeenCalled();
  expect(p.idleCount).toBe(0);
  expect(p.totalCount).toBe(1);
  const fresh = await p.connect();
  expect(fresh).not.toBe(idle);
  fresh.release();
  p.emit('error', fatal('25006'));
  clock.mockReturnValue(100 + POOL_FAILOVER_COOLDOWN_MS - 1);
  p.emit('error', fatal());
  expect(wire(fresh).end).not.toHaveBeenCalled();
  clock.mockReturnValue(100 + POOL_FAILOVER_COOLDOWN_MS);
  p.emit('error', fatal());
  expect(wire(fresh).end).toHaveBeenCalledTimes(1);
  expect(wire(borrowed).end).not.toHaveBeenCalled();
  borrowed.release();
});

it('drains siblings on an idle socket error without ending the emitting client twice', async () => {
  const p = pool();
  installPoolFailoverRecovery(p);
  const a = await p.connect(),
    b = await p.connect(),
    borrowed = await p.connect();
  a.release();
  b.release();
  a.emit('error', fatal());
  expect(wire(a).end).toHaveBeenCalledTimes(1);
  expect(wire(b).end).toHaveBeenCalledTimes(1);
  expect(wire(borrowed).end).not.toHaveBeenCalled();
  borrowed.release();
});

it.each(['promise', 'callback', 'config callback', 'socket'] as const)(
  'observes a checked-out %s failure, and retires that client only on release',
  async (mode) => {
    const p = pool();
    installPoolFailoverRecovery(p);
    const client = await p.connect(),
      idle = await p.connect();
    idle.release();
    const error = fatal();
    wire(client).error = error;
    if (mode === 'promise') await expect(client.query('update example')).rejects.toBe(error);
    else if (mode === 'callback' || mode === 'config callback') {
      const callback = vi.fn();
      const result =
        mode === 'callback'
          ? client.query('update example', callback)
          : client.query({ text: 'update example', callback } as pg.QueryConfig);
      expect(result).toBeUndefined();
      expect(callback).toHaveBeenCalledExactlyOnceWith(error, { rows: [] });
    } else client.emit('error', error);
    expect(wire(idle).end).toHaveBeenCalledTimes(1);
    expect(wire(client).end).not.toHaveBeenCalled();
    client.release();
    expect(wire(client).end).toHaveBeenCalledTimes(1);
    expect(p.totalCount).toBe(0);
  },
);

it('leaves normal SQL failures alone and preserves pool.query callback behavior', async () => {
  const p = pool();
  installPoolFailoverRecovery(p);
  const client = await p.connect(),
    idle = await p.connect();
  idle.release();
  wire(client).error = fatal('23505');
  await expect(client.query('insert example')).rejects.toMatchObject({ code: '23505' });
  expect(wire(idle).end).not.toHaveBeenCalled();
  client.release();
  expect(wire(client).end).not.toHaveBeenCalled();
  wire(client).error = fatal('25006');
  await expect(p.query('update example')).rejects.toMatchObject({ code: '25006' });
  // pg-pool itself disposes pool.query's erroring client, whatever the SQLSTATE.
  expect(p.totalCount).toBe(1);
  expect(wire(idle).end).not.toHaveBeenCalled();
});

const probes = (client: pg.PoolClient) =>
  wire(client).queries.filter((text) => text.startsWith('select pg_catalog.pg_is_in_recovery()'));
const settleProbe = async () => {
  await Promise.resolve();
};

it.each(['promise', 'callback', 'config callback'] as const)(
  'observes prototype instrumentation installed after connect for %s queries and probes',
  async (mode) => {
    const p = pool();
    installPoolFailoverRecovery(p);
    const client = await p.connect();
    const query = vi.spyOn(WireClient.prototype, 'query');
    const error = fatal('25006');
    wire(client).error = error;
    if (mode === 'promise') await expect(client.query('update example')).rejects.toBe(error);
    else {
      const callback = vi.fn();
      if (mode === 'callback') client.query('update example', callback);
      else client.query({ text: 'update example', callback } as pg.QueryConfig);
      expect(callback).toHaveBeenCalledExactlyOnceWith(error, { rows: [] });
    }
    await client.query('rollback');
    client.release();
    await settleProbe();
    expect(query).toHaveBeenCalledTimes(3);
    expect(
      query.mock.calls.map(([config]) =>
        typeof config === 'string' ? config : (config as pg.QueryConfig).text,
      ),
    ).toEqual(wire(client).queries);
    expect(probes(client)).toHaveLength(1);
    expect(wire(client).end).not.toHaveBeenCalled();
    query.mockRestore();
    wire(client).error = undefined;
    await expect(p.query('select 1')).resolves.toEqual({ rows: [] });
  },
);

it('keeps an own query wrapper installed before recovery', async () => {
  const p = pool();
  const client = await p.connect();
  const inner = client.query.bind(client);
  const own = vi.fn((...args: unknown[]) => (inner as (...a: unknown[]) => unknown)(...args));
  client.query = own as unknown as typeof client.query;
  installPoolFailoverRecovery(p);
  await expect(client.query('select 1')).resolves.toEqual({ rows: [] });
  expect(own).toHaveBeenCalledOnce();
  client.release();
});

it.each(['begin read only', 'begin; set transaction read only'])(
  'keeps an explicitly read-only client and idle siblings after %s rejects a write',
  async (begin) => {
    const p = pool();
    installPoolFailoverRecovery(p);
    const client = await p.connect(),
      idle = await p.connect();
    idle.release();
    await client.query(begin);
    const error = fatal('25006');
    wire(client).error = error;
    await expect(client.query('update example')).rejects.toBe(error);
    expect(probes(client)).toHaveLength(0);
    expect(wire(idle).end).not.toHaveBeenCalled();
    await client.query('rollback');
    client.release();
    await settleProbe();
    expect(probes(client)).toHaveLength(1);
    expect(wire(client).end).not.toHaveBeenCalled();
    expect(wire(idle).end).not.toHaveBeenCalled();
    expect(p.idleCount).toBe(2);
  },
);

it('keeps the analyst client after rollback has cleared its transaction-local read-only default', async () => {
  const p = pool();
  const db = createDb(p);
  const idle = await p.connect(),
    client = await p.connect();
  idle.release();
  client.release();
  const error = fatal('25006');
  await expect(
    db.analyst('00000000-0000-4000-8000-000000000001', async (tx) => {
      expect(wire(client).localDefaultReadOnly).toBe('on');
      wire(client).error = error;
      await tx.execute(sql`update example set n = 1`);
    }),
  ).rejects.toMatchObject({ cause: error });
  await settleProbe();
  expect(wire(client).queries).toContain('rollback');
  expect(probes(client)).toHaveLength(1);
  expect(wire(client).localDefaultReadOnly).toBe('off');
  expect(wire(client).end).not.toHaveBeenCalled();
  expect(wire(idle).end).not.toHaveBeenCalled();
  expect(p.idleCount).toBe(2);
});

it.each(['recovery', 'default'] as const)(
  'drains only after released client confirms server read-only (%s)',
  async (setting) => {
    const p = pool(),
      other = pool();
    installPoolFailoverRecovery(p);
    const client = await p.connect(),
      idle = await p.connect(),
      borrowed = await p.connect(),
      peer = await other.connect();
    idle.release();
    peer.release();
    wire(client).inRecovery = setting === 'recovery';
    wire(client).defaultReadOnly = setting === 'default' ? 'on' : 'off';
    await client.query('begin');
    const error = fatal('25006');
    wire(client).error = error;
    wire(client).holdProbe = true;
    await expect(client.query('update example')).rejects.toBe(error);
    expect(probes(client)).toHaveLength(0);
    await client.query('rollback');
    client.release();
    await settleProbe();
    expect(p.idleCount).toBe(1);
    expect(wire(idle).end).not.toHaveBeenCalled();
    wire(client).completeProbe?.();
    expect(wire(idle).end).toHaveBeenCalledTimes(1);
    expect(wire(client).end).toHaveBeenCalledTimes(1);
    expect(wire(borrowed).end).not.toHaveBeenCalled();
    expect(wire(peer).end).not.toHaveBeenCalled();
    borrowed.release();
  },
);

it.each(['callback', 'config callback'] as const)(
  'preserves the %s error before readiness/probe and never lends the probing client',
  async (mode) => {
    const p = pool();
    p.options.max = 1;
    installPoolFailoverRecovery(p);
    const client = await p.connect();
    const error = fatal('25006');
    wire(client).error = error;
    wire(client).readyForQuery = false;
    wire(client).holdProbe = true;
    const callback = vi.fn((received) => {
      expect(received).toBe(error);
      client.release();
    });
    if (mode === 'callback') client.query('update example', callback);
    else client.query({ text: 'update example', callback } as pg.QueryConfig);
    expect(callback).toHaveBeenCalledExactlyOnceWith(error, { rows: [] });
    expect(() => client.release()).toThrow(/already been released/);
    await settleProbe();
    expect(probes(client)).toHaveLength(0);
    const acquired = vi.fn();
    const next = p.connect().then((c) => {
      acquired();
      return c;
    });
    wire(client).readyForQuery = true;
    client.emit('drain');
    await settleProbe();
    expect(probes(client)).toHaveLength(1);
    expect(acquired).not.toHaveBeenCalled();
    wire(client).completeProbe?.();
    const reused = await next;
    expect(reused).toBe(client);
    reused.release();
    expect(p.idleCount).toBe(1);
  },
);

it.each(['T', 'E', null])(
  'does not probe or end a caller transaction with protocol status %s',
  async (status) => {
    const p = pool();
    installPoolFailoverRecovery(p);
    const client = await p.connect(),
      idle = await p.connect();
    idle.release();
    wire(client).error = fatal('25006');
    await expect(client.query('update example')).rejects.toMatchObject({ code: '25006' });
    vi.spyOn(client, 'getTransactionStatus').mockReturnValue(
      status as ReturnType<pg.PoolClient['getTransactionStatus']>,
    );
    client.release();
    await settleProbe();
    expect(probes(client)).toHaveLength(0);
    expect(wire(client).queries).toEqual(['update example']);
    expect(wire(client).end).not.toHaveBeenCalled();
    expect(wire(idle).end).not.toHaveBeenCalled();
  },
);

it.each(['probe', 'readiness'] as const)(
  'bounds a stalled %s without delaying the original error or draining siblings',
  async (stage) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const p = pool();
    installPoolFailoverRecovery(p);
    const client = await p.connect(),
      idle = await p.connect();
    idle.release();
    wire(client).holdProbe = true;
    wire(client).readyForQuery = stage === 'probe';
    const error = fatal('25006');
    wire(client).error = error;
    await expect(client.query('update example')).rejects.toBe(error);
    client.release();
    await settleProbe();
    expect(probes(client)).toHaveLength(stage === 'probe' ? 1 : 0);
    await vi.advanceTimersByTimeAsync(POOL_FAILOVER_PROBE_TIMEOUT_MS - 1);
    expect(wire(client).end).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(wire(client).end).toHaveBeenCalledTimes(1);
    expect(wire(idle).end).not.toHaveBeenCalled();
    expect(client.listenerCount('drain')).toBe(0);
    // A late positive response must not invalidate healthy peers after timeout.
    wire(client).inRecovery = true;
    wire(client).completeProbe?.();
    expect(wire(client).end).toHaveBeenCalledTimes(1);
    expect(wire(idle).end).not.toHaveBeenCalled();
  },
);

it('does not recursively drain on a failed probe', async () => {
  const p = pool();
  installPoolFailoverRecovery(p);
  const client = await p.connect(),
    idle = await p.connect();
  idle.release();
  wire(client).error = fatal('25006');
  wire(client).probeError = fatal('08006');
  await expect(client.query('update example')).rejects.toMatchObject({ code: '25006' });
  client.release();
  await settleProbe();
  expect(probes(client)).toHaveLength(1);
  expect(wire(client).end).toHaveBeenCalledTimes(1);
  expect(wire(idle).end).not.toHaveBeenCalled();
});

it('keeps the drain cooldown across confirmed read-only failures without negative probes consuming it', async () => {
  const p = pool();
  installPoolFailoverRecovery(p);
  const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
  const check = async (readOnly: boolean) => {
    const client = await p.connect();
    wire(client).error = fatal('25006');
    wire(client).inRecovery = readOnly;
    await expect(client.query('update example')).rejects.toMatchObject({ code: '25006' });
    client.release();
    await settleProbe();
    return client;
  };
  const idle = await p.connect(),
    first = await p.connect();
  idle.release();
  first.release();
  const negative = await check(false);
  expect(negative).toBe(first);
  expect(wire(negative).end).not.toHaveBeenCalled();
  expect(wire(idle).end).not.toHaveBeenCalled();
  const failed = await check(true);
  expect(wire(failed).end).toHaveBeenCalledTimes(1);
  expect(wire(idle).end).toHaveBeenCalledTimes(1);
  const sibling = await p.connect(),
    second = await p.connect();
  sibling.release();
  second.release();
  clock.mockReturnValue(100 + POOL_FAILOVER_COOLDOWN_MS - 1);
  expect(await check(true)).toBe(second);
  expect(wire(second).end).toHaveBeenCalledTimes(1);
  expect(wire(sibling).end).not.toHaveBeenCalled();
  const third = await p.connect(),
    fourth = await p.connect();
  third.release();
  fourth.release();
  clock.mockReturnValue(100 + POOL_FAILOVER_COOLDOWN_MS);
  await check(true);
  expect(wire(third).end).toHaveBeenCalledTimes(1);
});
