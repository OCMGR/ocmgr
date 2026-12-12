/**
 * The one workspace setting outbound events add, and why it is a setting at all.
 *
 * `events_include_personal_data` decides whether an event body may carry email
 * addresses, profile URLs, avatar URLs and the city and country alongside the
 * ids and the display name (see `PERSONAL_PROFILE_KEYS` in `catalogue.ts`). It is **off** by
 * default, and the default is the interesting half:
 *
 * A webhook payload does not stay in the webhook. It lands in the subscriber's
 * request log, their queue, their retry store, their error tracker and their
 * vendor's delivery log — none of which is reachable by `redact_member()`, and
 * all of which the customer, not us, is answerable for. So the default is the
 * one that keeps an erasure request answerable: ids and a name, and a route to
 * ask us for the rest with a credential we can revoke.
 *
 * Turning it on is a real thing customers need — a Zapier that emails a new
 * champion, a warehouse table joined on address — and the switch is there for
 * them. What it is not is a default, and what it never becomes is retroactive:
 * the gate is applied when the row is *written*, so an event already in
 * `outbound_events` cannot grow an address later because somebody flipped it.
 *
 * It lives in `workspace_settings.privacy` rather than a column of its own
 * because that jsonb is exactly the "privacy flags" the build plan's data-model
 * row describes, and because a boolean nobody filters on does not earn a
 * migration.
 */
import { schema, type TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';

const { workspaceSettings } = schema;

export const INCLUDE_PERSONAL_DATA_KEY = 'events_include_personal_data';

/** Off unless the workspace has explicitly said otherwise. */
export async function eventsIncludePersonalData(tx: TenantTx): Promise<boolean> {
  const [row] = await tx
    .select({ privacy: workspaceSettings.privacy })
    .from(workspaceSettings)
    .limit(1);
  const privacy = (row?.privacy ?? {}) as Record<string, unknown>;
  return privacy[INCLUDE_PERSONAL_DATA_KEY] === true;
}

/**
 * Write the flag, creating the settings row if this workspace has never had one.
 *
 * `jsonb_set` rather than a whole-object write: `privacy` is shared with
 * `store_message_text` and whatever else lands in it, and a setter that
 * replaced the object would silently clear a sibling setting the next time
 * somebody toggled this one.
 */
export async function setEventsIncludePersonalData(tx: TenantTx, value: boolean): Promise<boolean> {
  await tx
    .insert(workspaceSettings)
    .values({ privacy: { [INCLUDE_PERSONAL_DATA_KEY]: value } })
    .onConflictDoUpdate({
      target: workspaceSettings.workspaceId,
      set: {
        privacy: sql`jsonb_set(coalesce(${workspaceSettings.privacy}, '{}'::jsonb), ${sql.raw(`'{${INCLUDE_PERSONAL_DATA_KEY}}'`)}, ${JSON.stringify(value)}::jsonb, true)`,
        updatedAt: sql`now()`,
      },
    });
  return value;
}

/**
 * The Outpost tenant id for this workspace, which is the workspace id.
 *
 * The column (`workspace_settings.outpost_tenant_id`) records that the tenant
 * has been created, so a fresh process does not have to ask Outpost on its
 * first publish. It is deliberately *not* a
 * different identifier: one resource per workspace, addressed by the id the
 * customer already has in front of them, is what makes "which tenant is this?"
 * a question nobody has to ask.
 */
export async function recordOutpostTenant(tx: TenantTx): Promise<string> {
  const tenantId = tx.workspaceId;
  await tx
    .insert(workspaceSettings)
    .values({ outpostTenantId: tenantId })
    .onConflictDoUpdate({
      target: workspaceSettings.workspaceId,
      set: { outpostTenantId: tenantId, updatedAt: sql`now()` },
    });
  return tenantId;
}

/** Agent destinations override the ordinary event gate; integrations keep their own gate. */
export async function agentPersonalData(tx: TenantTx): Promise<boolean> {
  return (await eventsIncludePersonalData(tx)) && !(await agentPseudonymous(tx));
}
export async function agentPseudonymous(tx: TenantTx): Promise<boolean> {
  const [row] = await tx
    .select({ mode: workspaceSettings.agentPrivacy })
    .from(workspaceSettings)
    .limit(1);
  return row?.mode === 'pseudonymous';
}
