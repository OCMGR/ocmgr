import { isQuietSourceDrop, isShownSource, sourceSuccessAt } from '@ocmgr/core';
import { type TenantTx, withStatementTimeout } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import type { z } from 'zod';
import { initiatedByMemberSql } from './activity-types.js';
import { digestEarlierContributionSql, digestKpiSql } from './digest-kpi-sql.js';
import { type Digest, DigestInput, type NeedsYouItem } from './digest-schema.js';
import { maskEmailsIn } from './email-masking.js';
import { notErasedActivitySetSql, notErasureTombstoneSql } from './erasedGuard.js';
import { classifyError } from './errors.js';
import { organisationRelationshipsBeforeSql } from './organisations.js';
import { activityWhere, needsReplySql } from './query.js';
import {
  getWorkspaceSettings,
  isOutsideCommunitySetSql,
  isTeamMemberSetSql,
} from './team-state.js';
import { titleWithFactSql } from './thread-facts.js';
import type { ConnectionSummaryView } from './unmerge.js';

export { DigestInput, DigestItem, DigestOutput } from './digest-schema.js';

const UNANSWERED_WINDOW_DAYS = 90;
const UNANSWERED_CAP = 100;

/** Each item gets its own tenant transaction: a failed SQL read cannot abort its neighbours. */
export interface DigestRuntime {
  run<T>(read: (tx: TenantTx) => Promise<T>): Promise<T>;
  connections: (now: Date, options: { counts: false }) => Promise<ConnectionSummaryView[]>;
}

export function digestPeriods(kind: Digest['period']['kind'], now: Date) {
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (kind === 'week') end.setUTCDate(end.getUTCDate() - ((end.getUTCDay() + 6) % 7));
  if (kind === 'quarter') end.setUTCMonth(Math.floor(end.getUTCMonth() / 3) * 3, 1);
  const start = new Date(end);
  const previous = new Date(end);
  if (kind === 'quarter') {
    start.setUTCMonth(start.getUTCMonth() - 3);
    previous.setUTCMonth(previous.getUTCMonth() - 6);
  } else {
    const days = kind === 'week' ? 7 : 28;
    start.setUTCDate(start.getUTCDate() - days);
    previous.setUTCDate(previous.getUTCDate() - 2 * days);
  }
  return {
    period: { kind, start: start.toISOString(), end: end.toISOString() },
    previous: { start: previous.toISOString(), end: start.toISOString() },
  };
}

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('Missing digest aggregate');
  return value;
}

const iso = (value: Date | string | null): string | null =>
  value === null ? null : new Date(value).toISOString();
// Kinds which can emit QUESTION_EVENT_TYPES. Generic/CSV/migration sources can carry any type.
const QUESTION_SOURCES = new Set([
  'github',
  'slack',
  'slack-export',
  'discourse',
  'vanilla',
  'bettermode',
  'gainsight-cc',
  'gradual',
  'flarum',
  'verint',
  'discord',
  'stackoverflow',
  'generic',
  'csv',
  'commonroom',
  'fixture-github',
  'fixture-slack',
  'fixture-discourse',
  'fixture-csv',
]);

function sourceProblem(c: ConnectionSummaryView): boolean {
  return (
    c.health.state === 'attention' ||
    (c.health.state === 'no_recent_data' &&
      !['csv', 'slack-export', 'generic', 'commonroom', 'enrichment'].includes(
        c.connector ?? c.kind,
      ))
  );
}

function problemSince(c: ConnectionSummaryView): string | null {
  if (c.health.since) return c.health.since;
  if (c.lastRun?.status === 'failed') return c.lastRun.finishedAt ?? c.lastRun.startedAt;
  if (c.lastVerify?.ok === false) return c.lastVerify.checkedAt;
  return c.lastSuccessAt ?? c.lastEventAt ?? null;
}

