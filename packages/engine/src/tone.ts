/** Transient words in, closed answers out. No network call holds a transaction. */
import {
  anyEstimateDisproved,
  lockWorkspace,
  schema,
  type TenantDb,
  type TenantTx,
} from '@ocmgr/db';
import { askBatched, isModelAlias, JudgmentAnswer } from '@ocmgr/judgment';
import { createVault } from '@ocmgr/vault';
import { sql } from 'drizzle-orm';
import {
  type JudgmentProviderOptions,
  judgmentCallBudget,
  judgmentProviderFor,
  type ResolvedJudgmentProvider,
} from './judgment.js';
import {
  getWorkspaceSettings,
  isOutsideCommunitySql,
  outsideCommunityFlagSql,
  type WorkspaceSettingsView,
} from './team-state.js';
import { type ToneEvent, ToneLabel, toneQuestion, toneState } from './tone-state.js';

export interface ToneOptions {
  provider?: ResolvedJudgmentProvider | null;
  /** Test seam for instance provider resolution; never accepted from a request. */
  providerOptions?: JudgmentProviderOptions;
  now?: Date;
  onWritten?(ids: string[]): Promise<void>;
}
/** The same eligibility check before provider transport and under the final graph fence. */
async function eligibleToneEvents(
  tx: TenantTx,
  ids: readonly string[],
  settings: WorkspaceSettingsView,
  includeTone: boolean,
) {
  const relations = [
    schema.activityEvents,
    schema.identities,
    ...(includeTone ? [schema.activityTone] : []),
    schema.memberTags,
    schema.tags,
    ...(settings.teamDomains.length ? [schema.observations] : []),
  ];
  const bounded = await anyEstimateDisproved(
    tx,
    relations.map((relation) => ({
      select: sql`select workspace_id from ${relation}`,
      label: 'tone_eligibility_relation_sample',
    })),
  );
  const team = bounded
    ? await outsideCommunityFlagSql(tx, settings, sql`i.member_id`)
    : isOutsideCommunitySql(settings, sql`i.member_id`);
  // Unseen tenants otherwise scan their activity, labels and team assignments
  // once per account. Keep the selected events outside bounded account/label
  // lookups; healthy tenants retain the planner's ordinary joins.
  return tx.execute<{ id: string; hash?: string | null; redacted_at?: Date | null }>(sql`
    select a.id${includeTone ? sql`, t.text_hash as hash, t.redacted_at` : sql``} from activity_events a
    ${
      bounded
        ? sql`join lateral(select id,member_id from identities ti
      where ti.id=a.identity_id and ti.workspace_id=a.workspace_id offset 0)i on true`
        : sql`join identities i on i.id=a.identity_id`
    }
    ${
      includeTone
        ? bounded
          ? sql`left join lateral(select text_hash,redacted_at from activity_tone tt
      where tt.activity_event_id=a.id and tt.workspace_id=a.workspace_id offset 0)t on true`
          : sql`left join activity_tone t on t.activity_event_id=a.id`
        : sql``
    }
    where a.id in (${sql.join(
      ids.map((id) => sql`${id}::uuid`),
      sql`, `,
    )}) and a.payload is not null
      and not (${team})
      and not exists(select 1 from audit_events erased where erased.action='member.redacted'
        and erased.subjects->>'memberId'=i.member_id::text)
  `);
}

export async function runTonePass(
  db: TenantDb,
  workspaceId: string,
  events: readonly ToneEvent[],
  options: ToneOptions = {},
): Promise<void> {
  if (!events.length || !db.toneLease) return;
  try {
    const written: string[] = [];
    await db.toneLease(
      workspaceId,
      events.map((event) => event.eventId),
      async (leased, ids) => {
        const held = new Set(ids);
        await tonePass(
          leased,
          workspaceId,
          events.filter((event) => held.has(event.eventId)),
          {
            ...options,
            onWritten: async (ids) => {
              written.push(...ids);
            },
          },
        );
      },
    );
    // Queue work may need another connection: release the session first.
    if (written.length) await options.onWritten?.(written);
  } catch {
    // Provider, database and routing failures never escape or print the words.
  }
}

