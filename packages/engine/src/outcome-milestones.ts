import { OUTCOME_MILESTONES, type OutcomeMilestone, outcomeMilestone } from '@ocmgr/core';
import type { TenantTx } from '@ocmgr/db';
import { type SQL, sql } from 'drizzle-orm';
import { milestoneActivitySql } from './milestone-activity.js';

const kinds = outcomeMilestone.options;
// Only catalogue constants become literals, so preview can use partial indexes.
const typesSql = (kind: OutcomeMilestone) =>
  sql`a.type in (${sql.raw(OUTCOME_MILESTONES[kind].map((t) => `'${t}'`).join(','))})`;
const byKind = sql.join(
  kinds.map((kind) => sql`when ${kind} then ${typesSql(kind)}`),
  sql` `,
);

export function milestoneSql(
  def: SQL,
  side: 'start' | 'goal',
  identitySource: SQL,
  preview?: OutcomeMilestone,
) {
  const kind = sql`${def}->>${`${side}Milestone`}`;
  const journey = sql`${def}->>${`${side}Journey`}`;
  const step = sql`${def}->>${`${side}Step`}`;
  const source = sql`${def}->>${side === 'start' ? 'startSource' : 'source'}`;
  return sql`(${preview ? typesSql(preview) : sql`case ${kind} ${byKind} else false end`}
   and (a.type <> 'event_rsvp' or a.payload->>'rsvpStatus'='yes')
   and not exists(select from connections mc where mc.id=a.connection_id and mc.config->>'connector'='piece:calendly')
   and (${source} is null or ${source}=case when starts_with(a.type,'tightknit.') then 'tightknit' else ${identitySource} end)
   and (${journey} is null or ${journey}=a.payload->>'journeyId')
   and (${step} is null or ${step}=a.payload->>'milestoneId'))`;
}

export const tightknitMilestones = kinds.filter((kind) =>
  OUTCOME_MILESTONES[kind].some((type) => type.startsWith('tightknit.')),
);

// A single provider can prove a miss even when the member started elsewhere.
export const milestoneProviderSql = sql`case c.definition->>'goalMilestone' ${sql.join(
  kinds.flatMap((kind) => {
    const provider = ['tightknit', 'circle', 'gradual'].find((p) =>
      OUTCOME_MILESTONES[kind].every((t) => t.startsWith(`${p}.`)),
    );
    return provider ? [sql`when ${kind} then ${provider}::text`] : [];
  }),
  sql` `,
)} end`;

export async function milestoneOptions(tx: TenantTx) {
  // Only the original types are in activity_events_milestone_idx.
  const seen = await tx.execute<{ type: string; source: string }>(sql`
   select distinct a.type,i.source_kind::text as source
   from activity_events a join identities i on i.id=a.identity_id
   where a.workspace_id=${tx.workspaceId} and ${milestoneActivitySql()}`);
  const connected = await tx.execute<{ source: string }>(sql`
   select distinct case when config->>'connector'='tightknit' then 'tightknit' else kind::text end source
   from connections where config->>'connector'='tightknit' or kind='circle'`);
  return kinds.flatMap((id) => {
    const types = OUTCOME_MILESTONES[id];
    const sources = new Set<string>();
    for (const { type, source } of seen.rows)
      if (types.includes(type)) sources.add(type.startsWith('tightknit.') ? 'tightknit' : source);
    for (const { source } of connected.rows)
      if (types.some((t) => t.startsWith(`${source}.`))) sources.add(source);
    return sources.size ? [{ id, sources: [...sources].sort() }] : [];
  });
}

type Journey = { id: string; name: string; steps: { id: string; name: string }[] };
export async function journeyOptions(tx: TenantTx) {
  const { rows } = await tx.execute<Journey>(
    sql`select external_id id,name,steps from provider_workflows order by name,connection_id,external_id`,
  );
  // The same journey can be present on two connections at different sync points.
  const journeys = new Map<string, Journey>();
  for (const row of rows) {
    const journey = journeys.get(row.id) ?? { ...row, steps: [] };
    for (const step of row.steps)
      if (!journey.steps.some((s) => s.id === step.id)) journey.steps.push(step);
    journeys.set(row.id, journey);
  }
  return [...journeys.values()];
}