function oldestSuccess(sources: ConnectionSummaryView[]): string | null {
  let oldest: string | null = null;
  for (const source of sources) {
    const at = sourceSuccessAt(source);
    if (!at) return null;
    if (!oldest || at < oldest) oldest = at;
  }
  return oldest;
}

export async function getDigest(
  runtime: DigestRuntime,
  raw: z.input<typeof DigestInput> = {},
  now = new Date(),
): Promise<Digest> {
  const input = DigestInput.parse(raw);
  const sections = new Set(input.sections ?? ['needs_you', 'kpis']);
  const result: Digest = {
    as_of: now.toISOString(),
    ...digestPeriods(input.period, now),
    team_excluded: 0,
  };
  result.team_excluded = await runtime.run(async (tx) => {
    const settings = await getWorkspaceSettings(tx);
    const { rows } = await tx.execute<{ n: number }>(
      sql`select count(*)::int as n from members m where m.status='active' and ${notErasureTombstoneSql(sql`m.id`)} and ${isTeamMemberSetSql(settings, sql`m.id`)}`,
    );
    return rows[0]?.n ?? 0;
  });
  let sourceResult: Promise<{ value: ConnectionSummaryView[] } | { error: unknown }> | undefined;
  const sources = async () => {
    // Health, routing scopes and source timestamps do not need matching coverage.
    sourceResult ??= runtime.connections(now, { counts: false }).then(
      (connections) => ({ value: connections.filter(isShownSource) }),
      (error: unknown) => ({ error }),
    );
    const result = await sourceResult;
    if ('error' in result) throw result.error;
    return result.value;
  };
  if (sections.has('needs_you')) {
    // Review and routing are only read when needs_you is requested.
    const items: NeedsYouItem[] = [];
    const add = async (kind: NeedsYouItem['kind'], read: () => Promise<NeedsYouItem | null>) => {
      try {
        const item = await read();
        if (item) items.push(item);
      } catch (error) {
        items.push({
          kind,
          open: false,
          error: { code: classifyError(error).code, message: "Couldn't check. Try again." },
        });
      }
    };
    await add('review', () =>
      runtime.run(async (tx) => {
        const { rows } = await tx.execute<{ count: number; high: number; oldest: Date | null }>(
          sql`select count(*)::int as count, count(*) filter (where score >= 0.95)::int as high, min(created_at) as oldest from review_items where status='open'`,
        );
        const r = required(rows[0]);
        return {
          kind: 'review',
          open: r.count > 0,
          count: r.count,
          high_confidence: r.high,
          oldest_open_at: iso(r.oldest),
        };
      }),
    );
    await add('unanswered', async () => {
      if (!(await sources()).some((c) => QUESTION_SOURCES.has(c.connector ?? c.kind))) return null;
      return runtime.run(async (tx) => {
        const settings = await getWorkspaceSettings(tx);
        // Keep Activity's predicate, but bound Home independently of its selected period.
        // Use the digest clock for both the window and the reply SLA.
        const since = new Date(now.getTime() - UNANSWERED_WINDOW_DAYS * 86_400_000);
        const slaCutoff = new Date(now.getTime() - settings.replySlaHours * 3_600_000);
        const base = await activityWhere(tx, {}, settings);
        const where = sql`${base} and ${await needsReplySql(tx, settings, undefined, true, now)}`;
        // Keep thread and author checks together behind the lateral boundary.
        // The outer LIMIT can walk the time index and stop at the first N matches.
        const candidates = sql`from activity_events a cross join lateral (
          select i.source_kind from identities i where i.workspace_id=a.workspace_id
            and i.id=a.identity_id and ${where} offset 0
        ) question where a.workspace_id=${tx.workspaceId}::uuid
          and a.occurred_at >= ${since.toISOString()}::timestamptz
          and a.occurred_at < ${slaCutoff.toISOString()}::timestamptz`;
        const { rows } = await tx.execute<{
          source: string;
          count: number;
          id: string;
          title: string | null;
          at: Date;
        }>(sql`
          with questions as materialized (
            select a.id, a.occurred_at, question.source_kind::text as source ${candidates}
            order by a.occurred_at desc nulls last, a.id limit ${UNANSWERED_CAP}
          ),
          counts as (select source, count(*)::int as count from questions group by source),
          -- Below the cap, questions already contains every match. Only repeat
          -- the activity search when an older match could have been left out.
          oldest as materialized (
            select a.id, ${titleWithFactSql('a')} as title, a.occurred_at as at
            from activity_events a where a.id = case
              when (select count(*) from questions) = ${UNANSWERED_CAP} then (
                select a.id ${candidates} order by a.occurred_at asc nulls last, a.id limit 1
              )
              else (select id from questions order by occurred_at, id limit 1)
            end
          )
          select counts.*, oldest.* from counts cross join oldest order by source`);
        const count = rows.reduce((sum, r) => sum + r.count, 0);
        const oldest = rows[0];
        return {
          kind: 'unanswered',
          open: count > 0,
          count,
          capped: count === UNANSWERED_CAP,
          window_days: UNANSWERED_WINDOW_DAYS,
          reply_sla_hours: settings.replySlaHours,
          by_source: Object.fromEntries(rows.map((r) => [r.source, r.count])),
          oldest: oldest
            ? {
                activity_id: oldest.id,
                title: oldest.title === null ? null : maskEmailsIn(oldest.title),
                at: new Date(oldest.at).toISOString(),
              }
            : null,
        };
      });
    });
    await add('newcomers', () => runtime.run((tx) => digestNewcomers(tx, result.period)));
    await add('routing', async () => {
      const destinations = (await sources()).filter((c) =>
        ['slack', 'teams'].includes(c.connector ?? c.kind),
      );
      if (!destinations.length) return null;
      // Deterministic repair target: a missing posting scope first, otherwise the first source.
      const connection =
        destinations.find((c) => c.lastVerify?.details?.chatWrite === false) ??
        required(destinations[0]);
      const boolean = (value: unknown) => (typeof value === 'boolean' ? value : null);
      const can_post = boolean(connection.lastVerify?.details?.chatWrite);
      const can_dm = boolean(connection.lastVerify?.details?.imWrite);
      return runtime.run(async (tx) => {
        // deliveryStats counts by creation time; the digest counts cards posted
        // in its closed period, including older cards delivered after a retry.
        // Bound each history read in WHERE, using the posting index for sent
        // cards and the per-rule status/creation index for skips. Include archived
        // rules in the history totals; enabled rules are an independent count.
        const { rows } = await tx.execute<{
          enabled_rules: number;
          delivered: number;
          skipped: number;
        }>(sql`
          select (select count(*)::int from routing_rules where enabled and deleted_at is null) as enabled_rules,
          (select count(*)::int from deliveries where status='sent'
            and posted_at >= ${result.period.start}::timestamptz and posted_at < ${result.period.end}::timestamptz) as delivered,
          (select coalesce(sum(skips.n), 0)::int from routing_rules r cross join lateral (
            select count(*) as n from deliveries d where d.rule_id=r.id and d.status='skipped'
              and d.created_at >= ${result.period.start}::timestamptz and d.created_at < ${result.period.end}::timestamptz
          ) skips) as skipped`);
        const r = required(rows[0]);
        return {
          kind: 'routing',
          open: can_post === false || r.enabled_rules === 0 || r.skipped > 0,
          connection_id: connection.id,
          can_post,
          can_dm,
          ...r,
        };
      });
    });
    await add('sources', async () => {
      const shown = await sources();
      if (!shown.length) return null;
      const problems = shown.filter(sourceProblem).map((c) => ({
        connection_id: c.id,
        name: maskEmailsIn(c.name),
        kind: c.connector ?? c.kind,
        health: c.health,
        since: problemSince(c),
      }));
      return {
        kind: 'sources',
        open: problems.length > 0,
        total: shown.length,
        needing_attention: problems.length,
        oldest_success_at: oldestSuccess(shown),
        problems,
      };
    });
    items.sort((a, b) => Number(b.open) - Number(a.open));
    result.needs_you = { open: items.filter((i) => i.open).length, items };
  }
  if (sections.has('kpis')) {
    result.kpis = await digestKpis(runtime, result);
    // Same warning Home uses, including a KPI-only request. A failed health read does not hide KPIs.
    // Only a source that went quiet between the two periods can explain a drop: one that was
    // already silent before the earlier period added nothing to either count.
    try {
      const problem = (await sources()).find(
        (source) =>
          sourceProblem(source) &&
          source.lastEventAt != null &&
          source.lastEventAt >= result.previous.start &&
          source.lastEventAt < result.previous.end,
      );
      if (problem)
        for (const key of [
          'active_members',
          'new_members',
          'returning_members',
          'contributions',
        ] as const) {
          const metric = result.kpis[key];
          if (isQuietSourceDrop(metric))
            metric.quiet_source = {
              connection_id: problem.id,
              name: maskEmailsIn(problem.name),
              last_event_at: problem.lastEventAt ?? null,
            };
        }
    } catch {
      /* Source health is best effort; counts remain useful. */
    }
  }
  if (input.format === 'text') result.text = digestText(result);
  return result;
}

