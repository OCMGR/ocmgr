/** Workspace policy for agent channels (ADR 0047). */
import type { Actor } from '@ocmgr/core';
import { lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { RequestRefusedError } from './errors.js';

export const AgentPrivacyMode = z.enum(['standard', 'masked', 'pseudonymous']);
export type AgentPrivacyMode = z.infer<typeof AgentPrivacyMode>;

/** Bind selection restrictions to this agent transaction, including saved filters. */
const pseudonymousSelections = new WeakMap<TenantTx, number>();
export async function withPseudonymousSelection<T>(tx: TenantTx, fn: () => Promise<T>): Promise<T> {
  pseudonymousSelections.set(tx, (pseudonymousSelections.get(tx) ?? 0) + 1);
  try {
    return await fn();
  } finally {
    const remaining = (pseudonymousSelections.get(tx) ?? 1) - 1;
    if (remaining) pseudonymousSelections.set(tx, remaining);
    else pseudonymousSelections.delete(tx);
  }
}
export function assertPersonalSelectionAllowed(tx: TenantTx, field: string): void {
  if (
    pseudonymousSelections.has(tx) &&
    ['contact.name', 'contact.handle', 'contact.search'].includes(field)
  )
    throw new RequestRefusedError(
      'FORBIDDEN',
      'Agent privacy is pseudonymous in this workspace: contact.name, contact.handle, contact.search and sorting by name are unavailable. Use member ids or contact.email_domain.',
    );
}

export async function agentPrivacyMode(tx: TenantTx): Promise<AgentPrivacyMode> {
  const [row] = await tx
    .select({ mode: schema.workspaceSettings.agentPrivacy })
    .from(schema.workspaceSettings)
    .limit(1);
  return row?.mode ?? 'standard';
}

/** Lock before comparing, so concurrent saves cannot loosen an agent's policy. */
export async function setAgentPrivacyMode(
  tx: TenantTx,
  value: AgentPrivacyMode,
  actor: Actor = { type: 'system' },
  agentChannel = false,
): Promise<AgentPrivacyMode> {
  const to = AgentPrivacyMode.parse(value);
  await lockWorkspace(tx, 'exclusive', 'agent.privacy');
  const from = await agentPrivacyMode(tx);
  if (agentChannel && AgentPrivacyMode.options.indexOf(to) < AgentPrivacyMode.options.indexOf(from))
    throw new RequestRefusedError(
      'FORBIDDEN',
      `Agent privacy is ${from} in this workspace: agents cannot make it less strict. Change it in Settings, at a terminal, or with an integration key/session.`,
    );
  if (from === to) return to;
  await tx
    .insert(schema.workspaceSettings)
    .values({ agentPrivacy: to })
    .onConflictDoUpdate({
      target: schema.workspaceSettings.workspaceId,
      set: { agentPrivacy: to, updatedAt: sql`now()` },
    });
  await tx.insert(schema.auditEvents).values({
    actorType: actor.type,
    actorId: actor.id ?? null,
    action: 'settings.agent_privacy',
    subjects: { setting: 'agent_privacy' },
    before: { agent_privacy: from },
    after: { from, to },
  });
  return to;
}
