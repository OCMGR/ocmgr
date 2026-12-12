import { describe, expect, it } from 'vitest';
import { channelInfo } from '../src/api-parse.js';
import { parseEvent } from '../src/webhook.js';

describe('Slack network collection visibility', () => {
  it.each([
    { is_private: true, is_channel: true },
    { is_private: false, is_channel: false, is_im: true },
    { is_private: false, is_channel: false, is_mpim: true },
    {},
  ])('excludes private, direct and unknown channel metadata: %j', (flags) => {
    expect(channelInfo({ id: 'C1', ...flags })).toBeNull();
  });
  it.each(['group', 'im', 'mpim'])(
    'drops %s message webhooks before producing activity',
    (channel_type) => {
      const page = parseEvent(
        { connectionId: 'conn', ingestRunId: 'run', now: () => '2026-10-25T00:00:00Z' },
        {
          type: 'event_callback',
          team_id: 'T1',
          event: {
            type: 'message',
            channel: 'C1',
            channel_type,
            user: 'U1',
            ts: '1792886400.000001',
            thread_ts: '1792886400.000000',
          },
        },
        { storeMessageText: false, teamId: 'T1' },
      );
      expect(page.activities).toEqual([]);
    },
  );
  it('admits only an explicitly public channel', () => {
    expect(channelInfo({ id: 'C1', is_private: false, is_channel: true })).not.toBeNull();
  });
});

it('classifies export messages from public manifests only, even when DM import is enabled', async () => {
  const { createSlackExportConnector, SlackExportConfig, classify } = await import(
    '../src/index.js'
  );
  const message = [
    { type: 'message', user: 'U1', ts: '1792886400.000001', thread_ts: '1792886400.000000' },
  ];
  const data: Record<string, unknown> = {
    'users.json': [],
    'channels.json': [{ id: 'C1', name: 'public' }],
    'groups.json': [{ id: 'G1', name: 'private' }],
    'public/2026-10-25.json': message,
    'private/2026-10-25.json': message,
    'D0123456/2026-10-25.json': message,
  };
  const connector = createSlackExportConnector({
    openArchive: async () => ({
      root: '',
      binding: 'fixture',
      assertUnchanged: async () => {},
      close: async () => {},
      files: Object.keys(data).flatMap((name) => {
        const file = classify('', name);
        return file ? [file] : [];
      }),
      readJson: async <T>(name: string) => data[name] as T,
    }),
  });
  const page = await connector.backfill(
    {
      connectionId: 'conn',
      ingestRunId: 'run',
      now: () => '2026-10-25T00:00:00Z',
      credentials: {},
      config: SlackExportConfig.parse({ path: 'fixture.zip', includeDms: true }),
    },
    null,
  );
  const messages = page.activities.filter((a) => a.type === 'message');
  expect(messages).toHaveLength(3);
  expect(messages.map((a) => a.payload.networkVisibility)).toEqual([
    'public',
    undefined,
    undefined,
  ]);
});
