/**
 * The calibration report over the fixture and a workspace’s own decisions,
 * and the promise that it writes nothing.
 */
import { randomBytes } from 'node:crypto';
import type { IdentityFragment, ObservationField } from '@ocmgr/core';
import { link, schema } from '@ocmgr/db';
import { FAKE_ENV, MAX_STATE_CHARS, pairStateHash } from '@ocmgr/judgment';
import { eq, isNull } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  linkMeta,
  memberOf,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import { fakeJudgmentServer } from '../../judgment/test/server.js';
import {
  evaluateJudgment,
  ingest,
  JudgmentProviderUnavailableError,
  matchIdentities,
  mergeMembers,
  pairSubject,
  rebuildKeys,
  redactMember,
  refreshKeyCounts,
  resolveReviewItem,
  setWorkspaceSettings,
  unmergeLink,
} from '../src/index.js';
import { activitySummaries } from '../src/judgment.js';

const T0 = '2026-09-01T00:00:00.000Z';
const FAKE = { [FAKE_ENV]: '1' } as NodeJS.ProcessEnv;

function frag(
  source: 'csv' | 'slack',
  connectionId: string,
  externalId: string,
  field: ObservationField,
  value: string,
  ingestRunId: string,
): IdentityFragment {
  return {
    source,
    connectionId,
    externalId,
    field,
    value,
    verified: false,
    observedAt: T0,
    ingestRunId,
  };
}

