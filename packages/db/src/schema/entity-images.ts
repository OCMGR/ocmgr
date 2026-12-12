import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { identities, workspaces } from './tables.js';
import { tenantPolicy, uuidPrimaryKey, workspaceIdColumn, writeStamp } from './tenant.js';
import { bytea } from './vault.js';

/**
 * Private derived thumbnails. A null image is a bounded negative logo cache.
 * Three subjects: an account's photo, an organisation's logo, and the favicon
 * of a tracked link's target host (`link_host`, ADR 0046), fetched once per
 * host per workspace however many links point there.
 */
export const entityImages = pgTable(
  'entity_images',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    identityId: uuid('identity_id'),
    organisationKey: text('organisation_key'),
    /** A tracked link's target hostname, lower-case ASCII as the URL parser leaves it. */
    linkHost: text('link_host'),
    sourceDigest: text('source_digest').notNull(),
    /** Logo discovery inputs, so a changed source bypasses the thirty-day cache. */
    sourceVersion: text('source_version').notNull(),
    contentDigest: text('content_digest'),
    image: bytea('image'),
    width: integer('width').notNull().default(96),
    height: integer('height').notNull().default(96),
    kind: text('kind').notNull(),
    fetchedAt: writeStamp('fetched_at'),
    updatedAt: writeStamp('updated_at'),
  },
  (t) => [
    index('entity_images_source_idx').on(t.workspaceId, t.sourceDigest),
    uniqueIndex('entity_images_identity_key').on(t.workspaceId, t.identityId),
    uniqueIndex('entity_images_organisation_key').on(t.workspaceId, t.organisationKey),
    uniqueIndex('entity_images_link_host_key').on(t.workspaceId, t.linkHost),
    foreignKey({
      columns: [t.workspaceId, t.identityId],
      foreignColumns: [identities.workspaceId, identities.id],
    }),
    check(
      'entity_images_subject',
      sql`(identity_id is not null and organisation_key is null and link_host is null and kind = 'photo' and image is not null) or (identity_id is null and organisation_key is not null and link_host is null and kind = 'logo') or (identity_id is null and organisation_key is null and link_host is not null and kind = 'favicon')`,
    ),
    check('entity_images_size', sql`width = 96 and height = 96 and octet_length(image) <= 32768`),
    check('entity_images_digest', sql`(image is null) = (content_digest is null)`),
    tenantPolicy(),
  ],
);
