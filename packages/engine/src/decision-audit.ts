/**
 * One audit row for a configuration decision: a tag or segment
 * defined, a routing rule, a sink or a connection created, changed or removed.
 *
 * Two readers need it. A person reading `list_audit` for who changed a rule,
 * and `ocmgr restore --decisions`, which applies an hourly archive only to a
 * database with no audit row or outbound event newer than the archive.
 * A decision written with neither is one that check cannot see. Ids and names
 * only, never a credential or a person's data.
 */
import type { Actor } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';

export async function auditDecision(
  tx: TenantTx,
  action: string,
  subjects: Record<string, unknown>,
  options: { actor?: Actor; after?: Record<string, unknown> } = {},
): Promise<void> {
  const actor = options.actor ?? { type: 'system' as const };
  await tx.insert(schema.auditEvents).values({
    actorType: actor.type,
    actorId: actor.id ?? null,
    action,
    subjects,
    ...(options.after !== undefined ? { after: options.after } : {}),
  });
}
