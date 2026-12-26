import { readFamilyUsage, schema, type TenantTx } from '@ocmgr/db';
import { and, gte, lt } from 'drizzle-orm';
import { z } from 'zod';
import { getJudgmentUsage } from './judgment.js';

export const UsageInput = z.strictObject({});
const Totals = z.object({
  events_in: z.number(),
  events_out: z.number(),
  events_in_backfill: z.number(),
  events_out_backfill: z.number(),
});
const ProviderUsage = z.object({
  provider: z.enum(['off', 'jev']),
  month: z.string(),
  calls: z.number(),
  refunded: z.number(),
  cap: z.number(),
  remaining: z.number(),
  hasKey: z.boolean(),
  lastCallAt: z.string().nullable(),
});
export const UsageResult = z.object({
  judgment: ProviderUsage,
  tone: ProviderUsage,
  family: z
    .object({
      workspaces: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          current: z.boolean(),
          eventsIn: z.number(),
          eventsOut: z.number(),
        }),
      ),
      eventsIn: z.number(),
      eventsOut: z.number(),
    })
    .nullable()
    .describe(
      'This calendar month across every workspace made from the same first one, on a hosted instance with more than one. Null otherwise. All other counts are for this workspace alone.',
    ),
  days: z.array(
    z.object({
      day: z.string(),
      metric: z.enum(schema.USAGE_METRICS),
      count: z.number(),
    }),
  ),
  months: z.array(
    z.object({
      month: z.string(),
      totals: Totals,
      judgment: ProviderUsage,
      tone: ProviderUsage,
    }),
  ),
  refreshed_at: z.string().nullable(),
});
export type UsageResult = z.infer<typeof UsageResult>;

/** How much moved this calendar month and last. Reporting only: nothing is charged or limited by it. */
export async function getUsage(
  tx: TenantTx,
  hosted = false,
  now = new Date(),
): Promise<UsageResult> {
  const current = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const previous = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const rows = await tx
    .select({
      day: schema.usageDays.day,
      metric: schema.usageDays.metric,
      count: schema.usageDays.count,
      rolledUpAt: schema.usageDays.rolledUpAt,
    })
    .from(schema.usageDays)
    .where(
      and(
        gte(schema.usageDays.day, previous.toISOString().slice(0, 10)),
        lt(schema.usageDays.day, next.toISOString().slice(0, 10)),
      ),
    )
    .orderBy(schema.usageDays.day, schema.usageDays.metric);
  const family = hosted ? await readFamilyUsage(tx, now) : null;
  // The two months one after another: each reads judgment usage, and the
  // transaction is one client, which serves one query at a time.
  const months = [];
  for (const date of [current, previous]) {
    const month = date.toISOString().slice(0, 7);
    const totals = { events_in: 0, events_out: 0, events_in_backfill: 0, events_out_backfill: 0 };
    for (const row of rows) if (row.day.startsWith(month)) totals[row.metric] += row.count;
    months.push({
      month,
      judgment: await getJudgmentUsage(tx, date),
      tone: await getJudgmentUsage(tx, date, 'tone'),
      totals,
    });
  }
  return {
    family: family !== null && family.workspaces.length > 1 ? family : null,
    judgment: await getJudgmentUsage(tx, now),
    tone: await getJudgmentUsage(tx, now, 'tone'),
    months,
    days: rows.map(({ day, metric, count }) => ({ day, metric, count })),
    refreshed_at: rows.length
      ? new Date(Math.max(...rows.map((r) => r.rolledUpAt.getTime()))).toISOString()
      : null,
  };
}
