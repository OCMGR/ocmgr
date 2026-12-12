/**
 * What an OAuth refresh may hold while it waits for a provider.
 *
 * A refresh holds one per-connection advisory mutex across at most fifteen seconds
 * of HTTP and takes the connection's row only to compare and save. So no work on
 * the connection waits for a provider, one slow provider costs nobody else a wait,
 * and a four-connection pool keeps connections free however many grants expire
 * together. The save may wait for the row, for longer than the statement timeout,
 * because by then the old refresh token is spent.
 *
 * Every case runs real transactions against real Postgres. Only the provider's
 * HTTP is a stub, because the provider's timing is what is being varied.
 */
import { randomBytes } from 'node:crypto';
import type { Connector, OAuth2Auth } from '@ocmgr/core';
import { createDb, lockWorkspace as lockGraph, schema, type TenantDb } from '@ocmgr/db';
import { createPieceConnector, pieceMapping } from '@ocmgr/pieces-host';
import {
  createVault,
  lockWorkspace as lockVault,
  rotateMaster,
  rotateWorkspace,
} from '@ocmgr/vault';
import { eq, sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createConnection } from '../src/connections.js';
import { readCredentials, readCredentialsForUpdate, setCredentials } from '../src/credentials.js';
import { enrichmentMcpToken } from '../src/enrichment-mcp-auth.js';
import { ConnectionConfigChangedError } from '../src/errors.js';
import { resolveConnectionCredentials } from '../src/oauth.js';
import { redactMember } from '../src/redact.js';
import { verifyConnection } from '../src/setup.js';
import { createSink, getSink } from '../src/sinks.js';

const { tokenRequest } = vi.hoisted(() => ({ tokenRequest: vi.fn() }));
vi.mock('@ocmgr/egress', async (original) => ({
  ...(await original<typeof import('@ocmgr/egress')>()),
  policyFetch: tokenRequest,
}));

const auth: OAuth2Auth = {
  kind: 'oauth2',
  authorizeUrl: 'https://provider.example/authorize',
  tokenUrl: 'https://provider.example/token',
  scopes: [],
  refresh: 'standard',
  pkce: 'none',
  tokenAuth: 'body',
};
const connector = { name: 'fixture-oauth', setup: { auth } } as unknown as Connector;
const salesforce = createPieceConnector(pieceMapping('piece:salesforce'), {
  invoke: async () => ({ ok: true, result: {}, store: {} }),
}) as unknown as Connector;

