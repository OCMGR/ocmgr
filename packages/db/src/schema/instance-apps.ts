/**
 * Which provider tenant an OCMGR-owned provider app (an *instance app*, ADR 0026's
 * amendment) is installed in, and for which connection.
 *
 * One instance app delivers every customer's webhooks to one URL, so intake has
 * to find the connection from the tenant ID the provider signs into the event
 * (a GitHub installation ID, a Slack team, a HubSpot portal) before any
 * workspace is known. That read goes through `ocmgr_sweeper`, column by column,
 * like the native webhook lookup (migration 0060) and `link_slugs` (0235).
 *
 * The partial unique index is the rule that a provider tenant belongs to one
 * workspace at a time: a second workspace claiming the same tenant gets a
 * unique violation, and the caller reports a conflict that names nobody.
 * Rows are released, never deleted: `released_at` is set when the provider
 * says the app was uninstalled or the connection moves to another tenant.
 */
import { sql } from 'drizzle-orm';
import { foreignKey, index, pgTable, text, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { connections, workspaces } from './tables.js';
import { tenantPolicy, timestamptz, uuidPrimaryKey, workspaceIdColumn } from './tenant.js';

export const instanceAppInstallations = pgTable(
  'instance_app_installations',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    connectionId: uuid('connection_id').notNull(),
    /** The connector kind whose instance app this is: `github`. */
    kind: text('kind').notNull(),
    /** The provider's own tenant ID, as text: a GitHub installation ID. */
    tenantId: text('tenant_id').notNull(),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    /** Earliest instant of the provider check that proved the current grant. */
    grantCheckStartedAt: timestamptz('grant_check_started_at'),
    releasedAt: timestamptz('released_at'),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex('instance_app_installations_live_key')
      .on(t.kind, t.tenantId)
      .where(sql`released_at is null`),
    index('instance_app_installations_connection_idx').on(t.workspaceId, t.connectionId),
    foreignKey({
      name: 'instance_app_installations_connection_fk',
      columns: [t.workspaceId, t.connectionId],
      foreignColumns: [connections.workspaceId, connections.id],
    }),
  ],
);

/** Global signed-event digests retained across grant renewal and hourly recovery. */
export const instanceAppLifecycleReceipts = pgTable(
  'instance_app_lifecycle_receipts',
  {
    id: uuid('id').primaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
  },
  () => [tenantPolicy()],
);
