import { randomUUID } from 'node:crypto';
import { schema, type TenantTx } from '@ocmgr/db';
import { automationSecrets, claimId, routineRow, sealAutomation, zapTarget } from '@ocmgr/events';
import { lockWorkspace } from '@ocmgr/vault';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  checkOperations,
  conflict,
  type OperationsAccess,
  operationKey,
  unavailable,
} from './operations-access.js';
import { progressInput, reportProgress, startRun } from './workflow.js';

export const callbackInput = z.strictObject({
  action: z.enum(['verify', 'subscribe', 'unsubscribe', 'claim', 'checkpoint', 'refresh']),
  subscription: z.string().regex(/^cr_[A-Za-z0-9_-]{1,100}$/),
  hook_url: zapTarget.optional(),
  hook_id: z.uuid().optional(),
  delivery: z
    .string()
    .regex(/^rd_[A-Za-z0-9_-]{1,100}$/)
    .optional(),
  workflow_id: operationKey.optional(),
  execution_id: z
    .string()
    .regex(/^[0-9]{1,30}$/)
    .optional(),
  checkpoint_id: operationKey.optional(),
  step: operationKey.optional(),
  state: z.enum(['running', 'waiting', 'completed', 'skipped', 'failed']).optional(),
  reason: z
    .enum([
      'approval_required',
      'input_required',
      'connection',
      'rejected',
      'timeout',
      'blocked',
      'unknown',
    ])
    .optional(),
  final: z.boolean().optional(),
});
export const callbackOutput = z.strictObject({
  ok: z.boolean(),
  proceed: z.boolean().optional(),
  hook_id: z.uuid().optional(),
  run_id: z.uuid().optional(),
  steps: z.array(operationKey).optional(),
});
const deliveries = schema.routineDeliveries,
  routes = schema.routineDestinations;
