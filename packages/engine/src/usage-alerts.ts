import { readBillingWorkspace, readUsageLimit, schema, type TenantDb } from '@ocmgr/db';
import { and, eq, sql } from 'drizzle-orm';

export interface UsageAlert {
  workspaceId: string;
  month: string;
  threshold: 'warning' | 'cap';
  overage: number;
  cap: number;
}
/**
 * One append-only row per workspace, calendar month and kind, or nothing.
 *
 * The caller already holds the workspace's advisory lock, so "has this been
 * claimed?" and the claim itself cannot interleave with another rollup's.
 */
async function claimMonthly(
  tx: Parameters<Parameters<TenantDb['tenant']>[1]>[0],
  month: string,
  action: 'usage.allowance_unknown',
  after: Record<string, unknown>,
): Promise<void> {
  const existing = await tx
    .select({ id: schema.auditEvents.id })
    .from(schema.auditEvents)
    .where(
      // The month on the row, not the row's own clock: this is claimed for the
      // month being evaluated, which a backfilled or replayed rollup can reach
      // from outside it.
      and(eq(schema.auditEvents.action, action), sql`subjects->>'month' = ${month}`),
    )
    .limit(1);
  if (existing.length) return;
  await tx.insert(schema.auditEvents).values({
    actorType: 'system',
    action,
    subjects: { month },
    after,
    reason:
      'A usage cap could not be evaluated: the plan allowance has not been read back from Polar. Nothing was paused; check billing.reconcile.',
  });
}

/** Persist one notification claim per month/threshold before external I/O. */
export async function notifyUsageThresholds(
  db: TenantDb,
  workspaceId: string,
  billing: 'off' | 'polar',
  notify: (alert: UsageAlert) => Promise<void>,
  now = new Date(),
): Promise<number> {
  if (billing === 'off') return 0;
  const parent = await db.tenant(workspaceId, readBillingWorkspace);
  // Claim and notify once per family, under its plan holder's lock and owners.
  workspaceId = parent?.id ?? workspaceId;
  const alerts = await db.tenant(workspaceId, async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(20260918,hashtext(${workspaceId}))`);
    const limit = await readUsageLimit(tx, billing, now);
    if (!limit || limit.cap === null || limit.pausedBy === 'plan_lapsed') return [];
    /*
     * A cap the instance cannot evaluate: this workspace set one, and the
     * allowance it counts beyond has never been read back from Polar. The
     * customer is not paused for that and is not emailed about it, because the
     * cause is our reconciliation. One audit row a month tells the operator.
     */
    if (limit.allowance === 'unknown') {
      await claimMonthly(tx, limit.month, 'usage.allowance_unknown', {
        cap: limit.cap,
        used: limit.used,
        allowance: 'unknown',
      });
      return [];
    }
    // A zero-overage cap is reached only after the included allowance is used.
    if (limit.cap === 0 && limit.pausedBy !== 'cap') return [];
    const out: UsageAlert[] = [];
    for (const threshold of ['warning', 'cap'] as const) {
      const required = threshold === 'warning' ? limit.cap * limit.fraction : limit.cap;
      if ((limit.overage ?? 0) < required) continue;
      const existing = await tx
        .select({ id: schema.auditEvents.id })
        .from(schema.auditEvents)
        .where(
          and(
            eq(schema.auditEvents.action, 'usage.alert'),
            // The month is a UTC one (ADR 0034). A bare `YYYY-MM-01` cast to
            // timestamptz is midnight in the *session's* time zone, which on a
            // Postgres west of UTC is hours after the month began. Claims in
            // those hours would be missed, allowing the alert to go out twice.
            sql`created_at >= ${`${limit.month}-01T00:00:00Z`}::timestamptz and subjects->>'month' = ${limit.month} and subjects->>'threshold' = ${threshold}`,
          ),
        )
        .limit(1);
      if (existing.length) continue;
      await tx.insert(schema.auditEvents).values({
        actorType: 'system',
        action: 'usage.alert',
        subjects: { month: limit.month, threshold },
        after: {
          cap: limit.cap,
          overage: limit.overage,
          fraction: limit.fraction,
        },
        reason: 'Usage threshold notification claimed; email or server log follows.',
      });
      out.push({
        workspaceId,
        month: limit.month,
        threshold,
        overage: limit.overage ?? 0,
        cap: limit.cap,
      });
    }
    return out;
  });
  for (const alert of alerts) await notify(alert);
  return alerts.length;
}
