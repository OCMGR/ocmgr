/** Explicit labelled evaluation. Re-read only selected source events; retain no words or answers. */
import type { Connector } from '@ocmgr/core';
import { schema, type TenantDb } from '@ocmgr/db';
import {
  askBatched,
  createFakeJudgment,
  FAKE_ENV,
  isModelAlias,
  JudgmentAnswer,
  JudgmentError,
  noTruncation,
  StateTruncationReport,
  type UnansweredReason,
} from '@ocmgr/judgment';
import { parse } from 'csv-parse/sync';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { checkConnectionPaths } from './connections.js';
import { parseConnectorConfig, storedConnectorSettings } from './connector-config.js';
import {
  ConnectionNotFoundError,
  ConnectorError,
  JudgmentProviderUnavailableError,
  providerFailure,
  RequestRefusedError,
} from './errors.js';
import {
  judgmentCallBudget,
  judgmentProviderFor,
  type ResolvedJudgmentProvider,
} from './judgment.js';
import { credentialsForConnector } from './oauth.js';
import { getWorkspaceSettings, isOutsideCommunitySql } from './team-state.js';
import { ToneLabel, ToneState, toneIsRoot, toneQuestion, toneState } from './tone-state.js';

/** The transient body bound every connector applies before tone sees a body. */
const TONE_BODY_CHARS = ToneState.shape.body.maxLength ?? 4000;

/**
 * How the two character limits affect the evaluated events.
 * `MAX_STATE_CHARS` is measured as for `evaluate_judgment`. The body bound is
 * applied by the connector before this sees the words, so how much was cut is
 * not knowable here: `bodiesAtLimit` counts bodies that reached it (a cut ending
 * in whitespace is trimmed, so one short of it counts too).
 */
export const ToneTruncationReport = StateTruncationReport.extend({
  bodyLimit: z.int(),
  bodiesAtLimit: z.int(),
});

export const ToneLabels = z
  .array(z.strictObject({ event_id: z.uuid().toLowerCase(), label: ToneLabel }))
  .min(1)
  .max(1000)
  .refine(
    (rows) => new Set(rows.map((r) => r.event_id)).size === rows.length,
    'Duplicate event IDs',
  );
export const EvaluateToneInput = z.strictObject({
  connection: z.uuid(),
  labels: ToneLabels,
  dryRun: z.boolean().default(false),
  provider: z.enum(['configured', 'fake']).default('configured'),
  maxCalls: z.int().min(1).max(1000).default(40),
});
export const EvaluateToneOutput = z.object({
  dryRun: z.boolean(),
  labelled: z.int(),
  eligible: z.int(),
  asked: z.int(),
  answered: z.int(),
  calls: z.int(),
  skipped: z.int(),
  skipReasons: z
    .array(z.object({ event_id: z.uuid(), reason: z.string() }))
    .describe(
      'Why each labelled event was not evaluated. dry_run means evaluation was deliberately not attempted.',
    ),
  agreement: z.number().nullable(),
  models: z.array(z.string()),
  per_label: z.array(
    z.object({
      label: ToneLabel,
      support: z.int(),
      predicted: z.int(),
      precision: z.number().nullable(),
      recall: z.number().nullable(),
    }),
  ),
  buckets: z.array(
    z.object({
      lower: z.number(),
      upper: z.number(),
      count: z.int(),
      agreement: z.number().nullable(),
    }),
  ),
  events: z.array(z.object({ event_id: z.uuid(), label: ToneLabel })),
  truncation: ToneTruncationReport,
});
export function parseToneLabels(csv: string): z.infer<typeof ToneLabels> {
  try {
    return ToneLabels.parse(
      parse(csv, {
        columns: true,
        // Duplicate headings become arrays, which the scalar label schema rejects.
        group_columns_by_name: true,
        skip_empty_lines: true,
        trim: true,
        max_record_size: 200,
      }),
    );
  } catch {
    throw new RequestRefusedError(
      'USAGE',
      'Invalid tone labels: expected event_id,label CSV with unique UUIDs and positive, neutral, negative or mixed labels (1–1000 rows).',
    );
  }
}

