import { generateKeyPairSync, randomUUID } from 'node:crypto';
import type { GitHubHookDelivery } from '@ocmgr/connector-github';
import type { TenantDb } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as recovery from '../src/github-redelivery.js';
import {
  GITHUB_REDELIVERY_CRON,
  GITHUB_REDELIVERY_MAX_CONTINUATIONS,
  githubRedeliveryJobs,
} from '../src/github-redelivery-jobs.js';

const pem = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString();
const now = Date.parse('2026-12-06T12:00:00Z');
const since = new Date(now - 3_600_000).toISOString();
const delivery = (id: number, installation_id: number) => ({
  id,
  installation_id,
  guid: `guid-${id}`,
  delivered_at: new Date(now - 60_000).toISOString(),
  status_code: 503,
});
const target = (installationId: number, appId = '1') => ({
  appId,
  pem,
  installationId,
  claim: vi.fn(
    async (_delivery: GitHubHookDelivery, _dryRun: boolean, _readPayload: () => Promise<unknown>) =>
      true,
  ),
});
afterEach(() => vi.restoreAllMocks());

describe('one App feed dispatched by installation', () => {
  it('scans once across several connections, including two owners of one installation', async () => {
    const targets = [target(10), target(20), target(20), target(30)];
    targets[3]?.claim.mockResolvedValue(false); // Already received/claimed.
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(async (_url, init) =>
        init?.method === 'POST'
          ? new Response(null, { status: 202 })
          : Response.json([delivery(1, 10), delivery(2, 20), delivery(3, 30), delivery(4, 99)]),
      );
    expect(
      await recovery.redeliverGitHubAppFailures(targets, since, { fetch: fetcher, now: () => now }),
    ).toMatchObject({ pages: 1, requested: 2 });
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'GET')).toHaveLength(1);
    expect(targets.map((t) => t.claim.mock.calls.map(([d]) => d.installation_id))).toEqual([
      [10],
      [20],
      [20],
      [30],
    ]);
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(2);
  });
  it('keeps the 25-intent per-connection cap and the 50-request App cap', async () => {
    const targets = [target(10), target(20), target(30)];
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(async (_url, init) =>
        init?.method === 'POST'
          ? new Response(null, { status: 202 })
          : Response.json(
              Array.from({ length: 90 }, (_, i) => delivery(i + 1, i < 30 ? 10 : i < 60 ? 20 : 30)),
            ),
      );
    expect(
      await recovery.redeliverGitHubAppFailures(targets, since, { fetch: fetcher, now: () => now }),
    ).toMatchObject({
      requested: 50,
      truncated: true,
      truncationReasons: ['connection_intents', 'requests'],
    });
    expect(targets.map((t) => t.claim.mock.calls.length)).toEqual([25, 25, 0]);
  });
  it('does not leave capped co-owners to double-request another owner’s delivery', async () => {
    const targets = [target(10), target(10)];
    const claims = [
      new Set(Array.from({ length: 10 }, (_, i) => `guid-${i + 1}`)),
      new Set<string>(),
    ];
    for (const [index, owner] of targets.entries()) {
      owner.claim.mockImplementation(async (d) => {
        const seen = claims[index];
        if (!seen || seen.has(d.guid)) return false;
        seen.add(d.guid);
        return true;
      });
    }
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(async (_url, init) =>
        init?.method === 'POST'
          ? new Response(null, { status: 202 })
          : Response.json(Array.from({ length: 60 }, (_, i) => delivery(i + 1, 10))),
      );
    for (let pass = 0; pass < 3; pass++) {
      expect(
        await recovery.redeliverGitHubAppFailures(targets, since, {
          fetch: fetcher,
          now: () => now + pass * 60_000,
        }),
      ).toMatchObject({ requested: pass < 2 ? 25 : 10, truncated: pass < 2 });
    }
    const posts = fetcher.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(posts).toHaveLength(60);
    expect(new Set(posts.map(([url]) => String(url))).size).toBe(60);
  });
  it('continues beyond five pages instead of repeatedly reading the same prefix', async () => {
    const targets = [target(10)];
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      if (init?.method === 'POST') return new Response(null, { status: 202 });
      const page = Number(new URL(String(url)).searchParams.get('cursor') ?? 1);
      return Response.json(
        [
          {
            ...delivery(page, 10),
            status_code: page === 6 ? 503 : 200,
          },
        ],
        {
          headers:
            page < 6
              ? {
                  link: `<https://api.github.com/app/hook/deliveries?cursor=${page + 1}>; rel="next"`,
                }
              : {},
        },
      );
    });
    const first = await recovery.redeliverGitHubAppFailures(targets, since, {
      fetch: fetcher,
      now: () => now,
    });
    expect(first).toMatchObject({
      pages: 5,
      requested: 0,
      truncated: true,
      truncationReasons: ['pages'],
      nextCursor: '6',
    });
    expect(
      await recovery.redeliverGitHubAppFailures(targets, since, {
        fetch: fetcher,
        now: () => now + 60_000,
        cursor: first?.nextCursor,
      }),
    ).toMatchObject({ pages: 1, requested: 1, truncated: false, truncationReasons: [] });
  });
  it('checks payload details against each dispatched installation and refuses mixed Apps', async () => {
    const targets = [target(10), target(20)];
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      if (init?.method === 'POST') return new Response(null, { status: 202 });
      if (String(url).endsWith('/2'))
        return Response.json({ ...delivery(2, 20), request: { payload: { verified: true } } });
      return Response.json([delivery(2, 20)]);
    });
    targets[1]?.claim.mockImplementation(async (_d, _dry, readPayload) => {
      expect(await readPayload()).toEqual({ verified: true });
      return true;
    });
    expect(
      await recovery.redeliverGitHubAppFailures(targets, since, { fetch: fetcher, now: () => now }),
    ).toMatchObject({ requested: 1 });
    await expect(
      recovery.redeliverGitHubAppFailures([target(10, '1'), target(20, '2')], since, {
        fetch: fetcher,
      }),
    ).rejects.toThrow('one App');
  });
});

