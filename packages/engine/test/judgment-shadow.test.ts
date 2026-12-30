/**
 * `match` records what a judgment provider says without changing matching
 * (ADR 0035).
 *
 * The provider here is a fake HTTP server behind the adapter's own fetch seam,
 * so the whole path is exercised — settings, connection, vault credential, the
 * request body, the batching, the cap — and no test in this repository reaches
 * the network.
 */
import { randomBytes } from 'node:crypto';
import type { IdentityFragment, ObservationField } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { JudgmentError } from '@ocmgr/judgment';
import { eq, isNull } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { fakeJudgmentServer } from '../../judgment/test/server.js';
import {
  explainMember,
  ingest,
  type JudgmentProviderOptions,
  listJudgments,
  loadReviewQueue,
  MAX_JUDGMENT_PAIRS_PER_RUN,
  type MatchReport,
  matchIdentities,
  rebuildKeys,
  redactMember,
  refreshKeyCounts,
  runShadowJudgments,
  type ShadowPair,
  setWorkspaceSettings,
  workspaceOps,
} from '../src/index.js';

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

/** Answers every question in the batch, and records what it was asked. */
const answering = (probability: number) => (_req: unknown, body: Record<string, unknown>) => ({
  body: {
    model: 'jev-1.13.0',
    answers: Object.fromEntries(
      Object.keys((body as { questions: Record<string, unknown> }).questions).map((id) => [
        id,
        { type: 'noul', noul: probability },
      ]),
    ),
    usage: { input_tokens: 1, output_tokens: 1 },
  },
});

