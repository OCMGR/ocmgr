/**
 * An opt-in scope a connector had to skip (`BackfillPage.optionalScopeFailure`).
 *
 * The walk carries on so the required streams keep reconciling, which leaves the
 * run green. `last_verify` is what source health and the digest read, so the
 * failure is recorded there. It must not cost the owner a real verification:
 *
 * - A real failure already on record stays. It is at least as useful, and it
 *   keeps the message of the check somebody actually ran.
 * - A real success is kept inside the marker and restored on recovery, rather
 *   than being replaced by nothing.
 * - A real verify run since simply overwrites the marker, so recovery finds
 *   nothing of its own to undo.
 */
import { schema, type TenantTx } from '@ocmgr/db';
import { eq } from 'drizzle-orm';

const MARKER = 'optionalScope';

type Previous = { at: string; ok: boolean; detail: unknown };

function marker(detail: unknown) {
  const details = (detail as { details?: Record<string, unknown> } | null)?.details;
  return details?.[MARKER] === true ? { previous: details.previous as Previous | undefined } : null;
}

/** Called in the page's transaction, after the connection row is already locked by its update. */
export async function recordOptionalScope(
  tx: TenantTx,
  connectionId: string,
  failure: string | undefined,
  walkFinished: boolean,
  now: Date,
) {
  if (failure === undefined && !walkFinished) return;
  const { connections } = schema;
  const [row] = await tx
    .select({
      at: connections.lastVerifyAt,
      ok: connections.lastVerifyOk,
      detail: connections.lastVerifyDetail,
    })
    .from(connections)
    .where(eq(connections.id, connectionId));
  if (!row) return;
  const ours = marker(row.detail);
  if (failure === undefined) {
    // A walk finished with nothing skipped on its last page: the scope is back,
    // or was deselected. A scope is only ever lost on the last page of its phase.
    if (!ours) return;
    const { previous } = ours;
    await tx
      .update(connections)
      .set({
        lastVerifyAt: previous ? new Date(previous.at) : null,
        lastVerifyOk: previous ? previous.ok : null,
        lastVerifyDetail: (previous?.detail ?? null) as never,
      })
      .where(eq(connections.id, connectionId));
    return;
  }
  if (!ours && row.ok === false) return;
  const previous =
    ours?.previous ??
    (!ours && row.at && row.ok !== null
      ? { at: row.at.toISOString(), ok: row.ok, detail: row.detail }
      : undefined);
  await tx
    .update(connections)
    .set({
      lastVerifyAt: now,
      lastVerifyOk: false,
      lastVerifyDetail: {
        ok: false,
        message: failure,
        details: { [MARKER]: true, ...(previous ? { previous } : {}) },
      },
    })
    .where(eq(connections.id, connectionId));
}
