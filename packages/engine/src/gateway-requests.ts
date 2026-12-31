import type { Actor } from '@ocmgr/core';
import { lockedWorkspaceRole, schema, type TenantDb, type TenantTx } from '@ocmgr/db';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { actHash } from './act-journal.js';
import { openAttention, recoverAttention } from './attention.js';
import { gatewayServerRow } from './gateway.js';
import { boundedCatalogue, catalogueAction, describeAction } from './gateway-catalogue.js';
import { GatewayRule, parseGatewayPolicy } from './gateway-resolve.js';
import { gatewayListTools } from './gateway-transport.js';
import {
  checkOperations,
  conflict,
  forbidden,
  type OperationsAccess,
  unavailable,
  visibility,
} from './operations-access.js';

const requests = schema.gatewayPolicyRequests;
const rules = z.array(GatewayRule).max(100);
export const proposalInput = z.strictObject({
  id: z.uuid(),
  revision: z.int().nonnegative(),
  rules,
  reason: z.enum(['workflow', 'setup', 'migration']),
});
export const decisionInput = z.strictObject({
  id: z.uuid(),
  decision: z.enum(['approved', 'declined']),
  digest: z.string().length(64),
});
export const requestView = z.object({
  id: z.uuid(),
  server: z.uuid(),
  revision: z.number(),
  state: z.string(),
  digest: z.string(),
  requester: z.string(),
  expires: z.string(),
  rules,
});
export const catalogueView = z.object({
  id: z.uuid(),
  revision: z.number(),
  actions: z.array(catalogueAction),
});
type Request = typeof requests.$inferSelect;
function view(r: Request) {
  return requestView.parse({
    id: r.id,
    revision: r.revision,
    digest: r.digest,
    requester: r.principal,
    expires: r.expiresAt.toISOString(),
    server: r.serverId,
    state: r.state === 'pending' && r.expiresAt <= new Date() ? 'expired' : r.state,
    rules: r.proposal.rules,
  });
}
export async function getRequest(tx: TenantTx, a: OperationsAccess, id: string) {
  checkOperations();
  const [r] = await tx
    .select()
    .from(requests)
    .where(and(eq(requests.id, id), visibility(a)));
  return r ? view(r) : unavailable();
}
export async function catalogue(db: TenantDb, ws: string, id: string) {
  checkOperations();
  const row = await db.tenant(ws, (tx) => gatewayServerRow(tx, id));
  const tools = await boundedCatalogue((cursor) => gatewayListTools(db, ws, row, cursor));
  return { id, revision: row.policyRevision, actions: Array.from(tools.values(), describeAction) };
}
function validateRules(list: z.infer<typeof catalogueView>, selected: z.infer<typeof rules>) {
  if (new Set(selected.map((r) => r.tool)).size !== selected.length)
    return conflict('Choose each action once.');
  for (const r of selected) {
    const action = list.actions.find((t) => t.tool === r.tool);
    if (
      !action?.supported ||
      action.fingerprint !== r.fingerprint ||
      Object.keys(r.inputs).some(
        (p) => !action.inputs.some((i) => i.path === p && i.type === 'string'),
      )
    )
      return conflict('The schema changed or the input is not supported. Review the action again.');
  }
}
export async function propose(
  db: TenantDb,
  ws: string,
  a: OperationsAccess,
  q: z.infer<typeof proposalInput>,
) {
  const list = await catalogue(db, ws, q.id);
  validateRules(list, q.rules);
  return db.tenant(ws, async (tx) => {
    const server = await gatewayServerRow(tx, q.id, 'update');
    if (
      server.policyRevision !== q.revision ||
      list.revision !== q.revision ||
      server.status !== 'connected'
    )
      return conflict('Refresh the connection before proposing access.');
    const digest = actHash([q, server.tokenVersion]);
    const [existing] = await tx
      .select()
      .from(requests)
      .where(
        and(
          eq(requests.digest, digest),
          eq(requests.principal, a.principal),
          eq(requests.clientId, a.client),
          eq(requests.state, 'pending'),
        ),
      );
    if (existing && existing.expiresAt > new Date()) return view(existing);
    if (existing) {
      await tx
        .update(requests)
        .set({ state: 'expired', decidedAt: new Date() })
        .where(eq(requests.id, existing.id));
      await recoverAttention(tx, sql`operation=${existing.id}`, 'expired');
    }
    const [quota] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(requests)
      .where(sql`principal=${a.principal} and created_at>now()-interval '1 hour'`);
    if ((quota?.n ?? 0) >= 20) return conflict('Too many access requests. Try again later.');
    const expiresAt = new Date(Date.now() + 86400000);
    const [r] = await tx
      .insert(requests)
      .values({
        serverId: server.id,
        principal: a.principal,
        clientId: a.client,
        digest,
        reason: q.reason,
        generation: server.tokenVersion,
        revision: q.revision,
        proposal: { rules: q.rules },
        expiresAt,
      })
      .returning();
    if (!r) return unavailable();
    await openAttention(
      tx,
      {
        source: 'gateway',
        key: r.id,
        reason: 'access_requested',
        service: server.displayName,
        principal: a.principal,
        client: a.client,
        request: true,
        due: expiresAt,
      },
      { operation: r.id },
    );
    return view(r);
  });
}
export async function decide(
  db: TenantDb,
  ws: string,
  a: OperationsAccess,
  actor: Actor,
  q: z.infer<typeof decisionInput>,
) {
  const refuse = () => forbidden('A signed-in workspace owner must review this request.');
  if (!a.owner || !actor.id) return refuse();
  const reviewer = actor.id;
  const prior = await db.tenant(ws, (tx) => getRequest(tx, a, q.id));
  if (prior.state !== 'pending') return prior;
  if (q.digest !== prior.digest) return conflict('Review the latest request.');
  if (q.decision === 'approved') validateRules(await catalogue(db, ws, prior.server), prior.rules);
  return db.tenant(ws, async (tx) => {
    const server = await gatewayServerRow(tx, prior.server, 'update');
    // The service can take seconds to list its actions. Check again who decides.
    if ((await lockedWorkspaceRole(tx, reviewer)) !== 'owner') return refuse();
    const [r] = await tx.select().from(requests).where(eq(requests.id, q.id)).for('update');
    if (!r) return unavailable();
    if (view(r).state !== 'pending') return view(r);
    if (q.decision === 'approved') {
      if (
        server.status !== 'connected' ||
        server.policyRevision !== r.revision ||
        server.tokenVersion !== r.generation
      )
        return conflict('Connection or permission changed. Request access again.');
      const policy = parseGatewayPolicy({
        ...parseGatewayPolicy(server.policy),
        version: 2,
        generation: r.generation,
        fields: [],
        embed: false,
        tools: prior.rules.map((x) => x.tool),
        rules: prior.rules,
      });
      await tx
        .update(schema.gatewayServers)
        .set({ policy, policyRevision: r.revision + 1, updatedAt: new Date() })
        .where(eq(schema.gatewayServers.id, r.serverId));
      await tx.insert(schema.auditEvents).values({
        action: 'gateway_server.policy_updated',
        actorType: actor.type,
        actorId: actor.id ?? null,
        subjects: { serverId: r.serverId, requestId: r.id },
        before: { revision: r.revision },
        after: { revision: r.revision + 1, rules: prior.rules },
      });
    }
    const [changed] = await tx
      .update(requests)
      .set({ state: q.decision, decidedAt: new Date(), decidedBy: a.principal })
      .where(eq(requests.id, q.id))
      .returning();
    await recoverAttention(tx, sql`operation=${r.id}`, q.decision);
    return changed ? view(changed) : unavailable();
  });
}