async function digestNewcomers(tx: TenantTx, period: Digest['period']): Promise<NeedsYouItem> {
  const settings = await getWorkspaceSettings(tx);
  const earlier = digestEarlierContributionSql(
    tx,
    sql`candidate.member_id`,
    sql`${period.start}::timestamptz`,
  );
  // Start with people whose post or reply (never a reaction, star or fork:
  // initiatedByMemberSql, as Activity's First contributions) is in the period;
  // old current accounts supply a witness.
  const { rows } = await tx.execute<{
    count: number;
    known: number;
    key: string | null;
    name: string | null;
    top_count: number | null;
  }>(sql`
    with community as materialized (
      select m.id from members m where m.status='active' and not ${isOutsideCommunitySetSql(settings, sql`m.id`)}
    ), period_activity as materialized (
      select a.identity_id from activity_events a where ${initiatedByMemberSql(sql`a.type`)}
        and a.occurred_at >= ${period.start}::timestamptz and a.occurred_at < ${period.end}::timestamptz
    ), candidates as materialized (
      select distinct i.member_id from period_activity a join identities i on i.id=a.identity_id
      join community m on m.id=i.member_id where ${notErasedActivitySetSql(sql`i.member_id`, sql`a.identity_id`)}
    ), newcomers as materialized (
      select candidate.member_id from candidates candidate where not ${earlier}
    ),
    earlier_relationships as materialized (${organisationRelationshipsBeforeSql(period.start)}),
    memberships as (
      select n.member_id, o.key, o.name from newcomers n join organisation_members om on om.member_id=n.member_id
      join organisations o on o.id=om.organisation_id
      where not om.erasure_pending and exists (select 1 from earlier_relationships old join community m on m.id=old.member_id
        where old.key=o.key and old.member_id <> n.member_id)
      and not exists (select 1 from organisation_aliases oa where oa.alias_key=o.key and oa.removed_at is null)
    ), top_org as (select key, name, count(distinct member_id)::int as top_count from memberships group by key, name order by top_count desc, key limit 1)
    select (select count(*)::int from newcomers) as count, (select count(distinct member_id)::int from memberships) as known,
      top_org.* from (select 1) singleton left join top_org on true`);
  const r = required(rows[0]);
  return {
    kind: 'newcomers',
    open: r.count > 0,
    count: r.count,
    at_known_organisations: r.known,
    top_organisation:
      r.key && r.name && r.top_count !== null
        ? { key: r.key, name: maskEmailsIn(r.name), count: r.top_count }
        : null,
  };
}

