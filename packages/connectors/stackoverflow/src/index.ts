import type { Connector, ConnectorContext, ConnectorSetup, IdentityFragment } from '@ocmgr/core';
import { ConnectorCheckpointError, verificationFailure } from '@ocmgr/core';
import { z } from 'zod';
import { ApiClient, type ClientOptions } from './client.js';
import { StackoverflowConfig, StackoverflowCursor, StackoverflowPollState } from './config.js';
import { HtmlText } from './html-text.js';
import { activity, fragments, profileUrls } from './parse.js';

export * from './client.js';
export * from './config.js';

const User = z.object({
  user_id: z.int().nullish(),
  display_name: HtmlText.nullish(),
  profile_image: z.string().nullish(),
  link: z.string().nullish(),
  website_url: z.string().nullish(),
});
type User = z.infer<typeof User>;
const id = z.int().positive();
const timestamp = z.int().nonnegative();
const Question = z.object({
  body: z.string().optional(),
  question_id: id,
  answer_id: z.never().optional(),
  title: HtmlText.optional(),
  owner: User.nullish(),
  creation_date: timestamp,
  last_activity_date: timestamp.optional(),
  link: z.string().optional(),
  is_accepted: z.boolean().optional(),
  score: z.int().optional(),
  tags: z.array(z.string()).optional(),
});
const Answer = Question.extend({ answer_id: id });
type Post = z.infer<typeof Question> | z.infer<typeof Answer>;
const Comment = z.object({
  comment_id: id,
  creation_date: timestamp,
  post_id: id,
  owner: User.nullish(),
  reply_to_user: User.nullish(),
  link: z.string().optional(),
});
// Immutable safe filter from /2.3/filters/create, base=none. Fields include
// wrapper items/has_more/quota_remaining/backoff/error_*; comment id,
// creation_date/link/owner/post_id/reply_to_user; shallow user id/name/link/avatar.
// No bodies and no inference from @mentions. See the public comment type contract.
export const COMMENT_FILTER = '!GA6tXWHbGn_*OA9*MnQ8yEg2GUak3';
const listing = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item), has_more: z.boolean(), quota_remaining: z.int().nonnegative() });
const tagList = listing(z.object({ name: z.string(), count: z.int().nonnegative() }));
const userList = listing(User);
const questionList = listing(Question);
const answerList = listing(Answer);
const commentList = listing(Comment);
// A missing pagination flag must never look like the last page of a walk.
function parseList<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success) throw new Error('Stack Overflow returned an invalid listing response.');
  return result.data;
}
type Ctx = ConnectorContext<StackoverflowConfig>;
/** Stack Exchange refuses `page` above this for a request with no key or token. */
const KEYLESS_PAGE_LIMIT = 25;
// A saved cursor can name page 26+ without a key, including after key removal.
// Replay page 25 to obtain the inclusive date boundary for this walk.
const requestPage = (ctx: Ctx, page: number) =>
  ctx.credentials.key ? page : Math.min(page, KEYLESS_PAGE_LIMIT);
