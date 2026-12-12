import type { ConnectorContext } from '@ocmgr/core';
import { describe, expect, it, vi } from 'vitest';
import { StackoverflowConfig, type StackoverflowCursor } from '../src/index.js';
import { pagingConnector } from './fake-stackoverflow.js';

const now = '2026-09-13T00:00:00Z';
const ctx = (credentials: Record<string, string> = {}): ConnectorContext<StackoverflowConfig> => ({
  connectionId: 'conn',
  ingestRunId: 'run',
  config: StackoverflowConfig.parse({
    comments: false,
    tags: ['typescript', 'node.js'],
    pageSize: 1,
    fromdate: 1000,
  }),
  credentials,
  now: () => now,
});
const response = (items: unknown[], has_more = false) =>
  new Response(JSON.stringify({ items, has_more, quota_remaining: 500 }));
const question = (id: number, creation: number, activity: number) => ({
  question_id: id,
  creation_date: creation,
  last_activity_date: activity,
  title: `Q${id}`,
});
const scope = (context: ConnectorContext<StackoverflowConfig>) =>
  JSON.stringify([
    context.config.baseUrl,
    context.config.tags,
    context.config.fromdate,
    context.config.pageSize,
  ]);
const page25 = (context: ConnectorContext<StackoverflowConfig>): StackoverflowCursor => ({
  scope: scope(context),
  cycleStartedAt: 1,
  stream: 'questions',
  tag: 0,
  page: 25,
  fromdate: 1000,
  answerPage: 1,
  questions: [],
  moreQuestions: false,
});

/**
 * Stack Exchange answers a keyless `page=26` with `error_id 403` ("page above
 * 25 requires access token or app key") on every retry, so deeper walks must
 * continue from a date boundary.
 */