async function digestKpis(
  runtime: DigestRuntime,
  digest: Digest,
): Promise<NonNullable<Digest['kpis']>> {
  // Keep the analyst read's five-second budget when opening the tenant read.
  const result = await withStatementTimeout(5000, () =>
    runtime.run(async (tx) => tx.execute<Record<string, unknown>>(await digestKpiSql(tx, digest))),
  );
  const current = required(result.rows.find((r) => r.period === 'current'));
  const previous = required(result.rows.find((r) => r.period === 'previous'));
  const compare = (key: string) => ({
    value: Number(current[key]),
    previous: Number(previous[key]),
  });
  return {
    active_members: compare('active'),
    new_members: compare('newcomers'),
    contributions: compare('contributions'),
    returning_members: {
      value: Number(current.active) - Number(current.newcomers),
      previous: Number(previous.active) - Number(previous.newcomers),
    },
    median_first_reply: {
      seconds: current.seconds == null ? null : Math.round(Number(current.seconds)),
      previous_seconds: previous.seconds == null ? null : Math.round(Number(previous.seconds)),
      known_threads: Number(current.known ?? 0),
      answered_threads: Number(current.answered ?? 0),
    },
    last_event_at:
      current.last_event_at == null
        ? null
        : iso(
            current.last_event_at instanceof Date
              ? current.last_event_at
              : String(current.last_event_at),
          ),
  };
}

