/**
 * Web attribution (ADR 0046): tracked links, their slugs, minted
 * recipient tokens, clicks, compacted click days, and conversion attribution.
 *
 * Every table is a tenant table. Three of them (`link_hosts`, `tracked_links`,
 * `link_slugs`) are also readable column by column by `ocmgr_sweeper`, because a
 * redirect resolves `(host, slug)` before any workspace is known and a slug is
 * unique across the instance (migration custom SQL, `resolve_tracked_link`).
 * Clicks and recipients reference identities, not members, so merges and splits
 * need no rewrite (the ADR 0044 pattern). Insert-only tables are guarded by
 * triggers in the migration; only the redactor may clear their identities.
 */
import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { actorType } from './enums.js';
import { activityEvents, identities, workspaces } from './tables.js';
import {
  tenantPolicy,
  timestamptz,
  uuidPrimaryKey,
  workspaceIdColumn,
  writeStamp,
} from './tenant.js';

/** A workspace's own link domain, verified by a DNS TXT record. Unique across the instance. */
export const linkHosts = pgTable(
  'link_hosts',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    host: text('host').notNull(),
    verificationToken: text('verification_token').notNull(),
    verifiedAt: timestamptz('verified_at'),
    createdAt: writeStamp('created_at'),
    disabledAt: timestamptz('disabled_at'),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex('link_hosts_host_key').on(t.host),
    check('link_hosts_host_lower', sql`host = lower(host) and length(host) between 1 and 253`),
  ],
);

/** A workspace-owned redirect. Mutable configuration; archiving is soft. */
export const trackedLinks = pgTable(
  'tracked_links',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    host: text('host').notNull(),
    /** The current slug. Every slug the link has had lives in `link_slugs`. */
    slug: text('slug').notNull(),
    targetUrl: text('target_url').notNull(),
    channel: text('channel', {
      enum: [
        'newsletter',
        'email',
        'slack',
        'discord',
        'social',
        'forum',
        'event_page',
        'docs',
        'print',
        'partner',
        'paid',
        'other',
      ],
    }).notNull(),
    note: text('note'),
    source: text('source').notNull(),
    campaign: text('campaign'),
    content: text('content'),
    utmSource: text('utm_source').notNull(),
    utmMedium: text('utm_medium').notNull(),
    utmCampaign: text('utm_campaign'),
    utmContent: text('utm_content').notNull(),
    utmTerm: text('utm_term'),
    /** Whether `utm_content` was overridden, losing the slug suffix. */
    utmContentOverridden: boolean('utm_content_overridden').notNull().default(false),
    utmMediumOverridden: boolean('utm_medium_overridden').notNull().default(false),
    utmPolicy: text('utm_policy', { enum: ['append', 'override', 'off'] })
      .notNull()
      .default('append'),
    passClickToken: boolean('pass_click_token').notNull().default(false),
    /** Validated in the workspace by the engine; community_events has no tenant key to reference. */
    communityEventId: uuid('community_event_id'),
    /** Set explicitly rather than derived from the target URL. */
    communityEventExplicit: boolean('community_event_explicit').notNull().default(false),
    createdByType: actorType('created_by_type').notNull(),
    createdById: text('created_by_id'),
    createdAt: writeStamp('created_at'),
    updatedAt: timestamptz('updated_at').notNull().defaultNow(),
    archivedAt: timestamptz('archived_at'),
    /** Taken down by an owner or the operator: archived, and only the operator restores it. */
    takenDownAt: timestamptz('taken_down_at'),
    takenDownReason: text('taken_down_reason'),
  },
  (t) => [
    tenantPolicy(),
    unique('tracked_links_workspace_id_id_key').on(t.workspaceId, t.id),
    index('tracked_links_created_idx').on(t.workspaceId, t.createdAt, t.id),
    index('tracked_links_event_idx')
      .on(t.workspaceId, t.communityEventId)
      .where(sql`community_event_id is not null`),
    check('tracked_links_note_length', sql`note is null or length(note) <= 2000`),
    check(
      'tracked_links_labels',
      sql`length(source) between 1 and 100 and (campaign is null or length(campaign) between 1 and 100)
      and (content is null or length(content) between 1 and 100)`,
    ),
    check('tracked_links_target', sql`target_url ~ '^https?://' and length(target_url) <= 2048`),
    check(
      'tracked_links_takedown',
      sql`(taken_down_at is null) = (taken_down_reason is null) and (taken_down_reason is null or length(taken_down_reason) between 1 and 500)`,
    ),
  ],
);

