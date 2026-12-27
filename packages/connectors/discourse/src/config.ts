/**
 * Connection config and the backfill cursor for the `discourse` connector.
 *
 * The streams run in one order — the whole member list, then topics per
 * category, then the site-wide post stream, then badges — so the cursor is
 * `{stream, page, before, categoryIndex, badge}` and a run resumes anywhere.
 */
import { ConnectorBaseUrl, stripTrailingCharacters } from '@ocmgr/core';
import { z } from 'zod';

export const DiscourseConfig = z.strictObject({
  /** Opt into daily full reconciliation. Manual ingest and webhooks remain available when unset. */
  enabled: z.boolean().optional(),
  /**
   * The forum root, e.g. `https://forum.example.com`. Required, and the only
   * config a minimal connection needs: the credential comes from the
   * environment (`DISCOURSE_API_KEY` / `DISCOURSE_API_USERNAME`).
   */
  baseUrl: ConnectorBaseUrl.transform((value) =>
    stripTrailingCharacters(new URL(value).toString(), '/'),
  ),
  presenceEnabled: z.boolean().default(false),
  /**
   * The identity provider behind this forum's login, named by the operator —
   * any string, as long as it is the **same string** on every connection whose
   * forums sign in against it.
   *
   * A `discourse_connect` or `oidc` uid is the customer's own account number,
   * unique inside their IdP and nowhere else, so the ref this connector emits
   * is scoped by this value; two forums bridge on it deterministically when
   * they declare the same one and never when they do not. Absent, the scope is
   * the forum's own host, which shares with nothing — the safe default, because
   * nothing in a Discourse payload says which IdP answered.
   */
  idp: z.string().trim().min(1).max(64).optional(),
  /**
   * Restrict the topic walk to these categories (id or slug). Absent means
   * every category `discover` found, including subcategories.
   */
  categories: z.array(z.string().min(1)).optional(),
  /** Walk `/c/{slug}/{id}.json` per category for `topic_created` activity. */
  topics: z.boolean().default(true),
  /** Walk `/posts.json` backwards through the whole forum for `post_created`. */
  posts: z.boolean().default(true),
  /**
   * Read who was granted each badge the forum lists, as `badge_granted`. One
   * request per 96 grants. Off also ignores the badge webhook.
   */
  badges: z.boolean().default(true),
  /**
   * Fetch `/u/{username}.json` per member for the bio, website, location and
   * custom user fields — the profile slots that carry the cross-references the
   * matcher links on. On by default because those references are most of the
   * value; off is the switch for a forum big enough that one request per member
   * against a 60-a-minute budget is the wrong trade.
   */
  profiles: z.boolean().default(true),
  /**
   * Fetch `/admin/users/{id}.json` per member for `external_ids` (the
   * provider → uid map of every login provider the account signed in with) and
   * the Discourse Connect record. This is the connector's strongest signal, so
   * it is on by default; it costs one request per member, like `profiles`.
   */
  linkedAccounts: z.boolean().default(true),
  /** Most `/u/{username}.json` calls one backfill page may spend. */
  maxProfileCalls: z.number().int().min(0).max(200).default(100),
  /** Most `/admin/users/{id}.json` calls one backfill page may spend. */
  maxAccountCalls: z.number().int().min(0).max(200).default(100),
  /**
   * Retired by ADR 0038 (see ADR 0007's 2026-09-25 amendment): post text is
   * never stored, whatever this says. A post contributes its activity and the
   * references its text carries (`xref_mention`); the prose travels only as a
   * transient body beside the event. Still accepted so a stored config parses.
   */
  storeText: z.boolean().default(false),
  /**
   * Keep **staged** users. A staged user is not a member: Discourse invents one
   * when mail arrives from an address nobody has an account for (email-in,
   * mailing-list mode), so the row is an address someone wrote to, with a
   * generated username and no sign-in. Off by default — they are the largest
   * source of junk identities on a mail-enabled forum — and never verified when
   * on (see `emailVerification`).
   */
  includeStaged: z.boolean().default(false),
  /** Suspended and silenced accounts are still people; keep them by default. */
  includeSuspended: z.boolean().default(true),
  /**
   * Multiplier on the built-in per-key pacing (`REQUEST_INTERVAL_MS`, one
   * request a second). `0` disables pacing and leaves only `Retry-After`
   * handling — useful when a caller knows it is the only client of a quiet
   * forum, or when the operator has raised `max_admin_api_reqs_per_minute`.
   */
  pacing: z.number().min(0).max(10).default(1),
});
export type DiscourseConfig = z.infer<typeof DiscourseConfig>;