function context(rows: { id: string; workspaceId: string }[][]): JobContext {
  let page = 0;
  const db = {
    sweeper: vi.fn(async (fn) => {
      const query = {
        select: () => query,
        from: () => query,
        where: () => query,
        orderBy: () => query,
        limit: () => Promise.resolve(rows[page++] ?? []),
      };
      return fn(query);
    }),
    tenant: vi.fn(async (_ws, fn) => {
      const query = {
        select: () => query,
        from: () => query,
        where: async () => [{ kind: 'github', status: 'active', config: { installation_id: 10 } }],
      };
      return fn(query);
    }),
  } as unknown as TenantDb;
  return {
    db,
    now: () => new Date(now),
    enqueue: vi.fn(async () => randomUUID()),
    log: vi.fn(),
    jobId: randomUUID(),
    jobName: 'test',
  };
}

describe('durable trigger and hourly safety discovery', () => {
  it('forwards the legacy exclusive queue into the new stately App queue', async () => {
    const jobs = githubRedeliveryJobs();
    const ctx = context([]);
    const payload = { appId: '1', cycle: 123, failedAt: new Date(now).toISOString() };
    expect(jobs.legacyRecover.name).toBe('github.redeliver');
    expect(jobs.legacyRecover.queue?.policy).toBe('exclusive');
    expect(jobs.recover.name).toBe('github.redelivery_scan');
    expect(jobs.recover.queue?.policy).toBe('stately');
    await jobs.legacyRecover.run(payload, ctx);
    expect(ctx.enqueue).toHaveBeenCalledExactlyOnceWith(jobs.recover, payload);
    expect(ctx.db.sweeper).not.toHaveBeenCalled();
  });
  it('expires stale/future failure markers before any discovery or scan', async () => {
    const jobs = githubRedeliveryJobs();
    const ctx = context([]);
    for (const failedAt of [
      new Date(now - 3_600_001).toISOString(),
      new Date(now + 1).toISOString(),
    ]) {
      await jobs.sweep.run({ failedAt }, ctx);
      await jobs.recover.run({ appId: '1', cycle: 1, failedAt }, ctx);
    }
    expect(ctx.db.sweeper).not.toHaveBeenCalled();
    expect(ctx.enqueue).not.toHaveBeenCalled();
  });
  it('schedules only an hourly safety pass, and discovers each App once on a recent failure or that pass', async () => {
    expect(GITHUB_REDELIVERY_CRON).toBe('17 * * * *');
    const rows = Array.from({ length: 4 }, () => ({ id: randomUUID(), workspaceId: randomUUID() }));
    vi.spyOn(recovery, 'prepareGitHubRedelivery').mockImplementation(async (_run, id) =>
      target(id === rows[3]?.id ? 30 : 10, id === rows[3]?.id ? '2' : '1'),
    );
    const jobs = githubRedeliveryJobs();
    for (const payload of [{}, { failedAt: new Date(now - 1000).toISOString() }]) {
      const ctx = context([rows]);
      await jobs.sweep.run(payload, ctx);
      expect(vi.mocked(ctx.enqueue).mock.calls.map(([, p]) => p)).toEqual([
        {
          appId: '1',
          cycle: Math.floor(now / 300_000),
          failedAt: 'failedAt' in payload ? payload.failedAt : undefined,
        },
        {
          appId: '2',
          cycle: Math.floor(now / 300_000),
          failedAt: 'failedAt' in payload ? payload.failedAt : undefined,
        },
      ]);
    }
  });
  it('retains the cycle across discovery pages, with durable per-App deduplication after completion', async () => {
    const rows = Array.from({ length: 50 }, () => ({
      id: randomUUID(),
      workspaceId: randomUUID(),
    }));
    vi.spyOn(recovery, 'prepareGitHubRedelivery').mockResolvedValue(target(10));
    const jobs = githubRedeliveryJobs();
    const ctx = context([rows, rows.slice(0, 1)]);
    await jobs.sweep.run({ cycle: 123 }, ctx);
    const continuation = vi
      .mocked(ctx.enqueue)
      .mock.calls.find(([job]) => job.name === jobs.sweep.name)?.[1];
    await jobs.sweep.run(jobs.sweep.schema.parse(continuation), ctx);
    const appJobs = vi
      .mocked(ctx.enqueue)
      .mock.calls.filter(([job]) => job.name === jobs.recover.name);
    expect(appJobs).toHaveLength(2);
    for (const [, payload] of appJobs)
      expect(jobs.recover.sendOptions?.(jobs.recover.schema.parse(payload))).toEqual({
        id: recovery.githubRedeliveryClaimId('app-scan', '1', '123'),
        singletonKey: '1',
      });
  });
  it('drains 60 failures in the original window and stops after 25, 25, 10 requests', async () => {
    const owner = target(10);
    const claimed = new Set<string>();
    owner.claim.mockImplementation(async (d) => {
      if (claimed.has(d.guid)) return false;
      claimed.add(d.guid);
      return true;
    });
    const failedAt = new Date(now - 3_599_000).toISOString();
    const deliveries = Array.from({ length: 60 }, (_, i) => ({
      ...delivery(i + 1, 10),
      delivered_at: failedAt,
    }));
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(async (_url, init) =>
        init?.method === 'POST' ? new Response(null, { status: 202 }) : Response.json(deliveries),
      );
    vi.spyOn(recovery, 'prepareGitHubRedelivery').mockResolvedValue(owner);
    const original = recovery.redeliverGitHubAppFailures;
    const scan = vi
      .spyOn(recovery, 'redeliverGitHubAppFailures')
      .mockImplementation((targets, since, options) =>
        original(targets, since, { ...options, fetch: fetcher }),
      );
    const jobs = githubRedeliveryJobs();
    let payload = jobs.recover.schema.parse({ appId: '1', cycle: 123, failedAt });
    const ids = new Set<string | undefined>();
    for (let pass = 0; pass < 3; pass++) {
      const ctx = context([[{ id: randomUUID(), workspaceId: randomUUID() }]]);
      ctx.now = () => new Date(now + pass * 60_000);
      ids.add(jobs.recover.sendOptions?.(payload).id);
      expect(jobs.recover.sendOptions?.(payload).singletonKey).toBe('1');
      await jobs.recover.run(payload, ctx);
      expect(ctx.log).toHaveBeenCalledWith(
        'github: App hook recovery completed',
        expect.objectContaining({
          since,
          continuation: pass,
          requested: pass < 2 ? 25 : 10,
          truncated: pass < 2,
          truncationReasons: pass < 2 ? ['connection_intents'] : [],
        }),
      );
      if (pass < 2) {
        expect(ctx.enqueue).toHaveBeenCalledExactlyOnceWith(
          jobs.recover,
          expect.objectContaining({ since, continuation: pass + 1, cycle: 123, failedAt }),
          { startAfter: 60 },
        );
        payload = jobs.recover.schema.parse(vi.mocked(ctx.enqueue).mock.calls[0]?.[1]);
      } else expect(ctx.enqueue).not.toHaveBeenCalled();
    }
    expect(ids.size).toBe(3);
    expect(scan.mock.calls.map(([, window]) => window)).toEqual([since, since, since]);
    const posts = fetcher.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(posts).toHaveLength(60);
    expect(new Set(posts.map(([url]) => String(url))).size).toBe(60);
  });
  it('bounds a still-truncated recovery to six continuations and warns', async () => {
    vi.spyOn(recovery, 'redeliverGitHubAppFailures').mockResolvedValue({
      scanned: 100,
      eligible: 25,
      requested: 25,
      skipped: 75,
      failed: 0,
      pages: 1,
      dryRun: false,
      truncated: true,
      truncationReasons: ['connection_intents'],
      nextCursor: undefined,
    });
    const jobs = githubRedeliveryJobs();
    let payload = jobs.recover.schema.parse({ appId: '1', cycle: 123 });
    for (let pass = 0; pass <= GITHUB_REDELIVERY_MAX_CONTINUATIONS; pass++) {
      const ctx = context([]);
      ctx.now = () => new Date(now + pass * 60_000);
      await jobs.recover.run(payload, ctx);
      if (pass < GITHUB_REDELIVERY_MAX_CONTINUATIONS) {
        expect(ctx.enqueue).toHaveBeenCalledOnce();
        payload = jobs.recover.schema.parse(vi.mocked(ctx.enqueue).mock.calls[0]?.[1]);
        expect(payload).toMatchObject({ since, continuation: pass + 1 });
      } else {
        expect(ctx.enqueue).not.toHaveBeenCalled();
        expect(ctx.log).toHaveBeenCalledWith(
          'github: warning: App hook recovery continuation limit reached',
          expect.objectContaining({ since, continuation: 6 }),
        );
      }
    }
    expect(jobs.recover.queue?.policy).toBe('stately');
  });
  it('loads all installation owners across discovery pages before scanning the App once', async () => {
    const rows = Array.from({ length: 51 }, () => ({
      id: randomUUID(),
      workspaceId: randomUUID(),
    }));
    vi.spyOn(recovery, 'prepareGitHubRedelivery').mockImplementation(async (_run, id) =>
      target(id === rows[50]?.id ? 20 : 10, id === rows[0]?.id ? '2' : '1'),
    );
    const scan = vi.spyOn(recovery, 'redeliverGitHubAppFailures').mockResolvedValue(undefined);
    await githubRedeliveryJobs().recover.run(
      { appId: '1', cycle: 123 },
      context([rows.slice(0, 50), rows.slice(50)]),
    );
    expect(scan).toHaveBeenCalledOnce();
    const owners = scan.mock.calls[0]?.[0] ?? [];
    expect(owners).toHaveLength(50);
    expect(owners.at(-1)?.installationId).toBe(20);
    expect(owners.every((owner) => owner.appId === '1')).toBe(true);
  });
});

