/**
 * The process itself: health, the document, the principal resolver, the rate
 * limiter, the error envelope, and the `/v1` routes end to end.
 *
 * The auth tests are the ones that matter. A key resolves to exactly one
 * workspace and every handler runs inside it, so the test that would catch the
 * worst possible bug is "a key from workspace A cannot see workspace B" — and
 * it is here, run against two real workspaces in one database with RLS on.
 */
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApiKey, schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { seedConnection, seedWorkspace } from '../../../packages/db/test/harness.js';
import { queueSnapshot } from '../../../packages/jobs/src/ops.js';
import { createApp, DEEP_HEALTH_CACHE_MS } from '../src/app.js';
import { bearerToken } from '../src/principal.js';
import { RateLimiter } from '../src/rate-limit.js';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe('the token bucket', () => {
  it('allows a burst, refuses the next, and refills over time', () => {
    let now = 1_000_000;
    const limiter = new RateLimiter({ limit: 3, intervalSeconds: 60 }, () => now);
    expect([1, 2, 3].map(() => limiter.take('k').allowed)).toEqual([true, true, true]);
    const refused = limiter.take('k');
    expect(refused.allowed).toBe(false);
    expect(refused.remaining).toBe(0);
    expect(refused.intervalResetSeconds).toBe(60);
    // 3 per minute is one every 20s.
    expect(refused.waitMs).toBe(20_000);
    now += 20_000;
    expect(limiter.take('k').allowed).toBe(true);
  });

  it('is per key: one runaway script does not lock out the others', () => {
    const limiter = new RateLimiter({ limit: 1, intervalSeconds: 60 }, () => 0);
    expect(limiter.take('a').allowed).toBe(true);
    expect(limiter.take('a').allowed).toBe(false);
    expect(limiter.take('b').allowed).toBe(true);
  });

  it('refills only for elapsed time across a wall-clock correction', ({ onTestFinished }) => {
    const wall = vi.spyOn(Date, 'now').mockReturnValue(100_000);
    const elapsed = vi.spyOn(performance, 'now').mockReturnValue(0);
    onTestFinished(() => {
      wall.mockRestore();
      elapsed.mockRestore();
    });
    const limiter = new RateLimiter({ limit: 2, intervalSeconds: 2 });
    expect(limiter.take('k').remaining).toBe(1);
    wall.mockReturnValue(10_000);
    expect(limiter.peek('k')).toMatchObject({ remaining: 1, resetAt: 11 });
    expect(limiter.take('k')).toMatchObject({ allowed: true, remaining: 0, resetAt: 12 });
    elapsed.mockReturnValue(1000);
    wall.mockReturnValue(11_000);
    expect(limiter.take('k')).toMatchObject({ allowed: true, remaining: 0, resetAt: 13 });
    wall.mockReturnValue(100_000);
    expect(limiter.sweep()).toBe(0);
    expect(limiter.take('k')).toMatchObject({ allowed: false, waitMs: 1000, resetAt: 102 });
    elapsed.mockReturnValue(3000);
    expect(limiter.sweep()).toBe(1);
  });

  it('sweeps only buckets that have fully refilled', () => {
    let now = 0;
    const limiter = new RateLimiter({ limit: 10, intervalSeconds: 60 }, () => now);
    limiter.take('a');
    expect(limiter.sweep()).toBe(0);
    expect(limiter.size).toBe(1);
    now += 60_000;
    expect(limiter.sweep()).toBe(1);
    expect(limiter.size).toBe(0);
  });

  /**
   * The map's size is something a stranger chooses once the buckets are per
   * client address (ADR 0024), and the sweep alone does not bound it: a bucket
   * is only dropped after it has refilled, and a flood from fresh addresses
   * adds one entry each in between. So there is a ceiling, and the process
   * holding a limiter is better than the process holding a heap.
   */
  it('will not grow without a bound when every request is a new client', () => {
    const limiter = new RateLimiter({ limit: 10, intervalSeconds: 60 }, () => 0, 8);
    for (let i = 0; i < 500; i += 1) limiter.take(`anon:203.0.113.${i}`);
    expect(limiter.size).toBeLessThanOrEqual(8);
  });

  /**
   * …and it drops the buckets that carry no information first. A refilled
   * bucket is indistinguishable from a client never seen, so at a clock where
   * everything has refilled the ceiling costs nothing at all.
   */
  it('drops refilled buckets before it evicts anything', () => {
    let now = 0;
    const limiter = new RateLimiter({ limit: 10, intervalSeconds: 60 }, () => now, 4);
    for (let i = 0; i < 4; i += 1) limiter.take(`a${i}`);
    expect(limiter.size).toBe(4);
    // A minute later every one of those has refilled; the next arrival sweeps
    // them rather than evicting a live bucket.
    now += 60_000;
    limiter.take('fresh');
    expect(limiter.size).toBe(1);
  });
});

