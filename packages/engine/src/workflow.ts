import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { type Actor, RequestRefusedError } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { linkFrom, withSpan } from '@ocmgr/telemetry';
import { lockWorkspace } from '@ocmgr/vault';
import { and, desc, eq, inArray, notInArray, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { visibleAction } from './action-access.js';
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
  steps = schema.workflowSteps,
  addresses = schema.agentLinkAddresses;
const titlePattern = /^[\p{L}\p{N} _-]+$/u;
const title = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(titlePattern)
  .meta({ pattern: titlePattern.source });
const plan = z.strictObject({
  agent: z
    .enum(['Hermes', 'OpenClaw', 'Claude', 'Other', 'ChatGPT', 'Zapier', 'n8n', 'Discourse'])
    .optional(),
  webhook_key: z.uuid().optional(),
  allow_trace_links: z.boolean().optional(),
  executor: z
    .strictObject({ key_id: z.uuid(), steps: z.array(operationKey).min(1).max(100) })
    .optional(),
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
  request_handoff: z.boolean().optional(),
  traceparent: z
    .string()
    .max(55)
    .refine((s) => !!linkFrom(s), 'Invalid W3C trace context.')
    .optional(),
});
// The address an agent host is reachable at, without credentials, a query or a
// fragment. Datum adds the page and identifiers, so a reporter never sends a link.
const hostAddress = z
  .string()
  .max(300)
  .refine((v) => {
    const url = URL.parse(v);
    return (
      url?.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      `${url.origin}${url.pathname.replace(/\/$/, '')}` === v &&
      /^(?:\/[A-Za-z0-9._~-]+)*$/.test(v.slice(url.origin.length))
    );
  }, 'Expected an https address without credentials, a trailing slash, a query or a fragment.');
const hostId = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[\x21-\x7e]+$/);
const hostRun = z.union([
  z.strictObject({ address: hostAddress, job: hostId, run: hostId }),
  z.strictObject({ address: hostAddress, session: hostId }),
]);
export const runInput = z.strictObject({
  delivery: z.string().min(1).max(512),
  subscription: z.string().max(256),
  execution_key: operationKey.default('initial'),
  previous_run: z.uuid().optional(),
  reporting_host: z
    .enum(['Hermes', 'OpenClaw'])
    .optional()
    .describe(
      'For automatic MCP reports only. Require a matching host and execution plan before recording the supplied update. OpenClaw announcement evidence applies only to plans with that step.',
    ),
  // Optional navigation metadata must never cost a valid progress update.
  host_run: z
    .preprocess((value) => hostRun.safeParse(value).data, hostRun.optional())
    .describe(
      'For automatic MCP reports only. The public address of the reporting gateway with its own job and run IDs (OpenClaw) or session ID (Hermes). A link appears after an owner allows the address.',
    ),
  update: update.optional(),
});
export const linkDecisionInput = z.strictObject({
  id: z.uuid(),
  address: hostAddress.describe('The address shown on this run. It must match exactly.'),
  allowed: z.boolean(),
});
export const linkAddressInput = z.strictObject({ id: z.uuid(), allowed: z.boolean() });
const linkAddress = z.object({
  id: z.uuid(),
  agent: z.string(),
  address: z.string(),
  allowed: z.boolean(),
  decided_at: z.iso.datetime(),
});
export const linkAddressOutput = linkAddress;
export const linkAddressesOutput = z.object({ addresses: z.array(linkAddress) });
export const progressInput = update.extend({ run_id: z.uuid(), handoff_id: z.uuid().optional() });
export const runOutput = z.object({
  id: z.uuid(),
  state: z.string(),
  sequence: z.number(),
  name: z.string(),
  link: z.string().nullable(),
  agent: z.string().optional(),
  link_address: z
    .object({ address: z.string(), state: z.enum(['undecided', 'allowed', 'declined']) })
    .optional()
    .describe('Owners only. The reported address behind this run link and the decision on it.'),
  receipt_id: z.string().optional(),
  session_url: z.string().optional(),
  plan: plan.shape.steps,
  handoff_id: z.uuid().optional(),
  actions: z
    .array(
      z.object({
        id: z.uuid(),
        kind: z.string(),
        state: z.string(),
        evidence: z.string(),
        at: z.string(),
        receipts: z.array(z.string()),
      }),
    )
    .optional(),
  more_actions: z.boolean().optional(),
  executions: z
    .array(z.object({ id: z.uuid(), state: z.string(), at: z.string(), latest: z.boolean() }))
    .optional(),
  updates: z.array(
    z.object({
      source: z.string(),
      duration: z.number().nonnegative().optional(),
      tool: z.string().max(256).optional(),
      sequence: z.number(),
      at: z.string(),
      state: z.string(),
      steps: z.array(transition),
    }),
  ),
});
// Empty general scopes alone confer no rights. The owner must explicitly
// pair a live credential with this definition, and the dispatch must match.
async function reporter(tx: TenantTx, key: string) {
  const [result] = (
    await tx.execute(
      sql`select id from api_keys where id=${key} and cardinality(scopes)=0 and revoked_at is null`,
    )
  ).rows;
  if (!result) return unavailable();
  return { principal: `api:${key}`, client_id: `api:${key}` };
}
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
  if (
    q.id.startsWith('cr_') &&
    (
      await tx.execute(
        sql`select 1 from routine_destinations where id=${q.id} and provider<>'claude_routine'`,
      )
    ).rows.length
  )
    return forbidden('Update reporting in this automation destination.');
  if (q.plan.allow_trace_links && !a.owner)
    return forbidden('Only owners can approve trace links.');
  if (q.plan.link && !a.owner)
    return forbidden('Only an owner can register an external execution link.');
  await tx.execute(
    sql`select pg_advisory_xact_lock(20261219,hashtext(${`${tx.workspaceId}:workflow:${q.id}`}))`,
  );
  const [old] = await tx
    .select()
    .from(definitions)
    .where(eq(definitions.subscriptionId, q.id))
    .orderBy(desc(definitions.revision))
    .limit(1);
  if (!q.enabled && old?.plan.webhook_key && (a.owner || a.operator)) {
    if (!old.enabled) return { revision: old.revision, enabled: false };
    await tx.insert(definitions).values({
      subscriptionId: q.id,
      principal: old.principal,
      clientId: old.clientId,
      revision: old.revision + 1,
      enabled: false,
      plan: old.plan,
    });
    return { revision: old.revision + 1, enabled: false };
  }
  if ((q.plan.webhook_key || q.plan.executor) && !a.owner && !a.operator) return forbidden();
  if (q.plan.webhook_key && (!/^[a-zA-Z0-9_-]{1,128}$/.test(q.id) || q.id.startsWith('sub_')))
    return unavailable();
  if (
    q.id.startsWith('cr_') &&
    q.enabled &&
    (!q.plan.webhook_key ||
      !(
        await tx.execute(
          sql`select 1 from routine_destinations where id=${q.id} and disabled_at is null`,
        )
      ).rows.length)
  )
    return unavailable();
  if (q.plan.executor) {
    if (
      q.plan.executor.steps.some((key) => !q.plan.steps.some((s) => s.key === key)) ||
      q.plan.executor.key_id === q.plan.webhook_key
    )
      return conflict('Choose known steps and a separate executor credential.');
    await reporter(tx, q.plan.executor.key_id);
  }
  const sub = q.plan.webhook_key
    ? q.enabled
      ? await reporter(tx, q.plan.webhook_key)
      : { principal: `api:${q.plan.webhook_key}`, client_id: `api:${q.plan.webhook_key}` }
    : await live(tx, q.id, a, true);
  if (
    old &&
    !a.owner &&
    !a.operator &&
    (old.plan.executor || old.plan.webhook_key || old.plan.link || old.plan.allow_trace_links)
  )
    return forbidden('An owner manages this workflow.');
  // Agents save the plan they already have, sometimes between receiving an event
  // and starting its run. A new revision would strand that event (see binding).
  // Leaving out allow_trace_links means false.
  const comparable = (saved: object) => ({ allow_trace_links: false, ...saved });
  if (
    old &&
    old.enabled === q.enabled &&
    old.principal === sub.principal &&
    old.clientId === sub.client_id &&
    isDeepStrictEqual(comparable(old.plan), comparable(q.plan))
  )
    return { revision: old.revision, enabled: old.enabled };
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
  if (!def) return unavailable();
  // Runs of another demo visitor's own agent have a user principal and stay private.
  const shared = !write && !a.owner && !!a.demo && def.principal.startsWith('api:');
  const checked = write || (!a.owner && !a.operator && !shared);
  if (
    checked &&
    (def.principal !== a.principal || ((write || !a.human) && def.clientId !== a.client))
  )
    return unavailable();
  const definition = plan.parse(def.plan);
  if (checked) {
    if (definition.webhook_key) {
      await reporter(tx, definition.webhook_key);
      if (
        d.tenant === 'routine' &&
        !(
          await tx.execute(
            sql`select 1 from routine_destinations c join routine_deliveries r on r.destination_id=c.id where c.id=${d.destinationId} and c.disabled_at is null and r.id=${d.transportId} and (c.provider='claude_routine' or (c.route_version=r.route_version and (c.provider='chatgpt_workspace_agent' or r.consumed_at is not null))) and not r.test and r.status<>'skipped'`,
          )
        ).rows.length
      )
        return unavailable();
    } else await live(tx, d.destinationId, write ? a : { ...a, client: def.clientId });
  }
  if (write) {
    const [current] = await tx
      .select()
      .from(definitions)
      .where(eq(definitions.subscriptionId, d.destinationId))
      .orderBy(desc(definitions.revision))
      .limit(1);
    if (
      !current?.enabled ||
      current.principal !== def.principal ||
      current.clientId !== def.clientId ||
      current.id !== def.id
    )
      return unavailable();
  }
  return { d, definition, shared };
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
  const { r, d, definition, shared } = await workflowAccess(tx, a, id, false);
  // The binding protects the entire dispatch. Report-only credentials receive
  // an acknowledgement without the owner's labels, links or other executions.
  if (definition.webhook_key && a.principal === `api:${definition.webhook_key}`)
    return runOutput.parse({
      id,
      state: r.state,
      sequence: r.sequence,
      name: 'Report recorded',
      plan: [],
      updates: [],
      link: null,
    });
  const receipt = (
    await tx.execute<{ id: string; url: string | null }>(
      d.tenant === 'routine'
        ? sql`select id,case when ${a.owner || a.operator} and (session_url ~ '^https://claude[.]ai/code/session_[A-Za-z0-9_-]{1,200}$' or session_url ~ '^https://chatgpt[.]com/c/[a-zA-Z0-9_-]{1,128}$') then session_url end url from routine_deliveries where id=${d.transportId} and destination_id=${d.destinationId}`
        : sql`select id,null::text as url from outbox_deliveries where tenant=${d.tenant} and destination_id=${d.destinationId} and event_key=${d.eventKey}`,
    )
  ).rows[0];
  // Never return subjects, provider IDs, or user-authored text on the run.
  const { communityActions: actions, communityActionSubjects: subjects } = schema;
  const linked = await tx
    .select({
      id: actions.id,
      kind: actions.kind,
      state: actions.state,
      evidence: actions.evidence,
      at: actions.occurredAt,
      receipts: sql<string[]>`array(select e.source from community_action_evidence e
      where e.workspace_id=${tx.workspaceId}::uuid and e.action_id=${actions.id} and e.principal='system'
      and e.state='succeeded' order by e.created_at limit 5)`,
    })
    .from(actions)
    .innerJoin(subjects, eq(subjects.actionId, actions.id))
    .where(and(eq(actions.runId, r.id), visibleAction(a)))
    .orderBy(desc(actions.occurredAt), desc(actions.id))
    .limit(21);
  const executions = await tx
    .select({ id: runs.id, state: runs.state, at: runs.createdAt })
    .from(runs)
    .where(eq(runs.dispatchId, d.id))
    .orderBy(desc(runs.createdAt), desc(runs.id))
    .limit(100);

  const [decision] = r.hostRun
    ? await tx
        .select({ allowed: addresses.allowed })
        .from(addresses)
        .where(
          and(eq(addresses.agent, hostOf(r.hostRun)), eq(addresses.address, r.hostRun.address)),
        )
    : [];
  const updates = await tx
    .select()
    .from(steps)
    .where(eq(steps.runId, r.id))
    .orderBy(steps.createdAt, steps.sequence)
    .limit(500);
  return runOutput.parse({
    id,
    state: r.state,
    sequence: r.sequence,
    name: definition.name,
    ...(receipt && !shared
      ? { receipt_id: receipt.id, ...(receipt.url ? { session_url: receipt.url } : {}) }
      : {}),
    plan: definition.steps,
    ...(linked.length
      ? {
          actions: linked.slice(0, 20).map((v) => ({ ...v, at: v.at.toISOString() })),
          more_actions: linked.length > 20,
        }
      : {}),
    executions: executions.map((e) => ({
      ...e,
      at: e.at.toISOString(),
      latest: e.id === d.latestRun,
    })),
    ...(definition.agent ? { agent: definition.agent } : {}),
    ...(r.hostRun && (a.owner || a.operator)
      ? {
          link_address: {
            address: r.hostRun.address,
            state: !decision ? 'undecided' : decision.allowed ? 'allowed' : 'declined',
          },
        }
      : {}),
    link: shared
      ? null
      : r.hostRun && decision?.allowed
        ? hostPage(r.hostRun)
        : r.externalId && definition.link
          ? definition.link.replace('{id}', r.externalId)
          : definition.agent === 'Zapier'
            ? 'https://zapier.com/app/history'
            : null,
    updates: updates.map((s) => ({
      ...s.detail,
      source: s.source,
      sequence: s.sequence,
      at: s.createdAt.toISOString(),
    })),
  });
}
type HostRun = NonNullable<z.infer<typeof runInput>['host_run']>;
const hostOf = (host: HostRun) => ('session' in host ? 'Hermes' : 'OpenClaw');
// The run page of the OpenClaw Control UI (docs.openclaw.ai/web/urls), or the
// chat in the Hermes Webapp, which keeps its route in the fragment.
function hostPage(host: HostRun) {
  return 'session' in host
    ? `${host.address}/#/${encodeURIComponent(host.session)}`
    : `${host.address}/automations?${new URLSearchParams({ job: host.job, run: host.run })}`;
}
// A reporter only proposes an address. Allowing it covers every run from that
// address, so the caller names what they reviewed and the run must still match.
export async function decideRunLink(
  tx: TenantTx,
  a: OperationsAccess,
  actor: Actor,
  q: z.infer<typeof linkDecisionInput>,
) {
  if (!a.owner && !a.operator)
    return forbidden('A signed-in workspace owner must review this address.');
  const { r } = await workflowAccess(tx, a, q.id, false);
  if (r.hostRun?.address !== q.address) return conflict('Review the address on this run again.');
  await saveLinkDecision(
    tx,
    a,
    actor,
    { agent: hostOf(r.hostRun), address: q.address },
    q.allowed,
    {
      runId: r.id,
    },
  );
  return showRun(tx, a, q.id);
}
async function saveLinkDecision(
  tx: TenantTx,
  a: OperationsAccess,
  actor: Actor,
  key: { agent: string; address: string },
  allowed: boolean,
  subjects: Record<string, string>,
) {
  // A row lock cannot serialize the first two decisions on a new address.
  // Read the prior state for the audit only after the previous writer commits.
  await tx.execute(
    sql`select pg_advisory_xact_lock(20261222,hashtext(${`${tx.workspaceId}:run-link:${key.agent}:${key.address}`}))`,
  );
  const change = { allowed, decidedBy: a.principal, decidedAt: new Date() };
  const [prior] = await tx
    .select({ allowed: addresses.allowed })
    .from(addresses)
    .where(and(eq(addresses.agent, key.agent), eq(addresses.address, key.address)))
    .for('update');
  if (prior?.allowed !== allowed) {
    await tx
      .insert(addresses)
      .values({ ...key, ...change })
      .onConflictDoUpdate({
        target: [addresses.workspaceId, addresses.agent, addresses.address],
        set: change,
      });
    await tx.insert(schema.auditEvents).values({
      action: allowed ? 'agent_link.allowed' : 'agent_link.declined',
      actorType: actor.type,
      actorId: actor.id ?? null,
      subjects,
      before: prior ?? null,
      after: { ...key, allowed },
    });
  }
}
// Runs expire and decisions do not, so an owner can also find and reverse a
// decision without a run from that address.
export async function listLinkAddresses(tx: TenantTx, a: OperationsAccess) {
  if (!a.owner && !a.operator)
    return forbidden('Only a signed-in workspace owner can see these addresses.');
  const rows = await tx
    .select()
    .from(addresses)
    .orderBy(desc(addresses.allowed), desc(addresses.decidedAt), desc(addresses.id))
    .limit(500);
  return { addresses: rows.map(linkAddressView) };
}
export async function updateLinkAddress(
  tx: TenantTx,
  a: OperationsAccess,
  actor: Actor,
  q: z.infer<typeof linkAddressInput>,
) {
  if (!a.owner && !a.operator)
    return forbidden('A signed-in workspace owner must review this address.');
  const read = () =>
    tx
      .select()
      .from(addresses)
      .where(and(eq(addresses.workspaceId, tx.workspaceId), eq(addresses.id, q.id)));
  const [found] = await read();
  if (!found) return unavailable();
  await saveLinkDecision(tx, a, actor, { agent: found.agent, address: found.address }, q.allowed, {
    addressId: q.id,
  });
  const [row] = await read();
  if (!row) return unavailable();
  return linkAddressView(row);
}
const linkAddressView = (row: typeof addresses.$inferSelect) => ({
  id: row.id,
  agent: row.agent,
  address: row.address,
  allowed: row.allowed,
  decided_at: row.decidedAt.toISOString(),
});
// Check the opted-in host and project its observation in the same transaction
// as the start. A failed check must never create a phantom running workflow.
// The host is a precondition, not a credential. binding() still authenticates it.
function hostUpdate(q: z.infer<typeof runInput>, definition: z.infer<typeof plan>) {
  const { reporting_host: host, update: observed } = q;
  if (!host) return observed;
  const keys = definition.steps
    .map((step) => step.key)
    .sort()
    .join(',');
  if (
    !observed ||
    definition.agent !== host ||
    !q.subscription.startsWith('sub_') ||
    definition.executor ||
    definition.webhook_key ||
    !(keys === 'execution' || (host === 'OpenClaw' && keys === 'announcement,execution'))
  )
    return conflict('The subscription needs a matching host reporting plan.');
  const [execution, announcement] = observed.steps;
  if (
    execution?.key !== 'execution' ||
    observed.steps.length > 2 ||
    (announcement &&
      (host !== 'OpenClaw' ||
        announcement.key !== 'announcement' ||
        execution.state !== 'completed'))
  )
    return conflict('Expected an execution result and optional OpenClaw announcement.');
  if (keys === 'execution') return { ...observed, steps: [execution], state: execution.state };
  if (execution.state !== 'completed') return { ...observed, state: execution.state };
  if (announcement) {
    return {
      ...observed,
      state: announcement.state === 'skipped' ? ('completed' as const) : announcement.state,
    };
  }
  // Execution ended. Missing delivery evidence is neither success nor a
  // request for the user. A later receipt may still settle the same run.
  return {
    ...observed,
    state: 'waiting' as const,
    steps: [
      execution,
      { key: 'announcement', attempt: 1, state: 'waiting' as const, reason: 'unknown' as const },
    ],
  };
}