export const stackoverflowSetup: ConnectorSetup = {
  inputs: [
    {
      name: 'comments',
      label: 'Read directed comments',
      kind: 'boolean',
      required: false,
      description:
        'On by default. Reads question/answer comments and revisits the tag history daily to find comments on otherwise inactive posts. Uses the public API quota.',
    },
    {
      name: 'enabled',
      label: 'Enable recurring sync',
      kind: 'boolean',
      required: false,
      description:
        'Opt in to 15-minute activity polling. Changed questions are selected by last activity, including new answers on old questions. Historical edits, deletions and reaction transitions are not reconstructed.',
    },
    {
      name: 'tags',
      label: 'Tags',
      kind: 'json',
      required: true,
      description: 'One or more Stack Overflow tags. Each tag is read independently (a union).',
    },
    {
      name: 'fromdate',
      label: 'Import history from (UTC)',
      kind: 'json',
      required: false,
      description: 'Start the initial question history here. Leave empty for all history.',
    },
    {
      name: 'pageSize',
      label: 'Page size',
      kind: 'json',
      required: false,
      description: '1–100 records per page. Defaults to 100. Smaller pages use more API requests.',
    },
    {
      name: 'key',
      label: 'Application key',
      kind: 'secret',
      required: false,
      env: 'STACKEXCHANGE_KEY',
      description: 'Optional Stack Apps key raises the daily public API quota.',
    },
  ],
  humanSteps: [
    {
      human_url: 'https://stackapps.com/apps/oauth/register',
      what_to_say:
        'Optional: register an application and enter its key in Application key under Advanced settings, for a higher daily quota. Public questions and answers work without one; no user access token is needed.',
    },
  ],
  verify: {
    description:
      'Reads the tags endpoint and reports remaining quota and whether an application key is configured.',
  },
};
function userFragments(ctx: Ctx, user: User): IdentityFragment[] {
  if (!user.user_id || user.user_id < 1) return [];
  const id = String(user.user_id);
  return [
    ...fragments(ctx, 'stackoverflow', id, {
      name: user.display_name,
      avatar_url: user.profile_image,
      profile_url: user.link,
    }),
    ...profileUrls(ctx, 'stackoverflow', id, [user.website_url]),
  ];
}
export function createStackoverflowConnector(
  options: ClientOptions = {},
): Connector<StackoverflowConfig, StackoverflowCursor> {
  const client = (ctx: Ctx) =>
    new ApiClient(
      ctx.config.baseUrl,
      {},
      { ...options, kind: 'stackoverflow', deferRateLimits: ctx.deferRateLimits ?? false },
    );
  const params = (ctx: Ctx) => ({
    site: 'stackoverflow',
    ...(ctx.credentials.key ? { key: ctx.credentials.key } : {}),
  });
  // These two by-id endpoints accept up to 100 records, so each ownership
  // check is one bounded page. Use the default filters, which omit post text.
  const selectedQuestions = async (ctx: Ctx, api: ApiClient, ids: number[]) => {
    if (!ids.length) return new Map<number, string>();
    const response = parseList(
      listing(z.object({ question_id: id, tags: z.array(z.string()), title: HtmlText })),
      await api.request(
        `/questions/${ids.join(';')}`,
        { ...params(ctx), pagesize: 100 },
        ctx.signal,
      ),
    );
    const tags = new Set(ctx.config.tags.map((tag) => tag.toLowerCase()));
    return new Map(
      response.items
        .filter(
          (q) => ids.includes(q.question_id) && q.tags.some((tag) => tags.has(tag.toLowerCase())),
        )
        .map((q) => [q.question_id, q.title]),
    );
  };
  const commentParents = async (
    ctx: Ctx,
    api: ApiClient,
    ids: number[],
    stream: StackoverflowCursor['stream'],
  ) => {
    const pairs =
      stream === 'questions'
        ? ids.map((question_id) => ({ post: question_id, question_id }))
        : parseList(
            listing(z.object({ answer_id: id, question_id: id })),
            await api.request(
              `/answers/${ids.join(';')}`,
              { ...params(ctx), pagesize: 100 },
              ctx.signal,
            ),
          )
            .items.filter((a) => ids.includes(a.answer_id))
            .map((a) => ({ post: a.answer_id, question_id: a.question_id }));
    const questions = await selectedQuestions(ctx, api, [
      ...new Set(pairs.map((p) => p.question_id)),
    ]);
    return new Map(
      pairs.filter((p) => questions.has(p.question_id)).map((p) => [p.post, p.question_id]),
    );
  };
  const discover = async (ctx: Ctx) => {
    const result = parseList(
      tagList,
      await client(ctx).request(
        `/tags/${ctx.config.tags.map(encodeURIComponent).join(';')}/info`,
        params(ctx),
        ctx.signal,
      ),
    );
    return {
      site: 'stackoverflow',
      tags: result.items.map(({ name, count }) => ({ name, count })),
      quota_remaining: result.quota_remaining,
      keyed: !!ctx.credentials.key,
    };
  };
  const enrich = async (ctx: Ctx, api: ApiClient, posts: Post[]) => {
    const ids = [
      ...new Set(
        posts.flatMap((p) => (p.owner?.user_id && p.owner.user_id > 0 ? [p.owner.user_id] : [])),
      ),
    ];
    if (!ids.length) return [];
    // The default safe user filter includes website_url; never request about_me/body.
    const result = parseList(
      userList,
      await api.request(`/users/${ids.join(';')}`, { ...params(ctx), pagesize: 100 }, ctx.signal),
    );
    return result.items.flatMap((u) => userFragments(ctx, u));
  };
  /**
   * A comment sweep by activity reads the least recently active question first
   * and continues from the last one's activity date. New activity then moves
   * an unread question later in the walk. Newest first, it would move behind
   * the walk, and the sweep would record its comments as read.
   */
  const sweepsByActivity = (
    c: StackoverflowCursor,
  ): c is StackoverflowCursor & { activitySince: number } =>
    c.commentSweep === true && c.activitySince !== undefined;
  const advance = (ctx: Ctx, c: StackoverflowCursor): StackoverflowCursor | null => {
    const next = c.moreQuestions
      ? sweepsByActivity(c) && c.boundary !== undefined && c.boundary - 1 > c.activitySince
        ? { ...c, page: 1, activitySince: c.boundary - 1 }
        : c.page >= KEYLESS_PAGE_LIMIT && !ctx.credentials.key
          ? c.boundary === undefined
            ? { ...c, page: KEYLESS_PAGE_LIMIT } // Recover the missing boundary.
            : rebase(c)
          : { ...c, page: c.page + 1 }
      : {
          ...c,
          tag: c.tag + 1,
          page: 1,
          // A re-based walk's bounds belong to its own tag.
          fromdate: ctx.config.fromdate,
          activityBefore: undefined,
          ...(sweepsByActivity(c) ? { activitySince: ctx.config.fromdate } : {}),
        };
    return next.tag < ctx.config.tags.length
      ? {
          ...next,
          stream: 'questions',
          answerPage: 1,
          questions: [],
          moreQuestions: false,
          boundary: undefined,
          answersFrom: undefined,
        }
      : null;
  };
  /**
   * Page 26 of a keyless request is refused (`error_id 403`, "page above 25
   * requires access token or app key"), including on every retry. Continue
   * from the last question's sort value at page 1: the boundary second is
   * read twice (the same `externalId`s), nothing is skipped.
   */
  const rebase = (c: StackoverflowCursor): StackoverflowCursor => {
    const activity = c.activitySince !== undefined;
    const current = activity ? c.activityBefore : c.fromdate;
    // A sweep by activity only gets here when page 25 still ends in the second
    // it began in.
    if (
      c.boundary === undefined ||
      sweepsByActivity(c) ||
      (current !== undefined && (activity ? c.boundary >= current : c.boundary <= current))
    )
      throw new Error(
        'Stack Exchange serves at most 25 pages without an application key, and this walk cannot continue by date; set STACKEXCHANGE_KEY.',
      );
    return activity
      ? { ...c, page: 1, activityBefore: c.boundary }
      : { ...c, page: 1, fromdate: c.boundary };
  };
  return {
    name: 'stackoverflow',
    durableState: true,
    polling: {
      intervalMinutes: 15,
      defaultEnabled: false,
      // A cycle reads questions active since the last one.
      walk: 'incremental',
    },
    source: 'stackoverflow',
    setup: stackoverflowSetup,
    configSchema: StackoverflowConfig,
    cursorSchema: StackoverflowCursor,
    discover,
    async verify(ctx) {
      try {
        return {
          ok: true,
          message: 'Stack Overflow tags and public API are reachable.',
          details: await discover(ctx),
        };
      } catch (error) {
        return {
          ok: false,
          message: verificationFailure('stackoverflow', error),
          details: {
            hint: 'Check tags and STACKEXCHANGE_KEY; see connection setup stackoverflow.',
          },
        };
      }
    },
    async backfill(ctx, cursor) {
      const scope = JSON.stringify([
        ctx.config.baseUrl,
        ctx.config.tags,
        ctx.config.fromdate,
        ctx.config.pageSize,
      ]);
      const rawState = ctx.pieceStore?.['stackoverflow:activity'];
      const saved = rawState === undefined ? undefined : StackoverflowPollState.parse(rawState);
      if (cursor?.scope !== undefined && cursor.scope !== scope)
        throw new ConnectorCheckpointError(
          'Stack Overflow query changed during a sync; restart the backfill with --cursor null.',
        );
      // Cursors without a scope cannot establish their query. Restart these as
      // history: neither the current config nor a saved polling watermark proves
      // the population behind their offsets and queued question IDs.
      const legacy = cursor !== null && cursor.scope === undefined;
      const resume = legacy ? null : cursor;
      const cycleStartedAt = resume
        ? (resume.cycleStartedAt ?? 0)
        : Math.floor(Date.parse(ctx.now()) / 1000);
      if (!Number.isSafeInteger(cycleStartedAt) || cycleStartedAt < 0)
        throw new Error('Stack Overflow sync clock must be a valid timestamp.');
      const collectComments = ctx.config.comments && (resume?.collectComments ?? true);
      const previous = saved?.scope === scope ? saved : undefined;
      const commentWatermark = previous?.commentsCoveredThrough;
      // Without a catch-up marker, a sweep's post watermark cannot prove coverage
      // of questions before fromdate. Recover recent answers once via sort=activity.
      const legacySweep =
        previous?.activityCatchupPending === undefined &&
        (commentWatermark !== undefined || previous?.commentsSweptAt !== undefined) &&
        ctx.config.fromdate > 0;
      const activityFloor =
        previous && legacySweep
          ? Math.min(ctx.config.fromdate, previous.activitySince)
          : previous?.activitySince;
      const commentSweep =
        !resume &&
        collectComments &&
        (ctx.config.enabled !== true ||
          (!previous?.activityCatchupPending &&
            (commentWatermark === undefined || cycleStartedAt - commentWatermark >= 86400)));
      const pollSince =
        !commentSweep && !legacy && ctx.config.enabled === true ? activityFloor : undefined;
      // Later sweeps also need parents created before the history start. A
      // recent answer makes its question active, but later comments need not.
      // Scan by activity from the history start, not the last poll.
      const revisitOlderParents = previous !== undefined && ctx.config.fromdate > 0;
      const activitySince =
        commentSweep && revisitOlderParents && !legacy && ctx.config.enabled
          ? ctx.config.fromdate
          : pollSince;
      let c = resume
        ? { ...resume, collectComments, cycleStartedAt, scope }
        : StackoverflowCursor.parse({
            fromdate: ctx.config.fromdate,
            cycleStartedAt,
            scope,
            collectComments,
            commentSweep,
            ...(ctx.config.enabled === true && commentWatermark !== undefined
              ? {
                  commentsSince: Math.max(
                    ctx.config.fromdate,
                    Math.min(commentWatermark - 300, pollSince ?? commentWatermark),
                  ),
                }
              : {}),
            ...(activitySince === undefined ? {} : { activitySince }),
          });
      const api = client(ctx);
      // Finish manual and pre-upgrade creation walks using their original
      // ordering. They cannot certify coverage of older parents seen by polls.
      const commentsCoveredThrough =
        collectComments &&
        c.commentSweep &&
        (!revisitOlderParents || c.activitySince !== undefined) &&
        (commentWatermark !== undefined || (c.commentsSince ?? 0) <= ctx.config.fromdate)
          ? cycleStartedAt
          : commentWatermark;
      // A resumed activity cursor may start beyond the retained catch-up bound.
      // Finish its pages, then catch up from the retained bound on the next poll.
      const caughtUp =
        !c.commentSweep &&
        c.activitySince !== undefined &&
        (activityFloor === undefined || c.activitySince <= activityFloor);
      const cycleWatermark = Math.max(0, cycleStartedAt - 300);
      const stateFor = (next: StackoverflowCursor | null) => ({
        ...ctx.pieceStore,
        ...(next === null
          ? {
              'stackoverflow:activity': {
                scope,
                activitySince: caughtUp ? cycleWatermark : (activityFloor ?? cycleWatermark),
                activityCatchupPending: !caughtUp,
                ...(commentsCoveredThrough !== undefined ? { commentsCoveredThrough } : {}),
              },
            }
          : {}),
      });
      if (c.comments) {
        let pending = c.comments;
        const parents = collectComments
          ? await commentParents(ctx, api, pending.postIds, c.stream)
          : new Map<number, number>();
        if (!parents.size) {
          // A saved continuation predates the pause. Do not let it certify
          // full coverage if collection resumes before this sweep finishes.
          const next =
            !collectComments && pending.resume
              ? { ...pending.resume, collectComments: false }
              : pending.resume;
          return {
            activities: [],
            fragments: [],
            stats: {},
            nextCursor: next,
            pieceStore: stateFor(next),
          };
        }
        // A page number and its keyless date boundary belong to one batch.
        // Checkpoint the remaining parents so the restart happens only once.
        if (parents.size !== pending.postIds.length)
          pending = {
            ...pending,
            postIds: [...parents.keys()],
            page: 1,
            fromdate: c.commentsSince ?? ctx.config.fromdate,
          };
        const result = parseList(
          commentList,
          await api.request(
            `/posts/${pending.postIds.join(';')}/comments`,
            {
              ...params(ctx),
              filter: COMMENT_FILTER,
              pagesize: ctx.config.pageSize,
              sort: 'creation',
              order: 'asc',
              page: requestPage(ctx, pending.page),
              fromdate: pending.fromdate,
            },
            ctx.signal,
          ),
        );
        if (result.has_more && !result.items.length)
          throw new Error('Stack Overflow returned an empty comment page with has_more=true.');
        if (result.items.some((row) => !parents.has(row.post_id)))
          throw new Error('Stack Overflow returned a comment from an unrequested post.');
        const comments = result.items;
        const identities = comments.flatMap((row) => [
          ...(row.owner ? userFragments(ctx, row.owner) : []),
          ...(row.reply_to_user ? userFragments(ctx, row.reply_to_user) : []),
        ]);
        let next: StackoverflowCursor | null = pending.resume;
        if (result.has_more) {
          let page = pending.page + 1,
            fromdate = pending.fromdate;
          if (pending.page >= KEYLESS_PAGE_LIMIT && !ctx.credentials.key) {
            const boundary = comments.at(-1)?.creation_date;
            if (boundary === undefined || boundary <= fromdate)
              throw new Error(
                'Stack Exchange comment paging cannot advance by date; set STACKEXCHANGE_KEY.',
              );
            page = 1;
            fromdate = boundary;
          }
          next = { ...c, comments: { ...pending, page, fromdate } };
        }
        return {
          fragments: identities,
          activities: comments.flatMap((row) => {
            const author = row.owner?.user_id;
            if (!author || author < 1) return [];
            const target = row.reply_to_user?.user_id;
            const key = `comment:${row.comment_id}`;
            return [
              {
                ...activity(
                  ctx,
                  'stackoverflow',
                  key,
                  String(author),
                  'comment',
                  new Date(row.creation_date * 1000).toISOString(),
                  {
                    post_id: row.post_id,
                    question_id: parents.get(row.post_id),
                  },
                  row.link,
                ),
                context: {
                  version: 1 as const,
                  contentKey: key,
                  ...(target && target > 0
                    ? {
                        response: {
                          kind: 'reply' as const,
                          targetIdentityExternalId: String(target),
                        },
                      }
                    : {}),
                },
              },
            ];
          }),
          stats: {
            comments: comments.length,
            directedComments: comments.filter((row) => (row.reply_to_user?.user_id ?? 0) > 0)
              .length,
            quota_remaining: result.quota_remaining,
          },
          nextCursor: next,
          pieceStore: stateFor(next),
        };
      }
      if (c.tag >= ctx.config.tags.length)
        return { fragments: [], activities: [], stats: {}, nextCursor: null };
      const questionTitles =
        c.stream === 'answers'
          ? await selectedQuestions(
              ctx,
              api,
              c.questions.map((q) => q.id),
            )
          : new Map<number, string>();
      if (c.stream === 'answers' && !questionTitles.size) {
        const next = advance(ctx, c);
        return {
          activities: [],
          fragments: [],
          stats: {},
          nextCursor: next,
          pieceStore: stateFor(next),
        };
      }
      // Retagging or removing a question shifts every later answer in
      // the combined listing. Replay the surviving batch from its start.
      if (c.stream === 'answers' && questionTitles.size !== c.questions.length)
        c = {
          ...c,
          questions: [...questionTitles].map(([id, title]) => ({ id, title })),
          answerPage: 1,
          answersFrom: undefined,
        };
      const answerStart =
        c.answersFrom ?? (c.activitySince === undefined || c.commentSweep ? c.fromdate : undefined);
      const creationStart = c.stream === 'answers' ? answerStart : c.fromdate;
      const query = {
        ...params(ctx),
        pagesize: ctx.config.pageSize,
        ...(c.stream === 'questions' && c.activitySince !== undefined
          ? {
              sort: 'activity',
              order: sweepsByActivity(c) ? 'asc' : 'desc',
              min: c.activitySince,
              // `activityBefore` is an inclusive bound, and Stack Exchange's
              // `max` is exclusive: `max=T` leaves out a question last active
              // at exactly T. Adding one reads the boundary second twice,
              // including questions that page 25 has not reached.
              ...(c.activityBefore !== undefined ? { max: c.activityBefore + 1 } : {}),
            }
          : {
              sort: 'creation',
              order: 'asc',
              ...(creationStart === undefined ? {} : { fromdate: creationStart }),
            }),
      };
      const raw = await api.request(
        c.stream === 'questions'
          ? '/questions'
          : `/questions/${c.questions.map((q) => q.id).join(';')}/answers`,
        {
          ...query,
          filter: 'withbody',
          page: requestPage(ctx, c.stream === 'questions' ? c.page : c.answerPage),
          ...(c.stream === 'questions' ? { tagged: ctx.config.tags[c.tag] ?? '' } : {}),
        },
        ctx.signal,
      );
      const result =
        c.stream === 'questions' ? parseList(questionList, raw) : parseList(answerList, raw);
      const posts: Post[] = result.items;
      if (c.stream === 'answers' && posts.some((post) => !questionTitles.has(post.question_id)))
        throw new Error('Stack Overflow returned an answer from an unrequested question.');
      if (result.has_more && !posts.length)
        throw new Error('Stack Overflow returned an empty page with has_more=true.');
      // Older questions discovered by a sweep are parents only. Keep the
      // configured history bound for the post activity and profile lookups.
      const visible = c.commentSweep
        ? posts.filter((p) => p.creation_date >= ctx.config.fromdate)
        : posts;
      const identities = [
        ...visible.flatMap((p) => (p.owner ? userFragments(ctx, p.owner) : [])),
        ...(await enrich(ctx, api, visible)),
      ];
      const activities = visible.flatMap((p) => {
        const user = p.owner?.user_id;
        if (!user || user < 1) return [];
        const type = c.stream === 'questions' ? 'question' : 'answer';
        const title = type === 'question' ? p.title : questionTitles.get(p.question_id);
        return [
          activity(
            ctx,
            'stackoverflow',
            `${type}:${p.answer_id ?? p.question_id}`,
            String(user),
            type,
            new Date(p.creation_date * 1000).toISOString(),
            {
              ...(title?.trim() ? { title } : {}),
              question_id: p.question_id,
              ...(p.is_accepted !== undefined ? { is_accepted: p.is_accepted } : {}),
              ...(p.score !== undefined ? { score: p.score } : {}),
              ...(p.tags ? { tags: p.tags } : {}),
            },
            p.link ??
              (type === 'answer' ? `https://stackoverflow.com/a/${p.answer_id}` : undefined),
            p.body,
          ),
        ];
      });
      let nextCursor: StackoverflowCursor | null;
      if (c.stream === 'questions') {
        const next = {
          ...c,
          moreQuestions: result.has_more,
          questions: posts.map((p) => ({ id: p.question_id, title: p.title ?? '' })),
          boundary:
            c.activitySince !== undefined
              ? posts.at(-1)?.last_activity_date
              : posts.at(-1)?.creation_date,
        };
        if (
          result.has_more &&
          !ctx.credentials.key &&
          c.page >= KEYLESS_PAGE_LIMIT &&
          next.boundary === undefined
        )
          throw new Error('Stack Overflow returned no date boundary for keyless question paging.');
        nextCursor = posts.length
          ? { ...next, stream: 'answers', answerPage: 1, answersFrom: undefined }
          : advance(ctx, next);
      } else if (!result.has_more) nextCursor = advance(ctx, c);
      else if (c.answerPage >= KEYLESS_PAGE_LIMIT && !ctx.credentials.key) {
        // The answers of one questions page meet the same keyless page-25
        // refusal as the questions do (a canonical question with dozens of
        // answers at a small `pageSize`). Retrying page 26 cannot advance.
        // They are read creation-ascending, so the walk continues
        // from the last answer's second at page 1: that second is read twice
        // (the same `externalId`s), and nothing is skipped.
        const last = posts.at(-1)?.creation_date;
        if (last === undefined || (answerStart !== undefined && last <= answerStart))
          throw new Error(
            'Stack Exchange serves at most 25 pages without an application key, and this walk cannot continue by date; set STACKEXCHANGE_KEY.',
          );
        nextCursor = { ...c, answerPage: 1, answersFrom: last };
      } else nextCursor = { ...c, answerPage: c.answerPage + 1 };
      // The child page checkpoint keeps the already-computed continuation;
      // neither question nor answer pagination advances before its comments.
      if (c.collectComments && posts.length) {
        nextCursor = {
          ...c,
          comments: {
            postIds: posts.map((post) => post.answer_id ?? post.question_id),
            page: 1,
            fromdate: c.commentsSince ?? ctx.config.fromdate,
            resume: nextCursor,
          },
        };
      }
      return {
        fragments: identities,
        activities,
        nextCursor,
        pieceStore: stateFor(nextCursor),
        stats: { [c.stream]: posts.length, quota_remaining: result.quota_remaining },
        ...(legacy
          ? {
              warnings: [
                'Legacy Stack Overflow cursor has no query scope; restarting historical collection from the first tag. Previously collected activity deduplicates by source ID.',
              ],
            }
          : {}),
      };
    },
  };
}
export const stackoverflowConnector = createStackoverflowConnector();
