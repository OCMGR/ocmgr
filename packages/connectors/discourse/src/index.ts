/**
 * @ocmgr/connector-discourse — the `discourse` connector.
 *
 * Why it exists: a forum is where a community writes things down about itself.
 * Discourse's admin API hands over three things no other source does — the
 * member list *with addresses*, the free-text profile slots people put their
 * GitHub and LinkedIn links in, and, best of all, `external_ids`: the provider
 * → uid map of every login provider each member signed in with. A member who
 * used "Sign in with GitHub" has told the forum their numeric GitHub user id,
 * which is the id our GitHub connector keys its identities on, so the pair
 * links deterministically with no address and no human (`externalIdFragments`).
 *
 * Auth is an admin API key plus the username it acts as (`DISCOURSE_API_KEY` /
 * `DISCOURSE_API_USERNAME`), the Phase 0 convention; the vault replaces the
 * environment in Phase 1. A Discourse key *impersonates* the named user, so the
 * username is not decoration — it decides what every call can see, and `verify`
 * reports which of the two access levels the connection actually has.
 *
 * The backfill walks four streams in order: the member list, then topics per
 * category, then the site-wide post stream, then badges. Post text is never
 * stored (ADR 0007): a post contributes activity plus the references
 * `postReferences` finds in it.
 *
 * Nothing here fails a run over a degradation. A key that is not admin, a
 * category that 403s, a profile that 404s: each becomes a warning on the page
 * and the walk moves on, because a backfill that dies on category 12 of 40 has
 * thrown away eleven categories of identities to report a condition the
 * operator could have read in a warning.
 */

import { createHash } from 'node:crypto';
import type {
  ActivityEvent,
  BackfillPage,
  Connector,
  ConnectorContext,
  ConnectorSetup,
  IdentityFragment,
  PresenceSignal,
  VerifyResult,
  WebhookRequest,
  WebhookResult,
} from '@ocmgr/core';
import {
  ConnectorRateLimitError,
  providerTimestamp,
  StalledPageError,
  transientBody,
  verificationFailure,
  verificationGuidance,
} from '@ocmgr/core';
import {
  DiscourseApiError,
  DiscourseClient,
  type DiscourseResponse,
  FORBIDDEN_STATUSES,
  normaliseBaseUrl,
  type Sleeper,
} from './client.js';
import {
  advance,
  categorySelected,
  type DiscourseCategoryRef,
  DiscourseConfig,
  DiscourseCursor,
  initialCursor,
} from './config.js';
import {
  type ActivityOptions,
  associatedAccountFragments,
  badgeActivity,
  type DiscourseAdminUser,
  type DiscourseBadge,
  type DiscoursePost,
  type DiscourseProfile,
  type DiscourseTopic,
  type DiscourseUserBadge,
  emailVerification,
  externalIdFragments,
  isPerson,
  parsePost,
  profileFragments,
  REGULAR_POST_TYPE,
  ssoRecordFragments,
  ssoScope,
  suspensionActivity,
  topicActivity,
  topicAuthorId,
  userExternalId,
  userFieldFragments,
  userFragments,
} from './parse.js';
import { header, parseEvent, verifyInstance, verifyReceiver, verifySignature } from './webhook.js';

export * from './client.js';
export * from './config.js';
export * from './parse.js';
export * from './webhook.js';

/**
 * `AdminUserIndexQuery#find_users` takes `limit = 100` and no override, so an
 * admin user page is exactly 100 rows. A short page is the last page.
 */
export const ADMIN_PAGE_SIZE = 100;

/** `PostsController#latest` hard-codes `.limit(50)`. A short page is the last page. */
export const POSTS_PAGE_SIZE = 50;

/** `UserBadgesController::MAX_BADGES`. A short page is the last page of a badge. */
export const BADGES_PAGE_SIZE = 96;

const NOT_ADMIN_WARNING =
  'Discourse: the member list is unavailable — this API key is not an admin key, or its Api-Username is not staff. Topics and posts were still read, so members appear only where they posted, with no email addresses and no linked login accounts. Create an "All users" key at <base>/admin/api/keys.';

const POSTS_UNAVAILABLE_WARNING =
  "Discourse: the site-wide post stream (/posts.json) was refused, so no post activity was read. The forum may have `login_required` set, or the key's granular scope may not cover posts. Members and topics are unaffected.";

const BADGES_UNAVAILABLE_WARNING =
  'Discourse: the badges were refused, so some or all are missing. Reading them needs a key with Global or Read-only scope, and badges turned on at the forum. Set `badges` to false on this source if you do not want them. Members, topics and posts are unaffected.';

const NO_EMAIL_WARNING =
  'Discourse: the member list returned no email addresses. The key can list users but not read their emails, so this connector cannot link forum members to other sources on a verified address.';

export interface DiscourseDiscovery {
  site: { title: string; description: string | null; baseUrl: string };
  categories: DiscourseCategoryRef[];
  /** Categories the topic walk will cover, after `config.categories`. */
  selected: number;
  /** Custom user field id → label, for reading a bare handle out of one. */
  userFields: Record<string, string>;
}

export interface DiscourseConnectorOptions {
  fetch?: typeof fetch;
  sleep?: Sleeper;
  /** Milliseconds since the epoch, for pacing. */
  now?: () => number;
  maxRetries?: number;
}

