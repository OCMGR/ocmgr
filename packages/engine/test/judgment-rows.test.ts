/**
 * What a shadow pass stores and reports (ADR 0035): the row’s model and
 * the report’s arithmetic.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { IdentityFragment, ObservationField } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import type { JobContext } from '@ocmgr/jobs';
import {
  isModelAlias,
  type JudgmentProvider,
  type JudgmentQuestion,
  type JudgmentReply,
} from '@ocmgr/judgment';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  ingest,
  JUDGMENT_SHADOW_BATCH,
  type JudgmentShadowPayload,
  listJudgments,
  type MatchReport,
  matchIdentities,
  PENDING_SHADOW_REACH,
  pendingShadowPairs,
  pipelineJobs,
  type ResolvedJudgmentProvider,
  rebuildKeys,
  redactMember,
  refreshKeyCounts,
  runShadowJudgments,
  type ShadowPair,
  setWorkspaceSettings,
  storedJudgmentStands,
} from '../src/index.js';
import * as match from '../src/match.js';

const T0 = '2026-09-01T00:00:00.000Z';

const frag = (
  source: 'csv' | 'slack',
  connectionId: string,
  externalId: string,
  field: ObservationField,
  value: string,
  ingestRunId: string,
): IdentityFragment => ({
  source,
  connectionId,
  externalId,
  field,
  value,
  verified: false,
  observedAt: T0,
  ingestRunId,
});

/**
 * A provider handed straight to the pass, answering every question with 0.7
 * and reporting whichever version `reports()` says — `null` included, which the
 * adapter's parser never produces and the pass must still not paper over.
 */
function provider(
  model: string,
  reports: () => string | null,
): ResolvedJudgmentProvider & { asked: number } {
  const out = {
    id: 'jev' as const,
    capCalls: 100,
    asked: 0,
    provider: {
      id: 'jev',
      model,
      ask: async (_state: unknown, questions: readonly JudgmentQuestion[]) => {
        out.asked += questions.length;
        return {
          model: reports(),
          answers: Object.fromEntries(
            questions.map((q) => [q.id, { type: 'noul', probability: 0.7, confidence: null }]),
          ),
        } as unknown as JudgmentReply;
      },
      verify: async () => true,
    } as JudgmentProvider,
  };
  return out;
}

