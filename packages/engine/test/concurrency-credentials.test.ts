/**
 * One connection's sign-in under pressure: several workers that need a fresh
 * token at once, somebody signing in again, somebody editing another secret and
 * a rotation of the workspace key, in orders a seed decides
 * (packages/db/test/interleave.ts).
 *
 * The provider here takes each refresh token once, as most now do. A second use
 * is refused, and the source then stops until a person signs in again. So
 * Datum may never spend one twice, and never lose what the provider gave for it
 * (rules CN-1, CN-2 and CN-4).
 *
 * For a longer search: CONCURRENCY_SEEDS=1000-1400, as in
 * concurrency-graph.test.ts.
 */
import { randomBytes } from 'node:crypto';
import type { Connector, OAuth2Auth } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { rotateWorkspace } from '@ocmgr/vault';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { type InterleaveOptions, Interleaver, seededRandom } from '../../db/test/interleave.js';
import { connectionActivated, statusAfterAuthorization } from '../src/connection-activation.js';
import { readCredentials, readCredentialsForUpdate, setCredentials } from '../src/credentials.js';
import { ConnectionConfigChangedError } from '../src/errors.js';
import { resolveConnectionCredentials } from '../src/oauth.js';

const { tokenRequest } = vi.hoisted(() => ({ tokenRequest: vi.fn() }));
vi.mock('@ocmgr/egress', async (original) => ({
  ...(await original<typeof import('@ocmgr/egress')>()),
  policyFetch: tokenRequest,
}));

const range = process.env.CONCURRENCY_SEEDS?.split('-').map(Number);
const FIRST = range?.[0] ?? 1;
const LAST = range?.[1] ?? range?.[0] ?? 40;
const LIMIT_MS = Number(process.env.CONCURRENCY_SECONDS ?? 600) * 1000;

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

/** Gives a pair of tokens for each refresh token, once. */
class Provider {
  private serial = 0;
  /** Refresh tokens that still work, by the sign-in they come from. */
  readonly live = new Map<string, number>();
  readonly issued = new Set<string>();
  readonly spentTwice: string[] = [];
  /** A pair Datum was given in an answer that never arrived. */
  lost = false;
  constructor(readonly lifetime: number) {}

  signIn(family: number, lifetime = this.lifetime) {
    const n = this.serial++;
    const pair = {
      access_token: `access-${n}`,
      refresh_token: `refresh-${n}`,
      expires_at: new Date(Date.now() + lifetime * 1000).toISOString(),
    };
    this.live.set(pair.refresh_token, family);
    this.issued.add(pair.access_token);
    return pair;
  }
  refresh(token: string) {
    const family = this.live.get(token);
    if (family === undefined) {
      this.spentTwice.push(token);
      return undefined;
    }
    this.live.delete(token);
    return this.signIn(family);
  }
}

