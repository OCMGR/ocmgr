import { z } from 'zod';

/**
 * What an optional read was refused for, beyond one record in it:
 * `headless-access` when the Headless token or its fixed admin no longer works,
 * `chat-selection` when the selected chat space, room or check thread is gone or
 * does not prove its binding, `course-selection` when a selected course does not.
 */
export const CircleOptionalScope = z.enum([
  'headless-access',
  'chat-selection',
  'course-selection',
]);
export type CircleOptionalScope = z.infer<typeof CircleOptionalScope>;
const PositiveId = z
  .string()
  .regex(/^[1-9]\d{0,15}$/)
  .refine((id) => Number.isSafeInteger(Number(id)));
export const CircleConfig = z
  .object({
    connector: z.literal('circle').optional(),
    communityId: z.string().regex(/^[1-9]\d*$/),
    enabled: z.boolean().optional(),
    presenceEnabled: z.boolean().default(false),
    pageSize: z.number().int().min(1).max(100).default(100),
    monthlyRequestBudget: z.number().int().min(1).max(250000),
    posts: z.boolean().default(true),
    comments: z.boolean().default(true),
    events: z.boolean().default(true),
    headlessMemberId: PositiveId.optional(),
    /** Each Circle attendance workflow requires one event. Empty disables reception. */
    attendanceEvents: z
      .array(z.strictObject({ eventId: PositiveId, spaceId: PositiveId }))
      .max(25)
      .default([])
      .refine((events) => new Set(events.map((e) => e.eventId)).size === events.length),
    chatEnabled: z.boolean().default(false),
    /** Selected room binding; diagnostic only until chatEnabled is explicitly true. */
    chatAccessCheck: z
      .strictObject({ spaceId: PositiveId, roomUuid: z.uuid(), threadId: PositiveId.optional() })
      .optional(),
    courseIds: z
      .array(PositiveId)
      .max(25)
      .default([])
      .refine((ids) => new Set(ids).size === ids.length),
  })
  .strict()
  .refine((config) => !config.chatEnabled || !!config.chatAccessCheck, {
    message: 'Select a Circle chat space and room before enabling chat collection.',
    path: ['chatAccessCheck'],
  })
  .refine(
    (config) => (!config.courseIds.length && !config.chatAccessCheck) || !!config.headlessMemberId,
    {
      message: 'Selected courses and chat checks require one fixed Headless admin member ID.',
      path: ['headlessMemberId'],
    },
  );
export type CircleConfig = z.infer<typeof CircleConfig>;
/** Bound both account and provider row history while reading one event. */
export const MAX_ROSTER_ROWS = 5000;
export const CircleCursor = z
  .object({
    scope: z.string(),
    phase: z.enum([
      'community',
      'members',
      'posts',
      'comments',
      'events',
      'attendees',
      'member',
      'course-quizzes',
      'course-member',
      'chat-messages',
      'chat-thread',
      'chat-member',
    ]),
    page: z.number().int().min(1).max(1000000),
    eventIds: z
      .array(z.string().regex(/^[1-9]\d*$/))
      .max(100)
      .default([]),
    pendingMemberId: z
      .string()
      .regex(/^[1-9]\d*$/)
      .optional(),
    eventsNextPage: z.number().int().min(1).nullable().default(null),
    /**
     * Who this event's roster has listed so far, for when its last page is read.
     * Keep RSVP ids separately. One account can have several distinct answers.
     */
    roster: z
      .strictObject({
        listed: z
          .array(z.tuple([z.string().max(64), z.string().max(64).nullable()]))
          .max(MAX_ROSTER_ROWS),
        rsvpIds: z.array(PositiveId).max(MAX_ROSTER_ROWS).optional(),
        rows: z.number().int().min(0),
        total: z.number().int().min(0).nullable(),
        partial: z.boolean(),
      })
      .optional(),
    previousIds: z.array(z.string()).max(100).default([]),
    eventPageIds: z.array(z.string()).max(100).default([]),
    chatReference: PositiveId.optional(),
    chatNextReference: PositiveId.nullable().default(null),
    chatThreads: z
      .array(z.strictObject({ threadId: PositiveId, rootId: PositiveId }))
      .max(101)
      .default([]),
    chatLookups: z.number().int().min(0).max(25).default(0),
    chatPendingMemberIds: z.array(PositiveId).max(25).default([]),
    chatResume: z.enum(['chat-messages', 'chat-thread']).optional(),
    courseIndex: z.number().int().min(0).max(24).default(0),
    courseLookups: z.number().int().min(0).max(25).default(0),
    coursePendingMemberIds: z.array(PositiveId).max(25).default([]),
    /** An optional scope this walk lost, so that a later phase that works does not read as recovery. */
    scopeFailure: CircleOptionalScope.optional(),
  })
  .strict();