describe.skipIf(databaseUrl() === null)('shadow judgment rows', () => {
  let t: TestDatabase;
  let masterKeys: string | undefined;

  /** A workspace of `n` people, each a CSV and a Slack account, provider on. */
  const workspace = async (n: number): Promise<string> => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const csv = await seedConnection(tx, 'csv');
      const slack = await seedConnection(tx, 'slack');
      const csvRun = await seedIngestRun(tx, csv);
      const slackRun = await seedIngestRun(tx, slack);
      const people = Array.from({ length: n }, (_, i) => `person${i}`);
      const named = (p: string): string => `Given${p} Family${p}`;
      await ingest(tx, {
        connectionId: csv,
        ingestRunId: csvRun,
        fragments: people.flatMap((p) => [
          frag('csv', csv, p, 'handle', p, csvRun),
          frag('csv', csv, p, 'name', named(p), csvRun),
          frag('csv', csv, p, 'email', `${p}@${p}.example`, csvRun),
        ]),
        activities: [],
      });
      await ingest(tx, {
        connectionId: slack,
        ingestRunId: slackRun,
        fragments: people.flatMap((p) => [
          frag('slack', slack, `U-${p}`, 'handle', p, slackRun),
          frag('slack', slack, `U-${p}`, 'name', named(p), slackRun),
          frag('slack', slack, `U-${p}`, 'email', `${p}@${p}.example`, slackRun),
        ]),
        activities: [],
      });
      await rebuildKeys(tx, 'all');
      await refreshKeyCounts(tx);
      vi.stubEnv('TYPESAFE_API_KEY', 'test-key');
      vi.stubEnv('OCMGR_JUDGMENT_CAP_CALLS', '100');
      await setWorkspaceSettings(tx, { judgmentEnabled: true });
    });
    return ws;
  };

  const greyPairs = async (ws: string): Promise<ShadowPair[]> => {
    let pairs: ShadowPair[] = [];
    await t.db.tenant(ws, (tx) =>
      matchIdentities(tx, 'all', {
        onJudgmentPairs: (p) => {
          pairs = p;
        },
      }),
    );
    return pairs;
  };

  const stored = (ws: string) => t.db.tenant(ws, (tx) => tx.select().from(schema.judgments));

  beforeAll(async () => {
    masterKeys = process.env.OCMGR_MASTER_KEYS;
    process.env.OCMGR_MASTER_KEYS = `test:${randomBytes(32).toString('base64')}`;
    t = await freshDatabase();
  }, 300_000);

  afterEach(() => vi.restoreAllMocks());

  afterAll(async () => {
    vi.unstubAllEnvs();
    await t?.close();
    if (masterKeys === undefined) delete process.env.OCMGR_MASTER_KEYS;
    else process.env.OCMGR_MASTER_KEYS = masterKeys;
  });

  /**
   * The row’s model is the version that answered, never the requested alias.
   * With no version reported, nothing is stored: `jev-latest` is not a version.
   */
  it('never stores a row whose model is the alias it was asked under', async () => {
    const ws = await workspace(4);
    const pairs = await greyPairs(ws);
    const n = pairs.length;
    expect(n).toBeGreaterThan(0);

    let reports: string | null = null;
    const alias = provider('jev-latest', () => reports);
    const unknown = await runShadowJudgments(t.db, ws, pairs, { provider: alias });
    expect(alias.asked).toBe(n);
    expect(unknown).toMatchObject({ pairs: n, judged: 0, reused: 0, unasked: n, model: null });
    expect(await stored(ws)).toHaveLength(0);

    reports = 'jev-1.13.0';
    const known = await runShadowJudgments(t.db, ws, pairs, { provider: alias });
    expect(known).toMatchObject({ pairs: n, judged: n, unasked: 0, model: 'jev-1.13.0' });
    const rows = await stored(ws);
    expect(rows).toHaveLength(n);
    expect(rows.every((r) => r.model === 'jev-1.13.0')).toBe(true);
    expect(rows.some((r) => isModelAlias(r.model))).toBe(false);
  });

  /**
   * An alias can move between calls in one run. Each row must carry the
   * version that gave its answer, rather than the run’s last reported version.
   */
  it('stores each answer under the version that gave it when the alias moves mid-run', async () => {
    const ws = await workspace(20);
    const pairs = (await greyPairs(ws)).slice(0, 20);
    expect(pairs).toHaveLength(20);
    let calls = 0;
    const moving = provider('jev-latest', () => {
      calls += 1;
      return calls === 1 ? 'jev-1.13.0' : 'jev-1.14.0';
    });
    const report = await runShadowJudgments(t.db, ws, pairs, { provider: moving });
    expect(report).toMatchObject({ calls: 2, judged: 20, model: 'jev-1.14.0' });
    const rows = await stored(ws);
    const count = (model: string) => rows.filter((r) => r.model === model).length;
    expect(count('jev-1.13.0')).toBe(15);
    expect(count('jev-1.14.0')).toBe(5);
  });

  /**
   * A pair whose identity disappears before the pass reads it must still
   * count towards `pairs`, so the report accounts for every pair handed over.
   */
  it('counts a pair whose identity went mid-run under unasked', async () => {
    const ws = await workspace(3);
    const grey = await greyPairs(ws);
    expect(grey.length).toBeGreaterThan(1);
    const [first] = grey;
    if (first === undefined) throw new Error('no pair');
    // One side of a handed-over pair is erased between the match and the pass…
    const member = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx.select().from(schema.identities);
      return row?.memberId ?? '';
    });
    await redactMember(t.db, ws, {
      memberId: member,
      actor: { type: 'user', id: 'tester' },
      reason: 'erasure request',
    });
    // …and another names an identity that is no longer there at all.
    const handed: ShadowPair[] = [...grey, { ...first, b: randomUUID() }];

    const report = await runShadowJudgments(t.db, ws, handed, {
      provider: provider('jev-1.13.0', () => 'jev-1.13.0'),
    });
    expect(report?.pairs).toBe(handed.length);
    expect(report?.unasked).toBeGreaterThanOrEqual(1);
    expect((report?.judged ?? 0) + (report?.reused ?? 0) + (report?.unasked ?? 0)).toBe(
      handed.length,
    );
  });

  /**
   * An insert batch can fail its foreign key if an identity is erased or
   * split while the provider is thinking. Those paid answers are not kept,
   * so they count as unasked and `judged + reused + unasked` equals `pairs`.
   */
  it('counts an answer whose insert failed under unasked', async () => {
    const ws = await workspace(3);
    const pairs = await greyPairs(ws);
    const n = pairs.length;
    expect(n).toBeGreaterThan(0);
    const bound = <T extends object>(target: T, prop: string | symbol): unknown => {
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    };
    // The database the pass is handed refuses the judgments insert, and only it.
    const refusing = new Proxy(t.db, {
      get(target, prop) {
        if (prop !== 'tenant') return bound(target, prop);
        return (id: string, fn: (tx: unknown) => Promise<unknown>) =>
          target.tenant(id, (tx) =>
            fn(
              new Proxy(tx, {
                get(inner, key) {
                  if (key !== 'insert') return bound(inner, key);
                  return (table: unknown) =>
                    table === schema.judgments
                      ? {
                          values: () =>
                            Promise.reject(
                              new Error('insert on "judgments" violates foreign key constraint'),
                            ),
                        }
                      : inner.insert(table as typeof schema.judgmentUsage);
                },
              }),
            ),
          );
      },
    });
    const report = await runShadowJudgments(refusing, ws, pairs, {
      provider: provider('jev-1.13.0', () => 'jev-1.13.0'),
    });
    expect(report).toMatchObject({ pairs: n, judged: 0, reused: 0, unasked: n });
    expect(await stored(ws)).toHaveLength(0);
  });

  it('reports every pair when none of them could be asked about', async () => {
    const ws = await workspace(2);
    const [first] = await greyPairs(ws);
    if (first === undefined) throw new Error('no pair');
    const gone: ShadowPair[] = [
      { ...first, a: randomUUID() },
      { ...first, b: randomUUID() },
    ];
    const report = await runShadowJudgments(t.db, ws, gone, {
      provider: provider('jev-1.13.0', () => 'jev-1.13.0'),
    });
    expect(report).toMatchObject({ pairs: 2, judged: 0, reused: 0, calls: 0, unasked: 2 });
  });

  /**
   * A pin is compared with what a row requested. Comparing it only with the
   * vendor’s spelling of the version would re-ask pairs whenever they differ.
   */
  it('reuses an answer asked for the pin, whatever the vendor calls the version', async () => {
    const ws = await workspace(3);
    const pairs = await greyPairs(ws);
    const n = pairs.length;
    const pinned = provider('jev-1.13', () => 'jev-1.13.0');

    expect(await runShadowJudgments(t.db, ws, pairs, { provider: pinned })).toMatchObject({
      judged: n,
      reused: 0,
    });
    const rows = await stored(ws);
    expect(rows.every((r) => r.requestedModel === 'jev-1.13' && r.model === 'jev-1.13.0')).toBe(
      true,
    );
    // `list_judgments` shows what was requested beside what
    // answered — the column reuse under a pin is decided by.
    const listed = await t.db.tenant(ws, (tx) => listJudgments(tx, { limit: 200 }));
    expect(listed.judgments).toHaveLength(n);
    expect(
      listed.judgments.every((j) => j.requestedModel === 'jev-1.13' && j.model === 'jev-1.13.0'),
    ).toBe(true);
    expect(await runShadowJudgments(t.db, ws, pairs, { provider: pinned })).toMatchObject({
      judged: 0,
      reused: n,
      calls: 0,
    });
    expect(pinned.asked).toBe(n);
  });

  it('under an alias, compares the version that answered and not what was requested', async () => {
    const ws = await workspace(3);
    const pairs = await greyPairs(ws);
    const n = pairs.length;
    let reports = 'jev-1.13.0';
    const alias = provider('jev-latest', () => reports);

    expect(await runShadowJudgments(t.db, ws, pairs, { provider: alias })).toMatchObject({
      judged: n,
    });
    expect((await stored(ws)).every((r) => r.requestedModel === 'jev-latest')).toBe(true);
    expect(await runShadowJudgments(t.db, ws, pairs, { provider: alias })).toMatchObject({
      reused: n,
      calls: 0,
    });

    // The alias moves, and the newest answer says so. Every stored row asked
    // for the same `jev-latest`, and that does not make an older version's
    // answers stand.
    reports = 'jev-1.14.0';
    await t.db.tenant(ws, async (tx) => {
      const [row] = await tx.select().from(schema.judgments).limit(1);
      if (row === undefined) throw new Error('no judgment');
      await tx.insert(schema.judgments).values({
        aIdentityId: row.aIdentityId,
        bIdentityId: row.bIdentityId,
        provider: 'jev',
        model: 'jev-1.14.0',
        requestedModel: 'jev-latest',
        question: 'same_person',
        probability: 0.5,
        stateHash: 'about other evidence',
        // The container's clock need not be ahead of the host's answer clock.
        createdAt: new Date(row.createdAt.getTime() + 1000),
      });
    });
    expect(await runShadowJudgments(t.db, ws, pairs, { provider: alias })).toMatchObject({
      judged: n,
      reused: 0,
      model: 'jev-1.14.0',
    });
  });

  it('stands under a pin by what was requested, and under an alias by what answered', () => {
    const row = {
      provider: 'jev',
      model: 'jev-1.13.0',
      requestedModel: 'jev-1.13' as string | null,
      stateHash: 'h',
    };
    const pin = (p: string) => ({ model: p, pinned: p });
    const alias = (m: string | null) => ({ model: m, pinned: null });
    // A pin: what was requested, or exactly the version that answered.
    expect(storedJudgmentStands(row, 'h', 'jev', pin('jev-1.13'))).toBe(true);
    expect(storedJudgmentStands(row, 'h', 'jev', pin('jev-1.13.0'))).toBe(true);
    expect(storedJudgmentStands(row, 'h', 'jev', pin('jev-1.12'))).toBe(false);
    // A row older than the column has only the version to go on.
    const old = { ...row, requestedModel: null };
    expect(storedJudgmentStands(old, 'h', 'jev', pin('jev-1.13'))).toBe(false);
    expect(storedJudgmentStands(old, 'h', 'jev', pin('jev-1.13.0'))).toBe(true);
    // An alias: the version that answered, never the string requested.
    const asked = { ...row, requestedModel: 'jev-latest' };
    expect(storedJudgmentStands(asked, 'h', 'jev', alias('jev-1.13.0'))).toBe(true);
    expect(storedJudgmentStands(asked, 'h', 'jev', alias('jev-1.14.0'))).toBe(false);
    expect(storedJudgmentStands(asked, 'h', 'jev', alias(null))).toBe(false);
    // And the evidence and provider still come first.
    expect(storedJudgmentStands(row, 'other', 'jev', pin('jev-1.13'))).toBe(false);
    expect(storedJudgmentStands(row, 'h', 'fake', pin('jev-1.13'))).toBe(false);
  });

  /**
   * Reuse is checked before cutting jobs to fifteen pairs. Otherwise a
   * large neighbourhood could send the same best-first fifteen on every
   * re-match and never reach the rest.
   */
  it('enqueues shadow jobs covering exactly the grey pairs nobody has answered', async () => {
    const ws = await workspace(40);
    const grey = (await greyPairs(ws)).slice(0, 40);
    expect(grey).toHaveLength(40);
    const key = (p: { a: string; b: string }) => (p.a <= p.b ? `${p.a}|${p.b}` : `${p.b}|${p.a}`);

    // Ten of them answered already — from the middle, not the front, so the
    // assertion is about which pairs and not only how many.
    const answered = grey.slice(5, 15);
    expect(
      await runShadowJudgments(t.db, ws, answered, {
        provider: provider('jev-latest', () => 'jev-1.13.0'),
      }),
    ).toMatchObject({ judged: 10 });
    const unanswered = grey.filter((p) => !answered.includes(p));

    // The job's own match, handing over all forty best-first.
    vi.spyOn(match, 'matchIdentities').mockImplementation(async (_tx, _scope, options) => {
      options?.onJudgmentPairs?.(grey);
      return {
        mergedMembers: [],
        review: { created: 0 },
        links: { total: 0 },
      } as unknown as MatchReport;
    });
    const sent: JudgmentShadowPayload[] = [];
    const ctx: JobContext = {
      jobId: 'test',
      jobName: 'match.identity',
      db: t.db,
      now: () => new Date(),
      log: () => {},
      enqueue: async (job, payload) => {
        if (job.name === 'judgment.shadow') sent.push(payload as JudgmentShadowPayload);
        return null;
      },
    };
    const identityId = grey[0]?.a ?? '';
    await t.db.tenant(ws, (tx) =>
      pipelineJobs().matchIdentity.run(tx, { workspaceId: ws, identityId }, ctx),
    );

    expect(sent.map((job) => job.pairs.length)).toEqual([15, 15]);
    expect(sent.every((job) => job.pairs.length <= JUDGMENT_SHADOW_BATCH)).toBe(true);
    // Exactly the thirty, best-first, each once.
    expect(sent.flatMap((job) => job.pairs.map(key))).toEqual(unanswered.map(key));
  });

  /**
   * The reuse walk inside `match.identity` holds the workspace’s graph fence.
   * It reads no more than `PENDING_SHADOW_REACH` times its limit, bounding
   * work even when nearly every pair is answered. Pairs beyond that reach
   * belong to `ocmgr match`, which walks without this bound outside the fence.
   */
  it('stops the reuse walk after a few multiples of the limit', async () => {
    const ws = await workspace(12);
    const limit = 2;
    const reach = limit * PENDING_SHADOW_REACH;
    const grey = (await greyPairs(ws)).slice(0, reach + 2);
    expect(grey).toHaveLength(reach + 2);
    const key = (p: { a: string; b: string }) => (p.a <= p.b ? `${p.a}|${p.b}` : `${p.b}|${p.a}`);
    // Everything answered but the last pair inside the reach and the first past it.
    const inside = grey[reach - 1] as ShadowPair;
    const past = grey[reach] as ShadowPair;
    await runShadowJudgments(
      t.db,
      ws,
      grey.filter((p) => p !== inside && p !== past),
      { provider: provider('jev-latest', () => 'jev-1.13.0') },
    );
    const pending = await t.db.tenant(ws, (tx) => pendingShadowPairs(tx, grey, { limit }));
    expect(pending.map(key)).toEqual([key(inside)]);
  });

  /**
   * Matching and shadow enqueueing use the instance key even when a legacy
   * workspace credential cannot be unwrapped.
   */
  it('uses the instance key even when a legacy workspace vault key is unavailable', async () => {
    const ws = await workspace(3);
    const identityId = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx.select().from(schema.identities).limit(1);
      return row?.id ?? '';
    });
    const sent: unknown[] = [];
    const ctx: JobContext = {
      jobId: 'test',
      jobName: 'match.identity',
      db: t.db,
      now: () => new Date(),
      log: () => {},
      enqueue: async (job, payload) => {
        if (job.name === 'judgment.shadow') sent.push(payload);
        return null;
      },
    };
    const keys = process.env.OCMGR_MASTER_KEYS;
    // Another key than the one that wrapped this workspace's key.
    process.env.OCMGR_MASTER_KEYS = `other:${randomBytes(32).toString('base64')}`;
    try {
      await t.db.tenant(ws, (tx) =>
        pipelineJobs().matchIdentity.run(tx, { workspaceId: ws, identityId }, ctx),
      );
    } finally {
      process.env.OCMGR_MASTER_KEYS = keys;
    }
    // The match committed: its pair is in the review queue.
    const review = await t.db.tenant(ws, (tx) => tx.select().from(schema.reviewItems));
    expect(review.length).toBeGreaterThan(0);
    expect(sent.length).toBeGreaterThan(0);
  });

  it('leaves the match transaction usable when a reuse read errors', async () => {
    const ws = await workspace(2);
    const [first] = await greyPairs(ws);
    if (first === undefined) throw new Error('no pair');
    vi.spyOn(match, 'matchIdentities').mockImplementation(async (_tx, _scope, options) => {
      // Not a uuid: the identities read fails in Postgres, not in JavaScript.
      options?.onJudgmentPairs?.([{ ...first, b: 'not-a-uuid' }, first]);
      return {
        mergedMembers: [],
        review: { created: 0 },
        links: { total: 0 },
      } as unknown as MatchReport;
    });
    const sent: unknown[] = [];
    const ctx: JobContext = {
      jobId: 'test',
      jobName: 'match.identity',
      db: t.db,
      now: () => new Date(),
      log: () => {},
      enqueue: async (job, payload) => {
        if (job.name === 'judgment.shadow') sent.push(payload);
        return null;
      },
    };
    const after = await t.db.tenant(ws, async (tx) => {
      await pipelineJobs().matchIdentity.run(tx, { workspaceId: ws, identityId: first.a }, ctx);
      // Without a savepoint the match's transaction is aborted here, and
      // everything the match wrote goes with it at commit.
      return tx.select().from(schema.identities).limit(1);
    });
    expect(after).toHaveLength(1);
    expect(sent).toEqual([]);
  });

  /**
   * Setting reused pairs aside before the jobs are cut must not
   * take away the quiet alias's probe: with every pair answered there is
   * nothing to enqueue, and a workspace matched only by the queue would never
   * learn that `jev-latest` had moved. Due a probe, the job sends the
   * best-first pair; not due, nothing.
   */
  it('still sends a quiet alias its probe pair from match.identity', async () => {
    const ws = await workspace(3);
    const grey = await greyPairs(ws);
    expect(grey.length).toBeGreaterThan(1);
    const answeredAt = new Date('2026-09-01T00:00:00.000Z');
    expect(
      await runShadowJudgments(t.db, ws, grey, {
        provider: provider('jev-latest', () => 'jev-1.13.0'),
        now: answeredAt,
      }),
    ).toMatchObject({ judged: grey.length });
    // The instance asks under the alias too.
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.connections)
        .set({ config: { connector: 'judgment', provider: 'jev', model: 'jev-latest' } })
        .where(eq(schema.connections.kind, 'enrichment')),
    );
    vi.spyOn(match, 'matchIdentities').mockImplementation(async (_tx, _scope, options) => {
      options?.onJudgmentPairs?.(grey);
      return {
        mergedMembers: [],
        review: { created: 0 },
        links: { total: 0 },
      } as unknown as MatchReport;
    });
    const run = async (now: Date): Promise<JudgmentShadowPayload[]> => {
      const sent: JudgmentShadowPayload[] = [];
      const ctx: JobContext = {
        jobId: 'test',
        jobName: 'match.identity',
        db: t.db,
        now: () => now,
        log: () => {},
        enqueue: async (job, payload) => {
          if (job.name === 'judgment.shadow') sent.push(payload as JudgmentShadowPayload);
          return null;
        },
      };
      await t.db.tenant(ws, (tx) =>
        pipelineJobs().matchIdentity.run(
          tx,
          { workspaceId: ws, identityId: grey[0]?.a ?? '' },
          ctx,
        ),
      );
      return sent;
    };
    // A day later: every answer stands and the alias is not due a probe.
    expect(await run(new Date('2026-09-02T00:00:00.000Z'))).toEqual([]);
    // A fortnight later: one job, one pair, the best-first one.
    const due = await run(new Date('2026-09-15T00:00:00.000Z'));
    expect(due.map((job) => job.pairs.map((p) => [p.a, p.b]))).toEqual([
      [[grey[0]?.a, grey[0]?.b]],
    ]);
  });
});
