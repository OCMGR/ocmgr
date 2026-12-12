import { expect, it } from 'vitest';
import { StackoverflowConfig, StackoverflowCursor } from '../src/index.js';
import { pagingConnector } from './fake-stackoverflow.js';

const context = () => {
  const config = StackoverflowConfig.parse({
    comments: false,
    tags: ['new'],
    pageSize: 2,
    fromdate: 1000,
    enabled: true,
  });
  return {
    connectionId: 'conn',
    ingestRunId: 'run',
    config,
    credentials: { key: 'test' },
    now: () => '2026-10-11T12:00:00Z',
    pieceStore: {
      unrelated: 'keep',
      'stackoverflow:activity': {
        scope: JSON.stringify([config.baseUrl, config.tags, config.fromdate, config.pageSize]),
        activitySince: 9999,
      },
    },
  };
};

function fixture() {
  const requests: URL[] = [];
  const connector = pagingConnector({
    sleep: async () => {},
    fetch: async (input) => {
      const url = new URL(String(input));
      requests.push(url);
      const page = Number(url.searchParams.get('page'));
      const size = Number(url.searchParams.get('pagesize'));
      const questions = [1, 2, 3].map((id) => ({
        question_id: id,
        title: `New question ${id}`,
        creation_date: 2000 + id,
        owner: { user_id: id, display_name: `Person ${id}` },
      }));
      const items = url.pathname.endsWith('/questions')
        ? questions.slice((page - 1) * size, page * size)
        : [];
      return Response.json({
        items,
        has_more: url.pathname.endsWith('/questions') && page * size < questions.length,
        quota_remaining: 1000,
      });
    },
  });
  return { connector, requests };
}

// The schema accepts cursors without a query scope, but neither their tag
// population nor page size can be proved.
it.each(['questions', 'answers'] as const)(
  'restarts a legacy %s checkpoint as history before using old offsets or queued IDs',
  async (stream) => {
    const { connector, requests } = fixture();
    const ctx = context();
    const saved = StackoverflowCursor.parse({
      stream,
      page: 2,
      tag: 0,
      fromdate: 0,
      answerPage: 2,
      questions: [{ id: 999, title: 'Old population' }],
      moreQuestions: true,
    });
    const page = await connector.backfill(ctx, saved);
    expect(requests[0]?.pathname).toBe('/2.3/questions');
    expect(Object.fromEntries(requests[0]?.searchParams ?? [])).toMatchObject({
      page: '1',
      pagesize: '2',
      tagged: 'new',
      sort: 'creation',
      fromdate: '1000',
    });
    expect(page.activities.map((activity) => activity.externalId)).toEqual([
      'question:1',
      'question:2',
    ]);
    expect(page.warnings).toEqual([expect.stringMatching(/legacy.*restart/i)]);
    expect(page.pieceStore).toEqual(ctx.pieceStore);
    const next = StackoverflowCursor.parse(JSON.parse(JSON.stringify(page.nextCursor)));
    expect(next.scope).toBeDefined();
    expect(next.activitySince).toBeUndefined();
    expect(next.activityBefore).toBeUndefined();
    expect(next.answersFrom).toBeUndefined();
    expect(next.questions.map((question) => question.id)).toEqual([1, 2]);
    expect(next.cycleStartedAt).toBe(Date.parse(ctx.now()) / 1000);

    requests.length = 0;
    const answers = await connector.backfill(ctx, next);
    expect(requests[0]?.pathname).toBe('/2.3/questions/1;2/answers');
    expect(requests[0]?.searchParams.get('page')).toBe('1');
    expect(answers.warnings ?? []).toEqual([]);
    const rest = await connector.backfill(ctx, StackoverflowCursor.parse(answers.nextCursor));
    expect(rest.activities.map((activity) => activity.externalId)).toEqual(['question:3']);
    const complete = await connector.backfill(ctx, StackoverflowCursor.parse(rest.nextCursor));
    expect(complete.nextCursor).toBeNull();
    expect(complete.pieceStore).toEqual({
      unrelated: 'keep',
      'stackoverflow:activity': {
        scope: next.scope,
        activitySince: 9999,
        activityCatchupPending: true,
      },
    });
  },
);

it('resumes a scoped historical checkpoint without restarting or warning', async () => {
  const { connector, requests } = fixture();
  const ctx = context();
  ctx.config.enabled = false;
  const first = await connector.backfill(ctx, null);
  const answers = await connector.backfill(ctx, StackoverflowCursor.parse(first.nextCursor));
  const saved = StackoverflowCursor.parse(JSON.parse(JSON.stringify(answers.nextCursor)));
  requests.length = 0;
  const page = await connector.backfill(ctx, saved);
  expect(requests[0]?.searchParams.get('page')).toBe('2');
  expect(page.activities.map((activity) => activity.externalId)).toEqual(['question:3']);
  expect(page.warnings ?? []).toEqual([]);
});