describe('reading the Authorization header', () => {
  it('takes a bearer token however it is cased or spaced', () => {
    expect(bearerToken('Bearer abc')).toBe('abc');
    expect(bearerToken('bearer  abc ')).toBe('abc');
    expect(bearerToken('BEARER abc')).toBe('abc');
  });

  it('takes nothing else', () => {
    for (const header of [undefined, '', 'abc', 'Basic abc', 'Bearer']) {
      expect(bearerToken(header)).toBeNull();
    }
  });
});

describe.skipIf(databaseUrl() === null)('the process', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
  });

  it('/healthz checks the process and the database, without a credential', async () => {
    const res = await h.request('/healthz', { token: null });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; database: string; latencyMs: number };
    expect(body.status).toBe('ok');
    expect(body.database).toBe('ok');
    expect(body.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('/healthz?deep=1 says the queue is elsewhere rather than failing without one', async () => {
    // The API container of a scaled-out install has no worker in it, and a
    // deep check that failed there would take the instance down for being
    // correctly configured.
    const res = await h.request('/healthz?deep=1', { token: null });
    expect(res.status).toBe(200);
    expect((await res.json()) as { queue: string }).toMatchObject({
      status: 'ok',
      queue: 'not in this process',
    });
  });

  it('/healthz?deep=1 is 503 when the queue is stuck, and 200 when it is not', async ({
    onTestFinished,
  }) => {
    let elapsed = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
    onTestFinished(() => clock.mockRestore());
    let report = { status: 'ok', reasons: [] as string[] };
    const app = createApp({
      db: h.t.db,
      rateLimit: { limit: 100, intervalSeconds: 60 },
      queueHealth: async () => report,
    });
    const ok = await app.request('http://api.test/healthz?deep=1');
    expect(ok.status).toBe(200);

    report = { status: 'queue_stuck', reasons: ['oldest runnable job is 2400s old'] };
    elapsed += DEEP_HEALTH_CACHE_MS;
    const stuck = await app.request('http://api.test/healthz?deep=1');
    // The one alert condition besides "down". The reason is in the body so
    // whoever is woken knows which of the three tripped.
    expect(stuck.status).toBe(503);
    expect((await stuck.json()) as { queue: { reasons: string[] } }).toMatchObject({
      queue: { status: 'queue_stuck', reasons: ['oldest runnable job is 2400s old'] },
    });

    // Failing work is for whoever reads the body and `/v1/ops`. The monitor pages
    // on two conditions, down and stuck.
    report = { status: 'queue_failing', reasons: ['piece.poll: 61 dead letters'] };
    elapsed += DEEP_HEALTH_CACHE_MS;
    const failing = await app.request('http://api.test/healthz?deep=1');
    expect(failing.status).toBe(200);
    expect((await failing.json()) as { queue: { status: string } }).toMatchObject({
      queue: { status: 'queue_failing', reasons: ['piece.poll: 61 dead letters'] },
    });
    report = { status: 'queue_stuck', reasons: ['oldest runnable job is 2400s old'] };

    // The bare endpoint is the container healthcheck and must not follow it
    // down: a busy queue is not a process that should be restarted.
    expect((await app.request('http://api.test/healthz')).status).toBe(200);
  });

  it('/openapi.json is served unauthenticated and describes the surface', async () => {
    const res = await h.request('/openapi.json', { token: null });
    expect(res.status).toBe(200);
    const doc = (await res.json()) as { openapi: string; paths: Record<string, unknown> };
    expect(doc.openapi).toBe('3.1.0');
    expect(Object.keys(doc.paths)).toContain('/v1/members');
  });

  it('an unknown route is a NOT_FOUND envelope, not a bare 404', async () => {
    const res = await h.request('/v1/nope');
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({
      error: { code: 'NOT_FOUND', message: 'no route GET /v1/nope' },
    });
  });

  it('refuses a request with no key, a malformed key and a revoked key alike', async () => {
    for (const token of [null, 'nonsense', `ocmgr_live_${'0'.repeat(32)}_${'z'.repeat(43)}`]) {
      const res = await h.request('/v1/members', { token });
      expect(res.status).toBe(401);
      const body = (await res.json()) as { error: { code: string; message: string } };
      expect(body.error.code).toBe('UNAUTHENTICATED');
      // The three failures say the same thing on purpose: which one a caller
      // hit is information about somebody else's keys.
      expect(body.error.message).not.toMatch(/revoked|malformed|unknown/);
    }
  });

  it('names the scope a key is missing, so the fix is obvious', async () => {
    const res = await h.request('/v1/members/00000000-0000-4000-8000-000000000000/fragments', {
      method: 'POST',
      token: h.readToken,
      body: JSON.stringify({ source: 'manual', field: 'title', value: 'x' }),
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string; message: string; hint: string } };
    expect(body.error.code).toBe('FORBIDDEN');
    expect(body.error.message).toContain('"write"');
    expect(body.error.hint).toContain('POST /v1/api-keys');
    expect(body.error.hint).toContain('scopes');
  });

  it('a key sees its own workspace and no other', async () => {
    const other = await seedWorkspace(h.t.system, `other-${Date.now()}`);
    const otherKey = await h.t.db.tenant(other, (tx) =>
      createApiKey(tx, { name: 'other', scopes: ['read', 'write'], createdBy: { type: 'user' } }),
    );
    await h.request('/community/v1/source/1/user', post({ id: 'mine', fullName: 'Mine' }));
    const mine = (await h.json('/v1/members')) as { members: { name?: string }[]; total: number };
    expect(mine.members.map((m) => m.name)).toEqual(['Mine']);

    const theirs = (await h.json('/v1/members', { token: otherKey.token })) as {
      members: unknown[];
      total: number;
    };
    expect(theirs.total).toBe(0);
    expect(theirs.members).toEqual([]);
  });

  it('carries the rate-limit headers, and 429s in our shape on /v1', async () => {
    const tight = await apiHarness({ rateLimit: { limit: 2, intervalSeconds: 60 } });
    try {
      const first = await tight.request('/v1/members');
      expect(first.headers.get('X-RateLimit-Limit')).toBe('2');
      expect(first.headers.get('X-RateLimit-Remaining')).toBe('1');
      await tight.request('/v1/members');
      const limited = await tight.request('/v1/members');
      expect(limited.status).toBe(429);
      expect(limited.headers.get('Retry-After')).toBeTruthy();
      expect(await limited.json()).toMatchObject({
        error: {
          code: 'RATE_LIMITED',
          details: { intervalLimit: 2, intervalResetSeconds: 60 },
        },
      });
    } finally {
      await tight.close();
    }
  });

  it('429s in Common Room’s shape on the compat routes', async () => {
    const tight = await apiHarness({ rateLimit: { limit: 1, intervalSeconds: 60 } });
    try {
      await tight.request('/community/v1/api-token-status');
      const limited = await tight.request('/community/v1/api-token-status');
      expect(limited.status).toBe(429);
      const body = (await limited.json()) as {
        reason: string;
        rateLimit: Record<string, number>;
      };
      expect(body.reason).toBe('rate-limited');
      expect(body.rateLimit).toEqual({
        intervalLimit: 1,
        intervalRemaining: 0,
        intervalResetSeconds: 60,
        waitMs: expect.any(Number),
      });
    } finally {
      await tight.close();
    }
  });

  it('records last_used_at on the key that made the request', async () => {
    await h.request('/v1/members');
    const keys = await h.t.db.tenant(h.workspaceId, async (tx) =>
      tx.select().from((await import('@ocmgr/db')).schema.apiKeys),
    );
    const used = keys.filter((k) => k.lastUsedAt !== null);
    expect(used.length).toBeGreaterThan(0);
  });

  it('a database that is down is a 503, and says so as a health check', async () => {
    const app = createApp({
      db: {
        analyst: () => Promise.reject(new Error('database unavailable')),
        tenant: () => Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:5432')),
        redactor: () => Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:5432')),
        erasure: () => Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:5432')),
        keyResolution: () => Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:5432')),
        eventSweep: () => Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:5432')),
        // `sweeper` is `eventSweep` under the name every caller but
        // `events.sweep` uses; a stub owes both.
        sweeper: () => Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:5432')),
      },
      limiter: new RateLimiter(),
    });
    const res = await app.request('http://api.test/healthz');
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ status: 'error', database: 'unreachable' });
  });
});