export function digestText(digest: Digest): string {
  const labels = { week: 'Last week', '28d': 'Last 28 days', quarter: 'Last quarter' };
  const end = new Date(new Date(digest.period.end).getTime() - 1).toISOString().slice(0, 10);
  const lines = [
    `Community · ${labels[digest.period.kind]} · ${digest.period.start.slice(0, 10)} – ${end} (UTC; excludes ${digest.team_excluded} team)`,
  ];
  if (digest.kpis) {
    for (const [key, label] of [
      ['active_members', 'Active members'],
      ['new_members', 'New members'],
      ['returning_members', 'Returning members'],
      ['contributions', 'Contributions'],
    ] as const) {
      const { value, previous } = digest.kpis[key];
      const delta = value - previous;
      lines.push(
        `${label}: ${value} (${delta >= 0 ? '+' : ''}${delta} vs ${previous} previous period)`,
      );
    }
    const reply = digest.kpis.median_first_reply;
    lines.push(
      `Median time to first team reply: ${reply.seconds === null ? '—' : `${reply.seconds} seconds`} · ${reply.answered_threads} of ${reply.known_threads} threads answered`,
    );
  }
  if (digest.needs_you) {
    const failed = digest.needs_you.items.some((i) => 'error' in i);
    lines.push(
      digest.needs_you.open
        ? `Needs you: ${digest.needs_you.open} things`
        : failed
          ? 'Needs you: checks incomplete'
          : 'Nothing needs you',
    );
    for (const item of digest.needs_you.items) {
      if ('error' in item) {
        lines.push(`${item.kind}: Couldn't check`);
        continue;
      }
      const state = item.open ? '' : ' (caught up)';
      switch (item.kind) {
        case 'review':
          lines.push(`${item.count} possible duplicates (${item.high_confidence} ≥95%)${state}`);
          break;
        case 'unanswered':
          lines.push(
            `${item.capped ? `${item.count - 1}+` : item.count} unanswered questions past ${item.reply_sla_hours} h (last ${item.window_days} days)${state}`,
          );
          break;
        case 'newcomers':
          lines.push(
            `${item.count} first contributors; ${item.at_known_organisations} at known organisations${state}`,
          );
          break;
        case 'routing':
          lines.push(
            `Routing: ${item.delivered} cards delivered; ${item.skipped} skipped; ${item.enabled_rules} enabled rules; destination ${item.can_post === null ? 'posting not checked' : item.can_post ? 'can post' : "can't post"}${state}`,
          );
          break;
        case 'sources':
          lines.push(`Sources: ${item.needing_attention} of ${item.total} need attention${state}`);
          break;
      }
    }
  }
  return lines.join('\n');
}
