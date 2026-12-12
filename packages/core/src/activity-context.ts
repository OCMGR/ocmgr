import { z } from 'zod';

/** Provider identifiers, never message text or an identity-matching signal. */
const SourceContentKey = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => value.trim() === value && !/\p{Cc}/u.test(value), {
    message: 'Source identifiers must be nonempty, trimmed and free of control characters',
  });

export const ReplyKind = z.enum(['reply', 'root_response', 'answer']);
export type ReplyKind = z.infer<typeof ReplyKind>;

export const ActivityResponse = z
  .strictObject({
    kind: ReplyKind,
    /** A content key in the same source scope, not necessarily an activity ID. */
    targetContentKey: SourceContentKey.optional(),
    /** Only when the provider explicitly supplies the recipient's account ID. */
    targetIdentityExternalId: SourceContentKey.optional(),
  })
  .refine(
    (value) => value.targetContentKey !== undefined || value.targetIdentityExternalId !== undefined,
    {
      message: 'A response requires a source-reported content or account target',
    },
  );

/**
 * Attribution for newly ingested content, including roots with no response.
 * Account references are scoped by the activity's connection, never by email,
 * display name or member ID. Kept separately from profile observations/links.
 */
export const ActivityContext = z.strictObject({
  version: z.literal(1),
  contentKey: SourceContentKey,
  /** Public to the community, not merely accessible to the collecting credential. */
  visibility: z.enum(['public', 'private', 'restricted', 'direct', 'unknown']).optional(),
  response: ActivityResponse.optional(),
});
export type ActivityContext = z.infer<typeof ActivityContext>;