describe.skipIf(databaseUrl() === null)('/v1, driven from the tool list', () => {
  let h: ApiHarness;
  let memberId: string;
  beforeAll(async () => {
    h = await apiHarness();
    const res = await h.request(
      '/community/v1/source/1/user',
      post({
        id: 'v1-user',
        fullName: 'Grace Hopper',
        username: 'grace',
        email: 'grace@example.com',
        companyName: 'The Navy',
      }),
    );
    memberId = ((await res.json()) as { memberId: string }).memberId;
    await h.request(
      '/community/v1/source/1/activity',
      post({
        id: 'v1-act',
        activityType: 'created_post',
        user: { id: 'v1-user' },
        timestamp: '2026-09-01T00:00:00.000Z',
        url: 'https://example.com/1',
      }),
    );
  });
  afterAll(async () => {
    await h?.close();
  });

  it('GET /v1/members searches, and filters exactly as the tool does', async () => {
    const all = (await h.json('/v1/members')) as { members: { name?: string }[]; total: number };
    expect(all.total).toBe(1);
    expect(all.members[0]?.name).toBe('Grace Hopper');

    const byQuery = (await h.json('/v1/members?query=grace')) as { total: number };
    expect(byQuery.total).toBe(1);
    const byCompany = (await h.json('/v1/members?company=navy')) as { total: number };
    expect(byCompany.total).toBe(1);
    const missing = (await h.json('/v1/members?query=nobody')) as { total: number };
    expect(missing.total).toBe(0);
    // `filters.source` flattened into the query string, as the document says.
    const bySource = (await h.json('/v1/members?source=github')) as { total: number };
    expect(bySource.total).toBe(0);
  });

  it('GET /v1/members/{id} is compact until `fields` asks for more', async () => {
    const compact = (await h.json(`/v1/members/${memberId}`)) as Record<string, unknown>;
    expect(compact.name).toBe('Grace Hopper');
    expect(compact.emails).toBeUndefined();
    const withEmails = (await h.json(`/v1/members/${memberId}?fields=emails,profile`)) as {
      emails: string[];
      profile: Record<string, unknown>;
    };
    expect(withEmails.emails).toEqual(['grace@example.com']);
    expect(withEmails.profile.company).toBe('The Navy');
  });

  it('GET /v1/activity and its per-member alias answer the same events', async () => {
    const workspace = (await h.json('/v1/activity')) as { events: { type: string }[] };
    const member = (await h.json(`/v1/members/${memberId}/activity`)) as {
      events: { type: string }[];
    };
    expect(workspace.events.map((e) => e.type)).toEqual(['created_post']);
    expect(member.events).toEqual(workspace.events);
  });

  it('GET /v1/members/{id}/explain and GET /v1/review answer', async () => {
    const explain = (await h.json(`/v1/members/${memberId}/explain`)) as {
      memberId: string;
      identities: unknown[];
    };
    expect(explain.memberId).toBe(memberId);
    expect(explain.identities).toHaveLength(1);
    const review = (await h.json('/v1/review')) as { items: unknown[]; status: string };
    expect(review.status).toBe('open');
    expect(review.items).toEqual([]);
  });

  it('POST /v1/members/{id}/fragments writes an observation and returns 201', async () => {
    const res = await h.request(`/v1/members/${memberId}/fragments`, {
      method: 'POST',
      body: JSON.stringify({ source: 'manual', field: 'title', value: 'Rear Admiral' }),
    });
    expect(res.status, await res.clone().text()).toBe(201);
    const body = (await res.json()) as { observationsWritten: number; linked: boolean };
    expect(body.observationsWritten).toBe(1);
    // A repeat writes nothing: the same promise the tool makes.
    const again = await h.request(`/v1/members/${memberId}/fragments`, {
      method: 'POST',
      body: JSON.stringify({ source: 'manual', field: 'title', value: 'Rear Admiral' }),
    });
    expect(((await again.json()) as { observationsWritten: number }).observationsWritten).toBe(0);
  });

  it('rejects a bad fragment with the tool’s own message', async () => {
    const res = await h.request(`/v1/members/${memberId}/fragments`, {
      method: 'POST',
      body: JSON.stringify({ source: 'github', field: 'title', value: 'Nope' }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('USAGE');
    expect(body.error.message).toContain('source');
  });

  it('PATCH /v1/connections/{id} merges a config, and needs the admin scope', async () => {
    const connectionId = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const id = await seedConnection(tx, 'github');
      await tx
        .update(schema.connections)
        .set({ config: { org: 'acme', connector: 'github' } })
        .where(eq(schema.connections.id, id));
      return id;
    });

    const readOnly = await h.request(`/v1/connections/${connectionId}`, {
      method: 'PATCH',
      token: h.readToken,
      body: JSON.stringify({ config: { org: 'acme-io' } }),
    });
    expect(readOnly.status).toBe(403);

    const res = await h.request(`/v1/connections/${connectionId}`, {
      token: h.adminToken,
      method: 'PATCH',
      body: JSON.stringify({ config: { repos: ['api'] } }),
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const body = (await res.json()) as {
      config: Record<string, unknown>;
      changed: string[];
    };
    // Merged: the org it was created with survives a call that never mentioned it.
    expect(body.config).toMatchObject({ org: 'acme', repos: ['api'], connector: 'github' });
    // The connector's schema ran, so its defaults are in the stored config too.
    expect(body.config.perPage).toBe(100);
    expect(body.changed).toContain('repos');

    // A credential is refused rather than stripped, over REST as at a terminal.
    const secret = await h.request(`/v1/connections/${connectionId}`, {
      token: h.adminToken,
      method: 'PATCH',
      body: JSON.stringify({ config: { token: 'ghp_nope' } }),
    });
    expect(secret.status).toBe(400);
    expect(await secret.json()).toMatchObject({ error: { code: 'USAGE' } });
  });

  it('GET /v1/ops needs admin, and says so when it cannot see the queue', async () => {
    /*
     * The queue belongs to the *instance*: pg-boss's table has no workspace
     * column, so "how deep is route.deliver" is not a question one community's
     * key gets to ask. The workspace half — connections, routing counts — rides
     * along under the same scope rather than being split into a second call
     * that answers half of what somebody diagnosing a stall needs.
     */
    const refused = await h.request('/v1/ops', { token: h.token });
    expect(refused.status).toBe(403);

    const body = (await h.json('/v1/ops', { token: h.adminToken })) as {
      queue: unknown;
      connections: { id: string; kind: string }[];
      routing: { rules: number; pending: number };
    };
    // This harness gives the app no queue handle, which is a real deployment —
    // and it reports `null` rather than inventing an "ok".
    expect(body.queue).toBeNull();
    expect(Array.isArray(body.connections)).toBe(true);
    expect(body.routing).toMatchObject({ rules: expect.any(Number), pending: 0 });
    // Instance judgment totals are about every tenant, so a workspace admin
    // over REST gets null; only the instance operator reads them.
    expect((body as unknown as { instanceJudgment: unknown }).instanceJudgment).toBeNull();
  });

  it('GET /v1/ops scopes dead-letter connections and deep health exposes only queue totals', async () => {
    const connectionId = '10000000-0000-4000-8000-000000000001';
    const workspaces: (string | undefined)[] = [];
    const queueOps = (workspaceId?: string) => {
      workspaces.push(workspaceId);
      const answers = [
        [{ present: true }],
        [{ name: 'dead', state: 'created', n: 492, oldest: 1_181_390 }],
        [{ oldest: null, long_active: 0, canary_age: 60, pieces_canary_age: 60 }],
        [],
        [
          {
            queue: 'piece.poll',
            connection_id: workspaceId === h.workspaceId ? connectionId : null,
            total: 492,
            last_24_hours: 2,
            oldest: 1_181_390,
          },
        ],
      ];
      return queueSnapshot(
        { query: async <R>() => ({ rows: answers.shift() as R[] }) },
        workspaceId === undefined ? {} : { workspaceId },
      );
    };
    const app = createApp({ db: h.t.db, queueOps, queueHealth: queueOps });
    const response = await app.request('http://api.test/v1/ops', {
      headers: { Authorization: `Bearer ${h.adminToken}` },
    });
    expect(response.status).toBe(200);
    const warning = {
      status: 'queue_failing',
      deadLetters: 492,
      reasons: ['492 unresolved dead letters; oldest is 1181390s old (over 24 hours)'],
    };
    expect(await response.json()).toMatchObject({
      queue: {
        ...warning,
        deadLettersByQueue: [
          {
            queue: 'piece.poll',
            total: 492,
            last24Hours: 2,
            oldestSeconds: 1_181_390,
            connections: [{ connectionId, total: 492, last24Hours: 2, oldestSeconds: 1_181_390 }],
          },
        ],
      },
    });
    expect(workspaces).toEqual([h.workspaceId]);
    const health = await app.request('http://api.test/healthz?deep=1');
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({
      queue: {
        ...warning,
        deadLettersByQueue: [
          {
            queue: 'piece.poll',
            total: 492,
            last24Hours: 2,
            oldestSeconds: 1_181_390,
            connections: [],
          },
        ],
      },
    });
    expect(workspaces).toEqual([h.workspaceId, undefined]);
  });

  it('rate limits a rule’s test message per rule, with a Retry-After', async () => {
    /*
     * The one capability that posts into a customer's channel on demand. The
     * per-key budget is 600 a minute, which is 600 messages in a room, so the
     * limit that matters is this one — and it is per *rule*, because the thing
     * being protected is the channel rather than the caller.
     */
    const connectionId = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const id = await seedConnection(tx, 'slack');
      await tx
        .update(schema.connections)
        .set({ config: { connector: 'slack' } })
        .where(eq(schema.connections.id, id));
      return id;
    });
    const rule = (await h.json('/v1/routing-rules', {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({
        name: 'tests',
        source: 'github',
        destination_connection_id: connectionId,
        destination_channel_id: 'C0SUPPORT',
        enabled: false,
      }),
    })) as { id: string };

    // The first one is allowed through and reports why it could not post: no
    // token in this process. A refusal still spends the minute — the limit is
    // on asking, since the ask is what reaches Slack.
    const first = await h.request(`/v1/routing-rules/${rule.id}/test`, {
      method: 'POST',
      token: h.adminToken,
      body: '{}',
    });
    expect(first.status, await first.clone().text()).toBe(200);
    expect((await first.json()) as { sent: boolean }).toMatchObject({ sent: false });

    const second = await h.request(`/v1/routing-rules/${rule.id}/test`, {
      method: 'POST',
      token: h.adminToken,
      body: '{}',
    });
    expect(second.status).toBe(429);
    expect(Number(second.headers.get('Retry-After'))).toBeGreaterThan(0);
    const body = (await second.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('RATE_LIMITED');
    expect(body.error.message).toContain('just sent');
  });

  it('GET /v1/export returns the CSV inline', async () => {
    const body = (await h.json('/v1/export')) as {
      format: string;
      content: string;
      members: number;
    };
    expect(body.format).toBe('csv');
    expect(body.members).toBe(1);
    expect(body.content).toContain('Grace Hopper');
  });

  /*
   * The envelope suits agents and `--json` at a terminal; a browser link needs
   * the CSV itself. `Accept: text/csv` or `download=1` selects the file.
   * Requests without either option get the envelope, as MCP and CLI callers
   * do through their own surfaces.
   */
  for (const [what, path, init] of [
    ['Accept: text/csv', '/v1/export', { headers: { accept: 'text/csv' } }],
    ['download=1', '/v1/export?download=1', {}],
  ] as const) {
    it(`GET /v1/export with ${what} is a CSV file`, async () => {
      const res = await h.request(path, init);
      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toBe('text/csv; charset=utf-8');
      expect(res.headers.get('Content-Disposition')).toBe('attachment; filename="members.csv"');
      const text = await res.text();
      expect(text).toContain('Grace Hopper');
      expect(text.startsWith('{')).toBe(false);
    });
  }

  it('GET /v1/export/organisations answers the same way, under its own filename', async () => {
    const res = await h.request('/v1/export/organisations', {
      headers: { accept: 'text/csv' },
    });
    expect(res.headers.get('Content-Type')).toBe('text/csv; charset=utf-8');
    expect(res.headers.get('Content-Disposition')).toBe('attachment; filename="organisations.csv"');
    expect((await res.text()).startsWith('{')).toBe(false);
    // And without asking, the envelope.
    const envelope = (await h.json('/v1/export/organisations')) as { format: string };
    expect(envelope.format).toBe('csv');
  });

  it('streams requested exports and refuses remote spill files', async () => {
    const exportDir = mkdtempSync(join(tmpdir(), 'ocmgr-export-'));
    tempDirs.push(exportDir);
    const small = await apiHarness({
      inlineExportBytes: 1,
      exportDir,
    });
    try {
      for (const [path, filename] of [
        ['/v1/export', 'members.csv'],
        ['/v1/export/organisations', 'organisations.csv'],
      ] as const) {
        const res = await small.request(`${path}?download=1`, { token: small.token });
        expect(res.status).toBe(200);
        expect(res.headers.get('Content-Type')).toBe('text/csv; charset=utf-8');
        expect(res.headers.get('Content-Disposition')).toBe(`attachment; filename="${filename}"`);
        expect((await res.text()).split('\n')[0]).toContain('name');
      }
      expect(readdirSync(exportDir)).toEqual([]);
      for (const path of ['/v1/export', '/v1/export/organisations']) {
        const envelope = await small.request(path, { token: small.token });
        expect(envelope.status).toBe(413);
        expect(await envelope.json()).toMatchObject({
          error: { code: 'PAYLOAD_TOO_LARGE' },
        });
        expect(readdirSync(exportDir)).toEqual([]);
      }
      const mcp = await small.request(`/mcp/${small.workspaceId}`, {
        method: 'POST',
        token: small.readToken,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'export_organisations', arguments: {} },
        }),
      });
      expect(mcp.status).toBe(200);
      expect(await mcp.json()).toMatchObject({
        result: {
          isError: true,
          content: [{ text: expect.stringContaining('PAYLOAD_TOO_LARGE') }],
        },
      });
      expect(readdirSync(exportDir)).toEqual([]);
    } finally {
      await small.close();
    }
  });

  it('will not hand a browser a JSON export as text/csv', async () => {
    const res = await h.request('/v1/export?format=json', { headers: { accept: 'text/csv' } });
    expect(res.headers.get('Content-Type')).toContain('application/json');
    expect((await res.json()) as { format: string }).toMatchObject({ format: 'json' });
  });

  it('streams a JSON export asked for as a file, whatever its size', async () => {
    const exportDir = mkdtempSync(join(tmpdir(), 'ocmgr-json-export-'));
    const small = await apiHarness({ inlineExportBytes: 1, exportDir });
    try {
      for (const download of ['1', 'true']) {
        const res = await small.request(`/v1/export?format=json&download=${download}`, {
          token: small.token,
        });
        expect(res.status).toBe(200);
        expect(res.headers.get('Content-Type')).toBe('application/json');
        expect(res.headers.get('Content-Disposition')).toBe('attachment; filename="members.json"');
        // The export itself, not the envelope naming a file on the server.
        expect(await res.text()).not.toContain('truncated');
      }
      expect(readdirSync(exportDir)).toEqual([]);
      const refused = await small.request('/v1/export?download=yes', { token: small.token });
      expect(refused.status).toBe(400);
      expect(readdirSync(exportDir)).toEqual([]);
    } finally {
      await small.close();
      rmSync(exportDir, { recursive: true, force: true });
    }
  });

  it('a member id that is not in this workspace is a NOT_FOUND envelope', async () => {
    const res = await h.request('/v1/members/00000000-0000-4000-8000-000000000000');
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
  });

  it('a NUL character is the caller’s to remove, not an unreachable database', async () => {
    for (const path of ['/v1/members?query=%00', '/v1/segments/%00', '/v1/activity?type=a%00b']) {
      const res = await h.request(path);
      expect(res.status, path).toBe(400);
      const { error } = (await res.json()) as { error: { code: string; message: string } };
      expect(error).toMatchObject({ code: 'USAGE', message: expect.stringContaining('NUL') });
    }
    for (const name of ['a\u0000b', 'a\ud800b']) {
      const write = await h.request('/v1/segments', {
        method: 'POST',
        body: JSON.stringify({ name }),
      });
      expect(write.status).toBe(400);
      expect(await write.json()).toMatchObject({
        error: { code: 'USAGE', message: expect.stringContaining('cannot be stored') },
      });
    }
  });

  it('a limit that is not a number is a USAGE envelope, not a clamp', async () => {
    const res = await h.request('/v1/members?limit=lots');
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: 'USAGE' } });
  });
});