export async function startRun(
  tx: TenantTx,
  a: OperationsAccess,
  q: z.infer<typeof runInput>,
): Promise<z.infer<typeof runOutput>> {
  checkOperations();
  // Vault fence shared, before any row: only excludes erasure and rotation (ADR
  // 0053). An erasure then either sees this run and its webhook event, or has
  // already removed the delivery it reports on.
  await lockWorkspace(tx, 'shared');
  const [d] = await tx
    .select()
    .from(dispatches)
    .where(
      and(
        or(
          eq(dispatches.alternateTransportId, q.delivery),
          eq(dispatches.transportId, q.delivery),
          eq(dispatches.replayTransportId, q.delivery),
        ),
        eq(dispatches.destinationId, q.subscription),
      ),
    )
    .for('update');
  if (!d) return unavailable();
  const { definition } = await binding(tx, a, d.id, true);
  const initial = hostUpdate(q, definition);
  const [prior] = await tx
    .select()
    .from(runs)
    .where(and(eq(runs.dispatchId, d.id), eq(runs.executionKey, q.execution_key)));
  let id = prior?.id;
  if (!id) {
    if ((q.previous_run ?? null) !== d.latestRun)
      return conflict('Use the latest run ID when starting a new execution.');
    if (
      (
        await tx
          .select({ id: runs.id })
          .from(runs)
          .where(eq(runs.dispatchId, d.id))
          .limit(1)
          .offset(99)
      ).length
    )
      return conflict('This delivery has reached the limit of 100 executions.');
    const [r] = await tx
      .insert(runs)
      .values({
        principal: a.principal,
        clientId: a.client,
        dispatchId: d.id,
        executionKey: q.execution_key,
        hostRun: q.host_run && q.reporting_host === hostOf(q.host_run) ? q.host_run : null,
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
  return initial ? reportProgress(tx, a, { ...initial, run_id: id }) : showRun(tx, a, id);
}
function needsInput(step: z.infer<typeof transition>) {
  return (
    step.state === 'waiting' && ['approval_required', 'input_required'].includes(step.reason ?? '')
  );
}

/**
 * The changes that say how a step stands now. An agent can report an attempt
 * late, when a newer one of the same step already asked, failed or finished.
 * The run's history keeps such a change, but it decides nothing any more.
 */
async function newestAttempts(
  tx: TenantTx,
  run: string,
  changes: z.infer<typeof transition>[],
): Promise<z.infer<typeof transition>[]> {
  if (!changes.length) return changes;
  const { rows } = await tx.execute<{ key: string; attempt: number }>(sql`
    select s->>'key' as key,max((s->>'attempt')::int)::int as attempt
    from workflow_steps cross join lateral jsonb_array_elements(detail->'steps') s
    where run_id=${run} group by 1`);
  const newest = new Map(rows.map((row) => [row.key, row.attempt]));
  return changes.filter((s) => s.attempt >= (newest.get(s.key) ?? 0));
}

// Step keys are unique in each validated update. A request is local to the
// run. A primary report can also clear a previous execution's failure on this
// dispatch, while an executor may only clear its own exact operations.
async function recoverSteps(
  tx: TenantTx,
  changes: z.infer<typeof transition>[],
  run: string,
  dispatch?: string,
) {
  const decided = changes.filter((s) => !needsInput(s)).map((s) => s.key);
  const completed = changes
    .filter((s) => s.state === 'completed' || s.state === 'skipped')
    .map((s) => s.key);
  const stepKey = sql`split_part(operation,':',2)`;
  if (decided.length)
    await recoverAttention(
      tx,
      dispatch
        ? sql`run_id=${run} and ${inArray(stepKey, decided)} and operation like '%:request'`
        : sql`run_id=${run} and ${inArray(
            sql`operation`,
            decided.map((k) => `${run}:${k}:executor:request`),
          )}`,
      'decided',
    );
  // A question replaces those of earlier attempts.
  const asking = dispatch ? changes.filter(needsInput) : [];
  if (asking.length)
    await recoverAttention(
      tx,
      sql`run_id=${run} and ${inArray(
        stepKey,
        asking.map((s) => s.key),
      )} and operation like '%:request' and ${notInArray(
        sql`operation`,
        asking.map((s) => `${run}:${s.key}:${s.attempt}:request`),
      )}`,
      'superseded',
    );
  if (completed.length)
    await recoverAttention(
      tx,
      dispatch
        ? sql`dispatch_id=${dispatch} and ${inArray(stepKey, completed)} and operation like '%:failure'`
        : sql`run_id=${run} and ${inArray(
            sql`operation`,
            completed.map((k) => `${run}:${k}:executor:failure`),
          )}`,
    );
}

export async function reportProgress(
  tx: TenantTx,
  a: OperationsAccess,
  q: z.infer<typeof progressInput>,
) {
  // As in startRun.
  await lockWorkspace(tx, 'shared');
  if (q.handoff_id) return delegatedProgress(tx, a, q);
  const { r, d, definition } = await workflowAccess(tx, a, q.run_id, true);
  if (q.request_handoff && (!definition.executor || !['running', 'waiting'].includes(q.state)))
    return forbidden('An owner must pair a second executor before handoff.');
  if (q.steps.some((s) => definition.executor?.steps.includes(s.key)))
    return forbidden('Only the paired executor can report delegated steps.');
  const { traceparent, ...stable } = q;
  const body = JSON.stringify(stable);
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
    return {
      ...(await showRun(tx, a, r.id)),
      ...(q.request_handoff ? { handoff_id: prior.id } : {}),
    };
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
  const trace =
    definition.allow_trace_links && process.env.OCMGR_WORKFLOW_TRACE_LINKS === 'on'
      ? linkFrom(traceparent)
      : undefined;
  const [recorded] = await withSpan(
    'workflow.report',
    'INTERNAL',
    {},
    async () =>
      tx
        .insert(steps)
        .values({
          runId: r.id,
          updateId: q.update_id,
          source: 'reported',
          sequence: q.sequence,
          digest,
          detail: {
            state: q.state,
            steps: q.steps,
            ...(q.request_handoff ? { handoff: true } : {}),
          },
        })
        .returning({ id: steps.id }),
    trace ? { links: [trace] } : {},
  );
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
  const changes = await newestAttempts(tx, r.id, q.steps);
  await recoverSteps(tx, changes, r.id, d.id);
  const ended = !['running', 'waiting'].includes(q.state);
  // No later report can answer for this run, and nobody can close a request by hand.
  if (ended)
    await recoverAttention(tx, sql`run_id=${r.id} and operation like '%:request'`, 'superseded');
  for (const step of changes) {
    const needs = needsInput(step);
    if (needs && ended) continue;
    const prefix = `${r.id}:${step.key}:${step.attempt}:`;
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
          repeats: true,
          ...(needs ? { assignee: a.principal } : {}),
        },
        { operation: prefix + (needs ? 'request' : 'failure'), runId: r.id, dispatchId: d.id },
      );
  }
  if (['completed', 'skipped'].includes(q.state))
    await recoverAttention(tx, sql`dispatch_id=${d.id} and operation like '%:failed'`);
  // Only a failure that was shown above can stand for the failure of the run.
  if (q.state === 'failed' && !changes.some((s) => s.state === 'failed'))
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
  return {
    ...(await showRun(tx, a, r.id)),
    ...(q.request_handoff && recorded ? { handoff_id: recorded.id } : {}),
  };
}

// A handoff is single-run and short-lived. Its opaque ID is returned only in
// the initiating response. Never return the parent plan, history or link to a
// subordinate executor. Its sequence cannot advance the primary reporter.
async function delegatedProgress(
  tx: TenantTx,
  a: OperationsAccess,
  q: z.infer<typeof progressInput>,
) {
  if (!q.handoff_id || q.request_handoff || q.external_id || !q.steps.length) return unavailable();
  const [parent] = await tx.select().from(runs).where(eq(runs.id, q.run_id));
  if (!parent) return unavailable();
  const owner = {
    principal: parent.principal,
    client: parent.clientId,
    human: false,
    operator: false,
    owner: false,
  };
  const { r, d, definition } = await workflowAccess(tx, owner, q.run_id, true);
  const executor = definition.executor;
  if (
    !executor ||
    a.principal !== `api:${executor.key_id}` ||
    a.client !== a.principal ||
    d.latestRun !== r.id ||
    !['running', 'waiting'].includes(r.state)
  )
    return unavailable();
  await reporter(tx, executor.key_id);
  const { traceparent, ...stable } = q;
  const digest = createHash('sha256').update(JSON.stringify(stable)).digest('hex');
  const [prior] = await tx
    .select()
    .from(steps)
    .where(
      and(eq(steps.runId, r.id), eq(steps.source, 'executor'), eq(steps.updateId, q.update_id)),
    );
  const ack = {
    id: r.id,
    name: 'Executor update',
    sequence: q.sequence,
    state: q.state,
    link: null,
    plan: [],
    updates: [],
  };
  if (prior) {
    if (prior.digest !== digest) return conflict('Mismatched executor update.');
    return ack;
  }
  const [handoff] = await tx
    .select()
    .from(steps)
    .where(
      and(
        eq(steps.runId, r.id),
        eq(steps.source, 'reported'),
        sql`detail->>'handoff'='true' and created_at>now()-interval '15 minutes'`,
      ),
    )
    .orderBy(desc(steps.sequence))
    .limit(1);
  if (!handoff || handoff.id !== q.handoff_id) return unavailable();
  if (
    q.steps.some((s) => !executor.steps.includes(s.key)) ||
    new Set(q.steps.map((s) => s.key)).size !== q.steps.length
  )
    return forbidden();
  const [count] = (
    await tx.execute<{ total: number; latest: number }>(
      sql`select sum(greatest(1,jsonb_array_length(detail->'steps')))::int total,coalesce(max(sequence) filter(where source='executor'),0)::int latest from workflow_steps where run_id=${r.id}`,
    )
  ).rows;
  if (!count || count.total + q.steps.length > 500 || q.sequence <= count.latest)
    return conflict('Stale executor update or transition limit reached.');
  const trace =
    definition.allow_trace_links && process.env.OCMGR_WORKFLOW_TRACE_LINKS === 'on'
      ? linkFrom(traceparent)
      : undefined;
  await withSpan(
    'workflow.executor',
    'INTERNAL',
    {},
    async () =>
      tx.insert(steps).values({
        runId: r.id,
        source: 'executor',
        updateId: q.update_id,
        sequence: q.sequence,
        digest,
        detail: { state: q.state, steps: q.steps },
      }),
    trace ? { links: [trace] } : {},
  );
  const changes = await newestAttempts(tx, r.id, q.steps);
  await recoverSteps(tx, changes, r.id);
  for (const s of changes) {
    const key = `${r.id}:${s.key}:executor`;
    const needs = needsInput(s);
    if (needs || s.state === 'failed')
      await openAttention(
        tx,
        {
          source: 'workflow',
          key: needs ? key : `${d.definitionId}:executor:${s.key}:${s.reason ?? 'failed'}`,
          principal: r.principal,
          client: r.clientId,
          service: definition.name,
          request: needs,
          reason: s.reason ?? 'workflow_failed',
          repeats: true,
        },
        { operation: key + (needs ? ':request' : ':failure'), runId: r.id, dispatchId: d.id },
      );
  }
  return ack;
}
