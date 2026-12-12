import { readBillingFamily, schema, type TenantTx } from '@ocmgr/db';
import { and, gte, lt } from 'drizzle-orm';
import { z } from 'zod';
import { getJudgmentUsage } from './judgment.js';

export { UsageAlertFraction, UsageCapEvents } from './usage-state.js';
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
      billingWorkspaceId: z.string(),
      billingWorkspaceName: z.string(),
      workspaces: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          holdsPlan: z.boolean(),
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
      'Current calendar-month billable events for the billing family; null with billing off or for a standalone workspace. Existing counts remain local.',
    ),
  billing: z.enum(['off', 'polar']),
  days: z.array(
    z.object({
      day: z.string(),
      metric: z.enum(schema.USAGE_METRICS),
      count: z.number(),
      billed_at: z.string().nullable(),
      submitted_count: z.number().nullable(),
    }),
  ),
  months: z.array(
    z.object({
      month: z.string(),
      totals: Totals,
      judgment: ProviderUsage,
      tone: ProviderUsage,
      estimated_billable_events: z
        .number()
        .nullable()
        .describe(
          'Calendar-month estimate using the root plan allowance and that month’s family total when billing is shared (including the current month); totals remain workspace-local.',
        ),
    }),
  ),
  refreshed_at: z.string().nullable(),
  included_events: z.number().nullable().optional(),
  cap_events: z.number().nullable().optional(),
  alert_fraction: z.number().optional(),
  state: z.enum(['open', 'capped']).optional(),
  /**
   * Whether the plan's included allowance has been read back from Polar yet.
   * `unknown` is our failure, not the customer's spend, and nothing is paused
   * for it: the cap simply cannot be evaluated until reconcile reads the plan.
   */
  allowance: z.enum(['known', 'unknown']).optional(),
  /** Why, in a sentence, when `allowance` is `unknown` and a cap is set. */
  allowance_note: z.string().optional(),
  tier: z.enum(['none', 'starter', 'pro']).optional(),
});
export type UsageResult = z.infer<typeof UsageResult>;

/** Calendar-month usage; the invoice remains Polar's billing-cycle calculation. */
export async function getUsage(
  tx: TenantTx,
  billing: 'off' | 'polar' = 'off',
  now = new Date(),
): Promise<UsageResult> {
  const current = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const previous = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const rows = await tx
    .select()
    .from(schema.usageDays)
    .where(
      and(
        gte(schema.usageDays.day, previous.toISOString().slice(0, 10)),
        lt(schema.usageDays.day, next.toISOString().slice(0, 10)),
      ),
    )
    .orderBy(schema.usageDays.day, schema.usageDays.metric);
  // Off means these columns are not even read, including stale hosted settings
  // on a database moved to a self-host installation.
  const shared = billing === 'polar' ? await readBillingFamily(tx, now) : null;
  const settings = shared?.policy;
  // The two months one after another: each reads judgment usage, and the
  // transaction is one client, which serves one query at a time.
  const months = [];
  for (const date of [current, previous]) {
    const month = date.toISOString().slice(0, 7);
    const totals = { events_in: 0, events_out: 0, events_in_backfill: 0, events_out_backfill: 0 };
    for (const row of rows) if (row.day.startsWith(month)) totals[row.metric] += row.count;
    const familyMonth =
      shared && shared.family.workspaces.length > 1
        ? date === current
          ? shared
          : await readBillingFamily(tx, date)
        : null;
    const used = familyMonth
      ? familyMonth.family.eventsIn + familyMonth.family.eventsOut
      : totals.events_in + totals.events_out;
    months.push({
      month,
      judgment: await getJudgmentUsage(tx, date),
      tone: await getJudgmentUsage(tx, date, 'tone'),
      totals,
      estimated_billable_events:
        settings?.included == null ? null : Math.max(0, used - settings.included),
    });
  }
  const policy = settings;
  const total = shared ? shared.family.eventsIn + shared.family.eventsOut : 0;
  return {
    billing,
    family: shared && shared.family.workspaces.length > 1 ? shared.family : null,
    judgment: await getJudgmentUsage(tx, now),
    tone: await getJudgmentUsage(tx, now, 'tone'),
    months,
    days: rows.map((r) => ({
      day: r.day,
      metric: r.metric,
      count: r.count,
      billed_at: r.billedAt?.toISOString() ?? null,
      submitted_count: r.submittedCount,
    })),
    refreshed_at: rows.length
      ? new Date(Math.max(...rows.map((r) => r.rolledUpAt.getTime()))).toISOString()
      : null,
    ...(billing === 'off'
      ? {}
      : {
          included_events: settings?.included ?? null,
          cap_events: settings?.cap ?? null,
          alert_fraction: settings?.fraction ?? 0.8,
          tier: z.enum(['none', 'starter', 'pro']).parse(settings?.tier ?? 'none'),
          allowance: settings?.included == null ? ('unknown' as const) : ('known' as const),
          /*
           * A cap counts events beyond the allowance. An unknown allowance
           * cannot establish an overage, so a missing reconciliation must
           * not pause the workspace's queues.
           */
          state:
            policy?.cap != null && policy.included != null && total >= policy.included + policy.cap
              ? ('capped' as const)
              : ('open' as const),
          ...(settings?.included == null && settings?.cap != null
            ? {
                allowance_note:
                  'Your plan’s included allowance has not been read from Polar yet, so your cap cannot be applied and nothing has been paused. It will apply as soon as the plan is read.',
              }
            : {}),
        }),
  };
}