describe.skipIf(databaseUrl() === null)("one connection's sign-in under pressure", () => {
  let t: TestDatabase;
  let i: Interleaver;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${randomBytes(32).toString('base64')}`);
    vi.stubEnv('OCMGR_DB_POOL_SIZE', '24');
    t = await freshDatabase();
    i = new Interleaver(t.url, t.superuser);
  });
  afterAll(async () => {
    await i?.close();
    await t?.close();
    vi.unstubAllEnvs();
  });

  async function scenario(seed: number) {
    const random = seededRandom(seed);
    const below = (n: number) => Math.floor(random() * n);
    const problems: unknown[] = [];
    const log: string[] = [];
    const ws = await seedWorkspace(t.system);
    const tenant = <T>(fn: (tx: TenantTx) => Promise<T>) => i.db.tenant(ws, fn);
    // Half of the providers give tokens so short that everybody needs a new one.
    const provider = new Provider(random() < 0.5 ? 3600 : 20);
    const row = await tenant(async (tx) => {
      const id = await seedConnection(tx);
      await setCredentials(tx, id, {
        clientId: 'client',
        clientSecret: 'secret',
        ...provider.signIn(0, -60),
      });
      const [stored] = await tx
        .select()
        .from(schema.connections)
        .where(eq(schema.connections.id, id));
      return stored as typeof schema.connections.$inferSelect;
    });

    let calm = false;
    const pass = () => (calm ? undefined : tenant((tx) => tx.execute(sql`select 1`)));
    tokenRequest.mockReset();
    tokenRequest.mockImplementation(async (_url: URL, init: RequestInit) => {
      const token = new URLSearchParams(String(init.body)).get('refresh_token') ?? '';
      const trouble = calm ? 1 : random();
      await pass();
      if (trouble < 0.1) return new Response('busy', { status: 503 });
      const pair = provider.refresh(token);
      if (pair && (trouble < 0.15 || i.stopped())) provider.lost = true;
      try {
        await pass();
      } catch (error) {
        provider.lost = true;
        throw error;
      }
      if (trouble < 0.15) throw new Error('socket hang up');
      if (!pair) return Response.json({ error: 'invalid_grant' }, { status: 400 });
      const { expires_at: _at, ...tokens } = pair;
      return Response.json({ ...tokens, expires_in: provider.lifetime });
    });

    const resolve = () =>
      resolveConnectionCredentials(tenant, row, () => connector, { refreshWaitMs: 10_000 });
    const use = async () => {
      const { accessToken } = await resolve();
      if (!provider.issued.has(accessToken as string))
        problems.push({ rule: 'CN-1 a worker was given a token nobody issued', accessToken });
    };
    /** The sign-in that is stored by whoever committed last, once it is known. */
    let family: number | undefined = 0;
    let note: string | undefined;
    const signIn = async () => {
      const mine = 1;
      family = undefined;
      await tenant(async (tx) => {
        const current = await readCredentialsForUpdate(tx, row.id, { graph: true });
        const { access_token: _a, refresh_token: _r, expires_at: _e, ...rest } = current;
        await setCredentials(
          tx,
          row.id,
          { ...rest, ...provider.signIn(mine) },
          { freshConsent: true },
        );
        await tx
          .update(schema.connections)
          .set({ status: statusAfterAuthorization })
          .where(eq(schema.connections.id, row.id));
        await connectionActivated(tx, row.id);
      });
      family = mine;
    };
    const edit = (careful: boolean) => async () => {
      const value = `note-${seed}`;
      await tenant(async (tx) => {
        const current = careful
          ? await readCredentialsForUpdate(tx, row.id)
          : await readCredentials(tx, row.id);
        await setCredentials(tx, row.id, { ...current, note: value });
      });
      note = value;
    };
    const ops: { name: string; run: () => Promise<unknown> }[] = [
      { name: 'worker', run: use },
      { name: 'worker', run: use },
    ];
    if (random() < 0.4) ops.push({ name: 'worker', run: use });
    if (random() < 0.5) ops.push({ name: 'sign in', run: signIn });
    if (random() < 0.4)
      ops.push({ name: 'rotate', run: () => tenant((tx) => rotateWorkspace(tx)) });
    if (random() < 0.5) {
      const careful = random() < 0.5;
      ops.push({ name: careful ? 'edit' : 'edit without a lock', run: edit(careful) });
    }
    log.push(
      `-- tokens of ${provider.lifetime} s; together: ${ops.map((op) => op.name).join(' | ')}`,
    );
    const crash: Partial<InterleaveOptions> =
      random() < 0.25
        ? {
            crash: {
              op: below(ops.length),
              statement: below(25),
              when: random() < 0.5 ? 'before' : 'after',
            },
          }
        : {};
    const { results, trace, crashed } = await i.run(
      ops.map((op) => op.run),
      { ...crash, seed },
    );
    for (const [n, result] of results.entries()) {
      if (result.status === 'fulfilled') continue;
      const error = result.reason as Error & { reason?: string };
      log.push(`${ops[n]?.name}${crashed[n] ? ' (stopped)' : ''}: ${error} ${error.reason ?? ''}`);
      if (crashed[n]) continue;
      // A provider that is down, or a sign-in whose answer was lost.
      if (ops[n]?.name === 'worker' && error.name === 'OAuthClientError') continue;
      // Read without a lock and changed meanwhile: refused, and tried again.
      if (ops[n]?.name === 'edit without a lock' && error instanceof ConnectionConfigChangedError)
        continue;
      problems.push({ rule: 'CN-4 a change failed', op: ops[n]?.name, detail: String(error) });
    }
    // A stopped sign-in or refresh may or may not have been saved.
    const stopped = crashed.some(Boolean);
    calm = true;
    if (provider.spentTwice.length && !provider.lost && !stopped)
      problems.push({ rule: 'CN-1 a refresh token was sent twice', tokens: provider.spentTwice });
    const now = await tenant(async (tx) => {
      const [current] = await tx
        .select({ status: schema.connections.status })
        .from(schema.connections)
        .where(eq(schema.connections.id, row.id));
      return { status: current?.status, record: await readCredentials(tx, row.id) };
    });
    const holds = provider.live.get(now.record.refresh_token as string);
    if (holds === undefined && !provider.lost && !stopped)
      problems.push({ rule: 'CN-1 the stored sign-in no longer works', now });
    if (family !== undefined && holds !== undefined && holds !== family)
      problems.push({ rule: 'CN-1 an old sign-in replaced a new one', now });
    if (holds !== undefined && now.status !== 'active')
      problems.push({ rule: 'CN-1 a working sign-in is marked as refused', now });
    if (note !== undefined && now.record.note !== note)
      problems.push({ rule: 'CN-4 an edit of another secret was lost', now });
    if (now.record.clientSecret !== 'secret')
      problems.push({ rule: 'CN-4 another secret was lost', now });
    // What is stored gives a token, or says that a person has to sign in.
    const again = await resolve().then(
      ({ accessToken }) => provider.issued.has(accessToken as string),
      (error: Error) => error,
    );
    if (holds !== undefined && again !== true)
      problems.push({ rule: 'CN-1 a working sign-in gives no token', detail: String(again) });
    return { seed, problems, log, trace };
  }

  it('spends each refresh token once and keeps the latest sign-in', async () => {
    const started = Date.now();
    const failures: unknown[] = [];
    let ran = 0;
    for (let seed = FIRST; seed <= LAST && Date.now() - started < LIMIT_MS; seed++) {
      const { trace, ...result } = await scenario(seed);
      ran += 1;
      if (result.problems.length) failures.push(range ? { ...result, trace } : result);
    }
    if (range)
      process.stderr.write(
        `${ran} seeds, ${failures.length} with problems\n${JSON.stringify(failures.slice(0, 3), null, 1)}\n`,
      );
    expect(failures).toEqual([]);
  }, 900_000);
});