const unansweredReasons: Record<UnansweredReason, string> = {
  state_too_large: 'state_too_large: event exceeds the provider state limit',
  call_limit: 'call_limit: evaluation reached its call limit',
  budget_unavailable: 'budget_unavailable: could not reserve a provider call',
  missing_answer: 'missing_answer: provider returned no answer for this event',
  provider_failed: 'provider_failed: provider call failed',
  breaker_open: 'breaker_open: evaluation stopped after repeated provider failures',
};

export interface ToneEvalRuntime {
  connectorFor(row: { kind: string; config: Record<string, unknown> }): Connector | undefined;
  credentialsFor?(connector: Connector): Record<string, string>;
  importRoot?: string;
  provider?: ResolvedJudgmentProvider;
  now?: Date;
}
export async function evaluateTone(
  db: TenantDb,
  workspaceId: string,
  raw: z.input<typeof EvaluateToneInput>,
  runtime: ToneEvalRuntime,
): Promise<z.infer<typeof EvaluateToneOutput>> {
  const input = EvaluateToneInput.parse(raw);
  const now = runtime.now ?? new Date();
  /*
   * The fake provider requires its test variable. Check it before re-reading
   * the source so the caller gets the same CONFIG refusal as
   * `evaluate_judgment`, rather than an unclassified provider error.
   */
  if (input.provider === 'fake' && runtime.provider === undefined && process.env[FAKE_ENV] !== '1')
    throw new JudgmentProviderUnavailableError(
      `The fake provider is a test double; set ${FAKE_ENV}=1 to use it, or connect a real one.`,
    );
  const snapshot = await db.tenant(workspaceId, async (tx) => {
    const [connection] = await tx
      .select()
      .from(schema.connections)
      .where(eq(schema.connections.id, input.connection));
    // Classified, so every surface says NOT_FOUND rather than INTERNAL.
    if (!connection) throw new ConnectionNotFoundError(input.connection);
    const settings = await getWorkspaceSettings(tx);
    const rows = await tx.execute<{
      id: string;
      external_id: string;
      thread_ref: string | null;
      source: string;
      type: string;
      payload: Record<string, unknown>;
      occurred_at: Date | string;
    }>(sql`
      select a.id, a.external_id, a.thread_ref, i.source_kind as source, a.type, a.payload, a.occurred_at
      from activity_events a join identities i on i.id=a.identity_id
      where a.connection_id=${input.connection}::uuid and a.id in (${sql.join(
        input.labels.map((r) => sql`${r.event_id}::uuid`),
        sql`, `,
      )})
      and a.payload is not null and not (${isOutsideCommunitySql(settings, sql`i.member_id`)})
      and not exists (select 1 from audit_events e where e.action='member.redacted' and e.subjects->>'memberId'=i.member_id::text)
    `);
    return { connection, rows: rows.rows };
  });
  const eligible = new Set(snapshot.rows.map((e) => e.id));
  const report: z.infer<typeof EvaluateToneOutput> = {
    dryRun: input.dryRun,
    labelled: input.labels.length,
    eligible: snapshot.rows.length,
    asked: 0,
    answered: 0,
    calls: 0,
    skipped: input.labels.length,
    skipReasons: input.labels.map((r) => ({
      event_id: r.event_id,
      reason: !eligible.has(r.event_id)
        ? 'not_eligible: absent from this connection, staff, or erased'
        : !['slack', 'slack-export', 'discourse', 'github'].includes(
              String(snapshot.connection.config.connector ?? snapshot.connection.kind),
            )
          ? 'unsupported_source: body re-reading requires Slack, Slack export, Discourse or GitHub'
          : input.dryRun
            ? 'dry_run: no source text re-read and no provider call'
            : 'budget_unavailable: no provider calls available',
    })),
    agreement: null,
    models: [],
    per_label: ToneLabel.options.map((label) => ({
      label,
      support: 0,
      predicted: 0,
      precision: null,
      recall: null,
    })),
    buckets: Array.from({ length: 10 }, (_, n) => ({
      lower: n / 10,
      upper: (n + 1) / 10,
      count: 0,
      agreement: null,
    })),
    events: input.labels.filter((r) => eligible.has(r.event_id)),
    truncation: { ...noTruncation(), bodyLimit: TONE_BODY_CHARS, bodiesAtLimit: 0 },
  };
  // No connector resolution, credentials, filesystem, DNS or provider in a dry run.
  if (input.dryRun || !snapshot.rows.length) return report;
  const connector = runtime.connectorFor(snapshot.connection);
  if (!connector?.readActivityBodies)
    throw new RequestRefusedError(
      'USAGE',
      'Tone evaluation supports Slack, Slack export, Discourse and GitHub connections',
    );
  const provider =
    runtime.provider ??
    (input.provider === 'fake'
      ? { id: 'fake' as const, capCalls: input.maxCalls, provider: createFakeJudgment() }
      : await db.tenant(workspaceId, (tx) => judgmentProviderFor(tx, {}, 'tone')));
  /*
   * Nothing to ask is the caller's to fix, as `evaluate_judgment` says: an
   * instance with no key or cap, or a workspace that opted out. Returning a
   * report would imply a completed evaluation, with every label skipped and
   * every metric null, without explaining why.
   */
  if (!provider)
    throw new JudgmentProviderUnavailableError(
      'No judgment provider: the operator must set TYPESAFE_API_KEY and a positive OCMGR_JUDGMENT_CAP_CALLS; the workspace must allow judgment.',
    );
  if (!Number.isSafeInteger(provider.capCalls) || provider.capCalls <= 0) return report;
  const config = await checkConnectionPaths(
    connector,
    parseConnectorConfig(connector, storedConnectorSettings(snapshot.connection.config)),
    { ...runtime, workspaceId },
  );
  const stored = await credentialsForConnector(
    (fn) => db.tenant(workspaceId, fn),
    input.connection,
    connector,
    snapshot.connection.config,
  );
  if (!stored)
    throw new RequestRefusedError('CONFIG', 'Tone evaluation source credential unavailable');
  let bodies: Map<string, string>;
  try {
    bodies = await connector.readActivityBodies(
      {
        connectionId: input.connection,
        ingestRunId: 'tone-eval',
        config,
        credentials: { ...runtime.credentialsFor?.(connector), ...stored },
        now: () => now.toISOString(),
      },
      snapshot.rows.map((e) => ({
        externalId: e.external_id,
        payload: e.payload,
        occurredAt: new Date(e.occurred_at).toISOString(),
      })),
    );
  } catch (error) {
    /*
     * A source failure — a revoked token, a timeout, an export moved — is
     * `CONNECTOR`, as a backfill's is. Withhold its message: a parser can
     * quote the text it choked on, and this run keeps no words. The provider's
     * code and status are a closed shape and are kept.
     */
    const { providerCode, status } = providerFailure(error);
    throw new ConnectorError(
      connector.name,
      'read',
      Object.assign(new Error('the labelled source events could not be re-read'), {
        ...(providerCode === undefined ? {} : { code: providerCode }),
        ...(status === undefined ? {} : { status }),
      }),
    );
  }
  const expected = new Map(input.labels.map((r) => [r.event_id, r.label]));
  // Keep the label order and the original reasons for ineligible events.
  const skipped = new Map(report.skipReasons.map((r) => [r.event_id, r.reason]));
  const subjects = snapshot.rows.flatMap((e, n) => {
    const body = bodies.get(e.external_id);
    if (!body) {
      skipped.set(e.id, 'body_unavailable: source returned no body for this event');
      return [];
    }
    const subject = toneState({
      eventId: e.id,
      threadRef: e.thread_ref,
      source: e.source,
      type: e.type,
      isRoot: toneIsRoot(e.source, e.type, e.payload),
      ...(typeof e.payload.title === 'string' ? { title: e.payload.title } : {}),
      body,
    });
    if (!subject) {
      skipped.set(e.id, 'unsupported_state: event cannot be evaluated for tone');
      return [];
    }
    const id = `tone_${n}`;
    return [
      {
        id,
        eventId: e.id,
        subject,
        question: toneQuestion(id),
        expected: expected.get(e.id) as z.infer<typeof ToneLabel>,
      },
    ];
  });
  report.truncation.bodiesAtLimit = subjects.filter(
    (s) => s.subject.body.length >= TONE_BODY_CHARS - 1,
  ).length;
  bodies.clear();
  const answers = await askBatched(
    {
      ...provider.provider,
      // Sanitize the provider boundary; budget database failures keep their classification.
      ask: async (state, questions) => {
        try {
          return await provider.provider.ask(state, questions);
        } catch (error) {
          if (error instanceof JudgmentError) throw error;
          throw new Error('Tone evaluation provider failed');
        }
      },
    },
    subjects,
    {
      stateKey: 'events',
      maxCalls: input.maxCalls,
      /*
       * The fake spends nothing, so it holds no monthly budget — as in
       * `evaluate_judgment`. Reserving one would cap the month's fake calls
       * at this run's `maxCalls` and leave later runs unanswered.
       */
      ...(provider.id === 'fake' ? {} : judgmentCallBudget(db, workspaceId, provider, now, 'tone')),
    },
  );
  report.calls = answers.calls;
  report.truncation = { ...report.truncation, ...answers.truncation };
  report.asked = answers.asked;
  const rows = subjects.flatMap((s) => {
    const reason = answers.unanswered.get(s.id);
    if (reason) {
      skipped.set(s.eventId, unansweredReasons[reason]);
      return [];
    }
    const answer = JudgmentAnswer.safeParse(answers.answers.get(s.id));
    const model = answers.models.get(s.id);
    if (
      !answer.success ||
      answer.data.type !== 'choice' ||
      !ToneLabel.safeParse(answer.data.choice).success ||
      !model ||
      isModelAlias(model)
    ) {
      skipped.set(s.eventId, 'invalid_answer: provider returned an unusable tone answer');
      return [];
    }
    skipped.delete(s.eventId);
    return [
      {
        event_id: s.eventId,
        expected: s.expected,
        label: answer.data.choice,
        confidence: answer.data.confidence,
        model,
      },
    ];
  });
  report.answered = rows.length;
  report.skipped = skipped.size;
  report.skipReasons = Array.from(skipped, ([event_id, reason]) => ({ event_id, reason }));
  report.models = [...new Set(rows.map((r) => r.model))].sort();
  report.agreement = rows.length
    ? rows.filter((r) => r.label === r.expected).length / rows.length
    : null;
  for (const label of report.per_label) {
    label.support = rows.filter((r) => r.expected === label.label).length;
    label.predicted = rows.filter((r) => r.label === label.label).length;
    const correct = rows.filter(
      (r) => r.label === label.label && r.expected === label.label,
    ).length;
    label.precision = label.predicted ? correct / label.predicted : null;
    label.recall = label.support ? correct / label.support : null;
  }
  for (const bucket of report.buckets) {
    const selected = rows.filter(
      (r) =>
        r.confidence >= bucket.lower &&
        (r.confidence < bucket.upper || (bucket.upper === 1 && r.confidence === 1)),
    );
    bucket.count = selected.length;
    bucket.agreement = selected.length
      ? selected.filter((r) => r.label === r.expected).length / selected.length
      : null;
  }
  if (rows.length && provider.id === 'jev')
    await db.tenant(workspaceId, (tx) =>
      tx
        .insert(schema.workspaceSettings)
        .values({ toneEvaluatedAt: now })
        .onConflictDoUpdate({
          target: schema.workspaceSettings.workspaceId,
          set: { toneEvaluatedAt: now },
        }),
    );
  return EvaluateToneOutput.parse(report);
}
