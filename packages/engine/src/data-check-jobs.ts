/**
 * `data_check.sweep` / `data_check.run`: the daily {@link checkData} of each
 * workspace.
 *
 * A first pass that finds something asks for a second one two hours later, and
 * only what both found is saved and logged: work that was merely mid-way has
 * finished by then. The ids travel in that job's payload and nowhere else; the
 * table and the log hold counts.
 */
import { schema, type TenantDb, type TenantTx } from '@ocmgr/db';
import {
  defineSystemJob,
  enqueueBatch,
  type SystemJobDefinition,
  workspacePaused,
} from '@ocmgr/jobs';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { checkData, DATA_CHECK_RULES, type DataCheckFinding } from './data-check.js';

const { dataChecks } = schema;

/** After the nightly backups, which read every table too. */
export const DATA_CHECK_CRON = '37 4 * * *';
/** How long work in progress has to finish before a second look. */
export const DATA_CHECK_AGAIN_SECONDS = 2 * 60 * 60;

const DataCheckPayload = z.object({
  workspaceId: z.uuid(),
  /** The first pass: when it was, and what it found by rule. Absent on a first pass. */
  first: z
    .object({
      at: z.iso.datetime(),
      /** Includes clean rules. Older queued jobs only carried the open findings. */
      rules: z.array(z.string()).optional(),
      /** Null: the rule did not finish. */
      found: z.record(z.string(), z.array(z.string()).nullable()),
    })
    .optional(),
});
type DataCheckPayload = z.infer<typeof DataCheckPayload>;

/** Replace the workspace's saved result, unless that is of this check or a later one. Says whether it did. */
export async function saveDataCheck(
  tx: TenantTx,
  findings: readonly DataCheckFinding[],
  at: Date,
): Promise<boolean> {
  const broken = Object.fromEntries(findings.map(({ rule, broken }) => [rule, broken]));
  const saved = await tx
    .insert(dataChecks)
    .values({ workspaceId: tx.workspaceId, checkedAt: at, broken })
    .onConflictDoUpdate({
      target: dataChecks.workspaceId,
      set: { checkedAt: at, broken },
      setWhere: sql`${dataChecks.checkedAt} < excluded.checked_at`,
    })
    .returning({ at: dataChecks.checkedAt });
  return saved.length > 0;
}

/** The last saved result, for the rules this version has. Null before the first. */
export async function lastDataCheck(
  tx: TenantTx,
): Promise<{ checkedAt: string; broken: Record<string, number>; unfinished: string[] } | null> {
  const [row] = await tx.select().from(dataChecks);
  if (!row) return null;
  const rules = Object.entries(row.broken).filter(([rule]) => DATA_CHECK_RULES.includes(rule));
  return {
    checkedAt: row.checkedAt.toISOString(),
    broken: Object.fromEntries(
      rules.filter((entry): entry is [string, number] => entry[1] !== null && entry[1] > 0),
    ),
    // A check saved by an older version may not have run every current rule.
    unfinished: DATA_CHECK_RULES.filter((rule) => row.broken[rule] == null),
  };
}

export function dataCheckJobs(db: TenantDb, hosted = false) {
  const run: SystemJobDefinition<DataCheckPayload> = defineSystemJob({
    name: 'data_check.run',
    schema: DataCheckPayload,
    // Every rule may take its whole budget.
    queue: {
      policy: 'short',
      retryLimit: 1,
      retryDelay: 300,
      expireInSeconds: (DATA_CHECK_RULES.length + 3) * 120,
    },
    work: { localConcurrency: 1 },
    sendOptions: ({ workspaceId, first }) => ({
      // One second look for each day's check, also when a first look is retried.
      singletonKey: first ? `${workspaceId}:${first.at.slice(0, 10)}` : workspaceId,
    }),
    run: async ({ workspaceId, first }, ctx) => {
      // Deliveries and segments stand still while a subscription is paused.
      if (await workspacePaused(ctx, workspaceId, hosted)) return;
      const at = first?.at ?? ctx.now().toISOString();
      // A rule introduced between passes has no first result to confirm.
      // Leave it absent so lastDataCheck reports it as unfinished.
      const checked = first?.rules;
      const findings = (await checkData(db, workspaceId, first?.found)).filter(
        (finding) => !checked || checked.includes(finding.rule),
      );
      const open = findings.filter((f) => f.broken !== 0);
      if (!first && open.length) {
        const found = Object.fromEntries(
          open.map((f) => [f.rule, f.broken === null ? null : f.ids]),
        );
        await ctx.enqueue(
          run,
          { workspaceId, first: { at, found, rules: findings.map((f) => f.rule) } },
          { startAfter: DATA_CHECK_AGAIN_SECONDS },
        );
        return;
      }
      // It outlived its expiry, and its retry is running.
      ctx.signal?.throwIfAborted();
      const saved = await db.tenant(workspaceId, (tx) => saveDataCheck(tx, findings, new Date(at)));
      const broken = Object.fromEntries(
        open.filter((f) => f.broken !== null).map((f) => [f.rule, f.broken]),
      );
      if (saved && Object.keys(broken).length)
        ctx.log('data check: stored data breaks a rule', { workspace_id: workspaceId, broken });
    },
  });
  const sweep = defineSystemJob({
    name: 'data_check.sweep',
    schema: z.object({}).strict(),
    queue: { policy: 'singleton', retryLimit: 2, retryDelay: 300, expireInSeconds: 120 },
    work: { localConcurrency: 1 },
    run: async (_payload, ctx) => {
      const { rows } = await db.sweeper((tx) =>
        tx.execute<{ workspaceId: string }>(
          sql`select id as "workspaceId" from public.workspaces order by id`,
        ),
      );
      if (rows.length) await enqueueBatch(ctx, run, rows);
    },
  });
  return { run, sweep };
}
