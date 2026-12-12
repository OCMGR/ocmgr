/** Connection config and the backfill cursor, both Zod so a run can resume from JSON. */
import { z } from 'zod';

export const GitHubConfig = z.object({
  /** Organisation login. */
  org: z.string().min(1),
  /** Daily full reconciliation, including the members endpoint. */
  enabled: z.boolean().default(true),
  slug: z.string().min(1).optional(),
  /**
   * Whose GitHub App this connection uses (ADR 0026's amendment):
   * the instance's own, installed from Connect, or one the customer created
   * through the manifest flow. Unset means the instance's when one is
   * configured and the connection has no app of its own.
   */
  app: z.enum(['instance', 'customer']).optional(),
  installation_id: z.number().int().positive().optional(),
  /** Restrict the backfill to these repos (`name` or `owner/name`); default: every org repo. */
  repos: z.array(z.string().min(1)).optional(),
  includeForks: z.boolean().default(false),
  includeArchived: z.boolean().default(true),
  /** REST page size, 1–100. */
  perPage: z.number().int().min(1).max(100).default(100),
});
export type GitHubConfig = z.infer<typeof GitHubConfig>;

/**
 * Streams in walk order. `members` is org-level and runs once, before the first
 * repo's streams; the rest run per repo. Cursor `page` is a REST page number
 * or, for `stars` and `discussions`, a GraphQL `after` cursor (the number 1
 * means "from the start" for those too).
 */
export const STREAMS = [
  'members',
  'stars',
  'forks',
  'issues',
  'comments',
  'review_comments',
  'discussions',
  'commits',
] as const;
export type Stream = (typeof STREAMS)[number];

export const DiscussionWalk = z.object({
  number: z.number().int().positive(),
  nextDiscussion: z.string().min(1).max(4096).nullable(),
  commentsAfter: z.string().min(1).max(4096).nullable(),
  replyParents: z.array(z.string().min(1).max(512)).max(100),
  replyAfter: z.string().min(1).max(4096).optional(),
});
export type DiscussionWalk = z.infer<typeof DiscussionWalk>;

export const GitHubCursor = z.object({
  /** Drain this discussion's comments/replies before advancing the outer page. */
  discussion: DiscussionWalk.optional(),
  /** REST page numbers are meaningful only with the page size that produced them. */
  perPage: z.number().int().min(1).max(100).optional(),
  repoIndex: z.number().int().nonnegative(),
  stream: z.enum(STREAMS),
  page: z.union([z.number().int().positive(), z.string().min(1)]),
  /**
   * The repo list (`owner/name`) as discovered when the run started, so a
   * resumed run walks the same list even if the org changed meanwhile.
   */
  repos: z.array(z.string()).optional(),
  /** The members walk started at page one with membership evidence enabled. */
  membershipEvidenceOrg: z.string().optional(),
});
export type GitHubCursor = z.infer<typeof GitHubCursor>;

export function initialCursor(repos: string[]): GitHubCursor {
  return { repoIndex: 0, stream: 'members', page: 1, repos };
}

/** The cursor for the next stream (or repo) after `cursor`'s stream is exhausted. */
export function advance(cursor: GitHubCursor, repos: readonly string[]): GitHubCursor | null {
  const idx = STREAMS.indexOf(cursor.stream);
  const next = STREAMS[idx + 1];
  if (next === undefined) return nextRepository(cursor, repos);
  if (cursor.repoIndex >= repos.length) return null;
  return { ...cursor, discussion: undefined, stream: next, page: 1 };
}

/** Skip the rest of a completed or no-longer-selected repository. */
export function nextRepository(
  cursor: GitHubCursor,
  repos: readonly string[],
): GitHubCursor | null {
  const repoIndex = cursor.repoIndex + 1;
  if (repoIndex >= repos.length) return null;
  return { ...cursor, discussion: undefined, repoIndex, stream: 'stars', page: 1 };
}