describe.skipIf(databaseUrl() === null)('shadow judgments', () => {
  let t: TestDatabase;
  let ws: string;
  let masterKeys: string | undefined;

  /**
   * A match, and then the shadow pass — in that order, which is the order the
   * product runs them in.
   *
   * `matchIdentities` hands its grey pairs out through `onJudgmentPairs` and
   * talks to nobody; `runShadowJudgments` asks, in short transactions of its
   * own, after the match has committed.
   */
  const matchAndJudge = async (
    judgment: JudgmentProviderOptions,
    now?: Date,
  ): Promise<MatchReport> => {
    let pairs: ShadowPair[] = [];
    const report = await t.db.tenant(ws, (tx) =>
      matchIdentities(tx, 'all', {
        ...(now === undefined ? {} : { now }),
        onJudgmentPairs: (p) => {
          pairs = p;
        },
      }),
    );
    if (pairs.length === 0) return report;
    const judged = await runShadowJudgments(t.db, ws, pairs, {
      providerOptions: judgment,
      ...(now === undefined ? {} : { now }),
    });
    return judged === null ? report : { ...report, judgments: judged };
  };

  const seed = async (n: number): Promise<void> => {
    await t.db.tenant(ws, async (tx) => {
      const csv = await seedConnection(tx, 'csv');
      const slack = await seedConnection(tx, 'slack');
      const csvRun = await seedIngestRun(tx, csv);
      const slackRun = await seedIngestRun(tx, slack);
      // Distinct tokens per person: the pairs this suite is about are the
      // twenty cross-source ones, not every pair of forty accounts that happen
      // to share the word "person".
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
    });
  };

  const changeEvidence = async (firstSeen: string): Promise<void> => {
    await t.db.tenant(ws, (tx) =>
      tx.update(schema.identities).set({ firstSeen: new Date(firstSeen) }),
    );
  };

  const connect = async (cap: number): Promise<void> => {
    vi.stubEnv('TYPESAFE_API_KEY', 'test-key');
    vi.stubEnv('OCMGR_JUDGMENT_CAP_CALLS', String(cap));
    await t.db.tenant(ws, (tx) => setWorkspaceSettings(tx, { judgmentEnabled: true }));
  };

  /*
   * Use the wall clock for the first run: the next test expects every pair
   * reused without a call, but alias answers older than a week need a probe.
   * A pinned date would eventually make that test spend a call.
   */
  const firstRun = new Date();

  beforeAll(async () => {
    masterKeys = process.env.OCMGR_MASTER_KEYS;
    process.env.OCMGR_MASTER_KEYS = `test:${randomBytes(32).toString('base64')}`;
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
  }, 300_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await t?.close();
    if (masterKeys === undefined) delete process.env.OCMGR_MASTER_KEYS;
    else process.env.OCMGR_MASTER_KEYS = masterKeys;
  });

  it('asks about the pairs a person will see, and stores what came back', async () => {
    await seed(20);
    await connect(10);
    const server = await fakeJudgmentServer(answering(0.91));
    try {
      // A generous timeout: the shipped policy is six seconds, and this suite
      // drives a loopback server on a machine running nine other vitest
      // projects at once.
      const report = await matchAndJudge({ fetch: server.fetch, timeoutMs: 30_000 }, firstRun);
      // Every pair went to review (ADR 0008: a CSV side never auto-links on an
      // unverified address), so the shadow pass had twenty questions to ask.
      expect(report.judgments).toMatchObject({
        provider: 'jev',
        model: 'jev-1.13.0',
        pairs: 20,
        reused: 0,
      });
      expect(report.judgments?.judged).toBe(20);
      // Fifteen candidates per call, so twenty pairs is two calls.
      expect(report.judgments?.calls).toBe(2);
      expect(server.requests).toHaveLength(2);
      expect(server.requests[0]?.authorization).toBe('Bearer test-key');
      /*
       * Every body, not the first one: twenty pairs of identical shape all
       * score the same, so which batch a given pair lands in is tie-broken on
       * the uuids a fresh database happened to mint. What is being asserted is
       * about the *content* of what was sent, and that holds whichever call
       * carried it.
       */
      const sent = JSON.stringify(server.requests.map((r) => r.body));
      // The hard rule: domains, never addresses, and never message text.
      expect(sent).not.toContain('@person0.example');
      expect(sent).toContain('person0.example');
      expect(sent).not.toMatch(/@[a-z0-9.]+\.example/);
      const rows = await t.db.tenant(ws, (tx) => listJudgments(tx, { limit: 200 }));
      expect(rows.judgments).toHaveLength(20);
      expect(rows.judgments[0]).toMatchObject({
        provider: 'jev',
        model: 'jev-1.13.0',
        question: 'same_person',
        probability: 0.91,
        confidence: null,
        redacted: false,
      });
    } finally {
      await server.close();
    }
  }, 120_000);

  it('reuses unchanged pairs on a second match without spending another call', async () => {
    const server = await fakeJudgmentServer(answering(0.5));
    const before = await t.db.tenant(ws, (tx) => tx.select().from(schema.judgmentUsage));
    try {
      const report = await matchAndJudge({ fetch: server.fetch, timeoutMs: 30_000 });
      // Reused, not judged: nothing new was said about them and no row was
      // written, and the report says which.
      expect(report.judgments).toMatchObject({ pairs: 20, reused: 20, judged: 0, calls: 0 });
      expect(server.requests).toHaveLength(0);
      expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.judgmentUsage))).toEqual(before);
      const rows = await t.db.tenant(ws, (tx) => listJudgments(tx, { limit: 200 }));
      expect(rows.judgments).toHaveLength(20);
    } finally {
      await server.close();
    }
  });

  it('spends one unit of the cap per call, not per pair', async () => {
    const usage = await t.db.tenant(ws, (tx) => tx.select().from(schema.judgmentUsage));
    expect(usage[0]).toMatchObject({
      provider: 'jev',
      month: firstRun.toISOString().slice(0, 7),
      calls: 2,
      cap: 10,
    });
    const ops = await t.db.tenant(ws, (tx) => workspaceOps(tx));
    expect(ops.judgment).toMatchObject({
      provider: 'jev',
      calls: 2,
      cap: 10,
      remaining: 8,
      hasKey: true,
    });
  });

  it('shows the answer on the review card, with its provenance, and can sort by it', async () => {
    const queue = await t.db.tenant(ws, (tx) => loadReviewQueue(tx, { limit: 50 }));
    expect(queue.items.length).toBeGreaterThan(0);
    expect(queue.items[0]?.judgment).toMatchObject({
      provider: 'jev',
      model: 'jev-1.13.0',
      probability: 0.91,
      current: true,
    });
    // A sort, not a decision: the same items, and every score untouched.
    const sorted = await t.db.tenant(ws, (tx) => loadReviewQueue(tx, { limit: 50, sort: 'jev' }));
    expect(sorted.items.map((i) => i.id).sort()).toEqual(queue.items.map((i) => i.id).sort());
    expect(sorted.items.map((i) => i.score).sort()).toEqual(queue.items.map((i) => i.score).sort());
  });

  it('is append-only: changed evidence leaves a new row and keeps the old answer', async () => {
    await changeEvidence('2026-08-01T00:00:00.000Z');
    const stale = await t.db.tenant(ws, (tx) => loadReviewQueue(tx));
    expect(stale.items[0]?.judgment?.current).toBe(false);
    const server = await fakeJudgmentServer(answering(0.5));
    try {
      await matchAndJudge({ fetch: server.fetch, timeoutMs: 30_000 });
      const rows = await t.db.tenant(ws, (tx) => listJudgments(tx, { limit: 200 }));
      expect(rows.judgments).toHaveLength(40);
      const refreshed = await t.db.tenant(ws, (tx) => loadReviewQueue(tx));
      expect(refreshed.items[0]?.judgment).toMatchObject({ current: true, probability: 0.5 });
      // Newest first, and the older answer is still there, unchanged.
      expect(rows.judgments[0]?.probability).toBe(0.5);
      expect(rows.judgments.filter((r) => r.probability === 0.91)).toHaveLength(20);
      await expect(
        t.db.tenant(ws, (tx) =>
          tx
            .update(schema.judgments)
            .set({ probability: 0.1 })
            .where(eq(schema.judgments.provider, 'jev')),
        ),
      ).rejects.toThrow();
      await expect(t.db.tenant(ws, (tx) => tx.delete(schema.judgments))).rejects.toThrow();
      /*
       * And the erasure only goes one way. The app role holds a
       * column grant on `state_hash` and `redacted_at` — it has to, because
       * that is how an erasure is written — so without a trigger saying which
       * *direction* those two columns may move, "append-only" would hold for
       * DELETE and not for UPDATE, and the row erasure protects could be put
       * back by the role erasure protects against.
       */
      await expect(
        t.db.tenant(ws, (tx) =>
          tx
            .update(schema.judgments)
            .set({ stateHash: 'rewritten' })
            .where(isNull(schema.judgments.redactedAt)),
        ),
      ).rejects.toThrow();
      await expect(
        t.db.tenant(ws, (tx) =>
          tx.update(schema.judgments).set({ redactedAt: null, stateHash: 'back' }),
        ),
      ).rejects.toThrow();
    } finally {
      await server.close();
    }
  }, 120_000);

  it('does not fail or stall a match when the provider is down', async () => {
    await changeEvidence('2026-08-02T00:00:00.000Z');
    const server = await fakeJudgmentServer(() => ({ status: 500, body: { error: 'down' } }));
    try {
      const report = await matchAndJudge({ fetch: server.fetch, timeoutMs: 30_000 });
      /*
       * The run completed. Every call failed, every pair it could not ask
       * about is simply absent, and the match wrote its links and its review
       * items as it always does. (Twenty pairs is two calls, so the breaker's
       * three-failure threshold is not reached here; `packages/judgment`'s
       * batching suite is where it opens.)
       */
      expect(report.judgments?.failures).toBe(2);
      expect(report.judgments?.judged).toBe(0);
      expect(report.judgments?.unasked).toBe(20);
      expect(report.review.kept + report.review.updated).toBeGreaterThan(0);
      const rows = await t.db.tenant(ws, (tx) => listJudgments(tx, { limit: 200 }));
      expect(rows.judgments).toHaveLength(40);
    } finally {
      await server.close();
    }
  }, 120_000);

  /**
   * Provider calls run after the match transaction commits. A call budget
   * bounds request count, not duration: timeouts and `Retry-After` waits
   * would otherwise hold the graph fence and a pooled connection.
   *
   * Assert first that no request occurs inside the transaction, then that
   * the transaction finishes well before this provider’s retry cycle.
   */
  it('does not hold the match transaction open across a provider that never answers', async () => {
    let transactionOpen = false;
    let askedInsideTheTransaction = 0;
    let asked = 0;
    /** Never answers, and honours the abort so the pass finishes on its timeout. */
    const blackHole: typeof fetch = (_url, init) => {
      asked += 1;
      if (transactionOpen) askedInsideTheTransaction += 1;
      return new Promise((_resolve, reject) => {
        const signal = (init as RequestInit | undefined)?.signal;
        const timer = setTimeout(() => reject(new Error('the provider never answered')), 120_000);
        signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new Error('aborted'));
        });
      });
    };

    const before = await t.db.tenant(ws, (tx) => listJudgments(tx, { limit: 500 }));
    let pairs: ShadowPair[] = [];
    const started = Date.now();
    transactionOpen = true;
    const report = await t.db.tenant(ws, (tx) =>
      matchIdentities(tx, 'all', {
        onJudgmentPairs: (p) => {
          pairs = p;
        },
      }),
    );
    transactionOpen = false;
    const held = Date.now() - started;

    // The match committed, with its review items, and it asked nobody anything.
    expect(askedInsideTheTransaction).toBe(0);
    expect(report.review.kept + report.review.updated).toBeGreaterThan(0);
    expect(pairs.length).toBeGreaterThan(0);
    /*
     * One attempt takes six seconds under the shipped policy; a whole call
     * takes two attempts plus a capped wait. Ten seconds allows for a loaded
     * machine while remaining below that retry cycle.
     */
    expect(held).toBeLessThan(10_000);

    // And the pass that follows the commit still cannot fail anything.
    const judged = await runShadowJudgments(t.db, ws, pairs, {
      providerOptions: { fetch: blackHole, timeoutMs: 50, sleep: () => Promise.resolve() },
    });
    expect(asked).toBeGreaterThan(0);
    expect(judged?.judged).toBe(0);
    expect(judged?.failures).toBeGreaterThan(0);
    const after = await t.db.tenant(ws, (tx) => listJudgments(tx, { limit: 500 }));
    expect(after.judgments).toHaveLength(before.judgments.length);
  }, 120_000);

  it('asks nothing once the cap is spent, and the match is unchanged', async () => {
    vi.stubEnv('OCMGR_JUDGMENT_CAP_CALLS', '0');
    const server = await fakeJudgmentServer(answering(0.99));
    try {
      const report = await matchAndJudge({ fetch: server.fetch, timeoutMs: 30_000 });
      expect(report.judgments).toBeUndefined();
      expect(server.requests).toHaveLength(0);
      const rows = await t.db.tenant(ws, (tx) => listJudgments(tx, { limit: 200 }));
      expect(rows.judgments).toHaveLength(40);
    } finally {
      await server.close();
      await connect(10);
    }
  }, 120_000);

  /**
   * Each pair gets its own probability and one gets no answer, so the test
   * checks judgment ordering and the fallback. A provider outage must not
   * put the pairs it missed at the top.
   */
  it('orders by the probability, and puts a pair nobody asked about last', async () => {
    // A twenty-first person, matched with the pass switched off, so their
    // review item exists and no judgment about it does.
    await seed(21);
    await t.db.tenant(ws, (tx) => matchIdentities(tx, 'all'));

    let n = 0;
    const server = await fakeJudgmentServer((_req, body) => ({
      body: {
        model: 'jev-1.13.0',
        answers: Object.fromEntries(
          Object.keys((body as { questions: Record<string, unknown> }).questions).map((id) => {
            n += 1;
            return [id, { type: 'noul', noul: Math.round((0.1 + n * 0.03) * 100) / 100 }];
          }),
        ),
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    }));
    try {
      // Ask about twenty of the twenty-one pairs, so exactly one has no answer.
      let pairs: ShadowPair[] = [];
      await t.db.tenant(ws, (tx) =>
        matchIdentities(tx, 'all', {
          onJudgmentPairs: (p) => {
            pairs = p.slice(0, 20);
          },
        }),
      );
      expect(pairs).toHaveLength(20);
      await runShadowJudgments(t.db, ws, pairs, {
        providerOptions: { fetch: server.fetch, timeoutMs: 30_000 },
      });

      const sorted = await t.db.tenant(ws, (tx) => loadReviewQueue(tx, { limit: 50, sort: 'jev' }));
      const probabilities = sorted.items.map((i) => i.judgment?.probability);
      // Descending among the judged, and the unjudged one is last.
      const judged = probabilities.filter((p): p is number => p !== undefined);
      expect(judged.length).toBeGreaterThan(1);
      expect([...judged].sort((x, y) => y - x)).toEqual(judged);
      expect(probabilities.slice(judged.length).every((p) => p === undefined)).toBe(true);
      // The same items as the ordinary queue, with the same scores: a sort.
      const plain = await t.db.tenant(ws, (tx) => loadReviewQueue(tx, { limit: 50 }));
      expect(sorted.items.map((i) => i.id).sort()).toEqual(plain.items.map((i) => i.id).sort());
    } finally {
      await server.close();
    }
  }, 120_000);

  it('notifies once when three consecutive failures open the breaker', async () => {
    const originalWorkspace = ws;
    ws = await seedWorkspace(t.system);
    try {
      await seed(46);
      await connect(100);
      let pairs: ShadowPair[] = [];
      await t.db.tenant(ws, (tx) =>
        matchIdentities(tx, 'all', {
          onJudgmentPairs: (p) => {
            pairs = p;
          },
        }),
      );
      expect(pairs).toHaveLength(46);
      const error = new JudgmentError('network');
      const ask = vi.fn().mockRejectedValue(error);
      const onBreak = vi.fn();
      const report = await runShadowJudgments(t.db, ws, pairs, {
        provider: {
          id: 'jev',
          capCalls: 100,
          provider: { id: 'jev', model: 'jev-test', ask, verify: async () => true },
        },
        onBreak,
      });
      expect(report).toMatchObject({ calls: 3, failures: 3, breakerOpen: true, unasked: 46 });
      expect(ask).toHaveBeenCalledTimes(3);
      expect(onBreak).toHaveBeenCalledExactlyOnceWith(error);
    } finally {
      ws = originalWorkspace;
    }
  });

  it.each(['off', 'lowered cap'] as const)(
    'stops new calls when judgment is %s during a pass',
    async (change) => {
      const originalWorkspace = ws;
      ws = await seedWorkspace(t.system);
      const server = await fakeJudgmentServer(answering(0.91));
      try {
        await seed(20);
        await connect(10);
        const report = await matchAndJudge({
          timeoutMs: 30_000,
          fetch: async (url, init) => {
            const response = await server.fetch(url, init);
            if (server.requests.length === 1) {
              // The workspace opting out, or the operator lowering the
              // instance cap, between two calls of one pass.
              if (change === 'off')
                await t.db.tenant(ws, (tx) => setWorkspaceSettings(tx, { judgmentEnabled: false }));
              else vi.stubEnv('OCMGR_JUDGMENT_CAP_CALLS', '1');
            }
            return response;
          },
        });
        expect(server.requests).toHaveLength(1);
        expect(report.judgments).toMatchObject({ calls: 1, judged: 15, unasked: 5 });
      } finally {
        await server.close();
        ws = originalWorkspace;
      }
    },
  );

  /**
   * A grey area larger than one run’s budget must advance. Reuse comes first
   * and the budget counts only new questions; otherwise repeated runs would
   * keep reusing the same best-first pairs and never reach those past the cut.
   */
  it('asks the next run about the pairs the first run could not reach', async () => {
    const originalWorkspace = ws;
    ws = await seedWorkspace(t.system);
    const server = await fakeJudgmentServer(answering(0.6));
    try {
      /*
       * Statistics deliberately predate this workspace. The planner can estimate
       * one row for a workspace no ANALYZE has seen, because its most-common-values
       * list accounts for the existing rows. Analysing here makes that estimate
       * deterministic, exposing statements that become quadratic under it.
       */
      await t.superuser.query('analyze');
      await seed(700);
      await connect(100);
      const collect = async (): Promise<ShadowPair[]> => {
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
      const asked = async (): Promise<Set<string>> => {
        const rows = await t.db.tenant(ws, (tx) => tx.select().from(schema.judgments));
        return new Set(rows.map((r) => `${r.aIdentityId}|${r.bIdentityId}`));
      };
      const options = { providerOptions: { fetch: server.fetch, timeoutMs: 30_000 } };

      // Every grey pair is handed over; the budget is not the match's to apply.
      const first = await collect();
      expect(first.length).toBeGreaterThanOrEqual(700);
      const one = await runShadowJudgments(t.db, ws, first, options);
      expect(one).toMatchObject({ reused: 0, judged: MAX_JUDGMENT_PAIRS_PER_RUN, calls: 40 });
      expect(one?.unasked).toBe(first.length - MAX_JUDGMENT_PAIRS_PER_RUN);
      const afterOne = await asked();
      expect(afterOne.size).toBe(MAX_JUDGMENT_PAIRS_PER_RUN);

      // The same evidence, so the first run's six hundred are reused and the
      // budget goes to the rest.
      const second = await collect();
      expect(second).toHaveLength(first.length);
      const rest = first.length - MAX_JUDGMENT_PAIRS_PER_RUN;
      const two = await runShadowJudgments(t.db, ws, second, options);
      expect(two).toMatchObject({
        reused: MAX_JUDGMENT_PAIRS_PER_RUN,
        judged: rest,
        calls: Math.ceil(rest / 15),
        unasked: 0,
      });
      const afterTwo = await asked();
      expect(afterTwo.size).toBe(first.length);
      const newlyAsked = [...afterTwo].filter((k) => !afterOne.has(k));
      expect(newlyAsked).toHaveLength(rest);

      // And a third run has nothing left to ask.
      const three = await runShadowJudgments(t.db, ws, await collect(), options);
      expect(three).toMatchObject({ reused: first.length, judged: 0, calls: 0 });
    } finally {
      await server.close();
      ws = originalWorkspace;
    }
  }, 300_000);

  /**
   * A changed model must be asked again even when the evidence is unchanged.
   * A pinned version must match the requested model or the answer’s version;
   * an alias uses the version in the workspace’s newest alias answer.
   */
  it('asks again when the configured model changes, and follows an alias', async () => {
    const originalWorkspace = ws;
    ws = await seedWorkspace(t.system);
    let reports = 'jev-1.12.0';
    // Answers under whichever version the test says the model resolved to.
    const server = await fakeJudgmentServer((_req, body) => ({
      body: {
        model: reports,
        answers: Object.fromEntries(
          Object.keys((body as { questions: Record<string, unknown> }).questions).map((id) => [
            id,
            { type: 'noul', noul: 0.7 },
          ]),
        ),
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    }));
    const pin = async (model: string | undefined): Promise<void> => {
      vi.stubEnv('TYPESAFE_JUDGMENT_MODEL', model ?? 'jev-latest');
    };
    const run = async () => {
      let pairs: ShadowPair[] = [];
      await t.db.tenant(ws, (tx) =>
        matchIdentities(tx, 'all', {
          onJudgmentPairs: (p) => {
            pairs = p;
          },
        }),
      );
      return runShadowJudgments(t.db, ws, pairs, {
        providerOptions: { fetch: server.fetch, timeoutMs: 30_000 },
      });
    };
    try {
      await seed(5);
      await connect(100);

      await pin('jev-1.12.0');
      const first = await run();
      const n = first?.judged ?? 0;
      expect(n).toBeGreaterThan(0);
      expect(first).toMatchObject({ reused: 0, judged: n });
      expect(await run()).toMatchObject({ reused: n, judged: 0, calls: 0 });
      // The request names the pinned version, not the alias.
      expect((server.requests.at(-1)?.body as { model?: string } | undefined)?.model).toBe(
        'jev-1.12.0',
      );

      // A new pin, the same evidence: every pair is asked again.
      await pin('jev-1.13.0');
      reports = 'jev-1.13.0';
      expect(await run()).toMatchObject({ reused: 0, judged: n, model: 'jev-1.13.0' });
      expect(await run()).toMatchObject({ reused: n, judged: 0, calls: 0 });

      // Nothing has been asked under the alias yet. A pinned answer says nothing
      // about it, so every pair is asked once under the alias, then reused.
      await pin(undefined);
      expect(await run()).toMatchObject({ reused: 0, judged: n, model: 'jev-1.13.0' });
      expect(await run()).toMatchObject({ reused: n, judged: 0, calls: 0 });

      // The alias moves: once the workspace's newest answer says so, every pair
      // answered by the older version is asked again.
      reports = 'jev-1.14.0';
      await t.db.tenant(ws, async (tx) => {
        const [row] = await tx.select().from(schema.judgments).limit(1);
        if (row === undefined) throw new Error('no judgment');
        await tx.insert(schema.judgments).values({
          aIdentityId: row.aIdentityId,
          bIdentityId: row.bIdentityId,
          provider: 'jev',
          model: 'jev-1.14.0',
          question: 'same_person',
          probability: 0.5,
          stateHash: 'about other evidence',
        });
      });
      expect(await run()).toMatchObject({ reused: 0, judged: n, model: 'jev-1.14.0' });
      expect(await run()).toMatchObject({ reused: n, judged: 0, calls: 0 });
    } finally {
      await server.close();
      ws = originalWorkspace;
    }
  }, 120_000);

  /**
   * A quiet workspace must notice an alias move. Its current version can
   * only be learned by asking. Past a week since the newest answer, a run
   * with no new question probes one pair, allowing the next run to refresh
   * answers from a different version.
   */
  it('probes a quiet alias, so a move is noticed without any new evidence', async () => {
    const originalWorkspace = ws;
    ws = await seedWorkspace(t.system);
    let reports = 'jev-1.13.0';
    const server = await fakeJudgmentServer((_req, body) => ({
      body: {
        model: reports,
        answers: Object.fromEntries(
          Object.keys((body as { questions: Record<string, unknown> }).questions).map((id) => [
            id,
            { type: 'noul', noul: 0.7 },
          ]),
        ),
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    }));
    const start = Date.now();
    const day = 24 * 60 * 60 * 1000;
    const run = async (days: number) => {
      let pairs: ShadowPair[] = [];
      await t.db.tenant(ws, (tx) =>
        matchIdentities(tx, 'all', {
          onJudgmentPairs: (p) => {
            pairs = p;
          },
        }),
      );
      return runShadowJudgments(t.db, ws, pairs, {
        now: new Date(start + days * day),
        providerOptions: { fetch: server.fetch, timeoutMs: 30_000 },
      });
    };
    try {
      await seed(5);
      // No model in the connection's config: the alias.
      await connect(100);

      const first = await run(0);
      const n = first?.judged ?? 0;
      expect(n).toBeGreaterThan(1);
      expect(first).toMatchObject({ reused: 0, model: 'jev-1.13.0' });
      expect((server.requests.at(-1)?.body as { model?: string } | undefined)?.model).toBe(
        'jev-latest',
      );
      expect(await run(1)).toMatchObject({ reused: n, judged: 0, calls: 0 });

      // The alias moves. Inside the week nothing is asked: that is the lag the
      // design accepts in exchange for not paying twice.
      reports = 'jev-1.14.0';
      expect(await run(6)).toMatchObject({ reused: n, judged: 0, calls: 0 });

      // Past it, one pair is asked although its evidence has not moved, and
      // the answer says which version the alias means now.
      expect(await run(8)).toMatchObject({
        reused: n - 1,
        judged: 1,
        calls: 1,
        model: 'jev-1.14.0',
      });
      // So the next run asks about everything the old version answered…
      expect(await run(8.1)).toMatchObject({ reused: 1, judged: n - 1, model: 'jev-1.14.0' });
      // …and the one after has nothing to ask, and no reason to probe.
      expect(await run(8.2)).toMatchObject({ reused: n, judged: 0, calls: 0 });
    } finally {
      await server.close();
      ws = originalWorkspace;
    }
  }, 120_000);

  /*
   * The run's `model` is the last call's version, which is a label and not a
   * description when the alias moved between two calls. Twenty
   * pairs are two calls; the second answers as the next version.
   */
  it('reports every version that answered when the alias moves between calls', async () => {
    const originalWorkspace = ws;
    ws = await seedWorkspace(t.system);
    const versions = ['jev-1.13.0', 'jev-1.14.0'];
    let call = 0;
    const server = await fakeJudgmentServer((_req, body) => ({
      body: {
        model: versions[Math.min(call++, versions.length - 1)],
        answers: Object.fromEntries(
          Object.keys((body as { questions: Record<string, unknown> }).questions).map((id) => [
            id,
            { type: 'noul', noul: 0.7 },
          ]),
        ),
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    }));
    try {
      await seed(20);
      await connect(10);
      const report = await matchAndJudge({ fetch: server.fetch, timeoutMs: 30_000 });
      expect(report.judgments).toMatchObject({ calls: 2, judged: 20, model: 'jev-1.14.0' });
      expect(report.judgments?.models).toEqual(['jev-1.13.0', 'jev-1.14.0']);
      // Each row carries the version that gave it.
      const rows = await t.db.tenant(ws, (tx) => listJudgments(tx, { limit: 50 }));
      expect(new Set(rows.judgments.map((r) => r.model))).toEqual(new Set(versions));
    } finally {
      await server.close();
      ws = originalWorkspace;
    }
  }, 120_000);

  it('shows a judgment on `explain_link`, and clears it when the member is erased', async () => {
    /*
     * Choose an identity the judgment actually concerns. An unordered
     * `limit(1)` could select an unjudged identity and erase nothing.
     */
    const member = await t.db.tenant(ws, async (tx) => {
      const [judgment] = await tx.select().from(schema.judgments).limit(1);
      if (judgment === undefined) throw new Error('no judgment to erase');
      const [row] = await tx
        .select()
        .from(schema.identities)
        .where(eq(schema.identities.id, judgment.aIdentityId))
        .limit(1);
      return row?.memberId ?? row?.id ?? '';
    });
    const explained = await t.db.tenant(ws, (tx) => explainMember(tx, member));
    // The pairs here are all in the queue rather than linked, so the judgment
    // travels with the review item; a linked pair carries it on the link.
    expect(explained.openReviewItems.length + explained.links.length).toBeGreaterThan(0);

    const erased = await redactMember(t.db, ws, {
      memberId: member,
      actor: { type: 'user', id: 'tester' },
      reason: 'erasure request',
    });
    expect(erased.judgments).toBeGreaterThan(0);
    const rows = await t.db.tenant(ws, (tx) => listJudgments(tx, { limit: 200 }));
    const redacted = rows.judgments.filter((r) => r.redacted);
    expect(redacted.length).toBe(erased.judgments);
    // The probability stays, as a review item's score does; what goes is the
    // hash of the evidence it was about.
    expect(redacted[0]?.probability).toBeGreaterThan(0);
  }, 120_000);
});