describe.skipIf(databaseUrl() === null)('evaluate_judgment', () => {
  let t: TestDatabase;
  let ws: string;
  let pair: { a: string; b: string };

  let masterKeys: string | undefined;

  beforeAll(async () => {
    masterKeys = process.env.OCMGR_MASTER_KEYS;
    process.env.OCMGR_MASTER_KEYS = `test:${randomBytes(32).toString('base64')}`;
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      // A CSV side, so the pair is *forced* to review by ADR 0008 however
      // confident the score is: this suite needs a decided review item, not a
      // particular probability.
      const gh = await seedConnection(tx, 'csv');
      const sl = await seedConnection(tx, 'slack');
      const ghRun = await seedIngestRun(tx, gh);
      const slRun = await seedIngestRun(tx, sl);
      await ingest(tx, {
        connectionId: gh,
        ingestRunId: ghRun,
        fragments: [
          frag('csv', gh, 'ada', 'handle', 'adalovelace', ghRun),
          frag('csv', gh, 'ada', 'name', 'Ada Lovelace', ghRun),
          frag('csv', gh, 'ada', 'company', 'Analytical Engines', ghRun),
          frag('csv', gh, 'ada', 'email', 'ada@analytical.example', ghRun),
        ],
        activities: [],
      });
      await ingest(tx, {
        connectionId: sl,
        ingestRunId: slRun,
        fragments: [
          frag('slack', sl, 'U1', 'handle', 'adalovelace', slRun),
          frag('slack', sl, 'U1', 'name', 'Ada Lovelace', slRun),
          frag('slack', sl, 'U1', 'email', 'ada@analytical.example', slRun),
        ],
        activities: [],
      });
      await rebuildKeys(tx, 'all');
      await refreshKeyCounts(tx);
      await matchIdentities(tx, 'all');
      const [item] = await tx.select().from(schema.reviewItems).limit(1);
      if (item === undefined) throw new Error('the fixture pair did not reach the review queue');
      pair = { a: item.aIdentityId, b: item.bIdentityId };
      await resolveReviewItem(tx, {
        reviewItemId: item.id,
        decision: 'merge',
        actor: { type: 'user', id: 'tester' },
      });
    });
  }, 300_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await t?.close();
    if (masterKeys === undefined) delete process.env.OCMGR_MASTER_KEYS;
    else process.env.OCMGR_MASTER_KEYS = masterKeys;
  });

  it('refuses when no provider is configured, and names what to do', async () => {
    await expect(evaluateJudgment(t.db, ws, { source: 'decisions' })).rejects.toBeInstanceOf(
      JudgmentProviderUnavailableError,
    );
  });

  it('refuses the stand-in without its environment guard', async () => {
    await expect(evaluateJudgment(t.db, ws, { provider: 'fake' }, { env: {} })).rejects.toThrow(
      'test double',
    );
  });

  it('reports a calibration table over the workspace’s own decisions', async () => {
    const report = await evaluateJudgment(t.db, ws, { provider: 'fake' }, { env: FAKE });
    expect(report.source).toBe('decisions');
    expect(report.provider).toBe('fake');
    expect(report.pairs).toBe(1);
    expect(report.judged).toBe(1);
    expect(report.labels).toEqual({ same: 1, different: 0 });
    expect(report.buckets.reduce((n, b) => n + b.pairs, 0)).toBe(1);
    expect(report.calls).toBe(1);
    expect(report.note).toContain('nothing in this release acts on a judgment');
    // The table says whether any labelled state reached the limit.
    expect(report.truncation).toMatchObject({
      limit: MAX_STATE_CHARS,
      states: 1,
      overLimit: 0,
      rate: 0,
      splitCalls: 0,
    });
    expect(report.truncation.largest).toBeGreaterThan(0);
  });

  /**
   * The stand-in writes nothing whatever, which is a weaker claim than it
   * looks: `evaluateJudgment` skips `reserve` for the fake, so this run is the
   * one run that cannot write the meter row. The claim that matters — nothing
   * in the *graph* moves for a real provider either — is made against the HTTP
   * provider below.
   */
  it('writes nothing at all', async () => {
    const before = await t.db.tenant(ws, async (tx) => ({
      judgments: (await tx.select().from(schema.judgments)).length,
      usage: (await tx.select().from(schema.judgmentUsage)).length,
      observations: (await tx.select().from(schema.observations)).length,
      links: (await tx.select().from(schema.links)).length,
      review: (await tx.select().from(schema.reviewItems)).length,
      audit: (await tx.select().from(schema.auditEvents)).length,
    }));
    await evaluateJudgment(t.db, ws, { provider: 'fake' }, { env: FAKE });
    const after = await t.db.tenant(ws, async (tx) => ({
      judgments: (await tx.select().from(schema.judgments)).length,
      usage: (await tx.select().from(schema.judgmentUsage)).length,
      observations: (await tx.select().from(schema.observations)).length,
      links: (await tx.select().from(schema.links)).length,
      review: (await tx.select().from(schema.reviewItems)).length,
      audit: (await tx.select().from(schema.auditEvents)).length,
    }));
    expect(after).toEqual(before);
  });

  it('withholds contact-bearing raw activity types before truncating summary keys', async () => {
    const workspace = await seedWorkspace(t.system);
    await t.db.tenant(workspace, async (tx) => {
      const connection = await seedConnection(tx, 'generic');
      const run = await seedIngestRun(tx, connection);
      const types = [
        'post_created',
        'ada@example.com',
        `${'x'.repeat(62)} ada@example.com`,
        'Call +44 20 7946 0958',
      ];
      await ingest(tx, {
        connectionId: connection,
        ingestRunId: run,
        fragments: [],
        activities: types.map((type, n) => ({
          source: 'generic',
          connectionId: connection,
          externalId: `activity-${n}`,
          identityExternalId: 'account',
          type,
          occurredAt: T0,
          payload: {},
        })),
      });
      const [identity] = await tx.select().from(schema.identities);
      if (!identity) throw new Error('Missing identity');
      expect((await activitySummaries(tx, [identity.id])).get(identity.id)).toEqual({
        post_created: 1,
      });
    });
  });

  it('reads a stored shadow answer instead of paying for it again', async () => {
    const identities = await t.db.tenant(ws, (tx) => tx.select().from(schema.identities));
    const byId = new Map(identities.map((i) => [i.id, i]));
    const item = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx.select().from(schema.reviewItems).limit(1);
      return row;
    });
    const decision = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .select()
        .from(schema.matchDecisions)
        .where(eq(schema.matchDecisions.reviewItemId, item?.id ?? ''))
        .limit(1);
      return row;
    });
    const loaded = await t.db.tenant(ws, async (tx) => {
      const { loadIdentities } = await import('../src/load.js');
      return loadIdentities(tx, [pair.a, pair.b]);
    });
    const a = loaded.find((i) => i.id === pair.a);
    const b = loaded.find((i) => i.id === pair.b);
    if (a === undefined || b === undefined || decision === undefined) throw new Error('no pair');
    const subject = pairSubject(
      a,
      b,
      decision.breakdown as never,
      new Map([
        [a.id, {}],
        [b.id, {}],
      ]),
    );
    await t.db.tenant(ws, (tx) =>
      tx.insert(schema.judgments).values({
        aIdentityId: pair.a <= pair.b ? pair.a : pair.b,
        bIdentityId: pair.a <= pair.b ? pair.b : pair.a,
        provider: 'fake',
        model: 'fake-0',
        question: 'same_person',
        probability: 0.42,
        stateHash: pairStateHash(subject),
      }),
    );
    expect(byId.size).toBe(2);
    const report = await evaluateJudgment(t.db, ws, { provider: 'fake' }, { env: FAKE });
    expect(report.reused).toBe(1);
    expect(report.calls).toBe(0);
    expect(report.buckets[4]?.pairs).toBe(1);

    // …unless the caller says the evidence should be asked about again.
    const again = await evaluateJudgment(
      t.db,
      ws,
      { provider: 'fake', refresh: true },
      { env: FAKE },
    );
    expect(again.reused).toBe(0);
    expect(again.calls).toBe(1);
  });

  /**
   * The model is part of what a stored answer is about. An
   * answer about the same evidence from another model, or another provider,
   * is a number this model did not give, and scoring it as this model's would
   * make the calibration table about somebody else.
   */
  it('asks again when the stored answer came from another model or provider', async () => {
    const loaded = await t.db.tenant(ws, async (tx) => {
      const { loadIdentities } = await import('../src/load.js');
      return loadIdentities(tx, [pair.a, pair.b]);
    });
    const decision = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx.select().from(schema.matchDecisions).limit(1);
      return row;
    });
    const a = loaded.find((i) => i.id === pair.a);
    const b = loaded.find((i) => i.id === pair.b);
    if (a === undefined || b === undefined || decision === undefined) throw new Error('no pair');
    const [x, y] = a.id <= b.id ? [a, b] : [b, a];
    const hash = pairStateHash(
      pairSubject(
        x,
        y,
        decision.breakdown as never,
        new Map([
          [a.id, {}],
          [b.id, {}],
        ]),
      ),
    );
    // These rows must sort after answers written by the live evaluator.
    const future = (days: number) => new Date(Date.now() + days * 86400_000);
    const store = (provider: 'jev' | 'fake', model: string, createdAt: Date) =>
      t.db.tenant(ws, (tx) =>
        tx.insert(schema.judgments).values({
          aIdentityId: x.id,
          bIdentityId: y.id,
          provider,
          model,
          question: 'same_person',
          probability: 0.42,
          stateHash: hash,
          createdAt,
        }),
      );

    // The same evidence, the same provider, another model: asked again.
    await store('fake', 'fake-older', future(1));
    const model = await evaluateJudgment(t.db, ws, { provider: 'fake' }, { env: FAKE });
    expect(model.reused).toBe(0);
    expect(model.calls).toBe(1);

    // The same evidence, another provider: asked again too.
    await store('jev', 'fake-0', future(2));
    const provider = await evaluateJudgment(t.db, ws, { provider: 'fake' }, { env: FAKE });
    expect(provider.reused).toBe(0);
    expect(provider.calls).toBe(1);

    // And the rule is not "never reuse": the stand-in's own model still stands.
    await store('fake', 'fake-0', future(3));
    const same = await evaluateJudgment(t.db, ws, { provider: 'fake' }, { env: FAKE });
    expect(same.reused).toBe(1);
    expect(same.calls).toBe(0);
  });

  it('runs over the fixture with no workspace data at all', async () => {
    const report = await evaluateJudgment(
      t.db,
      ws,
      { source: 'fixture', provider: 'fake', humans: 2000, seed: '7', noise: 'high', limit: 60 },
      { env: FAKE },
    );
    expect(report.source).toBe('fixture');
    expect(report.pairs).toBe(60);
    expect(report.judged).toBe(60);
    expect(report.calls).toBe(4);
    expect(report.labels.same + report.labels.different).toBe(60);
    // The review band is where both answers live, which is what makes a
    // calibration table mean anything.
    expect(report.labels.same).toBeGreaterThan(0);
    expect(report.labels.different).toBeGreaterThan(0);
    expect(report.auc).not.toBeNull();
    expect(report.brier).not.toBeNull();
    expect(report.thresholds.length).toBeGreaterThan(0);
    // The gate column is the matcher's own behaviour on those pairs, which is
    // what the assist column is measured against.
    expect(report.gate.links).toBeGreaterThan(0);
    const same = await evaluateJudgment(
      t.db,
      ws,
      { source: 'fixture', provider: 'fake', humans: 2000, seed: '7', noise: 'high', limit: 60 },
      { env: FAKE },
    );
    expect(JSON.stringify({ ...same, generatedAt: '' })).toBe(
      JSON.stringify({ ...report, generatedAt: '' }),
    );
  }, 120_000);

  it('uses the configured provider over HTTP, and spends the monthly cap', async () => {
    const server = await fakeJudgmentServer((_req, body) => ({
      body: {
        model: 'jev-1.13.0',
        answers: Object.fromEntries(
          Object.keys((body as { questions: Record<string, unknown> }).questions).map((id) => [
            id,
            { type: 'noul', noul: 0.77 },
          ]),
        ),
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    }));
    try {
      vi.stubEnv('TYPESAFE_API_KEY', 'test-key');
      vi.stubEnv('OCMGR_JUDGMENT_CAP_CALLS', '5');
      await t.db.tenant(ws, (tx) => setWorkspaceSettings(tx, { judgmentEnabled: true }));
      const graph = await t.db.tenant(ws, async (tx) => ({
        judgments: (await tx.select().from(schema.judgments)).length,
        observations: (await tx.select().from(schema.observations)).length,
        links: (await tx.select().from(schema.links)).length,
        review: (await tx.select().from(schema.reviewItems)).length,
        decisions: (await tx.select().from(schema.matchDecisions)).length,
        members: (await tx.select().from(schema.members)).length,
        identities: (await tx.select().from(schema.identities)).length,
      }));
      const report = await evaluateJudgment(
        t.db,
        ws,
        { refresh: true },
        { fetch: server.fetch, now: new Date('2026-09-18T00:00:00.000Z') },
      );
      expect(report.provider).toBe('jev');
      expect(report.model).toBe('jev-1.13.0');
      expect(report.judged).toBe(1);
      expect(server.requests[0]?.authorization).toBe('Bearer test-key');
      const sent = server.requests[0]?.body as { state: unknown } | undefined;
      const state = JSON.stringify(sent?.state);
      expect(state).not.toContain('ada@analytical.example');
      expect(state).toContain('analytical.example');
      const usage = await t.db.tenant(ws, (tx) => tx.select().from(schema.judgmentUsage));
      expect(usage).toHaveLength(1);
      expect(usage[0]).toMatchObject({ provider: 'jev', month: '2026-09', calls: 1, cap: 5 });
      /*
       * The stand-in skips `reserve`, so only the real provider can establish
       * that a paid call moves the meter by one without changing any graph table.
       */
      expect(graph).toEqual(
        await t.db.tenant(ws, async (tx) => ({
          judgments: (await tx.select().from(schema.judgments)).length,
          observations: (await tx.select().from(schema.observations)).length,
          links: (await tx.select().from(schema.links)).length,
          review: (await tx.select().from(schema.reviewItems)).length,
          decisions: (await tx.select().from(schema.matchDecisions)).length,
          members: (await tx.select().from(schema.members)).length,
          identities: (await tx.select().from(schema.identities)).length,
        })),
      );
    } finally {
      await server.close();
      await t.db.tenant(ws, (tx) => setWorkspaceSettings(tx, { judgmentEnabled: false }));
    }
  });

  it('withholds malformed email domains carrying contacts from the provider HTTP payload', async () => {
    const workspace = await seedWorkspace(t.system);
    const contacts = ['x@+442079460958.example.com', 'x@ada%40example.com'];
    await t.db.tenant(workspace, async (tx) => {
      for (const [n, source] of (['csv', 'slack'] as const).entries()) {
        const connection = await seedConnection(tx, source);
        const run = await seedIngestRun(tx, connection);
        await ingest(tx, {
          connectionId: connection,
          ingestRunId: run,
          fragments: [
            frag(source, connection, 'ada', 'handle', 'adalovelace', run),
            frag(source, connection, 'ada', 'name', 'Ada Lovelace', run),
            frag(source, connection, 'ada', 'company', 'Analytical Engines', run),
            frag(source, connection, 'ada', 'email', contacts[n] as string, run),
          ],
          activities: [],
        });
      }
      const stored = await tx.select().from(schema.observations);
      expect(
        stored
          .filter((o) => o.field === 'email')
          .map((o) => o.valueNorm)
          .sort(),
      ).toEqual([...contacts].sort());
      await rebuildKeys(tx, 'all');
      await refreshKeyCounts(tx);
      await matchIdentities(tx, 'all');
      const [item] = await tx.select().from(schema.reviewItems);
      expect(item).toBeDefined();
      if (!item) throw new Error('Expected a review pair');
      await resolveReviewItem(tx, {
        reviewItemId: item.id,
        decision: 'merge',
        actor: { type: 'user', id: 'tester' },
      });
      await setWorkspaceSettings(tx, { judgmentEnabled: true });
    });
    const server = await fakeJudgmentServer((_req, body) => ({
      body: {
        model: 'jev-1.13.0',
        answers: Object.fromEntries(
          Object.keys(body.questions as Record<string, unknown>).map((id) => [
            id,
            { type: 'noul', noul: 0.77 },
          ]),
        ),
      },
    }));
    try {
      vi.stubEnv('TYPESAFE_API_KEY', 'test-key');
      vi.stubEnv('OCMGR_JUDGMENT_CAP_CALLS', '5');
      const result = await evaluateJudgment(
        t.db,
        workspace,
        { refresh: true },
        { fetch: server.fetch },
      );
      expect(result.judged).toBe(1);
      expect(server.requests).toHaveLength(1);
      const state = JSON.stringify(server.requests[0]?.body.state);
      expect(state).toContain('Ada Lovelace');
      expect(state).not.toContain('+442079460958');
      expect(state).not.toContain('ada%40example.com');
      expect(state).not.toContain('email_domain');
    } finally {
      await server.close();
    }
  });

  /**
   * A workspace with two decided pairs, each forced to review by its CSV side,
   * and a Jev connection configured with `config`. Returns each pair, ordered,
   * with the hash of the state the eval will assemble for it.
   */
  const twoDecidedPairs = (
    ws2: string,
    config: Record<string, unknown> = {},
  ): Promise<{ a: string; b: string; hash: string }[]> =>
    t.db.tenant(ws2, async (tx) => {
      const csv = await seedConnection(tx, 'csv');
      const slack = await seedConnection(tx, 'slack');
      const csvRun = await seedIngestRun(tx, csv);
      const slackRun = await seedIngestRun(tx, slack);
      for (const [who, name] of [
        ['ada', 'Ada Lovelace'],
        ['grace', 'Grace Hopper'],
      ] as const) {
        await ingest(tx, {
          connectionId: csv,
          ingestRunId: csvRun,
          fragments: [
            frag('csv', csv, who, 'handle', who, csvRun),
            frag('csv', csv, who, 'name', name, csvRun),
            frag('csv', csv, who, 'email', `${who}@${who}.example`, csvRun),
          ],
          activities: [],
        });
        await ingest(tx, {
          connectionId: slack,
          ingestRunId: slackRun,
          fragments: [
            frag('slack', slack, `U-${who}`, 'handle', who, slackRun),
            frag('slack', slack, `U-${who}`, 'name', name, slackRun),
            frag('slack', slack, `U-${who}`, 'email', `${who}@${who}.example`, slackRun),
          ],
          activities: [],
        });
      }
      await rebuildKeys(tx, 'all');
      await refreshKeyCounts(tx);
      await matchIdentities(tx, 'all');
      const items = await tx.select().from(schema.reviewItems);
      expect(items).toHaveLength(2);
      for (const item of items) {
        await resolveReviewItem(tx, {
          reviewItemId: item.id,
          decision: 'merge',
          actor: { type: 'user', id: 'tester' },
        });
      }
      const { loadIdentities } = await import('../src/load.js');
      const decisions = await tx.select().from(schema.matchDecisions);
      const out: { a: string; b: string; hash: string }[] = [];
      for (const d of decisions) {
        const item = items.find((i) => i.id === d.reviewItemId);
        if (item === undefined) continue;
        const loaded = await loadIdentities(tx, [item.aIdentityId, item.bIdentityId]);
        const [x, y] = [...loaded].sort((p, q) => (p.id < q.id ? -1 : 1));
        if (x === undefined || y === undefined) throw new Error('no pair');
        out.push({
          a: x.id,
          b: y.id,
          hash: pairStateHash(
            pairSubject(
              x,
              y,
              d.breakdown as never,
              new Map([
                [x.id, {}],
                [y.id, {}],
              ]),
            ),
          ),
        });
      }
      expect(out).toHaveLength(2);
      vi.stubEnv('TYPESAFE_API_KEY', 'test-key');
      vi.stubEnv('OCMGR_JUDGMENT_CAP_CALLS', '100');
      vi.stubEnv(
        'TYPESAFE_JUDGMENT_MODEL',
        typeof config.model === 'string' ? config.model : 'jev-latest',
      );
      await setWorkspaceSettings(tx, { judgmentEnabled: true });
      return out;
    });

  it('limits distinct pairs after selecting the newest accept or reject for each', async () => {
    const workspace = await seedWorkspace(t.system);
    await twoDecidedPairs(workspace);
    await t.db.tenant(workspace, async (tx) => {
      const [item] = await tx.select().from(schema.reviewItems);
      if (!item) throw new Error('Expected a review pair');
      const base = {
        reviewItemId: item.id,
        score: item.score,
        breakdown: item.breakdown,
        actorType: 'user' as const,
      };
      // Both initial accepts share a transaction timestamp. Tie two later
      // labels as well, with the larger ID on the rejection.
      const createdAt = new Date(item.createdAt.getTime() + 1000);
      await tx.insert(schema.matchDecisions).values([
        { ...base, id: '00000000-0000-4000-8000-000000000001', decision: 'accept', createdAt },
        { ...base, id: '00000000-0000-4000-8000-000000000002', decision: 'reject', createdAt },
        { ...base, decision: 'skip', createdAt: new Date(createdAt.getTime() + 1000) },
      ]);
      await tx
        .update(schema.reviewItems)
        .set({ status: 'rejected' })
        .where(eq(schema.reviewItems.id, item.id));
    });
    const evaluate = (limit: number) =>
      evaluateJudgment(t.db, workspace, { provider: 'fake', limit }, { env: FAKE });
    expect((await evaluate(1)).labels).toEqual({ same: 0, different: 1 });
    expect((await evaluate(2)).labels).toEqual({ same: 1, different: 1 });
  });

  it('labels a pair by the answer that stands after a merge is undone', async () => {
    const workspace = await seedWorkspace(t.system);
    await twoDecidedPairs(workspace);
    const evaluate = async () =>
      (await evaluateJudgment(t.db, workspace, { provider: 'fake', limit: 10 }, { env: FAKE }))
        .labels;
    const undo = (allowRelink: boolean) =>
      t.db.tenant(workspace, async (tx) => {
        const [link] = await tx
          .select({ id: schema.links.id })
          .from(schema.links)
          .where(isNull(schema.links.removedAt))
          .limit(1);
        if (!link) throw new Error('Expected a link');
        await unmergeLink(tx, link.id, {
          by: { type: 'user', id: 'tester' },
          reason: 'two people',
          allowPinned: true,
          allowRelink,
        });
      });
    expect(await evaluate()).toEqual({ same: 2, different: 0 });
    await undo(false);
    expect(await evaluate()).toEqual({ same: 1, different: 1 });
    // Undone with leave to match again, the pair is undecided.
    await undo(true);
    expect(await evaluate()).toEqual({ same: 0, different: 1 });
  });

  it.each(['withdrawn', 'separated'])(
    'does not credit a later matcher link after an assertion was %s',
    async (how) => {
      const workspace = await seedWorkspace(t.system);
      await twoDecidedPairs(workspace);
      await t.db.tenant(workspace, async (tx) => {
        const [original] = await tx
          .select()
          .from(schema.links)
          .where(isNull(schema.links.removedAt))
          .limit(1);
        if (!original) throw new Error('Expected an accepted link');
        const { negativeGroupId } = await unmergeLink(tx, original.id, {
          by: userActor,
          reason: 'separate',
          allowPinned: true,
        });
        if (!negativeGroupId) throw new Error('Expected an assertion');
        if (how === 'withdrawn') {
          // Reproduce the stored result of a withdrawal without an override.
          await tx
            .update(schema.negativeAssertions)
            .set({ revokedAt: new Date() })
            .where(eq(schema.negativeAssertions.groupId, negativeGroupId));
        } else {
          const rep = await seedIdentity(tx, await seedConnection(tx), {
            memberCreatedAt: new Date('2020-01-01'),
          });
          const first = await mergeMembers(tx, {
            memberId: rep.memberId,
            otherMemberId: await memberOf(tx, original.aIdentityId),
            actor: userActor,
          });
          if (!first.linkId) throw new Error('Expected a representative link');
          const override = await mergeMembers(tx, {
            memberId: rep.memberId,
            otherMemberId: await memberOf(tx, original.bIdentityId),
            actor: userActor,
            overrideAssertion: true,
            reason: 'corrected',
          });
          expect(override.assertionsRevoked).toBe(1);
          await unmergeLink(tx, first.linkId, {
            by: userActor,
            allowPinned: true,
            allowRelink: true,
            reason: 'separate',
          });
          expect(await memberOf(tx, original.aIdentityId)).not.toBe(
            await memberOf(tx, original.bIdentityId),
          );
        }
        await link(tx, original.aIdentityId, original.bIdentityId, linkMeta());
        expect(await memberOf(tx, original.aIdentityId)).toBe(
          await memberOf(tx, original.bIdentityId),
        );
      });
      const report = await evaluateJudgment(t.db, workspace, { provider: 'fake' }, { env: FAKE });
      expect(report.labels).toEqual({ same: 1, different: 1 });
    },
  );

  it.each(['override', 'skip', 'stale'])('uses the answer after undo and %s', async (action) => {
    const workspace = await seedWorkspace(t.system);
    await twoDecidedPairs(workspace);
    await t.db.tenant(workspace, async (tx) => {
      const [link] = await tx
        .select()
        .from(schema.links)
        .where(isNull(schema.links.removedAt))
        .limit(1);
      if (!link) throw new Error('Expected a link');
      await unmergeLink(tx, link.id, {
        by: userActor,
        reason: 'undo',
        allowPinned: true,
        allowRelink: action !== 'override',
      });
      const [item] = await tx
        .select()
        .from(schema.reviewItems)
        .where(eq(schema.reviewItems.aIdentityId, link.aIdentityId));
      if (!item) throw new Error('Expected a review');
      if (action === 'override') {
        const merged = await mergeMembers(tx, {
          memberId: await memberOf(tx, item.aIdentityId),
          otherMemberId: await memberOf(tx, item.bIdentityId),
          overrideAssertion: true,
          reason: 'verified',
          actor: userActor,
        });
        expect(merged.assertionsRevoked).toBeGreaterThan(0);
      } else if (action === 'skip') {
        await resolveReviewItem(tx, { reviewItemId: item.id, decision: 'skip', actor: userActor });
      } else
        await tx
          .update(schema.reviewItems)
          .set({ status: 'stale' })
          .where(eq(schema.reviewItems.id, item.id));
    });
    const report = await evaluateJudgment(t.db, workspace, { provider: 'fake' }, { env: FAKE });
    expect(report.labels).toEqual({ same: action === 'override' ? 2 : 1, different: 0 });
  });

  /**
   * Under an alias, the table must describe the version that answers.
   * A stored answer only says what the alias meant when it was asked. A quiet
   * alias is probed, and answers from a different version are asked again, so
   * a run cannot silently score stale answers under the current version.
   */
  it('keeps an alias’s table about the version that answers now', async () => {
    const ws2 = await seedWorkspace(t.system);
    let reports = 'jev-1.14.0';
    const server = await fakeJudgmentServer((_req, body) => ({
      body: {
        model: reports,
        answers: Object.fromEntries(
          Object.keys((body as { questions: Record<string, unknown> }).questions).map((id) => [
            id,
            { type: 'noul', noul: 0.8 },
          ]),
        ),
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    }));
    const now = new Date('2026-09-20T00:00:00.000Z');
    const ago = (hours: number) => new Date(now.getTime() - hours * 60 * 60 * 1000);
    try {
      // Two decided pairs, each forced to review by its CSV side.
      const hashes = await twoDecidedPairs(ws2);
      const [one, two] = hashes as [(typeof hashes)[0], (typeof hashes)[0]];
      const store = (
        pair: { a: string; b: string; hash: string },
        model: string,
        createdAt: Date,
        hash = pair.hash,
      ) =>
        t.db.tenant(ws2, (tx) =>
          tx.insert(schema.judgments).values({
            aIdentityId: pair.a,
            bIdentityId: pair.b,
            provider: 'jev',
            model,
            question: 'same_person',
            probability: 0.1,
            stateHash: hash,
            createdAt,
          }),
        );
      const evaluate = () => evaluateJudgment(t.db, ws2, {}, { fetch: server.fetch, now });

      // Both answered by 1.13 ten days ago. Nothing is new, but nobody has
      // asked for a week, so one pair is probed. The alias still means 1.13,
      // so the other answer stands.
      reports = 'jev-1.13.0';
      await store(one, 'jev-1.13.0', ago(24 * 10));
      await store(two, 'jev-1.13.0', ago(24 * 10));
      expect(await evaluate()).toMatchObject({
        reused: 1,
        judged: 2,
        calls: 1,
        model: 'jev-1.13.0',
      });

      // The same, after the alias has moved: the probe answers 1.14, so the
      // other pair's 1.13 answer is asked about again rather than scored as
      // 1.14's.
      reports = 'jev-1.14.0';
      expect(await evaluate()).toMatchObject({
        reused: 0,
        judged: 2,
        calls: 2,
        model: 'jev-1.14.0',
      });

      // Answered an hour ago, and the alias still means 1.13: nothing asked.
      reports = 'jev-1.13.0';
      await store(one, 'jev-1.13.0', ago(1));
      await store(two, 'jev-1.13.0', ago(1));
      expect(await evaluate()).toMatchObject({ reused: 2, calls: 0, model: 'jev-1.13.0' });

      // The alias moves to 1.14 and pair two's evidence changes. Asking about
      // it says the version moved, so pair one is asked about again too.
      reports = 'jev-1.14.0';
      await store(two, 'jev-1.13.0', ago(0.5), 'about other evidence');
      expect(await evaluate()).toMatchObject({
        reused: 0,
        judged: 2,
        calls: 2,
        model: 'jev-1.14.0',
      });

      // And a stored answer from the version that answers now still stands.
      await store(one, 'jev-1.14.0', ago(0.1));
      await store(two, 'jev-1.14.0', ago(0.1));
      expect(await evaluate()).toMatchObject({
        reused: 2,
        calls: 0,
        model: 'jev-1.14.0',
        models: ['jev-1.14.0'],
      });
    } finally {
      await server.close();
    }
  });

  /*
   * An alias that moves between two calls of one run. The
   * probe comes back 1.14 against rows stored by 1.13, so the other pair is
   * asked again — and by then the alias means 1.15. The table holds one
   * number from each; `model` can only name one of them, so `models` names
   * both rather than letting the label speak for a table it does not describe.
   */
  it('names every version behind the table when the alias moves mid-run', async () => {
    const ws3 = await seedWorkspace(t.system);
    const versions = ['jev-1.14.0', 'jev-1.15.0'];
    let call = 0;
    const server = await fakeJudgmentServer((_req, body) => ({
      body: {
        model: versions[Math.min(call++, versions.length - 1)],
        answers: Object.fromEntries(
          Object.keys((body as { questions: Record<string, unknown> }).questions).map((id) => [
            id,
            { type: 'noul', noul: 0.8 },
          ]),
        ),
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    }));
    const now = new Date('2026-09-20T00:00:00.000Z');
    try {
      const [one, two] = (await twoDecidedPairs(ws3)) as [
        { a: string; b: string; hash: string },
        { a: string; b: string; hash: string },
      ];
      for (const pair of [one, two])
        await t.db.tenant(ws3, (tx) =>
          tx.insert(schema.judgments).values({
            aIdentityId: pair.a,
            bIdentityId: pair.b,
            provider: 'jev',
            model: 'jev-1.13.0',
            question: 'same_person',
            probability: 0.1,
            stateHash: pair.hash,
            createdAt: new Date(now.getTime() - 10 * 24 * 60 * 60 * 1000),
          }),
        );
      const report = await evaluateJudgment(t.db, ws3, {}, { fetch: server.fetch, now });
      expect(report).toMatchObject({ judged: 2, calls: 2, model: 'jev-1.15.0' });
      expect(report.models).toEqual(['jev-1.14.0', 'jev-1.15.0']);
    } finally {
      await server.close();
    }
  });

  /**
   * Under a pin the eval keeps what it reused. The vendor may report
   * `jev-1.13.0` for a pin written `jev-1.13`. Treating that spelling difference
   * as an alias move would re-ask every reused pair on every eval.
   */
  it('does not re-ask a pinned answer because the vendor spells the version its own way', async () => {
    const ws3 = await seedWorkspace(t.system);
    const server = await fakeJudgmentServer((_req, body) => ({
      body: {
        model: 'jev-1.13.0',
        answers: Object.fromEntries(
          Object.keys((body as { questions: Record<string, unknown> }).questions).map((id) => [
            id,
            { type: 'noul', noul: 0.8 },
          ]),
        ),
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    }));
    try {
      const [one] = (await twoDecidedPairs(ws3, { model: 'jev-1.13' })) as [
        { a: string; b: string; hash: string },
      ];
      // One pair answered under the pin; the other never asked about.
      await t.db.tenant(ws3, (tx) =>
        tx.insert(schema.judgments).values({
          aIdentityId: one.a,
          bIdentityId: one.b,
          provider: 'jev',
          model: 'jev-1.13.0',
          requestedModel: 'jev-1.13',
          question: 'same_person',
          probability: 0.1,
          stateHash: one.hash,
        }),
      );
      const report = await evaluateJudgment(t.db, ws3, {}, { fetch: server.fetch });
      expect(report).toMatchObject({ reused: 1, judged: 2, calls: 1, model: 'jev-1.13.0' });
    } finally {
      await server.close();
    }
  });

  /**
   * A decision outlives the erasure of the person it was about, and the
   * accounts stay as rows. Erased pairs must be excluded from labelled data
   * to avoid sending retained metadata to the provider and paying for a pair
   * with no evidence left (ADR 0016).
   */
  it('leaves an erased person’s decisions out of the labelled set', async () => {
    const ws4 = await seedWorkspace(t.system);
    const server = await fakeJudgmentServer((_req, body) => ({
      body: {
        model: 'jev-1.13.0',
        answers: Object.fromEntries(
          Object.keys((body as { questions: Record<string, unknown> }).questions).map((id) => [
            id,
            { type: 'noul', noul: 0.8 },
          ]),
        ),
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    }));
    try {
      const [one] = (await twoDecidedPairs(ws4, { model: 'jev-1.13' })) as [
        { a: string; b: string; hash: string },
      ];
      const [erasedMember] = await t.db.tenant(ws4, (tx) =>
        tx
          .select({ memberId: schema.identities.memberId })
          .from(schema.identities)
          .where(eq(schema.identities.id, one.a)),
      );
      if (erasedMember === undefined) throw new Error('no member');
      await redactMember(t.db, ws4, { memberId: erasedMember.memberId, reason: 'erasure request' });
      const report = await evaluateJudgment(t.db, ws4, {}, { fetch: server.fetch });
      expect(report).toMatchObject({ pairs: 1, judged: 1, calls: 1 });
      expect(server.requests).toHaveLength(1);
      const sent = server.requests[0]?.body as { state?: { candidates?: unknown[] } } | undefined;
      expect(sent?.state?.candidates).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  /**
   * Erased pairs must be excluded before applying the decision limit, or a
   * run would evaluate fewer pairs than requested. The erased pair here is
   * the newest decision.
   */
  it('leaves erased decisions out before the limit, so a run evaluates as many as it asked', async () => {
    const ws5 = await seedWorkspace(t.system);
    const server = await fakeJudgmentServer((_req, body) => ({
      body: {
        model: 'jev-1.13.0',
        answers: Object.fromEntries(
          Object.keys((body as { questions: Record<string, unknown> }).questions).map((id) => [
            id,
            { type: 'noul', noul: 0.8 },
          ]),
        ),
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    }));
    try {
      const [one] = (await twoDecidedPairs(ws5, { model: 'jev-1.13' })) as [
        { a: string; b: string; hash: string },
      ];
      // The pair to erase is the newest decision, so a limit of one reaches it first.
      await t.superuser.query(
        `update match_decisions d set created_at = now() + interval '1 hour'
           from review_items r
          where r.id = d.review_item_id and r.workspace_id = $1
            and $2::uuid in (r.a_identity_id, r.b_identity_id)`,
        [ws5, one.a],
      );
      const [erasedMember] = await t.db.tenant(ws5, (tx) =>
        tx
          .select({ memberId: schema.identities.memberId })
          .from(schema.identities)
          .where(eq(schema.identities.id, one.a)),
      );
      if (erasedMember === undefined) throw new Error('no member');
      await redactMember(t.db, ws5, { memberId: erasedMember.memberId, reason: 'erasure request' });
      const report = await evaluateJudgment(t.db, ws5, { limit: 1 }, { fetch: server.fetch });
      expect(report).toMatchObject({ pairs: 1, judged: 1 });
    } finally {
      await server.close();
    }
  });
});
