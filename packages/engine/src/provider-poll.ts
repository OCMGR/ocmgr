import { schema, type TenantTx } from '@ocmgr/db';
import {
  automationSecrets,
  checkProvider,
  type ProviderState,
  type TenantRunner,
} from '@ocmgr/events';
import { lockWorkspace } from '@ocmgr/vault';
import { and, eq, lte, sql } from 'drizzle-orm';
import { openAttention, recoverAttention } from './attention.js';

const deliveries = schema.routineDeliveries,
  routes = schema.routineDestinations;
const terminal = ['completed', 'failed', 'cancelled'];
export function nextProviderCheck(start: Date, now: Date, count: number, state: string) {
  if (
    terminal.includes(state) ||
    state === 'unavailable' ||
    now.getTime() - start.getTime() >= 86400000 ||
    count >= 100
  )
    return null;
  const minutes =
    state === 'retry' ? Math.min(30, 2 ** Math.min(count, 5)) : count < 4 ? 1 : count < 15 ? 5 : 30;
  return new Date(now.getTime() + minutes * 60000 + Math.floor(Math.random() * 5000));
}
// Both transactions verify the current grant. No connection is held across the GET.
async function live(tx: TenantTx, id: string) {
  const [row] = await tx
    .select({ delivery: deliveries, route: routes })
    .from(deliveries)
    .innerJoin(routes, eq(routes.id, deliveries.destinationId))
    .where(
      and(
        eq(deliveries.id, id),
        eq(deliveries.routeVersion, routes.routeVersion),
        sql`${routes.disabledAt} is null and not ${deliveries.test}`,
      ),
    )
    .for('share', { of: routes });
  if (
    !row?.delivery.providerRun ||
    !['chatgpt_workspace_agent', 'n8n'].includes(row.route.provider)
  )
    return;
  const key = row.route.providerConfig.reporter_key;
  if (
    key &&
    !(
      await tx.execute(
        sql`select 1 from api_keys where id=${key} and revoked_at is null and cardinality(scopes)=0`,
      )
    ).rows.length
  )
    return;
  return row;
}
export async function pollAutomation(run: TenantRunner, id: string, fetchImpl?: typeof fetch) {
  if (process.env.OCMGR_WORKFLOWS === 'off') return;
  const claim = await run(async (tx) => {
    await lockWorkspace(tx, 'shared');
    const row = await live(tx, id);
    if (!row) {
      await tx.update(deliveries).set({ checkAfter: null }).where(eq(deliveries.id, id));
      return;
    }
    const [lease] = await tx
      .update(deliveries)
      .set({ checkAfter: sql`now()+interval '2 minutes'`, checkCount: sql`check_count+1` })
      .where(
        and(
          eq(deliveries.id, id),
          lte(deliveries.checkAfter, new Date()),
          eq(deliveries.checkCount, row.delivery.checkCount),
        ),
      )
      .returning({ count: deliveries.checkCount });
    if (!lease) return;
    return { ...row, count: lease.count, secrets: await automationSecrets(tx, row.route) };
  });
  if (!claim?.delivery.providerRun) return;
  const state = await checkProvider(
    claim.route.provider,
    claim.route.providerConfig,
    claim.secrets,
    claim.delivery.providerRun,
    fetchImpl,
  );
  await run(async (tx) => {
    // A provider result can start a run after erasure has collected its anchors.
    await lockWorkspace(tx, 'shared');
    const current = await live(tx, id);
    if (
      !current ||
      process.env.OCMGR_WORKFLOWS === 'off' ||
      current.delivery.providerRun !== claim.delivery.providerRun ||
      current.delivery.checkCount !== claim.count
    )
      return;
    const now = new Date();
    const [saved] = await tx
      .update(deliveries)
      .set({
        checkAfter: nextProviderCheck(claim.delivery.createdAt, now, claim.count, state),
        providerCheckedAt: now,
        ...(state === 'retry' ? {} : { providerState: state }),
      })
      .where(and(eq(deliveries.id, id), eq(deliveries.checkCount, claim.count)))
      .returning({ id: deliveries.id });
    if (!saved || state === 'retry' || state === claim.delivery.providerState) return;
    await observe(tx, id, state, claim.count);
  });
}
async function observe(
  tx: TenantTx,
  id: string,
  state: ProviderState | 'unavailable',
  count: number,
) {
  const [match] = await tx
    .select({ d: schema.workflowDispatches, f: schema.workflowDefinitions })
    .from(schema.workflowDispatches)
    .innerJoin(
      schema.workflowDefinitions,
      eq(schema.workflowDefinitions.id, schema.workflowDispatches.definitionId),
    )
    .where(
      sql`transport_id=${id} and tenant='routine' and enabled and ${schema.workflowDispatches.createdAt}>now()-interval '14 days' and not exists(select 1 from workflow_definitions newer where newer.subscription_id=${schema.workflowDefinitions.subscriptionId} and newer.revision>${schema.workflowDefinitions.revision})`,
    )
    .for('update', { of: schema.workflowDispatches });
  if (!match) return;
  const { d, f } = match;
  // Only the original execution is linked to this provider ID, never a later rerun.
  let [r] = await tx
    .select()
    .from(schema.workflowRuns)
    .where(
      and(
        eq(schema.workflowRuns.dispatchId, d.id),
        eq(schema.workflowRuns.executionKey, 'initial'),
      ),
    );
  if (!r && !d.latestRun)
    [r] = await tx
      .insert(schema.workflowRuns)
      .values({
        dispatchId: d.id,
        executionKey: 'initial',
        principal: f.principal,
        clientId: f.clientId,
      })
      .returning();
  if (!r || (d.latestRun && d.latestRun !== r.id)) return;
  await tx.insert(schema.workflowSteps).values({
    runId: r.id,
    source: 'provider',
    updateId: `check_${count}`,
    digest: state,
    sequence: r.sequence,
    detail: { state, steps: [] },
  });
  let outcome = r.state;
  if (state === 'failed') outcome = 'failed';
  else if (!['completed', 'failed', 'skipped'].includes(r.state)) {
    if (state === 'cancelled') outcome = 'skipped';
    else if (state === 'completed')
      outcome = Array.isArray(f.plan.steps) && f.plan.steps.length ? 'waiting' : 'completed';
    else if (!r.sequence) outcome = state === 'suspended' ? 'waiting' : 'running';
  }
  await tx
    .update(schema.workflowRuns)
    .set({ state: outcome, updatedAt: new Date() })
    .where(eq(schema.workflowRuns.id, r.id));
  await tx
    .update(schema.workflowDispatches)
    .set({ state: outcome, latestRun: r.id, updatedAt: new Date() })
    .where(eq(schema.workflowDispatches.id, d.id));
  if (state === 'failed' || state === 'cancelled')
    await recoverAttention(tx, sql`run_id=${r.id} and operation like '%:request'`, 'superseded');
  if ((state === 'failed' && r.state !== 'failed') || state === 'unavailable')
    await openAttention(
      tx,
      {
        source: 'workflow',
        key: `${d.definitionId}:provider:${state}`,
        principal: f.principal,
        client: f.clientId,
        service: String(f.plan.name),
        reason: state === 'failed' ? 'workflow_failed' : 'connection',
      },
      { operation: `${r.id}:provider:${state}`, runId: r.id, dispatchId: d.id },
    );
}
