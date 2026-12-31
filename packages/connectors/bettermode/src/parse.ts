import { createHash } from 'node:crypto';
import { transientHtmlBody } from '@ocmgr/connector-http';
import type {
  ActivityEvent,
  ConnectorContext,
  IdentityFragment,
  ObservationField,
} from '@ocmgr/core';
import { preciseIsoTimestamp } from '@ocmgr/core';
import { z } from 'zod';
import type { BettermodeConfig } from './config.js';
export type Ctx = ConnectorContext<BettermodeConfig>;
const id = z.string().min(1);
const date = z.iso.datetime({ offset: true }).transform((value) => preciseIsoTimestamp(value));
const optional = z.string().nullish();
export const Member = z.object({
  id,
  networkId: id,
  name: optional,
  username: optional,
  email: optional,
  url: optional,
  createdAt: date,
  updatedAt: date,
});
export const Post = z.object({
  mappingFields: z.array(z.object({ key: z.string(), value: z.string().nullish() })).optional(),
  id,
  networkId: id,
  spaceId: id,
  // Bettermode redacts the author ID on anonymous posts. Accept its absence
  // so `post()` can process the row without attributing activity to an author.
  createdById: id.nullish(),
  isAnonymous: z.boolean(),
  status: id,
  createdAt: date,
  publishedAt: date.nullish(),
  repliedToId: optional,
  url: optional,
  repliesCount: z.number().int().nonnegative().default(0),
  reactions: z.array(z.object({ reaction: id, count: z.number().int().nonnegative() })).nullish(),
  // The snapshot is optional evidence. Validate it separately in profile().
  createdBy: z.object({ member: z.unknown().optional() }).nullish(),
  repliedTo: z
    .object({ id, spaceId: id.nullish(), createdById: id.nullish(), isAnonymous: z.boolean() })
    .nullish(),
});
export const MEMBER_FIELDS = 'id networkId name username email url createdAt updatedAt';
export const POST_FIELDS = `mappingFields { key value } id networkId spaceId createdById isAnonymous status createdAt publishedAt repliedToId url repliesCount reactions { reaction count } createdBy { member { ${MEMBER_FIELDS} } } repliedTo { id spaceId createdById isAnonymous }`;
export const PAGE_INFO = 'pageInfo { hasNextPage endCursor }';
export function account(ctx: Ctx, id: string) {
  return `${ctx.config.region}:${ctx.config.networkId}:${id}`;
}
export function assertNetwork(ctx: Ctx, network: string) {
  if (network !== ctx.config.networkId)
    throw new Error('Bettermode network does not match connection.');
}
/**
 * One member row, or `null` for one this connector cannot use.
 *
 * `assertNetwork` deliberately throws: a row from another network is a
 * misconfigured connection, not a stranded record, and must stop the run.
 */
export function profile(ctx: Ctx, input: unknown): IdentityFragment[] | null {
  const parsed = Member.safeParse(input);
  if (!parsed.success) return null;
  const member = parsed.data;
  assertNetwork(ctx, member.networkId);
  const values: Partial<Record<ObservationField, string | null | undefined>> = {
    name: member.name,
    handle: member.username,
    email: member.email,
    profile_url: member.url,
    joined_at: member.createdAt,
  };
  return Object.entries(values).flatMap(([field, value]) =>
    value?.trim()
      ? [
          {
            source: 'bettermode' as const,
            connectionId: ctx.connectionId,
            externalId: account(ctx, member.id),
            field: field as ObservationField,
            value,
            verified: false,
            observedAt: member.updatedAt,
            ingestRunId: ctx.ingestRunId,
          },
        ]
      : [],
  );
}
function eventId(ctx: Ctx, type: string, key: string) {
  return createHash('sha256')
    .update(JSON.stringify([ctx.config.region, ctx.config.networkId, type, key]))
    .digest('hex');
}
export function event(
  ctx: Ctx,
  type: string,
  actor: string,
  occurredAt: string,
  key: string,
  payload: Record<string, unknown>,
  ref?: string,
  body?: string | null,
): ActivityEvent {
  return {
    ...transientHtmlBody(body),
    source: 'bettermode',
    connectionId: ctx.connectionId,
    externalId: eventId(ctx, type, key),
    identityExternalId: account(ctx, actor),
    type: `bettermode.${type}`,
    occurredAt: date.parse(occurredAt),
    payload,
    ...(ref ? { ref } : {}),
    ingestRunId: ctx.ingestRunId,
  };
}
/** One post row, or `null` for one this connector cannot use. */
export function post(ctx: Ctx, input: unknown, replyPageParent?: string) {
  const parsed = Post.safeParse(input);
  if (!parsed.success) return null;
  const row = parsed.data;
  assertNetwork(ctx, row.networkId);
  if (ctx.config.spaceIds.length && !ctx.config.spaceIds.includes(row.spaceId)) return null;
  // A replies page can omit the scalar parent ID. The nested post and
  // the page itself still identify the parent.
  row.repliedToId = row.repliedToId || row.repliedTo?.id || replyPageParent;
  const published = row.status === 'PUBLISHED' && !!row.publishedAt;
  // An unpublished reply is not imported, so it must not stop the walk.
  if (published && replyPageParent && row.repliedToId !== replyPageParent)
    throw new Error('Bettermode returned a reply for a different post.');
  const author =
    !published || row.isAnonymous || !row.createdBy?.member
      ? []
      : profile(ctx, row.createdBy.member);
  // A member row the post carries that cannot be read costs the member, not the
  // post: the activity below is keyed by `createdById`, not by that snapshot.
  const fragments = author ?? [];
  const activities: ActivityEvent[] = [];
  if (!row.isAnonymous && row.status === 'PUBLISHED' && row.publishedAt && row.createdById) {
    // Keep the original millisecond key across upgrades. The activity itself
    // carries the full publication time.
    const key = `${row.id}:${new Date(row.publishedAt).toISOString()}`;
    const activity = event(
      ctx,
      row.repliedToId ? 'reply.published' : 'post.published',
      row.createdById,
      row.publishedAt,
      key,
      {
        postId: row.id,
        spaceId: row.spaceId,
        ...(row.repliedToId ? { parentPostId: row.repliedToId } : {}),
        ...(row.repliedTo &&
        row.repliedTo.id === row.repliedToId &&
        !row.repliedTo.isAnonymous &&
        row.repliedTo.createdById &&
        (!ctx.config.spaceIds.length ||
          (row.repliedTo.spaceId && ctx.config.spaceIds.includes(row.repliedTo.spaceId)))
          ? { parentIdentityExternalId: account(ctx, row.repliedTo.createdById) }
          : {}),
      },
      row.url ?? undefined,
      row.mappingFields?.find((f) => f.key === 'content')?.value,
    );
    // An older import may have labelled this reply as a top-level post.
    if (row.repliedToId) activity.previousExternalIds = [eventId(ctx, 'post.published', key)];
    activities.push(activity);
  }
  return { row, fragments, activities, skippedAuthor: author === null };
}
