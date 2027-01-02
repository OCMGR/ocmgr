/**
 * Phase A: measure the provider before anything is allowed to act on it
 * (ADR 0035).
 *
 * Two labelled sets, one report.
 *
 * **`decisions`** is the workspace's own: every `match_decisions` row a person
 * made, `accept` and `reject`, joined back to the pair's evidence as it was
 * scored. It is the only labelled set that is about *this* community, and it
 * grows every time somebody answers a review card, so the table can be re-run
 * monthly and watched rather than believed once.
 *
 * **`fixture`** is the synthetic community with its ground truth, so the number
 * exists before any customer has a key and before anybody's real accounts are
 * sent anywhere. The shipped `fake` provider makes the *shape* of the report
 * reproducible with no account at all; the real numbers come from running the
 * same command with a real key, which `https://ocmgr.com/docs/members/matching-rules` says in as many words.
 *
 * The command stores no judgments. It reads shadow rows where their state hash still
 * matches — the evidence has not moved, so the answer is still about the same
 * question — and asks the provider only for the rest. Every network call is
 * made outside a transaction, and each one reserves a unit of the monthly cap
 * first.
 */
import { DEFAULT_SCORING, type Identity, type ScoreBreakdown } from '@ocmgr/core';
import { schema, type TenantDb } from '@ocmgr/db';
import { fixturePairs, generate } from '@ocmgr/fixtures';
import {
  askBatched,
  calibrationReport,
  createFakeJudgment,
  type EvalRow,
  FAKE_ENV,
  type JudgmentEvalReport,
  type JudgmentSubject,
  measureStates,
  pairQuestion,
  pairStateHash,
} from '@ocmgr/judgment';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { chunk } from './chunk.js';
import { notErasedIdentitySql } from './erasedGuard.js';
import { JudgmentProviderUnavailableError } from './errors.js';
import {
  activitySummaries,
  currentJudgmentModel,
  judgmentCallBudget,
  judgmentProviderFor,
  judgmentsForPairs,
  type PairJudgment,
  type ResolvedJudgmentProvider,
  storedJudgmentStands,
} from './judgment.js';
import { pairSubject } from './judgment-state.js';
import { loadIdentities } from './load.js';