export async function automationCallback(
  tx: TenantTx,
  a: OperationsAccess,
  q: z.infer<typeof callbackInput>,
) {
  checkOperations();
  const hook = ['subscribe', 'unsubscribe'].includes(q.action);
  // Vault fence shared, before the route row: every action can report on a member's run.
  await lockWorkspace(tx, 'shared');
  const route = await routineRow(
    tx,
    q.subscription,
    hook ? { lockForUpdate: true } : { lockForDelivery: true },
  );
  if (
    (route.archivedAt && q.action !== 'unsubscribe') ||
    !['zapier', 'n8n', 'discourse_workflows', 'chatgpt_workspace_agent'].includes(route.provider)
  )
    return unavailable();
  if (q.action === 'refresh') {
    if ((!a.owner && !a.operator) || !q.delivery || route.disabledAt) return unavailable();
    const [row] = await tx
      .update(deliveries)
      .set({ checkAfter: new Date() })
      .where(
        and(
          eq(deliveries.id, q.delivery),
          eq(deliveries.destinationId, route.id),
          eq(deliveries.routeVersion, route.routeVersion),
          sql`provider_run is not null and check_after is not null and check_after>now() and provider_checked_at<now()-interval '1 minute' and created_at>now()-interval '24 hours'`,
        ),
      )
      .returning({ id: deliveries.id });
    if (!row) return unavailable();
    return { ok: true };
  }
  const key = route.providerConfig.reporter_key;
  if (!key || (!a.operator && (a.principal !== `api:${key}` || a.client !== a.principal)))
    return unavailable();
  if (
    !(
      await tx.execute(
        sql`select 1 from api_keys where id=${key} and revoked_at is null and cardinality(scopes)=0`,
      )
    ).rows.length
  )
    return unavailable();
  const reporter = {
    principal: `api:${key}`,
    client: `api:${key}`,
    owner: false,
    operator: false,
    human: false,
  };
  // Cleared steps are saved as an empty string.
  const labels = route.providerConfig.steps ? route.providerConfig.steps.split(',') : [];
  const steps = labels.map((_, i) => `step_${i + 1}`);
  if (q.action === 'verify') {
    // A test that names its workflow also proves the ID real deliveries will be checked against.
    if (q.workflow_id && q.workflow_id !== route.providerConfig.workflow_id)
      return conflict('The workflow ID on this destination belongs to another workflow.');
    return { ok: true, steps };
  }
  const zap = route.provider === 'zapier';
  if (hook) {
    if (!zap) return unavailable();
    const settings = await automationSecrets(tx, route);
    if (q.action === 'subscribe') {
      if (!q.hook_url) return unavailable();
      if (route.hookId) {
        if (settings.endpoint !== q.hook_url)
          return conflict('Disconnect the current Zap before replacing it.');
        return { ok: true, hook_id: route.hookId };
      }
      const hookId = randomUUID();
      await tx
        .update(routes)
        .set({
          hookId,
          tokenEnc: await sealAutomation(tx, route.id, { ...settings, endpoint: q.hook_url }),
          disabledAt: settings.ownerPaused ? (route.disabledAt ?? new Date()) : null,
          enabledAt: sql`clock_timestamp()`,
          routeVersion: route.routeVersion + 1,
        })
        .where(eq(routes.id, route.id));
      return { ok: true, hook_id: hookId };
    }
    if (!q.hook_id) return unavailable();
    delete settings.endpoint;
    if (q.hook_id === route.hookId)
      await tx
        .update(routes)
        .set({
          hookId: null,
          disabledAt: new Date(),
          tokenEnc: await sealAutomation(tx, route.id, settings),
          routeVersion: route.routeVersion + 1,
        })
        .where(eq(routes.id, route.id));
    return { ok: true };
  }
  if (route.disabledAt || route.provider === 'chatgpt_workspace_agent') return unavailable();
  if (zap && (!route.hookId || !q.delivery)) return unavailable();
  if (!zap && (!q.execution_id || q.workflow_id !== route.providerConfig.workflow_id))
    return unavailable();
  const [delivery] = await tx
    .select()
    .from(deliveries)
    .where(
      and(
        eq(deliveries.destinationId, route.id),
        eq(deliveries.routeVersion, route.routeVersion),
        eq(deliveries.test, false),
        q.delivery
          ? eq(deliveries.id, claimId(route.id, q.delivery))
          : eq(deliveries.providerRun, q.execution_id ?? unavailable()),
        sql`status in ('sending','success','pending','failed') and attempts>0 and created_at>now()-interval '14 days'`,
      ),
    )
    .for('update');
  if (!delivery) return unavailable();
  const id = delivery.id;
  if (q.action === 'claim') {
    if (!q.delivery) return unavailable();
    if (delivery.consumedAt) return { ok: true, proceed: false };
    const secrets = zap ? undefined : await automationSecrets(tx, route);
    const read = !!secrets?.read_key;
    // A delayed error workflow carries only the execution number. Reassigning a
    // number after an instance reset would attach old errors to the new delivery.
    if (!zap) {
      const execution = q.execution_id ?? unavailable();
      await tx.execute(
        sql`select pg_advisory_xact_lock(20261221,hashtext(${`${route.id}:${execution}`}))`,
      );
      const [prior] = await tx
        .select({ id: deliveries.id })
        .from(deliveries)
        .where(and(eq(deliveries.destinationId, route.id), eq(deliveries.providerRun, execution)))
        .limit(1);
      if (prior)
        return conflict(
          'This execution number is already bound. If the workflow tool was reset, pair a new destination.',
        );
    }
    await tx
      .update(deliveries)
      .set({
        // A verified, bound claim also settles an ambiguous or lost HTTP acknowledgement.
        consumedAt: new Date(),
        status: 'success',
        finishedAt: new Date(),
        errorCode: null,
        ...(!zap
          ? {
              providerRun: q.execution_id,
              checkAfter: read ? new Date(Date.now() + 120000) : null,
            }
          : {}),
      })
      .where(eq(deliveries.id, id));
    // The hook intake proves delivery, not that any Zap actions ran.
    if (zap) return { ok: true, proceed: true, steps };
    const run = await startRun(tx, reporter, {
      subscription: route.id,
      delivery: id,
      execution_key: 'initial',
    });
    // Keep the provider binding immutable. Only store the execution number, never the hook URL.
    await tx
      .update(schema.workflowRuns)
      .set({ externalId: q.execution_id })
      .where(eq(schema.workflowRuns.id, run.id));
    return { ok: true, proceed: true, run_id: run.id, steps };
  }
  if (
    !delivery.consumedAt ||
    (!zap && delivery.providerRun !== q.execution_id) ||
    !q.checkpoint_id ||
    !q.state
  )
    return unavailable();
  const run = await startRun(tx, reporter, {
    subscription: route.id,
    delivery: id,
    execution_key: 'initial',
  });
  // A repeated action uses its original sequence, so reportProgress can compare the full digest.
  const [old] = await tx
    .select({ sequence: schema.workflowSteps.sequence })
    .from(schema.workflowSteps)
    .where(
      and(
        eq(schema.workflowSteps.runId, run.id),
        eq(schema.workflowSteps.source, 'reported'),
        eq(schema.workflowSteps.updateId, q.checkpoint_id),
      ),
    );
  if (q.step && !steps.includes(q.step)) return unavailable();
  const state = q.state === 'failed' || q.state === 'waiting' || q.final ? q.state : 'running';
  if (!q.step && !q.final && q.state !== 'failed')
    return conflict('Choose a step or report a final result.');
  if (!old && state === 'completed' && steps.length) {
    const done = new Set<string>();
    for (const row of (
      await tx.execute<{ key: string }>(
        sql`select key from (select distinct on (t->>'key') t->>'key' as key,t->>'state' as state from workflow_steps s cross join lateral jsonb_array_elements(s.detail->'steps') t where run_id=${run.id} and source='reported' order by t->>'key',s.sequence desc) latest where state in ('completed','skipped')`,
      )
    ).rows)
      done.add(row.key);
    if (q.step) done.add(q.step);
    if (steps.some((k) => !done.has(k)))
      return conflict('Report or skip every configured step before completing the workflow.');
  }
  await reportProgress(
    tx,
    reporter,
    progressInput.parse({
      run_id: run.id,
      update_id: q.checkpoint_id,
      sequence: old?.sequence ?? run.sequence + 1,
      state,
      steps: q.step ? [{ key: q.step, state: q.state, reason: q.reason }] : [],
    }),
  );
  return { ok: true, run_id: run.id };
}