export const discourseSetup: ConnectorSetup = {
  inputs: [
    {
      name: 'baseUrl',
      label: 'Forum URL',
      kind: 'url',
      required: true,
      description:
        'The forum home page, e.g. https://forum.example.com. Include the subdirectory if the forum is in one.',
    },
    {
      name: 'apiKey',
      label: 'API key',
      kind: 'secret',
      required: true,
      env: 'DISCOURSE_API_KEY',
      description:
        'An admin API key from Admin → Advanced → API keys. It is only used to read. A non-admin key still works, but reads no member list and no addresses. If the form has Expires, it starts at six months: choose Never, or replace the key before that date.',
    },
    {
      name: 'apiUsername',
      label: 'API username',
      kind: 'secret',
      required: true,
      env: 'DISCOURSE_API_USERNAME',
      description:
        'The user the key acts as. A Discourse key impersonates this account, so it decides what every call can see; use an admin account (often `system`).',
    },
    {
      name: 'webhookSecret',
      label: 'Webhook secret',
      kind: 'secret',
      required: false,
      env: 'DISCOURSE_WEBHOOK_SECRET',
      description:
        'A random secret that you also enter in the Discourse webhook. Only needed to receive webhooks; a backfill-only install does not use it. In Discourse, tick Active on the webhook, or it sends nothing.',
    },
    {
      name: 'webhookUrlSecret',
      label: 'Webhook receiver URL secret',
      kind: 'secret',
      required: false,
      description:
        'Generated by Prepare webhook and included in its URL. It binds a Discourse body signature to this connection; keep the resulting URL private.',
    },
    {
      name: 'enabled',
      label: 'Daily full reconciliation',
      kind: 'boolean',
      required: false,
      description:
        'Off by default. Opt into a daily complete member/topic/post walk using resumable pages. Webhooks provide live updates; this scan repairs missed events and refreshes quiet profiles. Large forums may need more than a day to finish.',
    },
    {
      name: 'categories',
      label: 'Categories',
      kind: 'json',
      required: false,
      description: 'Restrict the topic walk to these categories (ids or slugs).',
    },
    {
      name: 'profiles',
      label: 'Read member profiles',
      kind: 'boolean',
      required: false,
      description:
        'On by default. Reads /u/{username}.json per member for the bio, website and custom fields — where the cross-references live. One request per member.',
    },
    {
      name: 'idp',
      label: 'Identity provider',
      kind: 'string',
      required: false,
      description:
        'Only for a workspace with more than one forum: set the same value on every connection whose forums sign in against one identity provider, and their members link on the IdP subject alone. Leave it out and each forum\u2019s SSO ids are its own, which is the safe default — a Discourse Connect id is unique inside its IdP and nowhere else.',
    },
    {
      name: 'linkedAccounts',
      label: 'Read linked login accounts',
      kind: 'boolean',
      required: false,
      description:
        'On by default. Reads /admin/users/{id}.json per member for the login providers they signed in with; a GitHub login links the member to their GitHub identity with no address. One request per member, admin key only.',
    },
    {
      name: 'badges',
      label: 'Read badges',
      kind: 'boolean',
      required: false,
      description:
        'On by default. Reads who was granted each badge the forum lists and shows it in Milestones & events. Requires a key with Global or Read-only scope. Webhooks skip unlisted badges and grants when the forum refuses the list. Temporary failures are retried. Badges are not counted as contributions.',
    },
  ],
  humanSteps: [
    {
      human_url: '<base>/admin/api/keys',
      what_to_say:
        'Open Admin → Advanced → API keys on your forum and click "Add API key". Set the description to "ocmgr", User level to "All users" and Scope to "Global". "Read-only" also covers everything this source reads; "Granular" does not. If the form has Expires, it starts at six months: choose "Never", or replace the key before that date, because the source stops working when the key expires. Click "Save" and copy the key. Store the key with update_connection credentials.apiKey and the admin username it acts as with credentials.apiUsername (`system` is fine). That account must be an administrator: otherwise the source reads no member list and no email addresses, and the forum cannot be linked to your other sources automatically. Older forums keep this page under Admin → API and call the button "New API Key".',
    },
    {
      human_url: '<base>/admin/api/web_hooks',
      what_to_say:
        'Optional, for live updates: choose a random secret of at least 12 characters and store it with update_connection credentials.webhookSecret, then call prepare_connection_webhook. On your forum, open Admin → Advanced → Webhooks and click "Add webhook". Enter the complete private URL as the Payload URL and the same secret as the Secret, and set Content Type to application/json. Under "Select individual events", tick "User is created" and "User is updated" (User Events), "Topic is created" (Topic Events), "Post is created" (Post Events), "When a user likes a post." (Like Events) and "User badge is granted" (Badge Events). Other events are ignored, so clear the ones Discourse ticks for you. Tick "Active", or Discourse sends nothing, then click "Create". Older forums keep this page under Admin → API, call the button "New Webhook" and may show one checkbox for each group, such as "Badge Event". Datum requires both the provider signature and the connection-specific URL secret.',
    },
  ],
  verify: {
    description:
      "Calls /session/current.json to prove the key and username are accepted, then probes the admin user list to report whether the key is an admin key and whether it can actually read email addresses — reading them off a member other than the key's own account, whose address staff can always see.",
  },
};

/**
 * Degradations, per ingest run. A condition discovered on page 3 is still true
 * on page 4, so the warning belongs on every page it held for; the engine
 * deduplicates them onto the backfill report. Kept per run id because the
 * connector is a module-level singleton and a fixed key must not inherit the
 * previous run's verdict.
 */
class RunWarnings {
  private readonly byRun = new Map<string, Set<string>>();
  add(runId: string, warning: string): void {
    const set = this.byRun.get(runId) ?? new Set<string>();
    set.add(warning);
    this.byRun.set(runId, set);
    // One run's worth of warnings is a handful of strings, but the map itself
    // would grow for the life of the process without a bound.
    while (this.byRun.size > 32) {
      const oldest = this.byRun.keys().next().value;
      if (oldest === undefined || oldest === runId) break;
      this.byRun.delete(oldest);
    }
  }
  has(runId: string, warning: string): boolean {
    return this.byRun.get(runId)?.has(warning) ?? false;
  }
  list(runId: string): string[] {
    return [...(this.byRun.get(runId) ?? [])];
  }
}

/** A listing that holds for a whole run, remembered for the life of that run. */
class PerRun<T> {
  private readonly byRun = new Map<string, T>();
  get(runId: string): T | undefined {
    return this.byRun.get(runId);
  }
  set(runId: string, value: T): void {
    this.byRun.set(runId, value);
    while (this.byRun.size > 32) {
      const oldest = this.byRun.keys().next().value;
      if (oldest === undefined || oldest === runId) break;
      this.byRun.delete(oldest);
    }
  }
}

const LISTING_TTL_MS = 15 * 60_000;
const LISTING_MISS_MS = 60_000;
const BADGE_RETRY_MS = 24 * 60 * 60_000;

class ForumListing<T> {
  private readonly byConnection = new Map<string, { at: number; rows: ReadonlyMap<number, T> }>();
  constructor(private readonly clock: () => number = Date.now) {}