export type CircleCursor = z.infer<typeof CircleCursor>;
export const STATE_KEY = 'circle:sync';
export const CircleState = z
  .object({
    communityId: z.string(),
    memberUsers: z
      .record(z.string().regex(/^[1-9]\d{0,15}$/), z.string().regex(/^[1-9]\d{0,15}$/))
      .default({}),
    memberOrder: z.array(z.string()).default([]),
    /**
     * Members the RSVP lookup will never resolve — deleted between the event
     * page and the attendee page, so `community_members/{id}` answers 404.
     *
     * Without this the `member` phase would pin the cursor on `pendingMemberId`
     * and retry the same 404, even after restarting with `--cursor null`.
     * Their RSVPs are omitted and counted instead. Bounded, appended to only on
     * a *gone* status, and cleared for any member Circle later returns.
     */
    unresolvedMembers: z
      .array(z.string().regex(/^[1-9]\d{0,15}$/))
      .max(10000)
      .default([]),
    completedAt: z.iso.datetime().optional(),
  })
  .strict();
export type CircleState = z.infer<typeof CircleState>;
export function scope(config: CircleConfig): string {
  return JSON.stringify([
    config.communityId,
    config.pageSize,
    config.posts,
    config.comments,
    config.events,
    ...(config.chatEnabled ? [true, config.chatAccessCheck] : []),
    ...(config.headlessMemberId || config.courseIds.length
      ? [config.headlessMemberId, config.courseIds]
      : []),
  ]);
}

export const BUDGET_KEY = 'circle:budget';
export const CircleBudget = z
  .object({
    window: z.string().regex(/^\d{4}-\d{2}$/),
    attempts: z.number().int().nonnegative(),
    nextRequestAt: z.number().nonnegative().default(0),
  })
  .strict();
export type CircleBudget = z.infer<typeof CircleBudget>;

export const MEMBER_CACHE_LIMIT = 10000;
export function rememberMembers(
  state: CircleState,
  members: Array<{ memberId: string; userId: string }>,
): void {
  // Rebuild and serialize durable recency only once per provider page.
  const order = new Set([...state.memberOrder, ...Object.keys(state.memberUsers)]);
  for (const { memberId, userId } of members) {
    const existing = state.memberUsers[memberId];
    if (existing && existing !== userId)
      throw new Error('Circle changed a member-to-user identity mapping');
    order.delete(memberId);
    order.add(memberId);
    state.memberUsers[memberId] = userId;
    while (order.size > MEMBER_CACHE_LIMIT) {
      const oldest = order.values().next().value;
      if (oldest === undefined) break;
      order.delete(oldest);
      delete state.memberUsers[oldest];
    }
  }
  state.memberOrder = [...order];
  // A member Circle has now returned is not gone. Keep them off the
  // never-resolve list, or an evicted mapping in a community over the cache
  // limit would drop their RSVPs, chat replies and quiz results for good.
  if (state.unresolvedMembers.length) {
    const seen = new Set(members.map(({ memberId }) => memberId));
    state.unresolvedMembers = state.unresolvedMembers.filter((id) => !seen.has(id));
  }
}
