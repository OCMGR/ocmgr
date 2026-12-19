import { randomUUID } from 'node:crypto';
import { type Actor, RequestRefusedError } from '@ocmgr/core';
import { schema, type TenantDb } from '@ocmgr/db';
import { actHash } from './act-journal.js';
import { openAttention } from './attention.js';
import { operationsAccess } from './operations-access.js';
import { workflowAccess } from './workflow.js';

/** Validate the parent-supplied binding before doing any work. Never forward it upstream. */
export async function observeGateway<T>(
  db: TenantDb,
  ws: string,
  actor: Actor,
  runId: string | undefined,
  server: string,
  tool: string,
  callKey: string | undefined,
  send: (onForward: () => void) => Promise<T>,
) {
  if (!runId) return send(() => {});
  const a = operationsAccess(actor, false, false);
  const op = callKey ?? randomUUID();
  await db.tenant(ws, async (tx) => {
    const { r } = await workflowAccess(tx, a, runId, true);
    if (!['running', 'waiting'].includes(r.state))
      throw new RequestRefusedError('CONFLICT', 'Cannot link an operation to a closed run.');
  });
  const began = Date.now();
  let forwarded = false,
    returned = false;
  let outcome: 'completed' | 'failed' = 'failed';
  try {
    const result = await send(() => {
      forwarded = true;
    });
    returned = true;
    if (!result || typeof result !== 'object' || !('isError' in result) || !result.isError)
      outcome = 'completed';
    return result;
  } finally {
    // Replayed journal results leave no new observation. A logging error after
    // delivery must never be rethrown to a caller that might repeat the write.
    if (forwarded || outcome === 'failed')
      await db
        .tenant(ws, async (tx) => {
          const { d, r } = await workflowAccess(tx, a, runId, true);
          const reason =
            outcome === 'failed'
              ? forwarded
                ? returned
                  ? 'rejected'
                  : 'unknown'
                : 'blocked'
              : undefined;
          const detail = {
            state: outcome,
            duration: Date.now() - began,
            steps: [{ key: 'gateway_call', state: outcome, attempt: 1, reason }],
            server,
            tool,
          };
          const [stored] = await tx
            .insert(schema.workflowSteps)
            .values({
              runId,
              source: 'observed',
              updateId: op,
              digest: actHash(detail),
              sequence: r.sequence,
              detail,
            })
            .onConflictDoNothing()
            .returning();
          if (stored && reason)
            await openAttention(
              tx,
              {
                source: 'gateway_call',
                key: actHash([d.definitionId, server, tool, reason]),
                principal: a.principal,
                client: a.client,
                service: 'Protected action',
                reason,
              },
              { dispatchId: d.id, runId: r.id, operation: op },
            );
        })
        .catch(() => undefined);
  }
}