  async get(
    ctx: ConnectorContext<DiscourseConfig>,
    lookup: { category: number } | { badge: number } | 'start' | 'resume',
    load: () => Promise<ReadonlyMap<number, T> | null>,
  ): Promise<ReadonlyMap<number, T> | undefined> {
    const now = this.clock();
    // A changed key or impersonated user can see a different set of rows.
    const key = createHash('sha256')
      .update(
        JSON.stringify([
          ctx.connectionId,
          ctx.config.baseUrl,
          ctx.credentials.apiUsername,
          ctx.credentials.apiKey,
        ]),
      )
      .digest('hex');
    const cached = this.byConnection.get(key);
    if (cached && now - cached.at < LISTING_TTL_MS && lookup !== 'start') {
      if (lookup === 'resume') return cached.rows;
      // A missing badge may have been created since the last read.
      if ('badge' in lookup) {
        if (cached.rows.has(lookup.badge) || cached.at >= Date.parse(ctx.now())) return cached.rows;
      } else if (cached.rows.has(lookup.category) || now - cached.at < LISTING_MISS_MS) {
        return cached.rows;
      }
    }
    try {
      const rows = await load();
      if (rows === null) {
        this.byConnection.delete(key);
        return undefined;
      }
      if (this.byConnection.size >= 256 && !cached) this.byConnection.clear();
      this.byConnection.set(key, { at: now, rows });
      return rows;
    } catch (err) {
      if (err instanceof ConnectorRateLimitError || typeof lookup === 'string') throw err;
      if ('category' in lookup) {
        // Every post and like can ask. Keep what is known and wait a minute, so
        // a forum that times out does not hold up each delivery in turn.
        const rows = cached?.rows ?? new Map<number, T>();
        if (this.byConnection.size >= 256 && !cached) this.byConnection.clear();
        this.byConnection.set(key, { at: this.clock(), rows });
        return rows;
      }
      // The inbound worker retries errors with retryAfterSeconds, with no limit
      // of its own. After a day the delivery fails where somebody can see it.
      if (now - Date.parse(ctx.now()) >= BADGE_RETRY_MS) throw err;
      throw new ConnectorRateLimitError(60);
    }
  }
}

/**
 * Whether a topic's archetype says it is public. A personal message is
 * `private_message`; a topic with no archetype at all is not known to be
 * public, so it is treated as not, because what depends on the answer is
 * whether its text is sent to a third party.
 */
function isPublicArchetype(archetype: unknown): boolean {
  return typeof archetype === 'string' && archetype !== 'private_message';
}

function adminUserPage(data: DiscourseAdminUser[]): DiscourseAdminUser[] {
  if (
    !Array.isArray(data) ||
    data.some((row) => !Number.isInteger(row?.id) || typeof row?.username !== 'string')
  ) {
    throw new Error('Discourse returned an invalid admin user list.');
  }
  return data;
}

function credential(ctx: ConnectorContext<DiscourseConfig>, name: string, envVar: string): string {
  const value = ctx.credentials[name];
  if (value === undefined || value.length === 0) {
    throw new Error(
      `Discourse ${name} missing: set ${envVar} (see \`connection setup discourse\`)`,
    );
  }
  return value;
}

interface RawCategory {
  id: number;
  name?: string;
  slug?: string;
  parent_category_id?: number | null;
  subcategory_list?: RawCategory[] | null;
}

/** A success envelope must actually contain the listing before its cursor advances. */
function listedRows<Row extends { id: number }>(
  rows: readonly Row[] | undefined,
  name: string,
): readonly Row[] {
  if (!Array.isArray(rows) || rows.some((row) => !Number.isSafeInteger(row?.id)))
    throw new Error(`Discourse returned an invalid ${name} list.`);
  return rows;
}

/** Flatten `category_list.categories[].subcategory_list` into one ordered list. */
export function flattenCategories(
  raw: readonly RawCategory[] | null | undefined,
  parentId: number | null = null,
): DiscourseCategoryRef[] {
  const out: DiscourseCategoryRef[] = [];
  for (const row of listedRows(raw ?? [], 'category')) {
    out.push({
      id: row.id,
      slug: typeof row.slug === 'string' ? row.slug : String(row.id),
      name: typeof row.name === 'string' ? row.name : String(row.id),
      parentId: typeof row.parent_category_id === 'number' ? row.parent_category_id : parentId,
    });
    out.push(...flattenCategories(row.subcategory_list, row.id));
  }
  return out;
}

function categoriesById(categories: readonly DiscourseCategoryRef[]) {
  return new Map(categories.map((category) => [category.id, category]));
}

