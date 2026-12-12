import type { ConnectorContext } from '@ocmgr/core';
import { describe, expect, it, vi } from 'vitest';
import { assertTransientPrivacy } from '../../../core/test/transient-activity.js';
import { StackoverflowConfig, StackoverflowCursor, StackoverflowPollState } from '../src/index.js';
import { pagingConnector } from './fake-stackoverflow.js';

const now = '2026-09-13T00:00:00Z';
const ctx = (): ConnectorContext<StackoverflowConfig> => ({
  connectionId: 'conn',
  ingestRunId: 'run',
  config: StackoverflowConfig.parse({
    comments: false,
    tags: ['typescript'],
    pageSize: 1,
    fromdate: 1000,
    enabled: true,
  }),
  credentials: {},
  now: () => now,
});
const response = (items: unknown[], has_more = false) =>
  new Response(JSON.stringify({ items, has_more, quota_remaining: 500 }));
const scope = (context: ConnectorContext<StackoverflowConfig>) =>
  JSON.stringify([
    context.config.baseUrl,
    context.config.tags,
    context.config.fromdate,
    context.config.pageSize,
  ]);
describe('Stack Overflow durable polling', () => {
  it('selects updated old questions by activity and reads all their answer pages before advancing state', async () => {
    const context = ctx();
    context.pieceStore = {
      'stackoverflow:activity': { scope: scope(context), activitySince: 2000 },
      unrelated: 'keep',
    };
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        response([{ question_id: 1, creation_date: 500, title: 'Old question' }]),
      )
      .mockResolvedValueOnce(
        response([{ question_id: 1, answer_id: 2, creation_date: 2500 }], true),
      )
      .mockResolvedValueOnce(response([{ question_id: 1, answer_id: 3, creation_date: 2501 }]));
    const make = () => pagingConnector({ fetch: fetcher, sleep: async () => {} });
    const questions = await make().backfill(context, null);
    assertTransientPrivacy(questions);
    const query = new URL(String(fetcher.mock.calls[0]?.[0])).searchParams;
    expect(query.get('sort')).toBe('activity');
    expect(query.get('min')).toBe('2000');
    expect(query.has('fromdate')).toBe(false);
    expect(
      StackoverflowPollState.parse(questions.pieceStore?.['stackoverflow:activity']).activitySince,
    ).toBe(2000);
    context.config.enabled = false; // Resume uses the cursor's bound, not the updated scheduling flag.
    const firstAnswers = await make().backfill(
      { ...context, pieceStore: questions.pieceStore ?? {} },
      questions.nextCursor,
    );
    assertTransientPrivacy(firstAnswers);
    expect(firstAnswers.nextCursor?.answerPage).toBe(2);
    expect(
      StackoverflowPollState.parse(firstAnswers.pieceStore?.['stackoverflow:activity'])
        .activitySince,
    ).toBe(2000);
    const secondAnswers = await make().backfill(
      { ...context, pieceStore: firstAnswers.pieceStore ?? {} },
      firstAnswers.nextCursor,
    );
    assertTransientPrivacy(secondAnswers);
    expect(secondAnswers.nextCursor).toBeNull();
    expect(
      StackoverflowPollState.parse(secondAnswers.pieceStore?.['stackoverflow:activity'])
        .activitySince,
    ).toBe(Date.parse(now) / 1000 - 300);
    expect(secondAnswers.pieceStore?.unrelated).toBe('keep');
    const answerQuery = new URL(String(fetcher.mock.calls[1]?.[0])).searchParams;
    expect(answerQuery.get('sort')).toBe('creation');
    expect(answerQuery.has('min')).toBe(false);
    expect(answerQuery.has('fromdate')).toBe(false);
  });
  it('bootstraps a changed tag population rather than inheriting another tag watermark', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response([]));
    const connector = pagingConnector({ fetch: fetcher });
    const context = ctx();
    context.pieceStore = {
      'stackoverflow:activity': { scope: 'different population', activitySince: 9999999999 },
    };
    await connector.backfill(context, null);
    const query = new URL(String(fetcher.mock.calls[0]?.[0])).searchParams;
    expect(query.get('sort')).toBe('creation');
    expect(query.get('fromdate')).toBe('1000');
    expect(query.has('min')).toBe(false);
  });
  it('retains the previous checkpoint on a failed page and rejects non-advancing empty pages', async () => {
    const context = ctx();
    const state = { 'stackoverflow:activity': { scope: scope(context), activitySince: 2000 } };
    context.pieceStore = structuredClone(state);
    const connector = pagingConnector({ fetch: async () => response([], true) });
    await expect(connector.backfill(context, null)).rejects.toThrow('empty page');
    expect(context.pieceStore).toEqual(state);
  });
  it.each(['questions', 'answers', 'comments'] as const)(
    'keeps the saved %s page until the provider confirms the last page',
    async (stream) => {
      const context = ctx();
      context.config.comments = stream === 'comments';
      const state = { 'stackoverflow:activity': { scope: scope(context), activitySince: 2000 } };
      context.pieceStore = structuredClone(state);
      const cursor = StackoverflowCursor.parse({
        scope: scope(context),
        cycleStartedAt: Date.parse(now) / 1000,
        activitySince: 2000,
        stream: stream === 'comments' ? 'questions' : stream,
        page: 2,
        ...(stream === 'answers' ? { answerPage: 2, questions: [{ id: 1, title: 'Q' }] } : {}),
        ...(stream === 'comments'
          ? { comments: { postIds: [1], fromdate: 1000, page: 2, resume: null } }
          : {}),
      });
      const saved = structuredClone(cursor);
      let payload: unknown;
      const connector = pagingConnector({ fetch: async () => Response.json(payload) });
      for (payload of [
        { items: [], quota_remaining: 500 },
        { items: [], has_more: 'false', quota_remaining: 500 },
        { has_more: false, quota_remaining: 500 },
        { items: [{}], has_more: false, quota_remaining: 500 },
      ]) {
        await expect(connector.backfill(context, cursor)).rejects.toThrow('invalid listing');
        expect(cursor).toEqual(saved);
        expect(context.pieceStore).toEqual(state);
      }
      payload = { items: [], has_more: false, quota_remaining: 500 };
      const last = await connector.backfill(context, cursor);
      expect(last.nextCursor).toBeNull();
      expect(last.pieceStore?.['stackoverflow:activity']).toMatchObject({
        activitySince: Date.parse(now) / 1000 - 300,
      });
    },
  );
  it('refuses to complete an old in-flight cursor under a different tag scope', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(response([{ question_id: 1, creation_date: 500 }]));
    const connector = pagingConnector({ fetch: fetcher });
    const context = ctx();
    const first = await connector.backfill(context, null);
    assertTransientPrivacy(first);
    context.config.tags = ['a-different-tag'];
    await expect(connector.backfill(context, first.nextCursor)).rejects.toThrow('query changed');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('declares opt-in polling and permits manual ingestion while paused', async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => response([]));
    const connector = pagingConnector({ fetch: fetcher });
    expect(connector.durableState).toBe(true);
    expect(connector.polling).toEqual({
      intervalMinutes: 15,
      defaultEnabled: false,
      walk: 'incremental',
    });
    const context = ctx();
    context.config.enabled = false;
    expect((await connector.backfill(context, null)).nextCursor).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each(['reorder', 'pageSize'])('refuses an unsafe mid-cycle %s change', async (change) => {
    const context = ctx();
    context.config.tags = ['typescript', 'javascript'];
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => response([{ question_id: 1, creation_date: 500 }]));
    const connector = pagingConnector({ fetch: fetcher });
    const first = await connector.backfill(context, null);
    assertTransientPrivacy(first);
    if (change === 'reorder') context.config.tags.reverse();
    else context.config.pageSize = 2;
    await expect(connector.backfill(context, first.nextCursor)).rejects.toThrow('query changed');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each([false, undefined])(
    'uses the original historical query for a fresh manual run when enabled=%s',
    async (enabled) => {
      const context = ctx();
      context.config.enabled = enabled;
      context.pieceStore = {
        'stackoverflow:activity': { scope: scope(context), activitySince: 2000 },
      };
      const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => response([]));
      const connector = pagingConnector({ fetch: fetcher });
      await connector.backfill(context, null);
      const query = new URL(String(fetcher.mock.calls[0]?.[0])).searchParams;
      expect(query.get('sort')).toBe('creation');
      expect(query.get('fromdate')).toBe('1000');
      expect(query.has('min')).toBe(false);
    },
  );
});
