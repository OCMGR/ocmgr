import { z } from 'zod';

const endpoint = z
  .string()
  .min(1)
  .refine((value) => {
    if (!value.startsWith('/api/') || /[?#\\]/.test(value)) return false;
    return !value.split('/').includes('..');
  }, 'Use an /api/ path from your tenant reference, without a query or hostname.');

/** Paths are explicit because Bevy's public reference does not publish its OAS. */
export const BevyConfig = z
  .object({
    connector: z.literal('bevy').optional(),
    enabled: z.boolean().default(false),
    baseUrl: z
      .string()
      .url()
      .refine((raw) => {
        const url = new URL(raw);
        return (
          url.protocol === 'https:' &&
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash &&
          url.pathname === '/'
        );
      }, 'Use the HTTPS community origin without a path or credentials.')
      .transform((raw) => new URL(raw).origin),
    apiVersion: z
      .string()
      .regex(/^[A-Za-z0-9.]+$/)
      .default('1.0'),
    pageSize: z.number().int().min(1).max(100).default(100),
    /**
     * The ordering Bevy is asked to page by, sent as `?ordering=<value>`.
     *
     * Offset pagination over an *unordered* list is a walk that depends on the
     * vendor's default ordering holding still between requests, and Bevy's
     * default is newest-first. One signup mid-walk then shifts
     * every row by one, page 2 returns rows page 1 already had, and the overlap
     * guard parks the cursor for good — on a live community at 15-minute
     * polling, permanently.
     *
     * Ascending immutable ID is the stable key: a new record sorts to the *end*
     * of the walk, where it cannot shift anything already read. Bevy's envelope
     * is Django REST Framework's, whose `OrderingFilter` reads this parameter
     * and ignores it silently when a view does not enable it — which is why the
     * walk also checks that the IDs it got back really are ascending and warns
     * when they are not, rather than trusting that asking was enough. The
     * tenant reference the operator supplies `resourcePaths` from is the place
     * to confirm the field; set this to `''` to send nothing.
     *
     * A *deletion* mid-walk still shifts rows backwards across a page boundary
     * however the list is ordered. That is handled at the cursor instead, by
     * `count` below.
     */
    ordering: z
      .string()
      .regex(
        /^(-?[A-Za-z0-9_]+(,-?[A-Za-z0-9_]+)*)?$/,
        'Use comma-separated field names, optionally prefixed with "-", or "" to send none.',
      )
      .default('id'),
    resourcePaths: z
      .object({
        users: endpoint.default('/api/user/'),
        chapters: endpoint,
        chapterMembers: endpoint.refine(
          (s) => s.includes('{chapterId}'),
          'Must contain {chapterId}.',
        ),
        chapterTeam: endpoint
          .refine((s) => s.includes('{chapterId}'), 'Must contain {chapterId}.')
          .default('/api/chapter/{chapterId}/team'),
        events: endpoint,
        attendees: endpoint.refine((s) => s.includes('{eventId}'), 'Must contain {eventId}.'),
      })
      .strict(),
    webhookHeader: z
      .string()
      .regex(/^[A-Za-z0-9-]+$/)
      .refine((s) => !['host', 'content-length', 'content-type'].includes(s.toLowerCase()))
      .default('x-bevy-secret'),
    /** Shared provider scope only when the operator proves the same IdP. */
    idp: z.string().trim().min(1).optional(),
  })
  .strict();
export type BevyConfig = z.infer<typeof BevyConfig>;

export const BevyCursor = z
  .object({
    version: z.literal(1),
    scope: z.string().optional(),
    previousIds: z.array(z.string().min(1)).max(100).default([]),
    stream: z.enum(['users', 'chapters', 'chapterMembers', 'chapterTeam', 'events', 'attendees']),
    page: z.number().int().min(1).max(10_000_000),
    parentPage: z.number().int().min(1).default(1),
    /** Only IDs, never raw profiles, are held while walking child resources. */
    parents: z.array(z.string().min(1)).max(100).default([]),
    parentIndex: z.number().int().min(0).default(0),
    nextParentPage: z.number().int().min(1).nullable().default(null),
    /**
     * The total this stream reported on the previous page, so the next one can
     * tell whether records were deleted underneath the walk.
     *
     * Under offset pagination a deletion shifts every later row backwards, onto
     * a page already read; the row displaced across the boundary is then never
     * returned without recovery — `previousIds` detects overlap, never a gap.
     * A count that shrank says how far to walk back, and `rereading` covers it.
     */
    count: z.number().int().nonnegative().nullable().default(null),
    /** The same, for the chapter or event list, held across the child walk that
     * separates two of its pages. */
    parentCount: z.number().int().nonnegative().nullable().default(null),
    /** Set while re-reading a page the shift moved records onto, so the overlap
     * guard does not refuse the duplicates that recovery is made of. Activities
     * dedupe on `externalId` and fragments are append-only, so re-reading costs
     * requests and nothing else. */
    rereading: z.boolean().default(false),
  })
  .strict();
export type BevyCursor = z.infer<typeof BevyCursor>;
