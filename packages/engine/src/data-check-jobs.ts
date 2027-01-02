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
  /** What the first pass found, by rule. Absent on a first pass. */
  found: z.record(z.string(), z.array(z.string())).optional(),
});
type DataCheckPayload = z.infer<typeof DataCheckPayload>;

/** Replace the workspace's saved result. */
export async function saveDataCheck(
  tx: TenantTx,
  findings: readonly DataCheckFinding[],
  at: Date,
): Promise<void> {
  const broken = Object.fromEntries(findings.map(({ rule, broken }) => [rule, broken]));
  await tx
    .insert(dataChecks)
    .values({ workspaceId: tx.workspaceId, checkedAt: at, broken })
    .onConflictDoUpdate({ target: dataChecks.workspaceId, set: { checkedAt: at, broken } });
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
    unfinished: rules.filter(([, broken]) => broken === null).map(([rule]) => rule),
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
    sendOptions: ({ workspaceId, found }) => ({
      singletonKey: found ? `${workspaceId}:again` : workspaceId,
    }),
    run: async ({ workspaceId, found }, ctx) => {
      // Deliveries and segments stand still while a subscription is paused.
      if (await workspacePaused(ctx, workspaceId, hosted)) return;
      const findings = await checkData(db, workspaceId, found);
      const suspects = Object.fromEntries(
        findings.filter((f) => f.ids.length).map((f) => [f.rule, f.ids]),
      );
      if (!found && Object.keys(suspects).length) {
        await ctx.enqueue(
          run,
          { workspaceId, found: suspects },
          { startAfter: DATA_CHECK_AGAIN_SECONDS },
        );
        return;
      }
      await db.tenant(workspaceId, (tx) => saveDataCheck(tx, findings, ctx.now()));
      const broken = Object.fromEntries(
        findings.filter((f) => f.broken !== 0).map((f) => [f.rule, f.broken]),
      );
      if (Object.keys(broken).length)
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