const APP = { clientId: 'client', clientSecret: 'secret' };
const expired = (refresh: string) => ({
  ...APP,
  access_token: `old-${refresh}`,
  refresh_token: refresh,
  expires_at: '2020-01-01T00:00:00Z',
});
const valid = (access: string) => ({
  ...APP,
  access_token: access,
  refresh_token: `refresh-${access}`,
  expires_at: new Date(Date.now() + 3_600_000).toISOString(),
});

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** A wait this suite expects to be free; failing it says the other side blocked. */
function within<T>(promise: Promise<T>, what: string, ms = 2_500): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}: still blocked after ${ms}ms`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}
async function until(check: () => Promise<boolean> | boolean, what: string, ms = 5_000) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

describe.skipIf(databaseUrl() === null)('OAuth refresh locking', () => {
  let t: TestDatabase;
  let pool: pg.Pool;
  let db: TenantDb;
  let ws: string;
  const APPLICATION = 'refresh-under-test';
  /** What the provider stub answers, by the refresh token it was sent. */
  let answer: (refresh: string, init: RequestInit) => Promise<Response>;
  const entered: string[] = [];

  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${randomBytes(32).toString('base64')}`);
    vi.stubEnv('OCMGR_DB_POOL_SIZE', '4');
    t = await freshDatabase();
    pool = new pg.Pool({ connectionString: t.url, max: 4, application_name: APPLICATION });
    // A killed backend reports on an idle client too; it is what these cases do.
    pool.on('error', () => undefined);
    db = createDb(pool);
  });
  afterAll(async () => {
    await pool?.end();
    await t?.close();
    vi.unstubAllEnvs();
  });
  beforeEach(async () => {
    ws = await seedWorkspace(t.system);
    entered.length = 0;
    answer = async (refresh) => minted(refresh);
    tokenRequest.mockReset();
    tokenRequest.mockImplementation(async (_url: URL, init: RequestInit) => {
      const refresh = new URLSearchParams(String(init.body)).get('refresh_token') ?? '';
      entered.push(refresh);
      return answer(refresh, init);
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const minted = (refresh: string) =>
    Response.json({
      access_token: `new-${refresh}`,
      refresh_token: `next-${refresh}`,
      expires_in: 3600,
    });
  async function connection(credentials: Record<string, string>) {
    return db.tenant(ws, async (tx) => {
      const id = await seedConnection(tx);
      await setCredentials(tx, id, credentials);
      const [row] = await tx.select().from(schema.connections).where(eq(schema.connections.id, id));
      if (!row) throw new Error('missing connection');
      return row;
    });
  }
  const resolve = (
    row: { id: string; kind: string; config: Record<string, unknown> },
    options: Parameters<typeof resolveConnectionCredentials>[3] = {},
    using: Connector = connector,
  ) =>
    resolveConnectionCredentials(
      (fn) => db.tenant(ws, fn),
      row,
      () => using,
      options,
    );
  const stored = (id: string) => db.tenant(ws, (tx) => readCredentials(tx, id));
  const vaultFree = () =>
    db.tenant(ws, async (tx) => {
      const held = await tx.execute(
        sql`select pg_catalog.pg_try_advisory_xact_lock(20260910, pg_catalog.hashtext((${ws}::uuid)::text)) as free`,
      );
      return (held.rows[0] as { free: boolean }).free;
    });
  /** The provider sits on every call until `open` resolves. */
  function holdProvider() {
    const open = deferred();
    answer = async (refresh) => {
      await open.promise;
      return minted(refresh);
    };
    return open;
  }
  const inProvider = (n = 1) => until(() => entered.length >= n, `${n} provider call(s)`);
  /** The backend pinned in this pool's transaction, idle across the provider's HTTP. */
  async function refreshBackend(): Promise<number> {
    let pid: number | undefined;
    await until(async () => {
      const { rows } = await t.superuser.query<{ pid: number }>(
        `select pid from pg_stat_activity
         where application_name = $1 and state = 'idle in transaction'`,
        [APPLICATION],
      );
      pid = rows[0]?.pid;
      return pid !== undefined;
    }, 'a transaction idle across the provider call');
    return pid as number;
  }

  describe('isolation', () => {
    it('keeps the last checkout available when gateways and tone already hold the provider budget', async () => {
      const a = await connection(expired('mixed'));
      const open = deferred();
      const guardEntered = deferred();
      const toneEntered = deferred();
      const guard = db.gatewayGuard?.(ws, async () => {
        guardEntered.resolve();
        await open.promise;
      });
      const tone = db.toneLease?.(ws, [a.id], async () => {
        toneEntered.resolve();
        await open.promise;
      });
      try {
        await within(
          Promise.all([guardEntered.promise, toneEntered.promise]),
          'gateway and tone admission',
        );
        await expect(resolve(a, { refreshWaitMs: 100 })).rejects.toMatchObject({ reason: 'busy' });
        expect(entered).toEqual([]);
        expect(await stored(a.id)).toMatchObject({ refresh_token: 'mixed' });
      } finally {
        open.resolve();
        await Promise.all([guard, tone]);
      }
      expect((await resolve(a)).accessToken).toBe('new-mixed');
      expect(entered).toEqual(['mixed']);
    });

    it('a refresh waiting on its provider does not block reading another connection', async () => {
      const a = await connection(expired('a'));
      const b = await connection(valid('b'));
      const open = holdProvider();
      const refreshing = resolve(a);
      try {
        await inProvider();
        const read = await within(resolve(b), 'still-valid read of another connection');
        expect(read.accessToken).toBe('b');
      } finally {
        open.resolve();
      }
      expect((await refreshing).accessToken).toBe('new-a');
    });

    it('a refresh waiting on its provider does not block refreshing another connection', async () => {
      const a = await connection(expired('a'));
      const b = await connection(expired('b'));
      const open = holdProvider();
      const first = resolve(a);
      try {
        await inProvider();
        const second = resolve(b);
        await within(inProvider(2), 'a second refresh reaching its provider');
        open.resolve();
        expect((await second).accessToken).toBe('new-b');
      } finally {
        open.resolve();
      }
      expect((await first).accessToken).toBe('new-a');
    });

    it('a plain read of the refreshing connection returns the last committed record at once', async () => {
      const a = await connection(expired('a'));
      const open = holdProvider();
      const refreshing = resolve(a);
      try {
        await inProvider();
        expect((await within(stored(a.id), 'plain credential read')).refresh_token).toBe('a');
      } finally {
        open.resolve();
      }
      await refreshing;
      expect((await stored(a.id)).refresh_token).toBe('next-a');
    });

    it('holds no vault lock across the HTTP, and a holder of it cannot stop the save', async () => {
      const a = await connection(expired('a'));
      const b = await connection(expired('b'));
      const open = holdProvider();
      const refreshing = resolve(a);
      let free: boolean;
      try {
        await inProvider();
        free = await within(vaultFree(), 'vault lock probe');
      } finally {
        open.resolve();
      }
      expect(free).toBe(true);
      await refreshing;
      // The fence and the graph lock, held for the whole of another refresh:
      // the order erasure takes them in.
      entered.length = 0;
      answer = async (refresh) => minted(refresh);
      await db.tenant(ws, async (tx) => {
        await lockVault(tx);
        await lockGraph(tx);
        const refreshed = await within(resolve(b), 'refresh beside a held fence');
        expect(refreshed.accessToken).toBe('new-b');
      });
      expect((await stored(b.id)).refresh_token).toBe('next-b');
    });

    it('lets rows referencing the connection insert during the refresh', async () => {
      const a = await connection(expired('a'));
      const open = holdProvider();
      const refreshing = resolve(a);
      try {
        await inProvider();
        // A foreign-key check takes FOR KEY SHARE, which FOR UPDATE would block.
        await within(
          db.tenant(ws, (tx) =>
            tx.insert(schema.ingestRuns).values({ connectionId: a.id, kind: 'webhook' }),
          ),
          'foreign-key insert',
        );
      } finally {
        open.resolve();
      }
      await refreshing;
    });
  });

  describe('a hung token endpoint', () => {
    /** One webhook job's `prepare`, or a receipt: the row, in a transaction, and out. */
    const prepare = (id: string) =>
      db.tenant(ws, (tx) =>
        tx
          .select({ id: schema.connections.id })
          .from(schema.connections)
          .where(eq(schema.connections.id, id))
          .for('update'),
      );
    it('leaves the pool free: prepares for its connection and unrelated work all proceed', async () => {
      const c = await connection(expired('c'));
      const other = await connection(valid('other'));
      const open = holdProvider();
      const refreshing = resolve(c);
      try {
        await inProvider();
        // One refresh and three of these would be all four connections, and every
        // other job in the worker would then fail at the pool's checkout timeout.
        await within(Promise.all([prepare(c.id), prepare(c.id), prepare(c.id)]), 'prepares');
        expect((await within(resolve(other), 'unrelated read')).accessToken).toBe('other');
      } finally {
        open.resolve();
      }
      await refreshing;
    });

    it('does not hold up a receipt, which waits for the row under the vault lock', async () => {
      const c = await connection(expired('c'));
      const open = holdProvider();
      const refreshing = resolve(c);
      try {
        await inProvider();
        await within(
          db.tenant(ws, async (tx) => {
            await readCredentialsForUpdate(tx, c.id);
          }),
          'receipt under the vault lock',
        );
        expect(await within(vaultFree(), 'vault after a receipt')).toBe(true);
      } finally {
        open.resolve();
      }
      await refreshing;
    });
  });

  describe('double spend', () => {
    it('spends a rotating token once across more callers than the pool has connections', async () => {
      const a = await connection(expired('a'));
      const b = await connection(valid('b'));
      const open = holdProvider();
      const callers = Array.from({ length: 8 }, () => resolve(a));
      try {
        await inProvider();
        // Late enough for every caller to have reached its first lock attempt.
        await sleep(300);
        const { rows } = await t.superuser.query<{ n: number }>(
          `select count(*)::int as n from pg_stat_activity
           where application_name = $1 and wait_event_type = 'Lock'`,
          [APPLICATION],
        );
        expect(rows[0]?.n).toBe(0);
        expect((await within(resolve(b), 'read beside waiters')).accessToken).toBe('b');
      } finally {
        open.resolve();
      }
      const results = await Promise.all(callers);
      expect(results.map((r) => r.accessToken)).toEqual(Array(8).fill('new-a'));
      expect(entered).toEqual(['a']);
    });

    it('a waiter tries for itself when the holder fails, and still spends once', async () => {
      const a = await connection(expired('a'));
      let calls = 0;
      const open = deferred();
      answer = async (refresh) => {
        calls += 1;
        if (calls === 1) {
          await open.promise;
          return Response.json({ error: 'server_error' }, { status: 503 });
        }
        return minted(refresh);
      };
      const first = resolve(a);
      await inProvider();
      const second = resolve(a);
      await sleep(150);
      open.resolve();
      await expect(first).rejects.toMatchObject({ reason: 'provider' });
      expect((await second).accessToken).toBe('new-a');
      expect(entered).toEqual(['a', 'a']);
    });
  });

  describe('after the provider has answered', () => {
    it('keeps the rotated token when the backend is killed during the HTTP', async () => {
      const a = await connection(expired('a'));
      answer = async (refresh) => {
        const pid = await refreshBackend();
        await t.superuser.query('select pg_terminate_backend($1)', [pid]);
        return minted(refresh);
      };
      const refreshed = await within(resolve(a), 'refresh recovering its save', 10_000);
      expect(refreshed.accessToken).toBe('new-a');
      expect(await stored(a.id)).toMatchObject({
        access_token: 'new-a',
        refresh_token: 'next-a',
      });
      expect(entered).toEqual(['a']);
    });

    it('keeps the rotated token when the idle-in-transaction limit fires during the HTTP', async () => {
      const a = await connection(expired('a'));
      const strict = new pg.Pool({
        connectionString: t.url,
        max: 4,
        idle_in_transaction_session_timeout: 100,
      });
      strict.on('error', () => undefined);
      try {
        answer = async (refresh) => {
          await sleep(500);
          return minted(refresh);
        };
        const strictDb = createDb(strict);
        const refreshed = await resolveConnectionCredentials(
          (fn) => strictDb.tenant(ws, fn),
          a,
          () => connector,
        );
        expect(refreshed.accessToken).toBe('new-a');
        expect((await stored(a.id)).refresh_token).toBe('next-a');
        expect(entered).toEqual(['a']);
      } finally {
        await strict.end();
      }
    });

    it('keeps the rotated token when the transaction fails after the save', async () => {
      const a = await connection(expired('a'));
      let failed = false;
      const refreshed = await resolveConnectionCredentials(
        (fn) =>
          db.tenant(ws, async (tx) => {
            const value = await fn(tx);
            if (entered.length > 0 && !failed) {
              failed = true;
              throw new Error('the commit never happened');
            }
            return value;
          }),
        a,
        () => connector,
      );
      expect(refreshed.accessToken).toBe('new-a');
      expect((await stored(a.id)).refresh_token).toBe('next-a');
      expect(entered).toEqual(['a']);
    });

    it('does not overwrite a newer grant when the save has to be retried', async () => {
      const a = await connection(expired('a'));
      answer = async (refresh) => {
        const pid = await refreshBackend();
        await t.superuser.query('select pg_terminate_backend($1)', [pid]);
        await until(async () => {
          const { rows } = await t.superuser.query('select 1 from pg_stat_activity where pid=$1', [
            pid,
          ]);
          return rows.length === 0;
        }, 'the killed backend to exit');
        // A person reconnects in the window the killed transaction left open.
        await t.db.tenant(ws, (tx) => setCredentials(tx, a.id, valid('reconnected')));
        return minted(refresh);
      };
      const result = await resolve(a);
      expect(result.accessToken).toBe('reconnected');
      expect((await stored(a.id)).refresh_token).toBe('refresh-reconnected');
    });

    it('keeps a non-token edit committed in the window a retried save has to cross', async () => {
      const a = await connection(expired('a'));
      answer = async (refresh) => {
        const pid = await refreshBackend();
        await t.superuser.query('select pg_terminate_backend($1)', [pid]);
        await until(async () => {
          const { rows } = await t.superuser.query('select 1 from pg_stat_activity where pid=$1', [
            pid,
          ]);
          return rows.length === 0;
        }, 'the killed backend to exit');
        await t.db.tenant(ws, async (tx) => {
          const current = await readCredentialsForUpdate(tx, a.id);
          await setCredentials(tx, a.id, {
            ...current,
            clientSecret: 'edited',
            hookdeckState: 'bookkeeping',
          });
        });
        return minted(refresh);
      };
      expect((await resolve(a)).accessToken).toBe('new-a');
      expect(await stored(a.id)).toMatchObject({
        clientSecret: 'edited',
        hookdeckState: 'bookkeeping',
        access_token: 'new-a',
        refresh_token: 'next-a',
      });
    });

    it('saves the new expiry when a provider re-issues the same tokens', async () => {
      const a = await connection(expired('a'));
      answer = async () =>
        Response.json({ access_token: 'old-a', refresh_token: 'a', expires_in: 3600 });
      expect((await resolve(a)).accessToken).toBe('old-a');
      const saved = await stored(a.id);
      expect(Date.parse(saved.expires_at ?? '')).toBeGreaterThan(Date.now());
      expect((await resolve(a)).accessToken).toBe('old-a');
      expect(entered).toEqual(['a']);
    });

    it.each(['active', 'paused'] as const)(
      'heals a %s connection a second refresher stopped while the first was saving',
      async (prior) => {
        const a = await connection(expired('a'));
        const presenceFailure = new Date(Date.now() - 3_600_000);
        const presenceDue = new Date(Date.now() + 86_400_000);
        // A synthetic Discourse source exercises the shared activation hook;
        // real Discourse credentials use an API key, not an OAuth grant.
        await db.tenant(ws, (tx) =>
          tx.insert(schema.presenceSources).values({
            connectionId: a.id,
            mode: 'discourse',
            failingSince: presenceFailure,
            nextPollAt: presenceDue,
          }),
        );
        await db.tenant(ws, (tx) =>
          tx
            .update(schema.connections)
            .set({ status: prior })
            .where(eq(schema.connections.id, a.id)),
        );
        const stale = { ...a, status: prior };
        let second: Promise<unknown> | undefined;
        answer = async (refresh) => {
          if (entered.length > 1) return Response.json({ error: 'invalid_grant' }, { status: 400 });
          // The first refresher's backend dies, which frees the mutex. A poller then
          // sends the same refresh token, which a rotating provider has already spent.
          const pid = await refreshBackend();
          await t.superuser.query('select pg_terminate_backend($1)', [pid]);
          await until(async () => {
            const { rows } = await t.superuser.query(
              'select 1 from pg_stat_activity where pid=$1',
              [pid],
            );
            return rows.length === 0;
          }, 'the killed backend to exit');
          second = resolve(stale).catch((error: unknown) => error);
          await second;
          return minted(refresh);
        };
        const first = await resolve(stale).catch((error: unknown) => error);
        expect(await second).toMatchObject({ reason: 'invalid_grant' });
        expect(entered).toEqual(['a', 'a']);
        expect(first).toMatchObject({ accessToken: 'new-a' });
        expect((await stored(a.id)).refresh_token).toBe('next-a');
        const [row] = await db.tenant(ws, (tx) =>
          tx.select().from(schema.connections).where(eq(schema.connections.id, a.id)),
        );
        expect(row?.status).toBe(prior);
        expect(row?.config._reauthPriorStatus).toBeUndefined();
        const [presence] = await db.tenant(ws, (tx) =>
          tx
            .select()
            .from(schema.presenceSources)
            .where(eq(schema.presenceSources.connectionId, a.id)),
        );
        expect(presence?.failingSince).toEqual(presenceFailure);
        expect(presence?.revision).toBe(prior === 'active' ? 1 : 0);
        if (prior === 'active')
          expect(presence?.nextPollAt?.getTime()).toBeLessThan(presenceDue.getTime());
        else expect(presence?.nextPollAt).toEqual(presenceDue);
        const audit = await db.tenant(ws, (tx) =>
          tx
            .select({ action: schema.auditEvents.action })
            .from(schema.auditEvents)
            .where(sql`${schema.auditEvents.subjects}->>'connectionId' = ${a.id}`),
        );
        expect(audit.map((event) => event.action)).toEqual(
          expect.arrayContaining(['connection.reauth_required', 'connection.reauth_resolved']),
        );
      },
    );

    it('a statement timeout shorter than the HTTP does not touch the refresh', async () => {
      const a = await connection(expired('a'));
      answer = async (refresh) => {
        await sleep(400);
        return minted(refresh);
      };
      const refreshed = await resolveConnectionCredentials(
        (fn) =>
          db.tenant(ws, async (tx) => {
            await tx.execute(sql`set local statement_timeout = '100ms'`);
            return fn(tx);
          }),
        a,
        () => connector,
      );
      expect(refreshed.accessToken).toBe('new-a');
      expect((await stored(a.id)).refresh_token).toBe('next-a');
    });

    it('waits past the statement timeout for a row held when the provider answers', async () => {
      const a = await connection(expired('a'));
      const open = holdProvider();
      const refreshing = resolveConnectionCredentials(
        (fn) =>
          db.tenant(ws, async (tx) => {
            await tx.execute(sql`set local statement_timeout = '100ms'`);
            return fn(tx);
          }),
        a,
        () => connector,
      );
      await inProvider();
      const held = deferred();
      const release = deferred();
      const holder = t.db.tenant(ws, async (tx) => {
        await tx
          .select({ id: schema.connections.id })
          .from(schema.connections)
          .where(eq(schema.connections.id, a.id))
          .for('update');
        held.resolve();
        await release.promise;
      });
      await held.promise;
      open.resolve();
      // Longer than the ordinary timeout and every retried save together: a save
      // that kept to it would lose the spent token and fail this.
      await sleep(2_500);
      release.resolve();
      await holder;
      expect((await refreshing).accessToken).toBe('new-a');
      expect((await stored(a.id)).refresh_token).toBe('next-a');
      expect(entered).toEqual(['a']);
    });
  });

  describe('bounds', () => {
    /** Makes the fifteen-second deadline a fraction of a second, and proves its value. */
    function fastDeadline(ms = 250) {
      const real = AbortSignal.timeout.bind(AbortSignal);
      return vi.spyOn(AbortSignal, 'timeout').mockImplementation((value) => {
        expect(value).toBe(15_000);
        return real(ms);
      });
    }
    it('abandons a provider that never answers and releases the row', async () => {
      const a = await connection(expired('a'));
      const deadline = fastDeadline();
      answer = (_refresh, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        });
      await expect(resolve(a)).rejects.toMatchObject({ reason: 'provider' });
      expect(deadline).toHaveBeenCalled();
      expect((await stored(a.id)).refresh_token).toBe('a');
      vi.restoreAllMocks();
      tokenRequest.mockImplementation(async (_url: URL, init: RequestInit) =>
        minted(new URLSearchParams(String(init.body)).get('refresh_token') ?? ''),
      );
      expect((await within(resolve(a), 'refresh after an abandoned one')).accessToken).toBe(
        'new-a',
      );
    });

    it('abandons a provider that sends headers and then never finishes the body', async () => {
      const a = await connection(expired('a'));
      fastDeadline();
      answer = async () =>
        new Response(new ReadableStream({ start() {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      await expect(within(resolve(a), 'a stalled token body')).rejects.toMatchObject({
        reason: 'provider',
      });
      expect((await stored(a.id)).refresh_token).toBe('a');
    });

    it('stops waiting for another refresh at its budget, without spending', async () => {
      const a = await connection(expired('a'));
      const open = holdProvider();
      const holder = resolve(a);
      try {
        await inProvider();
        await expect(
          within(resolve(a, { refreshWaitMs: 200 }), 'a waiter past its budget'),
        ).rejects.toMatchObject({ reason: 'busy' });
        expect(entered).toEqual(['a']);
      } finally {
        open.resolve();
      }
      await holder;
    });

    it('starts no refresh once the job is stopping, and still hands over a good token', async () => {
      const a = await connection(expired('a'));
      const b = await connection(valid('b'));
      const stopping = AbortSignal.abort();
      await expect(
        within(resolve(a, { signal: stopping }), 'a stopped caller'),
      ).rejects.toMatchObject({ reason: 'busy' });
      expect(entered).toEqual([]);
      expect((await stored(a.id)).refresh_token).toBe('a');
      expect((await resolve(b, { signal: stopping })).accessToken).toBe('b');
    });

    it('stops waiting for another refresh when the job stops', async () => {
      const a = await connection(expired('a'));
      const open = holdProvider();
      const holder = resolve(a);
      try {
        await inProvider();
        const stop = new AbortController();
        const waiter = resolve(a, { signal: stop.signal });
        await sleep(150);
        stop.abort();
        await expect(within(waiter, 'a stopped waiter', 1_000)).rejects.toMatchObject({
          reason: 'busy',
        });
        expect(entered).toEqual(['a']);
      } finally {
        open.resolve();
      }
      await holder;
    });

    it('leaves the slot queue when the job stops', async () => {
      const a = await connection(expired('a'));
      const b = await connection(expired('b'));
      const c = await connection(expired('c'));
      const open = holdProvider();
      const holders = [resolve(a), resolve(b)];
      try {
        await inProvider(2);
        const stop = new AbortController();
        const queued = resolve(c, { signal: stop.signal });
        await sleep(150);
        stop.abort();
        await expect(within(queued, 'a stopped caller in the queue', 1_000)).rejects.toMatchObject({
          reason: 'busy',
        });
        expect(entered).not.toContain('c');
      } finally {
        open.resolve();
      }
      await Promise.all(holders);
    });

    it('finishes and saves a refresh already at its provider when the job stops', async () => {
      const a = await connection(expired('a'));
      const open = holdProvider();
      const stop = new AbortController();
      const refreshing = resolve(a, { signal: stop.signal });
      await inProvider();
      stop.abort();
      open.resolve();
      expect((await refreshing).accessToken).toBe('new-a');
      expect((await stored(a.id)).refresh_token).toBe('next-a');
    });

    it('verify says nothing about a source when it could not try, and sends no request', async () => {
      const a = await connection(expired('a'));
      const verifiedAt = new Date(Date.now() - 60_000);
      await db.tenant(ws, (tx) =>
        tx
          .update(schema.connections)
          .set({
            kind: 'slack',
            lastVerifyAt: verifiedAt,
            lastVerifyOk: true,
            lastVerifyDetail: { message: 'the last real answer' },
          })
          .where(eq(schema.connections.id, a.id)),
      );
      const columns = async () => {
        const [row] = await db.tenant(ws, (tx) =>
          tx.select().from(schema.connections).where(eq(schema.connections.id, a.id)),
        );
        return {
          at: row?.lastVerifyAt,
          ok: row?.lastVerifyOk,
          detail: row?.lastVerifyDetail,
          generation: row?.routingScopeGeneration,
        };
      };
      const before = await columns();
      const verify = vi.fn(async () => ({ ok: true, message: 'Sent', details: {} }));
      const probe = {
        ...connector,
        verify,
        configSchema: { parse: (value: unknown) => value },
      } as unknown as Connector;
      const open = holdProvider();
      const holder = resolve({ ...a, kind: 'slack' }, {}, probe);
      try {
        await inProvider();
        const result = await verifyConnection(
          (fn) => db.tenant(ws, fn),
          a.id,
          {
            connectorFor: () => probe,
            credentialsFor: (_connector, value) => value,
            publicUrl: 'https://ocmgr.example',
          },
          { refreshWaitMs: 150 },
        );
        expect(result).toMatchObject({ ok: false, details: { retryable: true } });
        expect(verify).not.toHaveBeenCalled();
        expect(entered).toEqual(['a']);
        expect(await columns()).toEqual(before);
      } finally {
        open.resolve();
      }
      await holder;
    });

    it('keeps connections free on a four-connection pool when grants expire together', async () => {
      const rows = await Promise.all(
        Array.from({ length: 6 }, (_v, i) => connection(expired(`grant${i}`))),
      );
      const fresh = await connection(valid('fresh'));
      const open = holdProvider();
      const refreshes = rows.map((row) => resolve(row));
      try {
        await inProvider(2);
        await sleep(300);
        // Half the pool at most sits on provider HTTP, and the rest answer reads.
        expect(entered).toHaveLength(2);
        const { rows: idle } = await t.superuser.query<{ n: number }>(
          `select count(*)::int as n from pg_stat_activity
           where application_name = $1 and state = 'idle in transaction'`,
          [APPLICATION],
        );
        expect(idle[0]?.n).toBe(2);
        const reads = await within(
          Promise.all(Array.from({ length: 8 }, () => resolve(fresh))),
          'reads beside two refreshes',
        );
        expect(reads.every((read) => read.accessToken === 'fresh')).toBe(true);
      } finally {
        open.resolve();
      }
      const done = await Promise.all(refreshes);
      expect(done.map((r) => r.accessToken)).toEqual(rows.map((_r, i) => `new-grant${i}`));
    });
  });

  describe('key rotation', () => {
    it('does not wait for the HTTP, and the refresh saves under the new key', async () => {
      const a = await connection(expired('a'));
      const open = holdProvider();
      const refreshing = resolve(a);
      try {
        await inProvider();
        const rotation = await within(
          t.db.tenant(ws, (tx) => rotateWorkspace(tx)),
          'workspace rotation',
        );
        expect(rotation.values).toBeGreaterThan(0);
      } finally {
        open.resolve();
      }
      expect((await refreshing).accessToken).toBe('new-a');
      expect(await stored(a.id)).toMatchObject({ access_token: 'new-a', refresh_token: 'next-a' });
    });

    it('cannot write the spent token back over a save that goes first', async () => {
      const a = await connection(expired('a'));
      const open = holdProvider();
      const refreshing = resolve(a);
      await inProvider();
      // Queue the save and then the rotation on one row, in that order.
      const held = deferred();
      const release = deferred();
      const holder = t.db.tenant(ws, async (tx) => {
        await tx
          .select({ id: schema.connections.id })
          .from(schema.connections)
          .where(eq(schema.connections.id, a.id))
          .for('update');
        held.resolve();
        await release.promise;
      });
      await held.promise;
      const blocked = (n: number) =>
        until(async () => {
          const { rows } = await t.superuser.query<{ n: number }>(
            "select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock'",
          );
          return (rows[0]?.n ?? 0) >= n;
        }, `${n} sessions waiting on a lock`);
      open.resolve();
      await blocked(1);
      const rotation = t.db.tenant(ws, (tx) => rotateWorkspace(tx));
      await blocked(2);
      release.resolve();
      await holder;
      await rotation;
      expect((await refreshing).accessToken).toBe('new-a');
      // Lost if the rotation had read its plaintext before the save committed.
      expect(await stored(a.id)).toMatchObject({ access_token: 'new-a', refresh_token: 'next-a' });
    });

    it('a refresh during an uncommitted rotation saves once it commits, under the new key', async () => {
      const a = await connection(expired('a'));
      const b = await connection(valid('b'));
      const rotated = deferred();
      const release = deferred();
      const rotation = t.db.tenant(ws, async (tx) => {
        const result = await rotateWorkspace(tx);
        rotated.resolve();
        await release.promise;
        return result;
      });
      await rotated.promise;
      const refreshing = resolve(a);
      try {
        // Nothing is decrypted against the wrong key: a read sees old with old.
        expect((await within(resolve(b), 'read during a rotation')).accessToken).toBe('b');
        await inProvider();
        await sleep(100);
      } finally {
        release.resolve();
      }
      await rotation;
      expect((await refreshing).accessToken).toBe('new-a');
      expect((await stored(a.id)).refresh_token).toBe('next-a');
    });

    it('a master rotation does not wait for a refresh and leaves its save readable', async () => {
      const a = await connection(expired('a'));
      const open = holdProvider();
      const refreshing = resolve(a);
      try {
        await inProvider();
        await within(rotateMaster(db), 'master rotation');
      } finally {
        open.resolve();
      }
      await refreshing;
      expect((await stored(a.id)).refresh_token).toBe('next-a');
    });
  });

  describe('erasure', () => {
    it('an erasure finishes while a refresh waits on its provider, and the refresh saves', async () => {
      const a = await connection(expired('a'));
      const { memberId } = await db.tenant(ws, async (tx) => seedIdentity(tx, a.id));
      const open = holdProvider();
      const refreshing = resolve(a);
      try {
        await inProvider();
        await within(
          redactMember(db, ws, { memberId, reason: 'erasure request' }),
          'erasure beside a refresh',
          10_000,
        );
      } finally {
        open.resolve();
      }
      expect((await refreshing).accessToken).toBe('new-a');
      expect((await stored(a.id)).refresh_token).toBe('next-a');
    });
  });

  describe('other credential writers', () => {
    it('refuses a read-modify-write whose read predates a refresh, keeping the token', async () => {
      const a = await connection(expired('a'));
      await expect(
        db.tenant(ws, async (tx) => {
          const current = await readCredentials(tx, a.id);
          await t.db.tenant(ws, async (other) => {
            await setCredentials(other, a.id, valid('refreshed-meanwhile'));
          });
          await setCredentials(tx, a.id, { ...current, clientSecret: 'edited' });
        }),
      ).rejects.toBeInstanceOf(ConnectionConfigChangedError);
      expect((await stored(a.id)).access_token).toBe('refreshed-meanwhile');
    });

    it('a writer during the HTTP does not wait, and the save keeps its edit', async () => {
      const a = await connection(expired('a'));
      const open = holdProvider();
      const refreshing = resolve(a);
      try {
        await inProvider();
        await within(
          t.db.tenant(ws, async (tx) => {
            const current = await readCredentialsForUpdate(tx, a.id);
            await setCredentials(tx, a.id, { ...current, clientSecret: 'edited' });
          }),
          'credential edit during a refresh',
        );
      } finally {
        open.resolve();
      }
      await refreshing;
      expect(await stored(a.id)).toMatchObject({
        clientSecret: 'edited',
        access_token: 'new-a',
        refresh_token: 'next-a',
      });
    });

    it('a reconnect during the HTTP stands, whole, and the caller gets its token', async () => {
      const a = await connection(expired('a'));
      const open = holdProvider();
      const refreshing = resolve(a);
      try {
        await inProvider();
        await within(
          t.db.tenant(ws, (tx) => setCredentials(tx, a.id, valid('reconnected'))),
          'reconnect during a refresh',
        );
      } finally {
        open.resolve();
      }
      expect((await refreshing).accessToken).toBe('reconnected');
      expect(await stored(a.id)).toMatchObject({
        access_token: 'reconnected',
        refresh_token: 'refresh-reconnected',
      });
    });

    it('saves a spent token but hands it to nobody when the config moved during the HTTP', async () => {
      const a = await connection(expired('a'));
      const open = holdProvider();
      const refreshing = resolve(a).catch((error: unknown) => error);
      await inProvider();
      await t.db.tenant(ws, (tx) =>
        tx
          .update(schema.connections)
          .set({ config: { ...a.config, moved: true } })
          .where(eq(schema.connections.id, a.id)),
      );
      open.resolve();
      expect(await refreshing).toBeInstanceOf(ConnectionConfigChangedError);
      expect((await stored(a.id)).refresh_token).toBe('next-a');
    });

    it('reads an MCP enrichment credential beside a held fence', async () => {
      const row = await db.tenant(ws, async (tx) => {
        const id = await seedConnection(tx);
        await tx
          .update(schema.connections)
          .set({
            kind: 'enrichment',
            config: {
              connector: 'enrichment',
              provider: 'mcp',
              url: 'https://mcp.example/mcp',
              tool: 'lookup',
              keyKinds: ['email'],
              argument: 'email',
              mapping: 'people-data',
              costRank: 1,
              auth: 'secret',
            },
          })
          .where(eq(schema.connections.id, id));
        await setCredentials(tx, id, { apiKey: 'mcp-key' });
        return id;
      });
      await db.tenant(ws, async (tx) => {
        await lockVault(tx);
        expect(await within(enrichmentMcpToken(db, ws, row), 'MCP read beside a held fence')).toBe(
          'mcp-key',
        );
      });
    });

    it('does not spend when the config changed between its read and the row lock', async () => {
      const a = await connection(expired('a'));
      let first = true;
      await expect(
        resolveConnectionCredentials(
          async (fn) => {
            const value = await db.tenant(ws, fn);
            if (first) {
              first = false;
              await t.db.tenant(ws, (tx) =>
                tx
                  .update(schema.connections)
                  .set({ config: { ...a.config, moved: true } })
                  .where(eq(schema.connections.id, a.id)),
              );
            }
            return value;
          },
          a,
          () => connector,
        ),
      ).rejects.toBeInstanceOf(ConnectionConfigChangedError);
      expect(entered).toEqual([]);
    });
  });

  describe('Salesforce', () => {
    const instance = 'https://tenant.my.salesforce.com';
    async function withSink() {
      const row = await db.tenant(ws, async (tx) => {
        const made = await createConnection(
          tx,
          {
            kind: 'piece:salesforce',
            config: {},
            credentials: { ...expired('sf'), instance_url: instance },
          },
          salesforce,
        );
        const [value] = await tx
          .select()
          .from(schema.connections)
          .where(eq(schema.connections.id, made.id));
        if (!value) throw new Error('missing connection');
        return value;
      });
      const sink = await db.tenant(ws, (tx) =>
        createSink(tx, { name: 'S', mapping: 'salesforce', connectionId: row.id }),
      );
      await db.tenant(ws, async (tx) => {
        await tx
          .update(schema.sinks)
          .set({ verifiedAt: new Date() })
          .where(eq(schema.sinks.id, sink.id));
        await tx
          .update(schema.connections)
          .set({ lastVerifyAt: new Date(), lastVerifyOk: true })
          .where(eq(schema.connections.id, row.id));
      });
      return { row, sink };
    }
    const moved = () =>
      Response.json({
        access_token: 'moved',
        refresh_token: 'next-sf',
        instance_url: 'https://other.my.salesforce.com',
      });

    it('commits a changed instance and the sink invalidation as one, beside a held fence', async () => {
      const { row, sink } = await withSink();
      answer = async () => moved();
      await db.tenant(ws, async (tx) => {
        await lockVault(tx);
        const refreshed = await within(
          resolve(row, {}, salesforce),
          'instance change beside a held fence',
        );
        expect(refreshed.accessToken).toBe('moved');
      });
      expect((await db.tenant(ws, (tx) => getSink(tx, sink.id))).verifiedAt).toBeNull();
      const [after] = await db.tenant(ws, (tx) =>
        tx.select().from(schema.connections).where(eq(schema.connections.id, row.id)),
      );
      expect(after).toMatchObject({ lastVerifyAt: null, lastVerifyOk: null });
      expect((await stored(row.id)).instance_url).toBe('https://other.my.salesforce.com');
    });

    it('a verification save cannot mark a sink verified against the account a refresh left', async () => {
      const { row, sink } = await withSink();
      const before = await stored(row.id);
      const open = deferred();
      answer = async () => {
        await open.promise;
        return moved();
      };
      const refreshing = resolve(row, {}, salesforce);
      await inProvider();
      // The save verifySink makes: compare under vault and row, then mark the sink.
      const save = t.db.tenant(ws, async (tx) => {
        const current = await readCredentialsForUpdate(tx, row.id);
        if (JSON.stringify(current) !== JSON.stringify(before)) return 'refused';
        await tx
          .update(schema.sinks)
          .set({ verifiedAt: new Date() })
          .where(eq(schema.sinks.id, sink.id));
        return 'saved';
      });
      // Against the old record, while the refresh is out: invalidated by its save.
      expect(await within(save, 'verification beside a refresh')).toBe('saved');
      open.resolve();
      await refreshing;
      expect((await db.tenant(ws, (tx) => getSink(tx, sink.id))).verifiedAt).toBeNull();
      // After the save, the same compare refuses.
      const after = await t.db.tenant(ws, async (tx) =>
        JSON.stringify(await readCredentialsForUpdate(tx, row.id)),
      );
      expect(after).not.toBe(JSON.stringify(before));
    });

    it('keeps verification when a refresh stays on the same instance', async () => {
      const { row, sink } = await withSink();
      answer = async () =>
        Response.json({ access_token: 'same', refresh_token: 'next-sf', instance_url: instance });
      await resolve(row, {}, salesforce);
      expect((await db.tenant(ws, (tx) => getSink(tx, sink.id))).verifiedAt).toBeDefined();
    });

    it('neither holds nor needs a sink row across the HTTP, and invalidates it after', async () => {
      const { row, sink } = await withSink();
      const open = deferred();
      answer = async () => {
        await open.promise;
        return moved();
      };
      const refreshing = resolve(row, {}, salesforce);
      try {
        await inProvider();
        await within(
          t.db.tenant(ws, (tx) =>
            tx
              .select({ id: schema.sinks.id })
              .from(schema.sinks)
              .where(eq(schema.sinks.id, sink.id))
              .for('update'),
          ),
          'sink row during a refresh',
        );
      } finally {
        open.resolve();
      }
      expect((await refreshing).accessToken).toBe('moved');
      expect((await db.tenant(ws, (tx) => getSink(tx, sink.id))).verifiedAt).toBeNull();
    });

    it('invalidates sinks through a retried save too', async () => {
      const { row, sink } = await withSink();
      answer = async () => {
        const pid = await refreshBackend();
        await t.superuser.query('select pg_terminate_backend($1)', [pid]);
        return moved();
      };
      expect((await resolve(row, {}, salesforce)).accessToken).toBe('moved');
      expect((await db.tenant(ws, (tx) => getSink(tx, sink.id))).verifiedAt).toBeNull();
    });

    it('a rejected token still refreshes once, and reuses a refresh that already won', async () => {
      const row = await connection({
        ...APP,
        access_token: 'rejected',
        refresh_token: 'sf',
        instance_url: instance,
        scope: 'api',
        token_type: 'Bearer',
      });
      const rejectedCredentials = await stored(row.id);
      answer = async (refresh) =>
        Response.json({
          access_token: 'after-rejection',
          refresh_token: `next-${refresh}`,
          instance_url: instance,
          scope: 'api',
          token_type: 'Bearer',
        });
      const first = await resolve(row, { rejectedCredentials }, salesforce);
      const second = await resolve(row, { rejectedCredentials }, salesforce);
      expect(first.accessToken).toBe('after-rejection');
      expect(second.accessToken).toBe('after-rejection');
      expect(entered).toEqual(['sf']);
    });

    it('never pairs a rejected session with a replacement app under the row lock', async () => {
      const row = await connection({
        ...APP,
        access_token: 'rejected',
        refresh_token: 'sf',
        instance_url: instance,
        scope: 'api',
        token_type: 'Bearer',
      });
      const rejectedCredentials = await stored(row.id);
      let first = true;
      await expect(
        resolveConnectionCredentials(
          async (fn) => {
            const value = await db.tenant(ws, fn);
            if (first) {
              first = false;
              await t.db.tenant(ws, (tx) =>
                setCredentials(tx, row.id, { ...rejectedCredentials, clientId: 'another-app' }),
              );
            }
            return value;
          },
          row,
          () => salesforce,
          { rejectedCredentials },
        ),
      ).rejects.toBeInstanceOf(ConnectionConfigChangedError);
      expect(entered).toEqual([]);
    });
  });

  describe('needs_reauth', () => {
    const status = async (id: string) =>
      (
        await db.tenant(ws, (tx) =>
          tx
            .select({ status: schema.connections.status })
            .from(schema.connections)
            .where(eq(schema.connections.id, id)),
        )
      )[0]?.status;

    it('commits a dead grant beside a held fence, and a waiter sees it without spending', async () => {
      const a = await connection(expired('a'));
      const open = deferred();
      answer = async () => {
        await open.promise;
        return Response.json({ error: 'invalid_grant' }, { status: 400 });
      };
      const results = await db.tenant(ws, async (tx) => {
        await lockVault(tx);
        const first = resolveConnectionCredentials(
          (fn) => t.db.tenant(ws, fn),
          a,
          () => connector,
        ).catch((error: unknown) => error);
        await inProvider();
        const second = resolve(a).catch((error: unknown) => error);
        await sleep(150);
        open.resolve();
        return within(Promise.all([first, second]), 'dead grant beside a held fence');
      });
      for (const result of results) expect(result).toMatchObject({ reason: 'invalid_grant' });
      expect(entered).toEqual(['a']);
      expect(await status(a.id)).toBe('needs_reauth');
    });

    it('marks a grant with no refresh token without calling the provider', async () => {
      const a = await connection({
        ...APP,
        access_token: 'old',
        expires_at: '2020-01-01T00:00:00Z',
      });
      await expect(resolve(a)).rejects.toMatchObject({ reason: 'invalid_grant' });
      expect(entered).toEqual([]);
      expect(await status(a.id)).toBe('needs_reauth');
    });

    it('does not flag a grant reconnected while its old token was being refused', async () => {
      const a = await connection(expired('a'));
      const open = deferred();
      answer = async () => {
        await open.promise;
        return Response.json({ error: 'invalid_grant' }, { status: 400 });
      };
      const refreshing = resolve(a);
      await inProvider();
      await t.db.tenant(ws, (tx) => setCredentials(tx, a.id, valid('reconnected')));
      open.resolve();
      expect((await refreshing).accessToken).toBe('reconnected');
      expect(await status(a.id)).toBe('active');
    });

    it('does not flag a grant replaced between its read and the row lock', async () => {
      const a = await connection(expired('a'));
      let first = true;
      answer = async () => Response.json({ error: 'invalid_grant' }, { status: 400 });
      const result = await resolveConnectionCredentials(
        async (fn) => {
          const value = await db.tenant(ws, fn);
          if (first) {
            first = false;
            await t.db.tenant(ws, (tx) => setCredentials(tx, a.id, valid('reconnected')));
          }
          return value;
        },
        a,
        () => connector,
      );
      expect(result.accessToken).toBe('reconnected');
      expect(entered).toEqual([]);
      expect(await status(a.id)).toBe('active');
    });
  });

  it('a read creates no key: the vault still does that, under its lock', async () => {
    // A connection with no credentials has no key to find; the read makes none.
    const row = await db.tenant(ws, async (tx) => seedConnection(tx));
    expect(await stored(row)).toEqual({});
    const { rows } = await t.superuser.query(
      'select 1 from workspace_keys where workspace_id = $1',
      [ws],
    );
    expect(rows).toHaveLength(0);
    // And encrypting still works from the same state, through the locked path.
    await db.tenant(ws, async (tx) => {
      const vault = await createVault().forWorkspace(tx);
      expect(vault.digest('test', 'value')).toBeTypeOf('string');
    });
  });
});
