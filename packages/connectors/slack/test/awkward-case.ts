import {
  type Case,
  collect,
  context,
  page,
  type Row,
  replay,
  request,
} from '../../registry/test/awkward.js';
import {
  classify,
  createSlackApiConnector,
  createSlackExportConnector,
  SlackApiConfig,
  SlackExportConfig,
} from '../src/index.js';
import { fakeSlack } from './fake-slack.js';

const users = (rows: Row[]) =>
  rows.map((r) => ({
    id: `U${r.author}`,
    is_bot: false,
    team_id: 'T0ACME',
    name: `user${r.author}`,
    real_name: r.name,
    profile: { title: r.title, display_name: r.fallback, image_192: r.url },
  }));
const messages = (rows: Row[]) =>
  rows.map((r) => ({ type: 'message', ts: r.seconds, user: `U${r.author}`, text: r.text }));
const channel = { id: 'C0GENERAL', name: 'general', is_channel: true, is_private: false };
export default [
  {
    kind: 'slack',
    name: true,
    title: true,
    fallback: true,
    read({ rows, size }) {
      const fake = fakeSlack();
      const history = replay<Response>();
      fake.history[channel.id] = messages(rows);
      const fetch: typeof globalThis.fetch = async (input, init) => {
        const method = new URL(String(input)).pathname.split('/').at(-1);
        const params = new URLSearchParams(String(init?.body));
        if (method === 'users.list')
          return Response.json({ ok: true, members: page(users(rows), rows.length, 1) });
        if (method === 'conversations.history' && !params.get('oldest')) {
          const n = Number(params.get('cursor') || 1);
          const more = n * size < rows.length;
          return history(method, Object.fromEntries(params), () =>
            Response.json({
              ok: true,
              messages: page(messages(rows), size, n),
              has_more: more,
              response_metadata: { next_cursor: more ? String(n + 1) : '' },
            }),
          ).clone();
        }
        if (method === 'users.info')
          return Response.json({
            ok: true,
            user: users(rows).find((u) => u.id === params.get('user')),
          });
        if (method === 'conversations.members') return Response.json({ ok: true, members: [] });
        return fake.fetch(input, init);
      };
      const config = SlackApiConfig.parse({
        pacing: 0,
        teamId: 'T0ACME',
        channels: [channel.id],
        history: true,
        messagesPerPage: size,
      });
      return collect(
        createSlackApiConnector({ fetch, sleep: async () => {} }),
        context(config, { token: 'xoxb-test' }),
        messages(rows).map((m) =>
          request({
            type: 'event_callback',
            event_id: `Ev${m.user}`,
            team_id: 'T0ACME',
            event: { ...m, channel: channel.id, channel_type: 'channel' },
          }),
        ),
      );
    },
  },
  {
    kind: 'slack-export',
    trustsPage: 'The connector reads files from a fixed archive, with no remote list to replay.',
    gaps: { full: 'A file has every row.' },
    name: true,
    title: true,
    fallback: true,
    read({ rows, size }) {
      const contents: Record<string, unknown> = {
        'users.json': users(rows),
        'channels.json': [channel],
      };
      for (let i = 0; i * size < rows.length; i++)
        contents[`general/2026-02-2${i}.json`] = messages(page(rows, size, i + 1));
      const connector = createSlackExportConnector({
        openArchive: async () => ({
          root: '',
          binding: 'test',
          files: Object.keys(contents).flatMap((name) => classify('', name) ?? []),
          readJson: async <T>(name: string) => contents[name] as T,
          assertUnchanged: async () => {},
          close: async () => {},
        }),
      });
      return collect(
        connector,
        context(SlackExportConfig.parse({ path: 'example.zip', filesPerPage: 1 })),
      );
    },
  },
] satisfies Case[];
