import { type Actor, compareInstants } from '@ocmgr/core';
import { lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { MigrationStateError } from '../errors.js';
import {
  MigrationCutoverPlan,
  MigrationCutoverState,
  MigrationGapAcceptance,
  migrationBoundaryForConnection,
} from './boundaries.js';
import { migrationRun } from './state.js';
import { migrationReport } from './worker.js';

export const MigrationCutoverInput = z.strictObject({
  id: z.uuid().toLowerCase(),
  action: z.enum(['prepare', 'verify', 'complete']),
  plan: MigrationCutoverPlan.optional(),
  acceptedGaps: z.array(MigrationGapAcceptance).max(500).default([]),
});
export async function migrationCutover(
  tx: TenantTx,
  raw: z.infer<typeof MigrationCutoverInput>,
  actor: Actor = { type: 'user' },
) {
  const input = MigrationCutoverInput.parse(raw);
  await lockWorkspace(tx, 'exclusive', 'migration.cutover');
  const run = await migrationRun(tx, input.id);
  if (input.action === 'verify') return migrationReport(tx, input.id);
  if (input.action === 'prepare') {
    if (run.status !== 'ready')
      throw new MigrationStateError('CONFLICT', 'Finish extraction before preparing cutover.');
    if (input.plan === undefined)
      throw new MigrationStateError(
        'USAGE',
        'Preparing a cutover needs a plan: its live sources and workflows.',
      );
    const plan = MigrationCutoverPlan.parse(input.plan);
    const now = new Date().toISOString();
    if (plan.sources.some((s) => compareInstants(s.liveAfter, now) > 0))
      throw new MigrationStateError('CONFLICT', 'A live boundary cannot be in the future.');
    if (MigrationCutoverState.safeParse(run.cutover).success) {
      if (JSON.stringify(MigrationCutoverState.parse(run.cutover).plan) !== JSON.stringify(plan))
        throw new MigrationStateError(
          'CONFLICT',
          'Prepared boundaries are immutable because native ingest may already have used them.',
        );
      return migrationReport(tx, input.id);
    }
    for (const source of plan.sources) {
      const [connection] = await tx
        .select()
        .from(schema.connections)
        .where(eq(schema.connections.id, source.connectionId));
      if (!connection || connection.config.connector === 'commonroom' || connection.kind === 'csv')
        throw new MigrationStateError(
          'CONFLICT',
          'Each cutover source must be a native connection in this workspace.',
        );
      const [prior] = await tx
        .select({ id: schema.migrationRuns.id })
        .from(schema.migrationRuns)
        .where(migrationBoundaryForConnection(source.connectionId))
        .limit(1);
      if (prior)
        throw new MigrationStateError(
          'CONFLICT',
          'This live connection already has a migration boundary. Reuse its migration report.',
        );
      const [existingActivity] = await tx
        .select({ id: schema.activityEvents.id })
        .from(schema.activityEvents)
        .where(eq(schema.activityEvents.connectionId, source.connectionId))
        .limit(1);
      if (existingActivity)
        throw new MigrationStateError(
          'CONFLICT',
          'Prepare the boundary before ingesting the replacement connection.',
        );
    }
    for (const workflow of plan.workflows) {
      const [rule] = await tx
        .select({ id: schema.routingRules.id })
        .from(schema.routingRules)
        .where(eq(schema.routingRules.id, workflow.ruleId));
      if (!rule)
        throw new MigrationStateError('NOT_FOUND', 'Routing rule not found in this workspace.');
    }
    await tx
      .update(schema.migrationRuns)
      .set({
        cutover: { plan, preparedAt: new Date().toISOString(), acceptedGaps: [] },
        updatedAt: new Date(),
      })
      .where(eq(schema.migrationRuns.id, input.id));
  } else {
    if (run.status !== 'ready')
      throw new MigrationStateError(
        'CONFLICT',
        'Only an extracted, reconciled migration can complete cutover.',
      );
    // An unprepared run has `{}` here. Report the missing preparation rather
    // than a ZodError about a `plan` field `complete` does not take.
    const prepared = MigrationCutoverState.safeParse(run.cutover);
    if (!prepared.success)
      throw new MigrationStateError(
        'CONFLICT',
        'Prepare the cutover plan before completing the cutover.',
      );
    const state = prepared.data;
    const report = await migrationReport(tx, input.id);
    if (report.live.blockers.length)
      throw new MigrationStateError('CONFLICT', report.live.blockers.join(' '));
    const gaps = new Set(report.blockers);
    if (input.acceptedGaps.some((a) => !gaps.has(a.gap)))
      throw new MigrationStateError(
        'CONFLICT',
        'An acceptance must name an exact current report discrepancy.',
      );
    if (report.blockers.some((g) => !input.acceptedGaps.some((a) => a.gap === g)))
      throw new MigrationStateError(
        'CONFLICT',
        'Every remaining discrepancy needs an explicit customer acceptance reason.',
      );
    await tx
      .update(schema.migrationRuns)
      .set({
        status: 'completed',
        updatedAt: new Date(),
        cutover: {
          ...run.cutover,
          ...state,
          acceptedGaps: input.acceptedGaps,
          completedAt: new Date().toISOString(),
        },
      })
      .where(eq(schema.migrationRuns.id, input.id));
  }
  await tx.insert(schema.auditEvents).values({
    actorType: actor.type,
    actorId: actor.id,
    action: `migration.cutover.${input.action}`,
    subjects: { migrationId: input.id },
    after: { acceptedGaps: input.acceptedGaps },
  });
  return migrationReport(tx, input.id);
}