async function tonePass(
  db: TenantDb,
  workspaceId: string,
  events: readonly ToneEvent[],
  options: ToneOptions,
): Promise<void> {
  const resolved =
    options.provider === undefined
      ? await db.tenant(workspaceId, (tx) =>
          judgmentProviderFor(tx, options.providerOptions ?? {}, 'tone'),
        )
      : options.provider;
  if (!resolved || !Number.isSafeInteger(resolved.capCalls) || resolved.capCalls <= 0) return;
  const now = options.now ?? new Date();
  const candidates = await db.tenant(workspaceId, async (tx) => {
    const settings = await getWorkspaceSettings(tx);
    const ids = [...new Set(events.map((e) => e.eventId))];
    const rows = await eligibleToneEvents(tx, ids, settings, true);
    const eligible = new Map(rows.rows.map((r) => [r.id, r]));
    // Vault fence shared (or held exclusive): only excludes erasure and rotation (ADR 0053).
    const vault = await createVault().forWorkspace(tx);
    const seen = new Set<string>();
    return events.flatMap((event, n) => {
      if (seen.has(event.eventId)) return [];
      seen.add(event.eventId);
      const row = eligible.get(event.eventId);
      const subject = toneState(event);
      if (!row || row.redacted_at || !subject) return [];
      const hash = vault.digest('thread-tone', subject.body);
      if (row.hash === hash) return [];
      const id = `tone_${n}`;
      return [{ id, subject, question: toneQuestion(id), event, hash }];
    });
  });
  if (!candidates.length) return;
  const result = await askBatched(resolved.provider, candidates, {
    stateKey: 'events',
    maxCalls: 40,
    ...judgmentCallBudget(db, workspaceId, resolved, now, 'tone'),
  });
  const written = await db.tenant(workspaceId, async (tx) => {
    // Same graph fence as erasure: an answer in flight cannot restore an erased event.
    await lockWorkspace(tx, 'exclusive', 'tone.commit');
    const settings = await getWorkspaceSettings(tx);
    const accepted = candidates.flatMap((candidate) => {
      const parsed = JudgmentAnswer.safeParse(result.answers.get(candidate.id));
      const answer = parsed.success ? parsed.data : undefined;
      const model = result.models.get(candidate.id);
      if (
        answer?.type !== 'choice' ||
        !ToneLabel.safeParse(answer.choice).success ||
        !model ||
        isModelAlias(model)
      )
        return [];
      return [
        {
          activityEventId: candidate.event.eventId,
          threadRef: candidate.event.threadRef,
          label: answer.choice,
          probability: answer.probability,
          confidence: answer.confidence,
          provider: resolved.id,
          model,
          requestedModel: resolved.provider.model,
          textHash: candidate.hash,
          createdAt: now,
        },
      ];
    });
    const saved: string[] = [];
    // All answers share this graph fence. Bound parameters without repeating
    // the same author/erasure read and insert for every label in the page.
    for (let start = 0; start < accepted.length; start += 500) {
      const batch = accepted.slice(start, start + 500);
      const alive = await eligibleToneEvents(
        tx,
        batch.map((row) => row.activityEventId),
        settings,
        false,
      );
      const eligible = new Set(alive.rows.map((row) => row.id));
      const values = batch.filter((row) => eligible.has(row.activityEventId));
      if (!values.length) continue;
      const rows = await tx
        .insert(schema.activityTone)
        .values(values)
        .onConflictDoUpdate({
          target: schema.activityTone.activityEventId,
          set: {
            threadRef: sql`excluded.thread_ref`,
            label: sql`excluded.label`,
            probability: sql`excluded.probability`,
            confidence: sql`excluded.confidence`,
            provider: sql`excluded.provider`,
            model: sql`excluded.model`,
            requestedModel: sql`excluded.requested_model`,
            textHash: sql`excluded.text_hash`,
            createdAt: sql`excluded.created_at`,
          },
          setWhere: sql`${schema.activityTone.redactedAt} is null and ${schema.activityTone.textHash} <> excluded.text_hash`,
        })
        .returning({ id: schema.activityTone.activityEventId });
      const written = new Set(rows.map((row) => row.id));
      // RETURNING order is not a contract; routing retains candidate order.
      saved.push(
        ...values
          .filter((row) => written.has(row.activityEventId))
          .map((row) => row.activityEventId),
      );
    }
    return saved;
  });
  if (written.length) await options.onWritten?.(written);
}