describe('Stack Overflow without an application key', () => {
  it.each([25, 26, 40])(
    'resumes question page %i from the last accessible question date',
    async (page) => {
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(response([question(25, 5000, 9000)], true))
        .mockResolvedValueOnce(response([]))
        .mockResolvedValueOnce(response([question(26, 5001, 9001)]));
      const connector = pagingConnector({ fetch: fetcher, sleep: async () => {} });
      const context = ctx();
      const questions = await connector.backfill(context, { ...page25(context), page });
      expect(new URL(String(fetcher.mock.calls[0]?.[0])).searchParams.get('page')).toBe('25');
      const answers = await connector.backfill(context, questions.nextCursor);
      expect(answers.nextCursor).toMatchObject({ stream: 'questions', page: 1, fromdate: 5000 });
      await connector.backfill(context, answers.nextCursor);
      const third = new URL(String(fetcher.mock.calls[2]?.[0])).searchParams;
      expect(third.get('page')).toBe('1');
      expect(third.get('fromdate')).toBe('5000');
      expect(third.get('tagged')).toBe('typescript');
    },
  );

  it('recovers a scoped answers checkpoint from before question dates were saved', async () => {
    const context = ctx();
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response([]))
      .mockResolvedValueOnce(response([question(25, 5000, 9000)], true))
      .mockResolvedValueOnce(response([]));
    const connector = pagingConnector({ fetch: fetcher });
    const oldAnswers = {
      ...page25(context),
      page: 27,
      stream: 'answers' as const,
      questions: [{ id: 27, title: 'Q27' }],
      moreQuestions: true,
    };
    const replay = await connector.backfill(context, oldAnswers);
    expect(replay.nextCursor).toMatchObject({
      stream: 'questions',
      tag: 0,
      page: 25,
      fromdate: 1000,
    });
    const questions = await connector.backfill(context, replay.nextCursor);
    const answers = await connector.backfill(context, questions.nextCursor);
    expect(answers.nextCursor).toMatchObject({
      stream: 'questions',
      tag: 0,
      page: 1,
      fromdate: 5000,
    });
  });

  it('keeps paging by number with a key, and resets the bound for the next tag', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response([question(25, 5000, 9000)], true))
      .mockResolvedValueOnce(response([]));
    const keyed = pagingConnector({ fetch: fetcher, sleep: async () => {} });
    const context = ctx({ key: 'k' });
    const questions = await keyed.backfill(context, page25(context));
    const answers = await keyed.backfill(context, questions.nextCursor);
    expect(answers.nextCursor).toMatchObject({ page: 26, fromdate: 1000 });

    const keyless = pagingConnector({
      fetch: vi.fn<typeof fetch>().mockResolvedValueOnce(response([])),
      sleep: async () => {},
    });
    const next = await keyless.backfill(ctx(), {
      ...page25(ctx()),
      stream: 'answers',
      fromdate: 5000,
      questions: [{ id: 25, title: 'Q25' }],
      boundary: 5000,
    });
    expect(next.nextCursor).toMatchObject({ tag: 1, page: 1, fromdate: 1000 });
  });

  it('bounds an activity poll from above once it passes page 25', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(response([question(25, 5000, 9000)], true))
      .mockResolvedValueOnce(response([]))
      .mockResolvedValueOnce(response([question(26, 4000, 8999)]));
    const connector = pagingConnector({ fetch: fetcher, sleep: async () => {} });
    const context = ctx();
    const questions = await connector.backfill(context, {
      ...page25(context),
      activitySince: 2000,
    });
    const answers = await connector.backfill(context, questions.nextCursor);
    expect(answers.nextCursor).toMatchObject({ page: 1, activityBefore: 9000 });
    await connector.backfill(context, answers.nextCursor);
    const third = new URL(String(fetcher.mock.calls[2]?.[0])).searchParams;
    expect(third.get('sort')).toBe('activity');
    expect(third.get('min')).toBe('2000');
    // `max` is exclusive at Stack Exchange; the boundary second is read again.
    expect(third.get('max')).toBe('9001');
    expect(third.get('page')).toBe('1');
  });
  /**
   * The answers of one questions page hit the same refusal: even one question
   * can have more than 25 pages of answers at a small `pageSize`, requiring
   * the answers walk to continue from a date boundary too.
   */
  it.each([25, 26])(
    'resumes answers page %i from the last accessible answer date',
    async (answerPage) => {
      const answer = (id: number, creation: number) => ({
        question_id: 25,
        answer_id: id,
        creation_date: creation,
        owner: { user_id: id, display_name: `U${id}` },
      });
      const fetcher = vi.fn<typeof fetch>(async (input) => {
        const url = new URL(String(input));
        if (url.pathname.includes('/users/')) return response([]);
        return url.searchParams.get('page') === '25'
          ? response([answer(125, 6000)], true)
          : response([answer(126, 6001)]);
      });
      const connector = pagingConnector({ fetch: fetcher, sleep: async () => {} });
      const context = ctx();
      const at25 = {
        ...page25(context),
        stream: 'answers' as const,
        page: 3,
        answerPage,
        questions: [{ id: 25, title: 'Q25' }],
        moreQuestions: true,
        boundary: 5000,
      };
      const first = await connector.backfill(context, at25);
      expect(first.nextCursor).toMatchObject({
        stream: 'answers',
        answerPage: 1,
        answersFrom: 6000,
      });
      const second = await connector.backfill(context, first.nextCursor);
      const rebased = new URL(String(fetcher.mock.calls[2]?.[0]));
      expect(String(fetcher.mock.calls[1]?.[0])).toContain('/users/');
      expect(rebased.pathname).toContain('/questions/25/answers');
      expect(rebased.searchParams.get('page')).toBe('1');
      expect(rebased.searchParams.get('fromdate')).toBe('6000');
      expect(second.activities.map((a) => a.externalId)).toEqual(['answer:126']);
      // The next questions page starts a fresh answers walk.
      expect(second.nextCursor).toMatchObject({ stream: 'questions', page: 4 });
      expect(second.nextCursor?.answersFrom).toBeUndefined();

      // An activity walk's answers carry no `fromdate` until they are re-based.
      const activity = await connector.backfill(context, { ...at25, activitySince: 2000 });
      expect(activity.nextCursor).toMatchObject({ answerPage: 1, answersFrom: 6000 });
    },
  );
});
