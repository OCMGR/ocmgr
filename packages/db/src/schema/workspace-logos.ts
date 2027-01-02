import { sql } from 'drizzle-orm';
import { check, pgTable, primaryKey, text, uuid } from 'drizzle-orm/pg-core';
import { workspaces } from './tables.js';
import { tenantPolicy, timestamptz, workspaceIdColumn, writeStamp } from './tenant.js';
import { bytea } from './vault.js';

/**
 * A workspace's logo: at most one row an owner uploaded and one Datum found on a
 * connected source. The upload wins. They are two rows so that removing the
 * upload shows the found one again at once. A `connection` row with no image is
 * the answer "looked, and none of the sources has one". Nothing here is about a
 * member, so an erasure has nothing to clear.
 */
export const workspaceLogos = pgTable(
  'workspace_logos',
  {
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    source: text('source').notNull(),
    image: bytea('image'),
    contentDigest: text('content_digest'),
    /** Where a found logo came from: the connection, and its connector's name. */
    connectionId: uuid('connection_id'),
    connector: text('connector'),
    /** The connections the lookup considered, so connecting another looks again. */
    sourceVersion: text('source_version'),
    nextCheckAt: timestamptz('next_check_at'),
    updatedAt: writeStamp('updated_at'),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.source] }),
    check(
      'workspace_logos_source',
      sql`(source = 'upload' and image is not null and connection_id is null and connector is null and source_version is null and next_check_at is null) or (source = 'connection' and source_version is not null and next_check_at is not null and (image is null) = (connection_id is null) and (image is null) = (connector is null))`,
    ),
    check('workspace_logos_bytes', sql`octet_length(image) <= 65536`),
    check('workspace_logos_digest', sql`(image is null) = (content_digest is null)`),
    tenantPolicy(),
  ],
);
