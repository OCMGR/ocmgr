import type { ActivityEvent, BackfillPage, ConnectorContext, IdentityFragment } from '@ocmgr/core';
import { compareInstants } from '@ocmgr/core';
import { z } from 'zod';
import { GradualApiError, type GradualClient } from './client.js';
import type { ForumCursor, GradualConfig, GradualCursor } from './config.js';
import { activity, profile, type Row, string, time } from './parse.js';

const Envelope = z.object({
  results: z.array(z.record(z.string(), z.unknown())).max(100),
  pageNumber: z.number().int().positive(),
  size: z.number().int().nonnegative(),
});
const Id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const Actor = z.object({ userId: Id, userEmail: z.email() }).passthrough();
const object = (v: unknown): Row =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Row) : {};

/** Email is used only to ask the source; the returned tenant user ID is the identity. */
export async function forumActor(api: GradualClient, email: unknown): Promise<Row | null> {
  const parsed = z.email().safeParse(email);
  if (!parsed.success) return null;
  try {
    const actor = Actor.parse(await api.get('users', { email: parsed.data }));
    if (actor.userEmail.toLowerCase() !== parsed.data.toLowerCase())
      throw new Error('Gradual author lookup returned a different account');
    return actor;
  } catch (error) {
    if (error instanceof GradualApiError && error.status === 404) return null;
    throw error;
  }
}

export async function forumPage(
  ctx: ConnectorContext<GradualConfig>,
  api: GradualClient,
  cursor: z.infer<typeof ForumCursor>,
): Promise<BackfillPage<GradualCursor>> {
  const page = Envelope.parse(
    await api.get(`forum/${cursor.forum}`, {
      pageNum: String(cursor.pageNum),
      pageSize: String(ctx.config.pageSize),
      sortBy: 'createdAt',
      sortOrder: 'asc',
      status: 'published',
    }),
  );
  if (page.pageNumber !== cursor.pageNum) throw new Error('Gradual forum page did not advance');
  const fragments: IdentityFragment[] = [];
  const activities: ActivityEvent[] = [];
  let unavailableAuthors = 0;
  let skipped = 0;
  const actors = new Map<string, Row | null>();
  for (const row of page.results) {
    // Never import moderation queues/deleted bodies even if the vendor ignores the filter.
    const id = Id.safeParse(row.id);
    const at = time(row, 'createdAt');
    if (
      !id.success ||
      !at ||
      row.status !== 'published' ||
      (ctx.config.startTime && compareInstants(at.occurredAt, ctx.config.startTime) < 0)
    ) {
      skipped++;
      continue;
    }
    const parent = cursor.forum === 'comments' ? Id.safeParse(row.postId) : null;
    if (parent && !parent.success) {
      skipped++;
      continue;
    }
    const email = string(object(row[cursor.forum === 'posts' ? 'poster' : 'commenter']), 'email');
    if (!email) {
      unavailableAuthors++;
      continue;
    }
    const key = email.toLowerCase();
    if (!actors.has(key)) actors.set(key, await forumActor(api, email));
    const actor = actors.get(key);
    if (!actor) {
      unavailableAuthors++;
      continue;
    }
    const userId = String(actor.userId);
    fragments.push(...profile(ctx, actor));
    const postId = cursor.forum === 'posts' ? id.data : parent?.data;
    const event = activity(
      ctx,
      cursor.forum === 'posts' ? 'forum_post_created' : 'forum_comment_created',
      userId,
      at,
      id.data,
      {
        forumPostId: postId,
        ...(cursor.forum === 'comments' ? { forumCommentId: id.data } : {}),
        content: row.content,
      },
    );
    event.context = {
      version: 1,
      contentKey: `${cursor.forum === 'posts' ? 'post' : 'comment'}:${id.data}`,
      ...(cursor.forum === 'comments'
        ? { response: { kind: 'root_response', targetContentKey: `post:${postId}` } }
        : {}),
    };
    activities.push(event);
  }
  const more = page.results.length === ctx.config.pageSize;
  return {
    fragments,
    activities,
    nextCursor: more
      ? { ...cursor, pageNum: cursor.pageNum + 1 }
      : cursor.forum === 'posts'
        ? { forum: 'comments', pageNum: 1 }
        : null,
    stats: { rows: page.results.length, unavailableAuthors, skipped },
    warnings: [
      'Gradual forum collection scans published posts and comments each cycle; responses identify the opening post only.',
      ...(unavailableAuthors
        ? [`${unavailableAuthors} forum author(s) could not be resolved to a source user ID.`]
        : []),
    ],
  };
}
