import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  createSlackApiConnector,
  createSlackExportConnector,
  SlackApiConfig,
  SlackApiCursor,
  SlackExportConfig,
} from '../src/index.js';

it('re-reads only the labelled Slack timestamp, transiently', async () => {
  const body = randomBytes(40).toString('hex');
  const requests: URL[] = [];
  const connector = createSlackApiConnector({
    fetch: async (url) => {
      requests.push(new URL(String(url)));
      if (String(url).endsWith('conversations.info'))
        return Response.json({
          ok: true,
          channel: { id: 'C1', is_channel: true, is_private: false, is_archived: false },
        });
      return Response.json({ ok: true, messages: [{ ts: '1700000000.000001', text: body }] });
    },
  });
  const result = await connector.readActivityBodies?.(
    {
      connectionId: 'c',
      ingestRunId: 'eval',
      credentials: { token: 'test' },
      config: SlackApiConfig.parse({ pacing: 0 }),
      now: () => '2026-09-25T00:00:00Z',
    },
    [
      {
        externalId: 'msg:C1:1700000000.000001',
        payload: { channel: 'C1' },
        occurredAt: '2023-11-14T00:00:00Z',
      },
    ],
  );
  expect(requests.map((url) => url.pathname)).toEqual([
    '/api/conversations.info',
    '/api/conversations.history',
  ]);
  expect(result?.get('msg:C1:1700000000.000001') === body).toBe(true);
});
it('skips membership and body reads when a saved channel is now private', async () => {
  const calls: string[] = [];
  const connector = createSlackApiConnector({
    fetch: async (input) => {
      calls.push(new URL(String(input)).pathname);
      return Response.json({ ok: true, channel: { id: 'C1', is_channel: true, is_private: true } });
    },
  });
  const ctx = {
    connectionId: 'c',
    ingestRunId: 'run',
    credentials: { token: 'test' },
    config: SlackApiConfig.parse({ pacing: 0 }),
    now: () => '2026-09-25T00:00:00Z',
  };
  const page = await connector.backfill(
    ctx,
    SlackApiCursor.parse({
      stream: 'members',
      channels: [{ id: 'C1', name: 'old-name' }],
    }),
  );
  expect(page).toMatchObject({ activities: [], stats: { skippedChannels: 1 } });
  const bodies = await connector.readActivityBodies?.(ctx, [
    {
      externalId: 'msg:C1:1700000000.000001',
      payload: {},
      occurredAt: ctx.now(),
    },
  ]);
  expect(bodies?.size).toBe(0);
  expect(calls).toEqual(['/api/conversations.info', '/api/conversations.info']);
});

it('finds a labelled thread reply after a parent-only cursor page', async () => {
  const body = randomBytes(40).toString('hex');
  const requests: URL[] = [];
  const parameters: URLSearchParams[] = [];
  const connector = createSlackApiConnector({
    fetch: async (url, init) => {
      const request = new URL(String(url));
      if (request.pathname.endsWith('conversations.info'))
        return Response.json({
          ok: true,
          channel: { id: 'C1', is_channel: true, is_private: false, is_archived: false },
        });
      requests.push(request);
      const params = new URLSearchParams(String(init?.body));
      parameters.push(params);
      return params.has('cursor')
        ? Response.json({ ok: true, messages: [{ ts: '1700000001.000001', text: body }] })
        : Response.json({
            ok: true,
            messages: [{ ts: '1700000000.000001', text: 'parent, not the labelled event' }],
            response_metadata: { next_cursor: 'reply-page' },
          });
    },
  });
  const result = await connector.readActivityBodies?.(
    {
      connectionId: 'c',
      ingestRunId: 'eval',
      credentials: { token: 'test' },
      config: SlackApiConfig.parse({ pacing: 0 }),
      now: () => '2026-09-25T00:00:00Z',
    },
    [
      {
        externalId: 'msg:C1:1700000001.000001',
        payload: { channel: 'C1', thread_ts: '1700000000.000001' },
        occurredAt: '2023-11-14T00:00:01Z',
      },
    ],
  );
  expect(requests).toHaveLength(2);
  expect(requests.every((request) => request.pathname === '/api/conversations.replies')).toBe(true);
  expect(parameters[0]?.get('limit')).toBe('2');
  expect(parameters[1]?.get('cursor')).toBe('reply-page');
  expect(parameters.every((params) => params.get('oldest') === '1700000001.000001')).toBe(true);
  expect(result?.get('msg:C1:1700000001.000001') === body).toBe(true);
  expect(result?.size).toBe(1);
});
it.each([0, -1, 1])('finds export events at a UTC day offset of %s', async (offset) => {
  const wrapped = offset !== 0;
  const day = new Date(Date.UTC(2023, 10, 14 + offset)).toISOString().slice(0, 10);
  const body = randomBytes(40).toString('hex');
  const reads: string[] = [];
  let closed = false;
  const connector = createSlackExportConnector({
    openArchive: async () => ({
      binding: 'fixture',
      assertUnchanged: async () => undefined,
      root: '',
      files: [
        {
          name: 'support/2023-11-14.json',
          kind: 'messages',
          channel: 'support',
          day: '2023-11-14',
        },
        {
          name: `support/${day}.json`,
          kind: 'messages',
          channel: 'support',
          day,
        },
      ],
      readJson: async <T>(name: string) => {
        reads.push(name);
        const messages =
          name === `support/${day}.json`
            ? [null, 42, { ts: '1700000000.000001', text: body }]
            : [{ ts: 'different timestamp', text: 'not the selected event' }];
        return (wrapped ? { messages } : messages) as T;
      },
      close: async () => {
        closed = true;
      },
    }),
  });
  const result = await connector.readActivityBodies?.(
    {
      connectionId: 'c',
      ingestRunId: 'eval',
      credentials: {},
      config: SlackExportConfig.parse({ path: 'unused.zip' }),
      now: () => '2026-09-25T00:00:00Z',
    },
    [
      {
        externalId: 'msg:support:1700000000.000001',
        payload: { channel: 'support' },
        occurredAt: '2023-11-14T00:00:00Z',
      },
    ],
  );
  expect(reads).toEqual(
    offset === 0 ? ['support/2023-11-14.json'] : ['support/2023-11-14.json', `support/${day}.json`],
  );
  expect(closed).toBe(true);
  expect(result?.get('msg:support:1700000000.000001') === body).toBe(true);
});