export const EvaluateJudgmentInput = z.strictObject({
  source: z
    .enum(['decisions', 'fixture'])
    .default('decisions')
    .describe('Labelled pairs: this workspace’s own review decisions, or the synthetic fixture.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(5000)
    .default(300)
    .describe('Labelled pairs to evaluate, newest (or highest scoring) first.'),
  humans: z
    .number()
    .int()
    .min(100)
    .max(50000)
    .default(20000)
    .describe('Fixture size, for source=fixture.'),
  seed: z.string().min(1).max(64).default('7').describe('Fixture seed, for source=fixture.'),
  noise: z
    .enum(['low', 'medium', 'high'])
    .default('medium')
    .describe('Fixture noise level, for source=fixture.'),
  provider: z
    .enum(['configured', 'fake'])
    .default('configured')
    .describe('`fake` is the deterministic stand-in and needs OCMGR_JUDGMENT_FAKE=1.'),
  refresh: z
    .boolean()
    .default(false)
    .describe('Ask again even where a stored shadow answer still matches the evidence.'),
  maxCalls: z
    .number()
    .int()
    .min(1)
    .max(1000)
    .default(40)
    .describe('Provider calls this run may make. Fifteen pairs travel in each.'),
});
export type EvaluateJudgmentInput = z.input<typeof EvaluateJudgmentInput>;

interface LabelledPair {
  a: string;
  b: string;
  same: boolean;
  breakdown: ScoreBreakdown;
}

/** The pairs a person has decided, newest first, with the evidence they saw. */
async function labelledDecisions(
  db: TenantDb,
  workspaceId: string,
  limit: number,
): Promise<{ pairs: LabelledPair[]; byId: Map<string, Identity> }> {
  const rows = await db.tenant(workspaceId, (tx) =>
    tx
      .select({
        // A manual override revokes the assertion but leaves the rejection on the item.
        relinked: sql<boolean>`exists (select 1 from links l
          where l.a_identity_id = ${schema.reviewItems.aIdentityId}
            and l.b_identity_id = ${schema.reviewItems.bIdentityId}
            and l.removed_at is null and l.pinned and l.method = 'manual')
          or exists (
            -- The manual link may use other representatives of both people.
            select from negative_assertions n
            join identities a on a.id = n.a_identity_id
            join identities b on b.id = n.b_identity_id and b.member_id = a.member_id
            -- undoGroup also revokes assertions. Require the override's
            -- own audit pair and the still-standing manual link.
            join audit_events revoked on revoked.created_at = n.revoked_at
              and revoked.action = 'negative_assertion.revoked'
              and revoked.subjects->'negativeGroupIds' ? n.group_id::text
            join audit_events merged on merged.created_at = revoked.created_at
              and merged.action = 'members.merged'
              and merged.subjects->'memberIds' = revoked.subjects->'memberIds'
            cross join lateral (select (merged.subjects->>'linkId')::uuid as id offset 0) manual
            join links l on l.id = manual.id
              and l.removed_at is null and l.pinned and l.method = 'manual'
            join identities rep on rep.id = l.a_identity_id and rep.member_id = a.member_id
            where n.a_identity_id = ${schema.reviewItems.aIdentityId}
              and n.b_identity_id = ${schema.reviewItems.bIdentityId}
              and n.revoked_at >= ${schema.reviewItems.updatedAt}
              -- One endpoint can leave its representative and come back
              -- by an automatic link while the override itself stays open.
              and not exists (
                select from audit_events split
                cross join lateral jsonb_array_elements(case when jsonb_typeof(split.subjects->'moves')='array'
                  then split.subjects->'moves' end) move
                where split.action in ('member.split','identity.split','cache.rebuilt')
                  and split.created_at > n.revoked_at
                  and (move->'identities' ? a.id::text) <> (move->'identities' ? b.id::text)))`,
        status: schema.reviewItems.status,
        breakdown: schema.matchDecisions.breakdown,
        a: schema.reviewItems.aIdentityId,
        b: schema.reviewItems.bIdentityId,
      })
      .from(schema.matchDecisions)
      .innerJoin(schema.reviewItems, eq(schema.reviewItems.id, schema.matchDecisions.reviewItemId))
      .where(
        and(
          inArray(schema.matchDecisions.decision, ['accept', 'reject']),
          // One review item per ordered pair. Discard older labels before LIMIT
          // so repeat decisions cannot displace another pair. Ignore skips.
          sql`not exists (
            select 1 from match_decisions newer
            where newer.workspace_id = ${schema.matchDecisions.workspaceId}
              and newer.review_item_id = ${schema.matchDecisions.reviewItemId}
              and newer.decision in ('accept', 'reject')
              and (newer.created_at, newer.id) > (${schema.matchDecisions.createdAt}, ${schema.matchDecisions.id})
          )`,
          /*
           * An erased person's accounts are not labelled data (ADR 0016).
           * Their decisions outlive the erasure. Without this filter, each
           * run would send the retained source, first and last seen, activity
           * counts and matcher signals about somebody who asked to be
           * forgotten. Filter before the limit so a run evaluates as many
           * pairs as requested.
           */
          // Undone with leave to match again: nobody's answer stands.
          inArray(schema.reviewItems.status, ['accepted', 'linked', 'rejected']),
          notErasedIdentitySql(sql`${schema.reviewItems.aIdentityId}`),
          notErasedIdentitySql(sql`${schema.reviewItems.bIdentityId}`),
        ),
      )
      .orderBy(
        sql`${schema.matchDecisions.createdAt} desc nulls last, ${schema.matchDecisions.id} desc`,
      )
      .limit(limit),
  );
  const pairs: LabelledPair[] = rows.map((r) => ({
    a: r.a,
    b: r.b,
    // The item holds the answer that stands now. Undoing or making a merge by
    // hand moves it without a decision of its own, since nobody weighed the pair.
    same: r.status !== 'rejected' || r.relinked,
    breakdown: r.breakdown as unknown as ScoreBreakdown,
  }));
  const ids = [...new Set(pairs.flatMap((p) => [p.a, p.b]))];
  const byId = new Map<string, Identity>();
  if (ids.length > 0) {
    for (const slice of chunk(ids)) {
      const loaded = await db.tenant(workspaceId, (tx) => loadIdentities(tx, slice));
      for (const i of loaded) byId.set(i.id, i);
    }
  }
  return { pairs, byId };
}

/**
 * The fixture's pairs, worst-first through the band that matters.
 *
 * The grey area and the gate: every pair the matcher sent to review and every
 * pair it auto-linked, which between them are the two populations Phase C would
 * ever touch. Pairs it ignored outright are left out — a judgment about a pair
 * nothing would ever act on measures nothing and costs a call.
 */
function labelledFixture(
  humans: number,
  seed: string,
  noise: 'low' | 'medium' | 'high',
  limit: number,
): { pairs: LabelledPair[]; byId: Map<string, Identity> } {
  const fixture = generate({ humans, seed, noise });
  const { byId, pairs } = fixturePairs(fixture, { scoring: DEFAULT_SCORING });
  /*
   * Two bands, each sampled evenly across its own range of `p`.
   *
   * Two thirds of the budget goes to the review band, which is where both
   * answers live and where a calibration table has anything to say, and a third
   * to the pairs the gate linked, which is the population a veto would ever
   * touch. Within each band the sample is spread over the sorted list rather
   * than taken off the top: a calibration is about the whole probability range,
   * and the top of the queue is nearly all one class.
   */
  const byP = (list: typeof pairs) =>
    [...list].sort((x, y) => y.breakdown.p - x.breakdown.p || x.a.localeCompare(y.a));
  const spread = <T>(list: readonly T[], n: number): T[] => {
    if (n <= 0) return [];
    if (list.length <= n) return [...list];
    const out: T[] = [];
    for (let i = 0; i < n; i += 1) out.push(list[Math.floor((i * list.length) / n)] as T);
    return out;
  };
  const review = byP(pairs.filter((p) => p.breakdown.decision === 'review'));
  const auto = byP(pairs.filter((p) => p.breakdown.decision === 'auto'));
  const wantReview = Math.min(review.length, Math.ceil((limit * 2) / 3));
  const wanted = [...spread(review, wantReview), ...spread(auto, limit - wantReview)];
  return {
    byId,
    pairs: wanted.map((p) => ({ a: p.a, b: p.b, same: p.same, breakdown: p.breakdown })),
  };
}

export interface EvaluateJudgmentOptions {
  /** Test seam; the adapter pins its own origin. */
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  now?: Date;
}

export async function evaluateJudgment(
  db: TenantDb,
  workspaceId: string,
  rawInput: EvaluateJudgmentInput = {},
  options: EvaluateJudgmentOptions = {},
): Promise<JudgmentEvalReport> {
  const input = EvaluateJudgmentInput.parse(rawInput);
  const env = options.env ?? process.env;
  const now = options.now ?? new Date();

  /*
   * The fake provider never spends anything, so it does not need the
   * workspace's setting or its cap — which is what makes
   * `judgment eval --fixture --provider fake` a thing a stranger can run on a
   * fresh install to see the report's shape. The real provider always does.
   */
  let resolved: ResolvedJudgmentProvider;
  if (input.provider === 'fake') {
    if (env[FAKE_ENV] !== '1') {
      throw new JudgmentProviderUnavailableError(
        `The fake provider is a test double; set ${FAKE_ENV}=1 to use it, or connect a real one.`,
      );
    }
    resolved = {
      provider: createFakeJudgment({ env }),
      id: 'fake',
      capCalls: Number.MAX_SAFE_INTEGER,
    };
  } else {
    const configured = await db.tenant(workspaceId, (tx) =>
      judgmentProviderFor(tx, {
        env,
        ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      }),
    );
    if (configured === null) {
      throw new JudgmentProviderUnavailableError(
        'No judgment provider: the operator must set TYPESAFE_API_KEY and a positive OCMGR_JUDGMENT_CAP_CALLS; the workspace must allow judgment.',
      );
    }
    resolved = configured;
  }

  const labelled =
    input.source === 'fixture'
      ? labelledFixture(input.humans, input.seed, input.noise, input.limit)
      : await labelledDecisions(db, workspaceId, input.limit);

  // The fixture's identities are in memory and have no activity rows to read;
  // a decided pair's do, and the state carries counts per kind.
  const activity =
    input.source === 'fixture'
      ? new Map<string, Record<string, number>>()
      : await db.tenant(workspaceId, (tx) => activitySummaries(tx, [...labelled.byId.keys()]));

  const stored =
    input.source === 'fixture' || input.refresh
      ? new Map<string, PairJudgment>()
      : await db.tenant(workspaceId, (tx) => judgmentsForPairs(tx, labelled.pairs));
  // The same rule the shadow pass applies: a stored answer from
  // another provider, or from a model other than the one that would answer
  // now, is asked again rather than scored as if this model had said it.
  const current =
    stored.size === 0
      ? { model: null, pinned: null, probe: false }
      : await db.tenant(workspaceId, (tx) =>
          currentJudgmentModel(tx, resolved.id, resolved.provider.model, now),
        );

  const rows: EvalRow[] = [];
  /** The version behind each row's probability, by row. */
  const versions = new Map<number, string>();
  const subjects: JudgmentSubject[] = [];
  const index = new Map<string, number>();
  /** The rows a stored answer stood for, kept in case that answer turns out stale. */
  const standing: JudgmentSubject[] = [];
  let reused = 0;
  labelled.pairs.forEach((pair, n) => {
    const a = labelled.byId.get(pair.a);
    const b = labelled.byId.get(pair.b);
    if (a === undefined || b === undefined) return;
    const [x, y] = pair.a <= pair.b ? [a, b] : [b, a];
    let subject: ReturnType<typeof pairSubject>;
    try {
      subject = pairSubject(x, y, pair.breakdown, activity);
    } catch {
      return;
    }
    const autoLink = pair.breakdown.decision === 'auto';
    const hash = pairStateHash(subject);
    const key = pair.a <= pair.b ? `${pair.a}|${pair.b}` : `${pair.b}|${pair.a}`;
    const have = stored.get(key);
    const row: EvalRow = { probability: null, same: pair.same, autoLink };
    const id = `p${n}`;
    const asked: JudgmentSubject = {
      id,
      subject: subject as unknown as Record<string, unknown>,
      question: pairQuestion(id),
    };
    index.set(id, rows.length);
    if (have !== undefined && storedJudgmentStands(have, hash, resolved.id, current)) {
      row.probability = have.probability;
      versions.set(rows.length, have.model);
      reused += 1;
      standing.push(asked);
    } else {
      subjects.push(asked);
    }
    rows.push(row);
  });
  // Every labelled pair with a state, asked or reused: whether the data reaches
  // `MAX_STATE_CHARS` does not depend on which pairs this run sends.
  const truncation = measureStates([...subjects, ...standing], { stateKey: 'candidates' });
  // Under an alias nobody has asked for a while, one standing row is asked
  // anyway, so the answer can say whether the alias still means the version
  // the stored rows came from (the shadow pass's probe, for the same reason).
  const probe = current.probe && subjects.length === 0 ? standing.shift() : undefined;
  if (probe !== undefined) {
    subjects.push(probe);
    const at = index.get(probe.id);
    if (at !== undefined && rows[at] !== undefined) rows[at].probability = null;
    if (at !== undefined) versions.delete(at);
    reused -= 1;
  }

  let calls = 0;
  let failures = 0;
  let breakerOpen = false;
  // What the rows are about when nothing is asked: the version the reused
  // answers came from, not the alias they were asked under.
  let model = current.model ?? resolved.provider.model;
  const ask = async (batch: readonly JudgmentSubject[], budget: number) => {
    const result = await askBatched(resolved.provider, batch, {
      stateKey: 'candidates',
      maxCalls: budget,
      // Outside any transaction: `reserve` opens its own short one per call, so
      // no tenant transaction is held open across a network round trip.
      ...(resolved.id === 'fake' ? {} : judgmentCallBudget(db, workspaceId, resolved, now)),
    });
    calls += result.calls;
    truncation.splitCalls += result.truncation.splitCalls;
    failures += result.failures;
    breakerOpen = breakerOpen || result.breakerOpen;
    model = result.model ?? model;
    for (const [id, answer] of result.answers) {
      const at = index.get(id);
      const row = at === undefined ? undefined : rows[at];
      if (row !== undefined) row.probability = answer.probability;
      const version = result.models.get(id);
      if (at !== undefined && version !== undefined) versions.set(at, version);
    }
    return result;
  };
  if (subjects.length > 0) {
    const result = await ask(subjects, input.maxCalls);
    /*
     * The alias answered with a version other than the one the reused rows
     * came from, so they are another model's numbers in a table labelled with
     * this one. They are asked again with what is left of the budget, and any
     * the budget does not reach are left unjudged rather than mislabelled.
     * Under a pin there is no such thing: the rows stood because they were
     * asked for the pin, and the vendor's spelling of the version that
     * answered is not a reason to doubt them.
     */
    if (
      current.pinned === null &&
      standing.length > 0 &&
      result.model !== null &&
      current.model !== null &&
      result.model !== current.model
    ) {
      for (const s of standing) {
        const at = index.get(s.id);
        if (at !== undefined && rows[at] !== undefined) rows[at].probability = null;
        if (at !== undefined) versions.delete(at);
      }
      reused = 0;
      const left = input.maxCalls - calls;
      if (left > 0 && !breakerOpen) await ask(standing, left);
    }
  }

  /*
   * `model` is one label, and under an alias that moves between two calls of
   * one run it names only the last call's version while the table holds both.
   * `models` is every version actually behind a number in it.
   */
  const models = [
    ...new Set(
      [...versions.entries()]
        .filter(([at]) => rows[at]?.probability != null)
        .sort(([x], [y]) => x - y)
        .map(([, version]) => version),
    ),
  ];
  return calibrationReport({
    source: input.source,
    provider: resolved.id,
    model,
    models,
    rows,
    reused,
    calls,
    failures,
    breakerOpen,
    truncation,
    now,
  });
}

export { JudgmentProviderUnavailableError } from './errors.js';