export const DISCOURSE_STREAMS = ['users', 'topics', 'posts', 'badges'] as const;
export type DiscourseStream = (typeof DISCOURSE_STREAMS)[number];

/** The streams a run walks after the member list. */
export interface DiscourseStreams {
  topics: boolean;
  posts: boolean;
  badges: boolean;
}

/** A category as discovery found it. Subcategories are flattened into the list. */
export const DiscourseCategoryRef = z.strictObject({
  id: z.number().int(),
  slug: z.string(),
  name: z.string(),
  parentId: z.number().int().nullable().default(null),
});
export type DiscourseCategoryRef = z.infer<typeof DiscourseCategoryRef>;

export const DiscourseCursor = z.strictObject({
  stream: z.enum(DISCOURSE_STREAMS),
  /**
   * The `users` stream's admin page (1-based, as `AdminUserIndexQuery` reads
   * it), the `topics` stream's topic-list page (0-based, as `TopicQuery`
   * reads it) and the `badges` stream's page of one badge's grants (0-based).
   * Different conventions in one field because no stream reads another's page.
   */
  page: z.number().int().nonnegative().default(1),
  /** `/posts.json?before=<post id>`; `null` starts at the newest post. */
  before: z.number().int().positive().nullable().default(null),
  /** Index into `categories` for the `topics` stream; ignored by the others. */
  categoryIndex: z.number().int().nonnegative().default(0),
  /**
   * The badge the `badges` stream is reading, by id: badges are walked in id
   * order, so one created or hidden meanwhile does not move the others.
   */
  badge: z.number().int().positive().optional(),
  /**
   * The categories as discovered when the run started, so a resumed run walks
   * the same list even if one was created or deleted meanwhile. Without it a
   * resumed page would be reading a different category than the one the cursor
   * was minted against.
   */
  categories: z.array(DiscourseCategoryRef).optional(),
});
export type DiscourseCursor = z.infer<typeof DiscourseCursor>;

export function initialCursor(categories: readonly DiscourseCategoryRef[]): DiscourseCursor {
  return {
    stream: 'users',
    page: 1,
    before: null,
    categoryIndex: 0,
    categories: [...categories],
  };
}

/**
 * The cursor for the step after `cur`'s page is exhausted: the next category in
 * the topic walk, else the next enabled stream, else `null` (the backfill is
 * done).
 */
export function advance(
  cur: DiscourseCursor,
  categories: readonly DiscourseCategoryRef[],
  options: DiscourseStreams,
): DiscourseCursor | null {
  const rest = { categories: [...categories] };
  const badgesStream = (): DiscourseCursor | null =>
    options.badges ? { stream: 'badges', page: 0, before: null, categoryIndex: 0, ...rest } : null;
  const postsStream = (): DiscourseCursor | null =>
    options.posts
      ? { stream: 'posts', page: 1, before: null, categoryIndex: 0, ...rest }
      : badgesStream();
  const topicsAt = (index: number): DiscourseCursor | null =>
    options.topics && index < categories.length
      ? { stream: 'topics', page: 0, before: null, categoryIndex: index, ...rest }
      : null;

  if (cur.stream === 'users') return topicsAt(0) ?? postsStream();
  if (cur.stream === 'topics') return topicsAt(cur.categoryIndex + 1) ?? postsStream();
  if (cur.stream === 'posts') return badgesStream();
  return null;
}

/** Whether `--config categories` selects this category (by id or slug). */
export function categorySelected(
  category: DiscourseCategoryRef,
  wanted: readonly string[] | undefined,
): boolean {
  if (wanted === undefined) return true;
  const set = new Set(wanted.map((w) => w.trim().toLowerCase()));
  return set.has(String(category.id)) || set.has(category.slug.toLowerCase());
}
