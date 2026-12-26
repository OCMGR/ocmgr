import type { ConnectorContext, WebhookRequest } from '@ocmgr/core';
import { describe, expect, it } from 'vitest';
import { assertTransientPrivacy } from '../../../core/test/transient-activity.js';
import {
  createDiscourseConnector,
  DiscourseConfig,
  DiscourseCursor,
  signBody,
} from '../src/index.js';
import { BASE_URL, fakeDiscourse } from './fake-discourse.js';

const NOW = '2026-09-13T12:00:00.000Z';
const RECEIVER_SECRET = 'discourse-shared-infrastructure-receiver-secret';
function context(): ConnectorContext<DiscourseConfig> {
  return {
    connectionId: 'conn-discourse',
    ingestRunId: 'run-shared',
    now: () => NOW,
    config: DiscourseConfig.parse({
      baseUrl: BASE_URL,
      pacing: 0,
      profiles: false,
      linkedAccounts: false,
    }),
    credentials: {
      apiKey: 'k-test',
      apiUsername: 'system',
      webhookSecret: 'original-secret',
      webhookUrlSecret: RECEIVER_SECRET,
    },
  };
}
function request(): WebhookRequest {
  const rawBody = JSON.stringify({
    post: {
      id: 9010,
      user_id: 13,
      created_at: '2025-07-02T10:30:00.000Z',
      post_number: 2,
      post_type: 1,
      topic_id: 120,
      topic_slug: 'test-topic',
      raw: 'hello',
    },
  });
  return {
    method: 'POST',
    url: `https://ocmgr.example/webhooks/discourse/conn-discourse/${RECEIVER_SECRET}`,
    rawBody,
    headers: {
      'X-Discourse-Event': 'post_created',
      'X-Discourse-Event-Id': '4711',
      'X-Discourse-Instance': BASE_URL,
      'X-Discourse-Event-Signature': signBody('original-secret', rawBody),
    },
  };
}
describe('shared connector infrastructure', () => {
  it('declares opt-in daily full reconciliation without changing existing connection defaults', () => {
    const connector = createDiscourseConnector();
    expect(connector.polling).toEqual({
      intervalMinutes: 1440,
      defaultEnabled: false,
      walk: 'reconciliation',
    });
    expect(connector.durableState).toBe(true);
    expect(context().config.enabled).toBeUndefined();
    expect(DiscourseConfig.parse({ baseUrl: BASE_URL, enabled: true })).toMatchObject({
      enabled: true,
    });
    // The engine strips its persisted selector before parsing provider settings.
    // A request must not be allowed to supply that internal metadata itself.
    expect(() =>
      DiscourseConfig.parse({ baseUrl: BASE_URL, enabled: true, connector: 'discourse' }),
    ).toThrow('Unrecognized key');
  });
  it('verifies raw bytes and forum provenance before parsing with no network calls', async () => {
    const fake = fakeDiscourse();
    const connector = createDiscourseConnector({ fetch: fake.fetch });
    if (!connector.verifyWebhook) throw new Error('Discourse must expose its gateway verifier');
    await connector.verifyWebhook(context(), request());
    expect(() =>
      connector.verifyWebhook?.(context(), { ...request(), rawBody: '{malformed' }),
    ).toThrow('does not match');
    expect(() =>
      connector.verifyWebhook?.(context(), {
        ...request(),
        headers: { ...request().headers, 'X-Discourse-Instance': 'https://other-forum.example' },
      }),
    ).toThrow('another forum');
    expect(fake.calls).toEqual([]);
  });
  it('replays persisted authenticated bytes after secret rotation with the same canonical activity ID', async () => {
    const connector = createDiscourseConnector();
    const original = await connector.handleWebhook?.(context(), request());
    const replay = await connector.handleWebhook?.(
      { ...context(), credentials: {}, webhookVerified: true },
      request(),
    );
    expect(replay?.activities).toEqual(original?.activities);
    expect(replay?.activities).toHaveLength(1);
    expect(replay?.providerEventId).toBe('4711');
    await expect(
      connector.handleWebhook?.(
        { ...context(), credentials: { webhookUrlSecret: RECEIVER_SECRET } },
        request(),
      ),
    ).rejects.toThrow('no Discourse webhook secret');
  });
  it('retains instance validation on trusted replay even after changing the connection', async () => {
    const connector = createDiscourseConnector();
    const ctx = { ...context(), credentials: {}, webhookVerified: true };
    ctx.config.baseUrl = 'https://replacement-forum.example';
    await expect(connector.handleWebhook?.(ctx, request())).rejects.toThrow('another forum');
  });
  it('records completion only after the final page and does not treat it as a history cutoff', async () => {
    const fake = fakeDiscourse({ padPostsTo: 120 });
    const connector = createDiscourseConnector({ fetch: fake.fetch, sleep: async () => {} });
    const ctx = context();
    ctx.pieceStore = {
      marker: 'preserve',
      'discourse:lastCompletedAt': '2026-09-12T00:00:00.000Z',
    };
    let cursor: DiscourseCursor | null = null;
    const ids: string[] = [];
    let completed = false;
    for (let count = 0; count < 60; count++) {
      const page = await connector.backfill(ctx, cursor);
      assertTransientPrivacy(page);
      ids.push(...page.activities.map((activity) => activity.externalId));
      if (page.nextCursor === null) {
        expect(page.pieceStore).toEqual({ marker: 'preserve', 'discourse:lastCompletedAt': NOW });
        completed = true;
        break;
      }
      expect(page.pieceStore).toBeUndefined();
      cursor = DiscourseCursor.parse(JSON.parse(JSON.stringify(page.nextCursor)));
    }
    expect(completed).toBe(true);
    expect(ids).toContain('post:9010');
    expect(fake.calls.filter((path) => path === '/posts.json').length).toBeGreaterThan(1);
    expect(fake.urls.some((raw) => new URL(raw).searchParams.has('before'))).toBe(true);
    // No opportunistic join/activity filter loses quiet profiles or old posts.
    expect(fake.urls.some((raw) => new URL(raw).searchParams.has('since'))).toBe(false);
    const restart = await connector.backfill(
      { ...ctx, pieceStore: { 'discourse:lastCompletedAt': NOW } },
      null,
    );
    assertTransientPrivacy(restart);
    expect(restart.fragments.length).toBeGreaterThan(0);
  });
});