/**
 * Every slug a link has ever had. Unique on `(host, slug)` across the instance,
 * whatever the workspace, and never deleted: a retired slug keeps redirecting
 * to its link and is never offered to anyone else. Only `retired_at` moves.
 */
export const linkSlugs = pgTable(
  'link_slugs',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    host: text('host').notNull(),
    slug: text('slug').notNull(),
    linkId: uuid('link_id').notNull(),
    kind: text('kind', { enum: ['random', 'custom'] }).notNull(),
    createdByType: actorType('created_by_type').notNull(),
    createdById: text('created_by_id'),
    createdAt: writeStamp('created_at'),
    retiredAt: timestamptz('retired_at'),
  },
  (t) => [
    tenantPolicy(),
    foreignKey({
      name: 'link_slugs_link_fk',
      columns: [t.workspaceId, t.linkId],
      foreignColumns: [trackedLinks.workspaceId, trackedLinks.id],
    }),
    uniqueIndex('link_slugs_host_slug_key').on(t.host, t.slug),
    index('link_slugs_link_idx').on(t.workspaceId, t.linkId),
    check(
      'link_slugs_shape',
      sql`slug = lower(slug) and host = lower(host) and slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length(slug) between 4 and 48`,
    ),
  ],
);

/** One random token minted for one member on one link. The plaintext is shown once. */
export const linkRecipients = pgTable(
  'link_recipients',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    linkId: uuid('link_id').notNull(),
    tokenHash: text('token_hash').notNull(),
    /** The member's anchor identity at minting; cleared by erasure. */
    identityId: uuid('identity_id'),
    batchId: uuid('batch_id').notNull(),
    mintedAt: writeStamp('minted_at'),
    redactedAt: timestamptz('redacted_at'),
    /** The UTC day an owner or the operator cleared a shared-token mark: exempt from it. */
    sharedClearedOn: date('shared_cleared_on'),
  },
  (t) => [
    tenantPolicy(),
    unique('link_recipients_workspace_id_id_key').on(t.workspaceId, t.id),
    foreignKey({
      name: 'link_recipients_link_fk',
      columns: [t.workspaceId, t.linkId],
      foreignColumns: [trackedLinks.workspaceId, trackedLinks.id],
    }),
    foreignKey({
      name: 'link_recipients_identity_fk',
      columns: [t.workspaceId, t.identityId],
      foreignColumns: [identities.workspaceId, identities.id],
    }),
    uniqueIndex('link_recipients_token_key').on(t.tokenHash),
    index('link_recipients_link_idx').on(t.workspaceId, t.linkId, t.batchId),
    index('link_recipients_identity_idx')
      .on(t.workspaceId, t.identityId)
      .where(sql`identity_id is not null`),
    // The daily mint cap counts this workspace's last 24 hours.
    index('link_recipients_minted_idx').on(t.workspaceId, t.mintedAt),
    check('link_recipients_token_hash', sql`token_hash ~ '^[0-9a-f]{64}$'`),
    check(
      'link_recipients_erasure',
      sql`(redacted_at is null and identity_id is not null) or (redacted_at is not null and identity_id is null)`,
    ),
  ],
);

/**
 * One request to a tracked link. Insert-only: only the redactor clears an identity,
 * and the app may mark a row suspect once (a forwarded token), which the guard
 * trigger holds it to.
 */