describe('relay cells recover only customer-owned Apps', () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each(['https://login.ocmgr.com', ''])(
    'filters discovery and queued scans with relay %j',
    async (relay) => {
      vi.stubEnv('OCMGR_OAUTH_RELAY_URL', relay);
      // Match the instance credential parser's whitespace normalization.
      vi.stubEnv('OCMGR_GITHUB_APP_ID', ' 1 ');
      const rows = [1, 2].map(() => ({ id: randomUUID(), workspaceId: randomUUID() }));
      const owners = [target(10, '1'), target(20, '2')] as const;
      vi.spyOn(recovery, 'prepareGitHubRedelivery').mockImplementation(
        async (_run, id) => owners[id === rows[0]?.id ? 0 : 1],
      );
      const scan = vi.spyOn(recovery, 'redeliverGitHubAppFailures').mockResolvedValue(undefined);
      const jobs = githubRedeliveryJobs();
      for (const trigger of [{}, { failedAt: new Date(now).toISOString() }]) {
        const ctx = context([rows]);
        await jobs.sweep.run(trigger, ctx);
        expect(ctx.db.sweeper).toHaveBeenCalledOnce();
        expect(
          vi
            .mocked(ctx.enqueue)
            .mock.calls.map(([, payload]) => (payload as { appId: string }).appId),
        ).toEqual(relay ? ['2'] : ['1', '2']);
      }
      for (const appId of ['1', '2']) {
        const ctx = context([rows]);
        const payload = { appId, cycle: 1 };
        scan.mockClear();
        await jobs.recover.run(payload, ctx);
        await jobs.legacyRecover.run(payload, ctx);
        if (relay && appId === '1') {
          expect(ctx.db.sweeper).not.toHaveBeenCalled();
          expect(ctx.enqueue).not.toHaveBeenCalled();
          expect(scan).not.toHaveBeenCalled();
        } else {
          expect(scan).toHaveBeenCalledExactlyOnceWith(
            [owners[Number(appId) - 1]],
            since,
            expect.any(Object),
          );
          expect(ctx.enqueue).toHaveBeenCalledExactlyOnceWith(jobs.recover, payload);
        }
      }
    },
  );

  it('keeps BYO recovery when the relay has no configured instance App ID', async () => {
    vi.stubEnv('OCMGR_OAUTH_RELAY_URL', 'https://login.ocmgr.com');
    vi.stubEnv('OCMGR_GITHUB_APP_ID', undefined);
    const scan = vi.spyOn(recovery, 'redeliverGitHubAppFailures').mockResolvedValue(undefined);
    await githubRedeliveryJobs().recover.run({ appId: '2', cycle: 1 }, context([]));
    expect(scan).toHaveBeenCalledOnce();
  });
});
