import { connectionIdNamespace } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { contentScopeKey } from './activity-contexts.js';

const ACTIVITY_TWIN_LOCK_CLASS = 20261231;

/**
 * A GitHub or Discord id is global, but one connection reads one organisation
 * or server. Connections to different ones never read the same activity, so
 * they need no lock against each other.
 */
function placeKey(connection: typeof schema.connections.$inferSelect): string {
  const scope = contentScopeKey(connection);
  const namespace = connectionIdNamespace(connection);
  const { org, guildId } = connection.config;
  const place = namespace === 'github' ? org : namespace === 'discord' ? guildId : undefined;
  return typeof place === 'string' ? `${scope}:${place.trim().toLowerCase()}` : scope;
}

/**
 * The other connections that read the same place as this one: a Slack export
 * and the live connection to one workspace, or a source that was added again.
 * An activity's external id names the same event on all of them, so one that a
 * twin already stored must not be stored, counted or announced a second time.
 *
 * With twins present, this also holds a lock until the transaction ends, so two
 * imports of one page cannot both find it missing. Call it after the member
 * locks and directly before the insert.
 */
export async function lockActivityTwins(tx: TenantTx, connectionId: string): Promise<string[]> {
  const rows = await tx.select().from(schema.connections);
  const own = rows.find((row) => row.id === connectionId);
  if (!own) throw new Error(`Unknown connection ${connectionId}`);
  const place = placeKey(own);
  const twins = rows.filter((row) => row.id !== connectionId && placeKey(row) === place);
  if (twins.length)
    await tx.execute(
      sql`select pg_catalog.pg_advisory_xact_lock(${ACTIVITY_TWIN_LOCK_CLASS}, pg_catalog.hashtext(${`${tx.workspaceId}:${place}`}))`,
    );
  return twins.map((row) => row.id);
}