export const linkClicks = pgTable(
  'link_clicks',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    linkId: uuid('link_id').notNull(),
    clickedAt: writeStamp('clicked_at'),
    via: text('via', { enum: ['link', 'qr'] }).notNull(),
    recipientId: uuid('recipient_id'),
    identityId: uuid('identity_id'),
    clickToken: text('click_token'),
    referrerHost: text('referrer_host'),
    uaClass: text('ua_class', { enum: ['browser', 'bot', 'preview', 'scanner', 'unknown'] })
      .notNull()
      .default('unknown'),
    suspect: text('suspect'),
    visitorDayHash: text('visitor_day_hash'),
    /** The client's network under the day's salt, with no browser in it: the forward check. */
    networkDayHash: text('network_day_hash'),
    redactedAt: timestamptz('redacted_at'),
  },
  (t) => [
    tenantPolicy(),
    unique('link_clicks_workspace_id_id_key').on(t.workspaceId, t.id),
    foreignKey({
      name: 'link_clicks_link_fk',
      columns: [t.workspaceId, t.linkId],
      foreignColumns: [trackedLinks.workspaceId, trackedLinks.id],
    }),
    foreignKey({
      name: 'link_clicks_recipient_fk',
      columns: [t.workspaceId, t.recipientId],
      foreignColumns: [linkRecipients.workspaceId, linkRecipients.id],
    }),
    foreignKey({
      name: 'link_clicks_identity_fk',
      columns: [t.workspaceId, t.identityId],
      foreignColumns: [identities.workspaceId, identities.id],
    }),
    index('link_clicks_link_idx').on(t.workspaceId, t.linkId, t.clickedAt),
    index('link_clicks_identity_idx')
      .on(t.workspaceId, t.identityId)
      .where(sql`identity_id is not null`),
    // The shared-token check reads one recipient's clicks on every personal click.
    index('link_clicks_recipient_idx')
      .on(t.workspaceId, t.recipientId, t.clickedAt)
      .where(sql`recipient_id is not null`),
    uniqueIndex('link_clicks_token_key')
      .on(t.workspaceId, t.clickToken)
      .where(sql`click_token is not null`),
    // The 13-month compaction (`links.compact`, migration 0236) walks
    // anonymous clicks oldest first across every workspace.
    index('link_clicks_anonymous_age_idx').on(t.clickedAt).where(sql`recipient_id is null`),
    check('link_clicks_token', sql`click_token is null or click_token ~ '^[A-Za-z0-9_-]{16}$'`),
    check('link_clicks_hash', sql`visitor_day_hash is null or visitor_day_hash ~ '^[0-9a-f]{64}$'`),
    check(
      'link_clicks_network_hash',
      sql`network_day_hash is null or network_day_hash ~ '^[0-9a-f]{64}$'`,
    ),
    check('link_clicks_identity', sql`identity_id is null or recipient_id is not null`),
  ],
);

/**
 * Anonymous clicks older than 13 months, compacted per link and day. The columns
 * are the live counts' own: `unique_visitors` applies the same 30-minute rule to
 * the deleted rows, so a link's numbers do not move when a day is folded, and
 * `scans` is what `via = 'qr'` counted.
 */
export const linkClickDays = pgTable(
  'link_click_days',
  {
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    linkId: uuid('link_id').notNull(),
    day: date('day').notNull(),
    clicks: integer('clicks').notNull().default(0),
    uniqueVisitors: integer('unique_visitors').notNull().default(0),
    bots: integer('bots').notNull().default(0),
    scans: integer('scans').notNull().default(0),
  },
  (t) => [
    tenantPolicy(),
    foreignKey({
      name: 'link_click_days_link_fk',
      columns: [t.workspaceId, t.linkId],
      foreignColumns: [trackedLinks.workspaceId, trackedLinks.id],
    }),
    uniqueIndex('link_click_days_key').on(t.workspaceId, t.linkId, t.day),
    check(
      'link_click_days_counts',
      sql`clicks >= 0 and unique_visitors >= 0 and bots >= 0 and scans >= 0 and unique_visitors <= clicks and scans <= clicks`,
    ),
  ],
);

