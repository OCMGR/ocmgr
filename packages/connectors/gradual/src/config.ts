import { z } from 'zod';

export const GRADUAL_API_URL = 'https://api.gradual-api.com/public-api/v1/';
export const GradualConfig = z
  .object({
    connector: z.literal('gradual').optional(),
    enabled: z.boolean().default(true),
    baseUrl: z
      .url()
      .refine((v) => {
        const u = new URL(v);
        return (
          u.protocol === 'https:' &&
          !u.username &&
          !u.password &&
          u.pathname === '/' &&
          !u.search &&
          !u.hash
        );
      }, 'Use the HTTPS community root URL')
      .transform((v) => new URL(v).origin),
    forum: z.boolean().default(true),
    pageSize: z.number().int().min(1).max(100).default(50),
    startTime: z.iso.datetime({ offset: true }).optional(),
    webhookEventMappings: z
      .array(
        z
          .object({
            vendorType: z.string().min(1).max(100),
            activity: z.enum([
              'user_activated',
              'forum_post_created',
              'forum_comment_created',
              'forum_post_upvoted',
              'forum_post_downvoted',
              'forum_comment_upvoted',
            ]),
            timestampField: z.string().regex(/^[A-Za-z][A-Za-z0-9]*$/),
            resourceField: z
              .string()
              .regex(/^[A-Za-z][A-Za-z0-9]*$/)
              .optional(),
          })
          .strict()
          .refine(
            (entry) => entry.activity === 'user_activated' || Boolean(entry.resourceField),
            'Forum events require the documented resource ID field',
          ),
      )
      .max(6)
      .default([]),
  })
  .strict();
export type GradualConfig = z.infer<typeof GradualConfig>;
export const FEEDS = [
  'users',
  'event-attendees',
  'course-enrollments',
  'course-certificates',
] as const;
export const Feed = z.enum(FEEDS);
export type Feed = z.infer<typeof Feed>;
export const Checkpoint = z
  .object({
    cursor: z.string().min(1).optional(),
    serverTimestamp: z.iso.datetime({ offset: true }).optional(),
    /** Safe cycle lower bound. Advance only after hasMore=false; omission means full history. */
    recoveryStartTime: z.iso.datetime({ offset: true }).optional(),
  })
  .strict();
export const GradualState = z
  .object({ community: z.string(), feeds: z.partialRecord(Feed, Checkpoint) })
  .strict();
export type GradualState = z.infer<typeof GradualState>;
export const ForumCursor = z.strictObject({
  forum: z.enum(['posts', 'comments']),
  pageNum: z.number().int().min(1).max(1000000),
});
const FeedCursor = z.object({ feed: Feed, cursor: z.string().min(1).optional() }).strict();
export const GradualCursor = z.union([FeedCursor, ForumCursor]);
export type GradualCursor = z.infer<typeof GradualCursor>;
export const STATE_KEY = 'gradual:feeds';