export function createDiscourseConnector(
  options: DiscourseConnectorOptions = {},
): Connector<DiscourseConfig, DiscourseCursor, DiscourseDiscovery> {
  const warnings = new RunWarnings();
  /** Custom user field id → label. */
  const fieldLabels = new PerRun<Record<string, string>>();
  // Shared by every client this connector makes, so the one-request-a-second
  // pacing survives the page boundary. A fresh client per page would forget it
  // every time, which is exactly when a paged walk spends its budget fastest.
  const lastCall = { at: null as number | null };
  // A topic webhook and post #1 share an event ID. Whichever arrives first
  // must have the same category metadata as a backfill. Replies and likes
  // share this bounded listing so we need no per-post lookups.
  const webhookCategories = new ForumListing<DiscourseCategoryRef>(options.now);
  /** Shared by webhook deliveries and queued walk pages. */
  const badgeListing = new ForumListing<DiscourseBadge>(options.now);

  const clientFor = (ctx: ConnectorContext<DiscourseConfig>): DiscourseClient =>
    new DiscourseClient({
      baseUrl: ctx.config.baseUrl,
      apiKey: credential(ctx, 'apiKey', 'DISCOURSE_API_KEY'),
      apiUsername: credential(ctx, 'apiUsername', 'DISCOURSE_API_USERNAME'),
      pacing: ctx.config.pacing,
      lastCall,
      ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
      ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
      ...(ctx.log !== undefined ? { log: ctx.log } : {}),
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      deferRateLimits: ctx.deferRateLimits ?? false,
    });

  const listCategories = async (client: DiscourseClient): Promise<DiscourseCategoryRef[]> => {
    const res = await client.getAllowing<{ category_list?: { categories?: RawCategory[] } }>(
      '/categories.json',
      { include_subcategories: true },
    );
    if (res === null) return [];
    const categories = res.data.category_list?.categories;
    if (categories == null) throw new Error('Discourse returned an invalid category list.');
    return flattenCategories(categories);
  };

  /** The badges the forum lists, in id order; `null` when it refuses. */
  const listBadges = async (client: DiscourseClient) => {
    const res = await client.getAllowing<{ badges?: DiscourseBadge[] }>('/badges.json', {});
    if (res === null) return null;
    const badges = listedRows(res.data.badges, 'badge')
      .filter((badge) => typeof badge.name === 'string')
      .sort((a, b) => a.id - b.id);
    return new Map(badges.map((badge) => [badge.id, badge]));
  };

  /** The forum's badges, for a badge delivery; `undefined` for anything else. */
  const webhookBadgeNames = async (
    ctx: ConnectorContext<DiscourseConfig>,
    req: WebhookRequest,
  ): Promise<ReadonlyMap<number, DiscourseBadge> | undefined> => {
    if (!ctx.config.badges || header(req, 'x-discourse-event') !== 'user_badge_granted')
      return undefined;
    let badgeId: unknown;
    try {
      badgeId = (JSON.parse(req.rawBody) as { user_badge?: { badge_id?: unknown } })?.user_badge
        ?.badge_id;
    } catch {
      return undefined; // parseEvent says what is wrong with the body
    }
    if (typeof badgeId !== 'number') return undefined;
    return badgeListing.get(ctx, { badge: badgeId }, () => listBadges(clientFor(ctx)));
  };

  const selectedCategories = (
    categories: readonly DiscourseCategoryRef[],
    ctx: ConnectorContext<DiscourseConfig>,
  ): DiscourseCategoryRef[] => categories.filter((c) => categorySelected(c, ctx.config.categories));

  /**
   * Custom user field definitions, once per run. The user payloads key custom
   * fields by their numeric id, so without this map a "GitHub username" field
   * is an anonymous string and only the URL-shaped values in it can be read.
   * `/site.json` is public and carries the definitions, so this costs one
   * request whether or not the key is an admin one.
   */
  const labelsFor = async (
    client: DiscourseClient,
    ctx: ConnectorContext<DiscourseConfig>,
  ): Promise<Record<string, string>> => {
    const cached = fieldLabels.get(ctx.ingestRunId);
    if (cached !== undefined) return cached;
    const res = await client.getAllowing<{
      user_fields?: Array<{ id?: number; name?: string }>;
    }>('/site.json', {});
    const labels: Record<string, string> = {};
    for (const field of res?.data.user_fields ?? []) {
      if (typeof field?.id === 'number' && typeof field.name === 'string') {
        labels[String(field.id)] = field.name;
      }
    }
    fieldLabels.set(ctx.ingestRunId, labels);
    return labels;
  };

  const discover = async (ctx: ConnectorContext<DiscourseConfig>): Promise<DiscourseDiscovery> => {
    const client = clientFor(ctx);
    const info = await client.getAllowing<{ title?: string; description?: string }>(
      '/site/basic-info.json',
      {},
    );
    const categories = await listCategories(client);
    const userFields = await labelsFor(client, ctx);
    return {
      site: {
        title: info?.data.title ?? normaliseBaseUrl(ctx.config.baseUrl),
        description: info?.data.description ?? null,
        baseUrl: client.baseUrl,
      },
      categories,
      selected: selectedCategories(categories, ctx).length,
      userFields,
    };
  };

  // -------------------------------------------------------------------------
  // Streams
  // -------------------------------------------------------------------------

  const usersPage = async (
    client: DiscourseClient,
    ctx: ConnectorContext<DiscourseConfig>,
    page: number,
  ): Promise<{
    fragments: IdentityFragment[];
    activities: ActivityEvent[];
    stats: Record<string, number>;
    rows: number;
    presence: PresenceSignal[];
    unavailable: boolean;
  }> => {
    // `order=created&asc=true` is not cosmetic. The default order for this list
    // is `last_seen_at DESC`, which changes *while the walk is running* — every
    // member who opens the forum jumps to page 1 and pushes somebody else onto
    // a page we have already read. Paging on an immutable column is the only
    // way a multi-page walk sees each member once.
    const res = await client.getAllowing<DiscourseAdminUser[]>('/admin/users/list/active.json', {
      show_emails: true,
      order: 'created',
      asc: true,
      page,
    });
    if (res === null) {
      return { fragments: [], activities: [], presence: [], stats: {}, rows: 0, unavailable: true };
    }
    // A member can visit while this request is in flight. Use one cutoff
    // after the response for both the missing-snapshot check and the signals.
    const receivedAt = Date.parse(ctx.now());
    const rows = adminUserPage(res.data);
    const people = rows.filter(
      (u) =>
        isPerson(u) &&
        (u.staged !== true || ctx.config.includeStaged) &&
        (typeof u.suspended_at !== 'string' || ctx.config.includeSuspended),
    );
    const baseUrl = client.baseUrl;
    const fragments: IdentityFragment[] = [];
    const activities: ActivityEvent[] = [];
    const stats = {
      users: people.length,
      presenceMissing: 0,
      skippedUsers: rows.length - people.length,
      emails: 0,
      verifiedEmails: 0,
      invalidJoinDates: 0,
      stagedUsers: 0,
      notActivated: 0,
      roleMailboxes: 0,
      suspendedUsers: 0,
      staffUsers: 0,
      profileCalls: 0,
      accountCalls: 0,
      linkedAccounts: 0,
    };
    // Whether the key may read *other people's* addresses. Two rows can never
    // answer that: Discourse hands a staff member their own address whether or
    // not `show_emails` was honoured, and discloses a staged user's address
    // unconditionally (there is no account whose privacy it could be). Counting
    // either would report full access from a key that has none.
    const presence: PresenceSignal[] = [];
    const self = (ctx.credentials.apiUsername ?? '').toLowerCase();
    let othersOnPage = 0;
    let emailKeySeen = false;
    for (const user of people) {
      if (user.created_at != null && !providerTimestamp(user.created_at)) stats.invalidJoinDates++;
      fragments.push(...userFragments(ctx, user, { baseUrl }));
      if (ctx.config.presenceEnabled && user.staged !== true && user.last_seen_at !== null) {
        const at = typeof user.last_seen_at === 'string' ? Date.parse(user.last_seen_at) : NaN;
        if (Number.isFinite(at) && at <= receivedAt) {
          const observed = new Date(at).toISOString();
          presence.push({
            externalId: userExternalId(user.id),
            day: observed.slice(0, 10),
            firstAt: observed,
            lastAt: observed,
            basis: 'last_seen',
          });
        } else stats.presenceMissing += 1;
      }
      if (user.staged !== true && user.username.toLowerCase() !== self) {
        othersOnPage += 1;
        if ('email' in user) emailKeySeen = true;
      }
      if (user.staged === true) stats.stagedUsers += 1;
      if (user.admin === true || user.moderator === true) stats.staffUsers += 1;
      const verdict = emailVerification(user);
      if (verdict.reason !== 'no_email') {
        stats.emails += 1;
        if (verdict.verified) stats.verifiedEmails += 1;
        if (verdict.reason === 'role_mailbox') stats.roleMailboxes += 1;
        if (verdict.reason === 'not_activated') stats.notActivated += 1;
      }
      const suspended = suspensionActivity(ctx, user);
      if (suspended !== null) {
        activities.push(suspended);
        stats.suspendedUsers += 1;
      }
    }

    if (othersOnPage > 0 && !emailKeySeen) {
      warnings.add(ctx.ingestRunId, NO_EMAIL_WARNING);
    }

    if (ctx.config.profiles && ctx.config.maxProfileCalls > 0) {
      const labels = await labelsFor(client, ctx);
      for (const user of people.slice(0, ctx.config.maxProfileCalls)) {
        const profile = await client.getAllowing<{ user?: DiscourseProfile }>(
          `/u/${encodeURIComponent(user.username)}.json`,
          {},
        );
        stats.profileCalls += 1;
        const row = profile?.data.user;
        if (row === undefined || typeof row.id !== 'number') continue;
        fragments.push(...profileFragments(ctx, row, { baseUrl }));
        fragments.push(...userFieldFragments(ctx, userExternalId(row.id), row.user_fields, labels));
      }
    }

    if (ctx.config.linkedAccounts && ctx.config.maxAccountCalls > 0) {
      const labels = await labelsFor(client, ctx);
      for (const user of people.slice(0, ctx.config.maxAccountCalls)) {
        const detail = await client.getAllowing<DiscourseAdminUser>(
          `/admin/users/${user.id}.json`,
          {},
        );
        stats.accountCalls += 1;
        const row = detail?.data;
        if (row === undefined || typeof row.id !== 'number') continue;
        const id = userExternalId(row.id);
        const scope = ssoScope(ctx.config);
        const linked = [
          ...externalIdFragments(ctx, id, row.external_ids, scope),
          ...associatedAccountFragments(ctx, id, row.associated_accounts, scope),
          ...ssoRecordFragments(ctx, id, row.single_sign_on_record, scope),
        ];
        stats.linkedAccounts += linked.filter((f) => f.field === 'xref').length;
        fragments.push(...linked);
        fragments.push(...userFieldFragments(ctx, id, row.user_fields, labels));
      }
    }

    return { fragments, activities, presence, stats, rows: rows.length, unavailable: false };
  };

  const topicsPage = async (
    client: DiscourseClient,
    ctx: ConnectorContext<DiscourseConfig>,
    category: DiscourseCategoryRef,
    page: number,
    activityOptions: ActivityOptions,
  ): Promise<{
    activities: ActivityEvent[];
    stats: Record<string, number>;
    more: boolean;
    unavailable: boolean;
  }> => {
    const res = await client.getAllowing<{
      topic_list?: { topics?: DiscourseTopic[]; more_topics_url?: string };
    }>(`/c/${category.slug}/${category.id}.json`, { page });
    if (res === null) {
      return { activities: [], stats: {}, more: false, unavailable: true };
    }
    const topics = listedRows(res.data.topic_list?.topics, 'topic');
    const activities: ActivityEvent[] = [];
    let unattributed = 0;
    let undated = 0;
    for (const topic of topics) {
      // A category list may include topics in its subcategories.
      if (
        ctx.config.categories !== undefined &&
        (typeof topic.category_id !== 'number' ||
          !activityOptions.categoryNames?.has(topic.category_id))
      )
        continue;
      const authorId = topicAuthorId(topic);
      if (authorId === null) {
        unattributed += 1;
        continue;
      }
      if (!providerTimestamp(topic.created_at)) {
        undated++;
        continue;
      }
      activities.push(topicActivity(ctx, topic, authorId, activityOptions));
    }
    return {
      activities,
      stats: {
        topics: activities.length,
        unattributedTopics: unattributed,
        undatedTopics: undated,
      },
      // `more_topics_url` is only serialised when there *is* another page
      // (`TopicListSerializer#include_more_topics_url?`), so its presence is the
      // paging signal and the topic count is not.
      more: typeof res.data.topic_list?.more_topics_url === 'string',
      unavailable: false,
    };
  };

  const postsPage = async (
    client: DiscourseClient,
    ctx: ConnectorContext<DiscourseConfig>,
    before: number | null,
    activityOptions: ActivityOptions,
  ): Promise<{
    fragments: IdentityFragment[];
    activities: ActivityEvent[];
    stats: Record<string, number>;
    next: number | null;
    unavailable: boolean;
  }> => {
    const res = await client.getAllowing<{ latest_posts?: DiscoursePost[] }>('/posts.json', {
      ...(before !== null ? { before } : {}),
    });
    if (res === null) {
      return { fragments: [], activities: [], stats: {}, next: null, unavailable: true };
    }
    const posts = listedRows(res.data.latest_posts, 'post');
    const fragments: IdentityFragment[] = [];
    const activities: ActivityEvent[] = [];
    let skipped = 0;
    let lowest: number | null = null;
    for (const post of posts) {
      lowest = lowest === null ? post.id : Math.min(lowest, post.id);
      const parsed = parsePost(ctx, post, {
        ...activityOptions,
        storeText: ctx.config.storeText,
      });
      if (parsed.skipped) {
        skipped += 1;
        continue;
      }
      fragments.push(...parsed.fragments);
      activities.push(...parsed.activities);
    }
    return {
      fragments,
      activities,
      stats: { posts: activities.length, skippedPosts: skipped },
      // A short page is the last page: `PostsController#latest` hard-codes
      // `.limit(50)`, and `before` walks strictly backwards by id.
      next: posts.length < POSTS_PAGE_SIZE || lowest === null ? null : lowest,
      unavailable: false,
    };
  };

  /** One page of one badge's grants, and the badge to read next. */
  const badgesPage = async (
    client: DiscourseClient,
    ctx: ConnectorContext<DiscourseConfig>,
    cur: DiscourseCursor,
  ): Promise<{
    fragments: IdentityFragment[];
    activities: ActivityEvent[];
    stats: Record<string, number>;
    next: { badge: number; page: number } | null;
    unavailable: boolean;
  }> => {
    const refused = { fragments: [], activities: [], stats: {}, next: null, unavailable: true };
    const listed = await badgeListing.get(ctx, cur.badge === undefined ? 'start' : 'resume', () =>
      listBadges(client),
    );
    if (!listed) return refused;
    const badges = [...listed.values()].filter((badge) => badge.grant_count !== 0);
    const from = cur.badge ?? 0;
    const badge = badges.find((row) => row.id >= from);
    if (badge === undefined)
      return { fragments: [], activities: [], stats: {}, next: null, unavailable: false };
    // The badge a resumed cursor names can be gone: start the next one afresh.
    const page = badge.id === cur.badge ? cur.page : 0;
    const following = badges.find((row) => row.id > badge.id);
    const next = following === undefined ? null : { badge: following.id, page: 0 };
    let res: DiscourseResponse<{
      user_badge_info?: { user_badges?: Array<DiscourseUserBadge & { id: number }> };
      users?: DiscourseAdminUser[];
    }>;
    try {
      res = await client.get('/user_badges.json', {
        badge_id: badge.id,
        offset: page * BADGES_PAGE_SIZE,
      });
    } catch (err) {
      if (!(err instanceof DiscourseApiError) || !FORBIDDEN_STATUSES.includes(err.status))
        throw err;
      // A badge can disappear between the list and its grants.
      if (err.status === 404)
        return { fragments: [], activities: [], stats: {}, next, unavailable: false };
      return refused;
    }
    const grants = listedRows(res.data.user_badge_info?.user_badges, 'badge grant');
    const users = new Map((res.data.users ?? []).map((user) => [user.id, user]));
    const fragments: IdentityFragment[] = [];
    const activities: ActivityEvent[] = [];
    for (const grant of grants) {
      const activity = badgeActivity(ctx, grant, badge, client);
      if (activity === null) continue;
      activities.push(activity);
      // A key that cannot read the member list still learns who this is.
      const user = users.get(grant.user_id ?? 0);
      if (typeof user?.username === 'string')
        fragments.push(...userFragments(ctx, user, { baseUrl: client.baseUrl }));
    }
    return {
      fragments,
      activities,
      stats: { badges: activities.length },
      next: grants.length >= BADGES_PAGE_SIZE ? { badge: badge.id, page: page + 1 } : next,
      unavailable: false,
    };
  };

  return {
    name: 'discourse',
    source: 'discourse',
    identityScopeKeys: ['baseUrl', 'idp'],
    runKind: 'backfill',
    durableState: true,
    webhookSecretKey: 'webhookSecret',
    webhookUrlSecretKey: 'webhookUrlSecret',
    polling: {
      intervalMinutes: 1440,
      defaultEnabled: false,
      // Daily full reconciliation: `discourse:lastCompletedAt` is completion metadata, never a lower bound.
      walk: 'reconciliation',
    },
    setup: discourseSetup,
    configSchema: DiscourseConfig,
    cursorSchema: DiscourseCursor,

    async readActivityBodies(ctx, events) {
      const client = clientFor(ctx);
      const bodies = new Map<string, string>();
      // A post or topic deleted since it was ingested has no body to read; it
      // is skipped like any other event without one, not a failed evaluation.
      const GONE = [404, 410];
      /*
       * A personal message's text never leaves. The webhook path does not
       * ingest PMs, but older rows may hold them, and the admin key this reads
       * with can read a PM. So every body is read only once its topic is known to be public:
       * by the post's own `topic_archetype` when the response carries one,
       * otherwise by the topic's `archetype`, read once per topic. A topic
       * that cannot be read, or a post that names none, fails closed.
       */
      const publicTopics = new Map<number, boolean>();
      const topicIsPublic = async (topicId: unknown): Promise<boolean> => {
        if (typeof topicId !== 'number' || !Number.isSafeInteger(topicId) || topicId <= 0)
          return false;
        const known = publicTopics.get(topicId);
        if (known !== undefined) return known;
        const topic = await client.getAllowing<{ archetype?: unknown }>(`/t/${topicId}.json`, {}, [
          ...GONE,
          403,
        ]);
        const open = topic !== null && isPublicArchetype(topic.data.archetype);
        publicTopics.set(topicId, open);
        return open;
      };
      for (const event of events) {
        // A like's `post_id` is the post that was liked — somebody else's
        // words, which are not the liker's tone.
        if (event.externalId.startsWith('like:')) continue;
        let postId = event.payload.post_id;
        if (typeof postId !== 'number' && /^post:\d+$/.test(event.externalId))
          postId = Number(event.externalId.slice(5));
        if (typeof postId === 'number' && Number.isSafeInteger(postId) && postId > 0) {
          const response = await client.getAllowing<{
            raw?: string;
            post_type?: number;
            deleted_at?: string | null;
            topic_id?: unknown;
            topic_archetype?: unknown;
          }>(`/posts/${postId}.json`, {}, GONE);
          if (response === null) continue;
          const post = response.data;
          if (post.post_type !== REGULAR_POST_TYPE || post.deleted_at != null) continue;
          if (post.topic_archetype !== undefined) {
            if (!isPublicArchetype(post.topic_archetype)) continue;
          } else if (!(await topicIsPublic(post.topic_id))) continue;
          const body = transientBody(post.raw).body;
          if (body) bodies.set(event.externalId, body);
        } else if (/^topic:\d+$/.test(event.externalId)) {
          const response = await client.getAllowing<{
            archetype?: unknown;
            post_stream?: { posts?: DiscoursePost[] };
          }>(`/t/${event.externalId.slice(6)}.json`, { include_raw: true }, GONE);
          if (response === null || !isPublicArchetype(response.data.archetype)) continue;
          const first = response.data.post_stream?.posts?.find((p) => p.post_number === 1);
          if (first?.post_type !== REGULAR_POST_TYPE || first.deleted_at != null) continue;
          const body = transientBody(first.raw).body;
          if (body) bodies.set(event.externalId, body);
        }
      }
      return bodies;
    },
    async logo(ctx) {
      const client = clientFor(ctx);
      const { data } = await client.get<Record<string, unknown>>('/site/basic-info.json', {});
      // The square ones only: `logo_url` is the wide header wordmark. Discourse
      // serves its own sketch for a forum that never uploaded one, under its name
      // or, resized, under the `_` digest it gives the pictures it ships with.
      const urls = [data.logo_small_url, data.apple_touch_icon_url].flatMap((value) => {
        const url =
          typeof value === 'string' && value !== '' ? URL.parse(value, client.baseUrl) : null;
        return !url || url.pathname === '/' || /logo-sketch|\/_[0-9a-f]{39}/.test(url.pathname)
          ? []
          : [url.href];
      });
      const [url, fallbackUrl] = urls;
      return url === undefined ? null : { url, ...(fallbackUrl ? { fallbackUrl } : {}) };
    },
    async verify(ctx): Promise<VerifyResult> {
      try {
        const client = clientFor(ctx);
        const session = await client.get<{
          current_user?: { id?: number; username?: string; admin?: boolean; moderator?: boolean };
        }>('/session/current.json');
        const me = session.data.current_user ?? {};
        // The probe does two jobs: it proves the key can list members at all,
        // and its rows say whether the key may read their addresses.
        const probe = await client.getAllowing<DiscourseAdminUser[]>(
          '/admin/users/list/active.json',
          { show_emails: true, order: 'created', asc: true, page: 1 },
        );
        const adminApi = probe !== null;
        const rows = probe === null ? [] : adminUserPage(probe.data);
        // Two exclusions, and both matter. The key's *own* account is
        // excluded because `AdminUserListSerializer#include_email?` hands a
        // staff member their own address whether or not `show_emails` was
        // honoured, so probing on it always says yes. A **staged** row is
        // excluded for the same reason: Discourse gives staff a staged user's
        // address unconditionally, because there is no account whose privacy it
        // could be — so a mail-enabled forum would report full email access
        // from a key that has none.
        const others = rows.filter((u) => isPerson(u) && u.staged !== true && u.id !== me.id);
        const emailAccess = others.some((u) => 'email' in u);
        const emailSeen = others.some((u) => typeof u.email === 'string' && u.email.length > 0);
        const notes: string[] = [];
        if (!adminApi) {
          notes.push(
            `WARNING: this key cannot read /admin/users — it is not an "All users" key, or ${me.username ?? 'its Api-Username'} is not staff. Datum will still read topics and posts, but members will have no email addresses and no linked login accounts, so nothing can link to your other sources automatically. Create an admin key at ${client.baseUrl}/admin/api/keys.`,
          );
        } else if (others.length > 0 && !emailAccess) {
          notes.push(
            'WARNING: the member list came back without email addresses. The key can list users but not read their emails; check that it is an "All users" key with Global or Read-only scope.',
          );
        }
        return {
          ok: true,
          message:
            `key acts as ${me.username ?? 'an unknown user'} on ${client.baseUrl}` +
            (adminApi ? ' (admin API available)' : '') +
            (notes.length > 0 ? `; ${notes.join('; ')}` : ''),
          details: {
            baseUrl: client.baseUrl,
            username: me.username ?? null,
            userId: me.id ?? null,
            staff: me.admin === true || me.moderator === true,
            admin: me.admin === true,
            adminApi,
            emailAccess: others.length === 0 ? null : emailAccess,
            // `null`, not `false`, when the probe found nobody to ask: the flag
            // is evidence about addresses, and an empty page is no evidence.
            emailSeenOnProbe: others.length === 0 ? null : emailSeen,
            probedUsers: rows.length,
            humansProbed: others.length,
          },
        };
      } catch (err) {
        const discourse = verificationGuidance.discourse;
        let message = verificationFailure('discourse', err);
        if (err instanceof DiscourseApiError) {
          if (err.code === 'invalid_json') message = discourse.invalid;
          else if (err.code === 'http_denied') message = discourse.https;
          else if (err.code === 'too_many_requests') message = discourse.limit;
          else if (err.status === 403) message = discourse.denied;
          else if (err.code === 'network')
            message = verificationFailure('discourse', err, 'network');
        } else {
          let cause: unknown = err;
          for (let depth = 0; depth < 8 && cause instanceof Error; depth++, cause = cause.cause) {
            if ('code' in cause && cause.code === 'ENOTFOUND') {
              message = discourse.dns;
              break;
            }
            if (cause.name === 'TimeoutError' || cause.name === 'AbortError') {
              message = verificationFailure('discourse', cause);
              break;
            }
          }
        }
        return { ok: false, message, details: {} };
      }
    },

    discover,

    async backfill(ctx, cursor): Promise<BackfillPage<DiscourseCursor>> {
      const client = clientFor(ctx);
      ctx.signal?.throwIfAborted();
      let categories: DiscourseCategoryRef[];
      let cur: DiscourseCursor;
      if (cursor === null) {
        categories = ctx.config.topics ? selectedCategories(await listCategories(client), ctx) : [];
        cur = initialCursor(categories);
      } else {
        categories =
          cursor.categories ??
          (ctx.config.topics ? selectedCategories(await listCategories(client), ctx) : []);
        cur = { ...cursor, categories };
      }
      const streams = {
        topics: ctx.config.topics,
        posts: ctx.config.posts,
        badges: ctx.config.badges,
      };
      const categoryNames = categoriesById(categories);
      const activityOptions: ActivityOptions = { baseUrl: client.baseUrl, categoryNames };

      const clientStats = (extra: Record<string, number> = {}): Record<string, number> => ({
        requests: client.stats.requests,
        sleeps: client.stats.sleeps,
        retries: client.stats.retries,
        rateLimited: client.stats.rateLimited,
        categories: categories.length,
        ...extra,
      });
      const warn = (): { warnings?: string[] } => {
        const list = warnings.list(ctx.ingestRunId);
        return list.length > 0 ? { warnings: list } : {};
      };
      const step = (): DiscourseCursor | null => advance(cur, categories, streams);
      const done = (
        fragments: IdentityFragment[] = [],
        activities: ActivityEvent[] = [],
        stats: Record<string, number> = {},
        next: DiscourseCursor | null = null,
      ): BackfillPage<DiscourseCursor> => ({
        fragments,
        activities,
        nextCursor: next,
        stats: clientStats(stats),
        // Completion metadata only. It is deliberately not a lower date bound:
        // a complete reconciliation must revisit quiet profiles and old posts.
        ...(next === null
          ? { pieceStore: { ...ctx.pieceStore, 'discourse:lastCompletedAt': ctx.now() } }
          : {}),
        ...warn(),
      });

      // A cursor minted before the category list shrank, or a topic stream on a
      // forum whose categories are all excluded.
      if (cur.stream === 'badges' && !streams.badges) return done();
      if (cur.stream === 'posts' && !streams.posts) return done([], [], {}, step());
      if (cur.stream === 'topics' && (!streams.topics || cur.categoryIndex >= categories.length)) {
        return done([], [], {}, step());
      }

      if (cur.stream === 'users') {
        const page = await usersPage(client, ctx, cur.page);
        if (page.unavailable) {
          warnings.add(ctx.ingestRunId, NOT_ADMIN_WARNING);
          return done([], [], { skippedStreams: 1 }, step());
        }
        const next =
          page.rows >= ADMIN_PAGE_SIZE
            ? { ...cur, page: cur.page + 1, categories: [...categories] }
            : step();
        return {
          ...done(page.fragments, page.activities, page.stats, next),
          ...(ctx.config.presenceEnabled ? { presence: page.presence } : {}),
        };
      }

      if (cur.stream === 'topics') {
        // The checkpoint fixes traversal order. Discourse owns the current slug
        // and category membership, including after a rename or reselection.
        const saved = categories[cur.categoryIndex] as DiscourseCategoryRef;
        const selected = selectedCategories(await listCategories(client), ctx);
        const category = selected.find((row) => row.id === saved.id);
        if (!category) return done([], [], { skippedCategories: 1 }, step());
        activityOptions.categoryNames = categoriesById(selected);
        const page = await topicsPage(client, ctx, category, cur.page, activityOptions);
        if (page.unavailable) {
          warnings.add(
            ctx.ingestRunId,
            `Discourse: could not read the topic list of #${category.slug}; its topics are missing from this run (the category is restricted to a group this key is not in).`,
          );
          return done([], [], { skippedCategories: 1 }, advance(cur, categories, streams));
        }
        const next = page.more
          ? { ...cur, page: cur.page + 1, categories: [...categories] }
          : step();
        return done([], page.activities, page.stats, next);
      }

      if (cur.stream === 'badges') {
        const page = await badgesPage(client, ctx, cur);
        if (page.unavailable) {
          warnings.add(ctx.ingestRunId, BADGES_UNAVAILABLE_WARNING);
          return done([], [], { skippedStreams: 1 }, step());
        }
        const next =
          page.next !== null ? { ...cur, ...page.next, categories: [...categories] } : step();
        return done(page.fragments, page.activities, page.stats, next);
      }

      const page = await postsPage(client, ctx, cur.before, activityOptions);
      if (page.unavailable) {
        // The other streams say so when the key cannot read them, and so
        // does this one: an empty page that ended the walk would be
        // indistinguishable from a forum with no posts. `/posts.json` is
        // refused on a forum with `login_required` and by a key whose granular
        // scope covers users but not posts, and a run that quietly reported
        // zero activity is the worst way to learn either.
        warnings.add(ctx.ingestRunId, POSTS_UNAVAILABLE_WARNING);
        return done([], [], { skippedStreams: 1 }, step());
      }
      const next =
        page.next !== null ? { ...cur, before: page.next, categories: [...categories] } : step();
      const result = done(page.fragments, page.activities, page.stats, next);
      if (page.next !== null && page.next === cur.before)
        throw new StalledPageError('Discourse post cursor did not advance', result);
      return result;
    },

    verifyWebhook(ctx, req): void {
      verifyReceiver(req, ctx.connectionId, ctx.credentials.webhookUrlSecret ?? '');
      verifySignature(req, ctx.credentials.webhookSecret ?? '');
      verifyInstance(req, normaliseBaseUrl(ctx.config.baseUrl));
    },

    async handleWebhook(ctx, req: WebhookRequest): Promise<WebhookResult> {
      if (!ctx.webhookVerified) {
        verifyReceiver(req, ctx.connectionId, ctx.credentials.webhookUrlSecret ?? '');
        verifySignature(req, ctx.credentials.webhookSecret ?? '');
      }
      const baseUrl = normaliseBaseUrl(ctx.config.baseUrl);
      // Receiver binding and body signature first, then provenance. The URL
      // binds the delivery to this connection; the optional instance header
      // remains a second check because a forum's user ids are only local to it.
      verifyInstance(req, baseUrl);
      // A webhook gets a fresh `ingestRunId` per delivery, so the per-run cache
      // `discover` fills is always empty here. `userFieldLabels` is looked up
      // anyway rather than dropped: a caller that runs a delivery inside a run
      // that has already discovered gets the labels, and the connector does not
      // grow a second code path for the case that it has not.
      const labels = fieldLabels.get(ctx.ingestRunId);
      const badgeNames = await webhookBadgeNames(ctx, req);
      const result = parseEvent(req, ctx, {
        baseUrl,
        storeText: ctx.config.storeText,
        includeStaged: ctx.config.includeStaged,
        includeSuspended: ctx.config.includeSuspended,
        badges: ctx.config.badges,
        ...(badgeNames !== undefined ? { badgeNames } : {}),
        ...(ctx.config.idp !== undefined ? { idp: ctx.config.idp } : {}),
        ...(labels !== undefined ? { userFieldLabels: labels } : {}),
      });
      // Only accepted activities need a listing. Preserve an explicit webhook
      // slug or name when the cached listing is older than the delivery.
      for (const { payload } of result.activities) {
        const id = payload.category_id;
        if (typeof id !== 'number') continue;
        const needsSlug = payload.category === String(id);
        if (!needsSlug && payload.category_name) continue;
        const listing = await webhookCategories.get(ctx, { category: id }, async () =>
          categoriesById(await listCategories(clientFor(ctx))),
        );
        const category = listing?.get(id);
        if (!category) continue;
        if (needsSlug && category.slug) payload.category = category.slug;
        if (category.name) payload.category_name ??= category.name;
      }
      return result;
    },
  };
}

/** The default instance: real fetch, real sleeper. */
export const discourseConnector = createDiscourseConnector();
