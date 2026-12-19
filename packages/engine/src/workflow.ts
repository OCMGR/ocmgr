import { createHash } from 'node:crypto';
import { RequestRefusedError } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { openAttention, recoverAttention } from './attention.js';
import {
  checkOperations,
  conflict,
  forbidden,
  type OperationsAccess,
  operationKey,
  unavailable,
} from './operations-access.js';

const definitions = schema.workflowDefinitions,
  dispatches = schema.workflowDispatches,
  runs = schema.workflowRuns,
  steps = schema.workflowSteps;
const title = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[\p{L}\p{N} _-]+$/u);
const plan = z.strictObject({
  name: title,
  steps: z
    .array(
      z.strictObject({ key: operationKey, label: title, optional: z.boolean().default(false) }),
    )
    .max(100)
    .refine((s) => new Set(s.map((v) => v.key)).size === s.length),
  link: z
    .string()
    .max(400)
    .regex(/^https:\/\/[a-z0-9.-]+\/(?:[a-zA-Z0-9_-]+\/)*\{id\}$/)
    .refine((v) => URL.canParse(v))
    .optional(),
});
export const reportingInput = z.strictObject({
  id: z.string().max(256),
  enabled: z.boolean(),
  plan,
});
export const reportingOutput = z.object({ revision: z.number(), enabled: z.boolean() });
const state = z.enum(['running', 'waiting', 'failed', 'completed', 'skipped']);
const transition = z.strictObject({
  key: operationKey,
  attempt: z.int().min(1).max(100).default(1),
  state,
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
});
const update = z.strictObject({
  update_id: operationKey,
  sequence: z.int().positive(),
  state,
  steps: z.array(transition).max(20),
  external_id: operationKey.optional(),
});
export const runInput = z.strictObject({
  delivery: z.string().min(1).max(512),
  subscription: z.string().max(256),
  execution_key: operationKey.default('initial'),
  previous_run: z.uuid().optional(),
  update: update.optional(),
});
export const progressInput = update.extend({ run_id: z.uuid() });
export const runOutput = z.object({
  id: z.uuid(),
  state: z.string(),
  sequence: z.number(),
  name: z.string(),
  link: z.string().nullable(),
  plan: plan.shape.steps,
  updates: z.array(
    z.object({
      source: z.string(),
      sequence: z.number(),
      at: z.string(),
      state: z.string(),
      steps: z.array(transition),
    }),
  ),
});
async function live(tx: TenantTx, id: string, a: OperationsAccess, configure = false) {
  const [sub] = (
    await tx.execute<{ principal: string; client_id: string }>(
      sql`select principal,coalesce(client_id,'') client_id from mcp_subscriptions where id=${id} and expires_at>clock_timestamp() and mcp_subscription_authorized(id) for share`,
    )
  ).rows;
  if (
    !sub ||
    (!(configure && a.owner) && (sub.principal !== a.principal || sub.client_id !== a.client))
  )
    return unavailable();
  return sub;
}
export async function configureReporting(
  tx: TenantTx,
  a: OperationsAccess,
  q: z.infer<typeof reportingInput>,
) {
  checkOperations();
  if (q.plan.link && !a.owner)
    return forbidden('Only an owner can register an external execution link.');
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`${tx.workspaceId}:workflow:${q.id}`},0))`,
  );
  const sub = await live(tx, q.id, a, true);
  const [old] = await tx
    .select()
    .from(definitions)
    .where(eq(definitions.subscriptionId, q.id))
    .orderBy(desc(definitions.revision))
    .limit(1);
  const revision = (old?.revision ?? 0) + 1;
  await tx.insert(definitions).values({
    subscriptionId: q.id,
    principal: sub.principal,
    clientId: sub.client_id,
    revision,
    enabled: q.enabled,
    plan: q.plan,
  });
  return { revision, enabled: q.enabled };
}
async function binding(tx: TenantTx, a: OperationsAccess, id: string, write: boolean) {
  const query = tx
    .select()
    .from(dispatches)
    .where(and(eq(dispatches.id, id), sql`created_at>now()-interval '14 days'`));
  const [d] = await (write ? query.for('update') : query);
  if (!d) return unavailable();
  const [def] = await tx.select().from(definitions).where(eq(definitions.id, d.definitionId));
  if (
    !def ||
    (((!a.owner && !a.operator) || write) &&
      (def.principal !== a.principal || (!a.human && def.clientId !== a.client)))
  )
    return unavailable();
  if (!write && !a.owner && !a.operator)
    await live(tx, d.destinationId, { ...a, client: def.clientId });
  if (write) {
    await live(tx, d.destinationId, a);
    const [current] = await tx
      .select()
      .from(definitions)
      .where(eq(definitions.subscriptionId, d.destinationId))
      .orderBy(desc(definitions.revision))
      .limit(1);
    if (
      !current?.enabled ||
      current.principal !== def.principal ||
      current.clientId !== def.clientId
    )
      return unavailable();
  }
  return { d, definition: plan.parse(def.plan) };
}
export async function workflowAccess(
  tx: TenantTx,
  a: OperationsAccess,
  id: string,
  write: boolean,
) {
  checkOperations();
  const [match] = await tx.select({ id: runs.dispatchId }).from(runs).where(eq(runs.id, id));
  if (!match) return unavailable();
  const bound = await binding(tx, a, match.id, write);
  const [r] = await tx.select().from(runs).where(eq(runs.id, id));
  if (!r) return unavailable();
  return { ...bound, r };
}
export async function showRun(tx: TenantTx, a: OperationsAccess, id: string) {
  const { r, definition } = await workflowAccess(tx, a, id, false);
  const updates = await tx
    .select()
    .from(steps)
    .where(eq(steps.runId, r.id))
    .orderBy(steps.sequence, steps.createdAt)
    .limit(500);
  return runOutput.parse({
    id,
    state: r.state,
    sequence: r.sequence,
    name: definition.name,
    plan: definition.steps,
    link: r.externalId && definition.link ? definition.link.replace('{id}', r.externalId) : null,
    updates: updates.map((s) => ({
      ...s.detail,
      source: s.source,
      sequence: s.sequence,
      at: s.createdAt.toISOString(),
    })),
  });
}
export async function startRun(tx: TenantTx, a: OperationsAccess, q: z.infer<typeof runInput>) {
  checkOperations();
  const [d] = await tx
    .select()
    .from(dispatches)
    .where(
      and(eq(dispatches.transportId, q.delivery), eq(dispatches.destinationId, q.subscription)),
    )
    .for('update');
  if (!d) return unavailable();
  await binding(tx, a, d.id, true);
  const [prior] = await tx
    .select()
    .from(runs)
    .where(and(eq(runs.dispatchId, d.id), eq(runs.executionKey, q.execution_key)));
  let id = prior?.id;
  if (!id) {
    if ((q.previous_run ?? null) !== d.latestRun)
      return conflict('Use the latest run ID when starting a new execution.');
    const [r] = await tx
      .insert(runs)
      .values({
        principal: a.principal,
        clientId: a.client,
        dispatchId: d.id,
        executionKey: q.execution_key,
      })
      .returning();
    if (!r) return unavailable();
    if (d.latestRun)
      await recoverAttention(
        tx,
        sql`run_id=${d.latestRun} and operation like '%:request'`,
        'superseded',
      );
    id = r.id;
    await tx
      .update(dispatches)
      .set({ latestRun: id, state: 'running', updatedAt: new Date() })
      .where(eq(dispatches.id, d.id));
  }
  return q.update ? reportProgress(tx, a, { ...q.update, run_id: id }) : showRun(tx, a, id);
}
export async function reportProgress(
  tx: TenantTx,
  a: OperationsAccess,
  q: z.infer<typeof progressInput>,
) {
  const { r, d, definition } = await workflowAccess(tx, a, q.run_id, true);
  const body = JSON.stringify(q);
  if (Buffer.byteLength(body) > 65536)
    throw new RequestRefusedError('USAGE', 'Report exceeds 64 KiB.');
  const digest = createHash('sha256').update(body).digest('hex');
  const [prior] = await tx
    .select()
    .from(steps)
    .where(
      and(eq(steps.runId, r.id), eq(steps.source, 'reported'), eq(steps.updateId, q.update_id)),
    );
  if (prior) {
    if (prior.digest !== digest) return conflict('Update ID was used with a different report.');
    return showRun(tx, a, r.id);
  }
  if (d.latestRun !== r.id || !['waiting', 'running'].includes(r.state) || q.sequence <= r.sequence)
    return conflict('This run is terminal or the report sequence is stale.');
  const [count] = (
    await tx.execute<{ n: number }>(
      sql`select coalesce(sum(greatest(1,jsonb_array_length(detail->'steps'))),0)::int n from workflow_steps where run_id=${r.id}`,
    )
  ).rows;
  if ((count?.n ?? 0) + Math.max(1, q.steps.length) > 500)
    return conflict('This run has reached its transition limit.');
  if (
    new Set(q.steps.map((s) => s.key)).size !== q.steps.length ||
    q.steps.some((s) => !definition.steps.some((k) => k.key === s.key))
  )
    return forbidden('Report only steps defined in this workflow, once per update.');
  if (q.external_id && r.externalId && q.external_id !== r.externalId)
    return conflict('Execution ID changed.');
  await tx.insert(steps).values({
    runId: r.id,
    updateId: q.update_id,
    source: 'reported',
    sequence: q.sequence,
    digest,
    detail: { state: q.state, steps: q.steps },
  });
  await tx
    .update(runs)
    .set({
      state: q.state,
      sequence: q.sequence,
      updatedAt: new Date(),
      externalId: q.external_id ?? r.externalId,
    })
    .where(eq(runs.id, r.id));
  if (d.latestRun === r.id)
    await tx
      .update(dispatches)
      .set({ state: q.state, updatedAt: new Date() })
      .where(eq(dispatches.id, d.id));
  for (const step of q.steps) {
    const needs =
      step.state === 'waiting' &&
      ['approval_required', 'input_required'].includes(step.reason ?? '');
    const prefix = `${r.id}:${step.key}:${step.attempt}:`;
    if (!needs)
      await recoverAttention(
        tx,
        sql`run_id=${r.id} and split_part(operation,':',2)=${step.key} and operation like '%:request'`,
        'decided',
      );
    if (['completed', 'skipped'].includes(step.state))
      await recoverAttention(
        tx,
        sql`dispatch_id=${d.id} and split_part(operation,':',2)=${step.key} and operation like '%:failure'`,
      );
    if (needs || step.state === 'failed')
      await openAttention(
        tx,
        {
          source: 'workflow',
          key: needs
            ? `${prefix}request`
            : [d.definitionId, step.key, step.reason ?? 'failed'].join(':'),
          principal: a.principal,
          client: a.client,
          service: definition.name,
          reason: step.reason ?? 'workflow_failed',
          request: needs,
          ...(needs ? { assignee: a.principal } : {}),
        },
        { operation: prefix + (needs ? 'request' : 'failure'), runId: r.id, dispatchId: d.id },
      );
  }
  if (['completed', 'skipped'].includes(q.state))
    await recoverAttention(tx, sql`dispatch_id=${d.id} and operation like '%:failed'`);
  if (q.state === 'failed' && !q.steps.some((s) => s.state === 'failed'))
    await openAttention(
      tx,
      {
        source: 'workflow',
        key: `${d.definitionId}:failed`,
        principal: a.principal,
        client: a.client,
        service: definition.name,
        reason: 'workflow_failed',
      },
      { operation: `${r.id}:failed`, runId: r.id, dispatchId: d.id },
    );
  return showRun(tx, a, r.id);
}