/** Source-reported attribution beside an activity: the twin of `activity_contexts`. */
export const activityAttributions = pgTable(
  'activity_attributions',
  {
    activityEventId: uuid('activity_event_id').primaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    utmSource: text('utm_source'),
    utmMedium: text('utm_medium'),
    utmCampaign: text('utm_campaign'),
    utmContent: text('utm_content'),
    utmTerm: text('utm_term'),
    clickToken: text('click_token'),
    referrerHost: text('referrer_host'),
    /** A network name (`AdNetwork`), never the click ID that named it. */
    adNetwork: text('ad_network'),
    createdAt: writeStamp('created_at'),
    redactedAt: timestamptz('redacted_at'),
  },
  (t) => [
    tenantPolicy(),
    foreignKey({
      name: 'activity_attributions_activity_fk',
      columns: [t.workspaceId, t.activityEventId],
      foreignColumns: [activityEvents.workspaceId, activityEvents.id],
    }),
    index('activity_attributions_click_idx')
      .on(t.workspaceId, t.clickToken)
      .where(sql`click_token is not null`),
    index('activity_attributions_utm_idx')
      .on(t.workspaceId, t.utmContent)
      .where(sql`utm_content is not null`),
    // The sweep finds attribution a later read filled in beside an older activity.
    index('activity_attributions_created_idx').on(t.workspaceId, t.createdAt),
    check(
      'activity_attributions_present',
      sql`redacted_at is not null or coalesce(utm_source, utm_medium, utm_campaign, utm_content, utm_term, click_token, referrer_host, ad_network) is not null`,
    ),
    check(
      'activity_attributions_erasure',
      sql`redacted_at is null or (utm_source is null and utm_medium is null and utm_campaign is null
        and utm_content is null and utm_term is null and click_token is null and referrer_host is null
        and ad_network is null)`,
    ),
  ],
);

/** Derived and rebuildable: which link a conversion is attributed to, and how. */
export const conversionAttributions = pgTable(
  'conversion_attributions',
  {
    activityEventId: uuid('activity_event_id').primaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    linkId: uuid('link_id').notNull(),
    clickId: uuid('click_id'),
    basis: text('basis', { enum: ['click_token', 'utm_link', 'member_time'] }).notNull(),
    windowMs: integer('window_ms'),
    modelVersion: integer('model_version').notNull(),
    resolvedAt: timestamptz('resolved_at').notNull().defaultNow(),
  },
  (t) => [
    tenantPolicy(),
    foreignKey({
      name: 'conversion_attributions_activity_fk',
      columns: [t.workspaceId, t.activityEventId],
      foreignColumns: [activityEvents.workspaceId, activityEvents.id],
    }),
    foreignKey({
      name: 'conversion_attributions_link_fk',
      columns: [t.workspaceId, t.linkId],
      foreignColumns: [trackedLinks.workspaceId, trackedLinks.id],
    }),
    // Compaction deletes anonymous clicks an answer may cite; the answer stays,
    // without the click. The migration limits SET NULL to click_id, retaining the
    // tenant id.
    foreignKey({
      name: 'conversion_attributions_click_fk',
      columns: [t.workspaceId, t.clickId],
      foreignColumns: [linkClicks.workspaceId, linkClicks.id],
    }).onDelete('set null'),
    index('conversion_attributions_link_idx').on(t.workspaceId, t.linkId),
    index('conversion_attributions_version_idx').on(
      t.workspaceId,
      t.modelVersion,
      t.activityEventId,
    ),
    check('conversion_attributions_window', sql`(basis = 'member_time') = (window_ms is not null)`),
  ],
);
