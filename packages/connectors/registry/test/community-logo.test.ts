import type { CommunityLogo, Connector } from '@ocmgr/core';
import { describe, expect, it, vi } from 'vitest';
import { createBettermodeConnector } from '../../bettermode/src/index.js';
import { createDevConnector } from '../../dev/src/index.js';
import { createDiscordConnector } from '../../discord/src/index.js';
import { createDiscourseConnector } from '../../discourse/src/index.js';
import { createFlarumConnector } from '../../flarum/src/index.js';
import { createGitHubConnector } from '../../github/src/index.js';
import { createLumaConnector } from '../../luma/src/index.js';
import { createMeetupConnector } from '../../meetup/src/index.js';
import { createSlackApiConnector } from '../../slack/src/index.js';
import { teamsConnector } from '../src/teams.js';

/** What a source answers about its own community, and the logo Datum reads from it. */
const { graph } = vi.hoisted(() => ({ graph: vi.fn<typeof fetch>() }));
vi.mock('@ocmgr/egress', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@ocmgr/egress')>()),
  fetchForKind: (kind: string) => (kind === 'teams' ? graph : fetch),
}));

interface Options {
  fetch: typeof fetch;
}
async function logoOf(
  // biome-ignore lint/suspicious/noExplicitAny: one table over ten config types.
  create: (options: Options) => Connector<any, any>,
  config: Record<string, unknown>,
  credentials: Record<string, string>,
  answer: unknown,
) {
  const urls: string[] = [];
  const connector = create({
    fetch: vi.fn(async (input, init) => {
      urls.push(String(input instanceof Request ? input.url : input));
      return Response.json(
        String(init?.body ?? '').includes('OcmgrToken')
          ? { data: { limitedToken: { accessToken: 'token' } } }
          : answer,
      );
    }),
  });
  const logo = await connector.logo?.({
    config: connector.configSchema.parse(config),
    credentials,
    connectionId: 'c',
    ingestRunId: 'logo',
    now: () => '2027-01-02T12:00:00.000Z',
    deferRateLimits: true,
  });
  return { logo, urls };
}

const GUILD = '123456789012345678';
const sources = {
  slack: [createSlackApiConnector, { teamId: 'T1' }, { token: 'xoxb-1' }],
  discord: [createDiscordConnector, { guildId: GUILD }, { token: 'bot' }],
  discourse: [
    createDiscourseConnector,
    { baseUrl: 'https://forum.example.com' },
    { apiKey: 'key', apiUsername: 'system' },
  ],
  flarum: [
    createFlarumConnector,
    { baseUrl: 'https://forum.example.com', version: '2.x', userId: '1' },
    { token: 'token' },
  ],
  dev: [createDevConnector, { organization: 'acme' }, { apiKey: 'key' }],
  luma: [createLumaConnector, {}, { apiKey: 'key' }],
  meetup: [createMeetupConnector, { urlname: 'acme' }, { accessToken: 'token' }],
  bettermode: [
    createBettermodeConnector,
    { networkId: 'n' },
    { clientId: 'client', clientSecret: 'secret', signingSecret: 'sign' },
  ],
  github: [createGitHubConnector, { org: 'acme' }, { token: 'ghp_1' }],
} as const;

const slackTeam = (icon: unknown, id = 'T1') => ({ ok: true, team: { id, icon } });
const cases: [keyof typeof sources, string, unknown, CommunityLogo | null][] = [
  [
    'slack',
    'the largest icon',
    slackTeam({ image_132: 'https://a.slack-edge.com/132.png', image_230: 'https://a/230.png' }),
    { url: 'https://a/230.png' },
  ],
  [
    'slack',
    'the next size when a larger icon is blank',
    slackTeam({ image_230: '   ', image_132: ' https://a/132.png ' }),
    { url: 'https://a/132.png' },
  ],
  [
    'slack',
    'nothing when Slack drew the icon',
    slackTeam({ image_default: true, image_230: 'https://a/230.png' }),
    null,
  ],
  ['slack', 'nothing for another team', slackTeam({ image_230: 'https://a/230.png' }, 'T2'), null],
  [
    'discord',
    'the server icon',
    { id: GUILD, icon: 'a_0f' },
    { url: `https://cdn.discordapp.com/icons/${GUILD}/a_0f.png?size=256` },
  ],
  ['discord', 'nothing without one', { id: GUILD, icon: null }, null],
  ['discord', 'nothing for a hash that is a path', { id: GUILD, icon: '../x' }, null],
  [
    'discourse',
    'the small logo, against the forum address',
    { logo_url: '/wide.png', logo_small_url: '/uploads/small.png' },
    { url: 'https://forum.example.com/uploads/small.png' },
  ],
  [
    'discourse',
    'the touch icon when the small logo is the stock sketch',
    {
      logo_small_url: '/images/discourse-logo-sketch-small.png',
      apple_touch_icon_url: 'https://cdn.example.com/icon.png',
    },
    { url: 'https://cdn.example.com/icon.png' },
  ],
  [
    'discourse',
    'nothing when both are the stock sketch, one of them resized',
    {
      logo_small_url: '/images/discourse-logo-sketch-small.png',
      apple_touch_icon_url:
        'https://cdn.example.com/optimized/1X/_129430568242d1b7f853bb13ebea28b3f6af4e7_2_180x180.png',
    },
    null,
  ],
  [
    'discourse',
    'the touch icon as the second choice',
    { logo_small_url: '/uploads/small.svg', apple_touch_icon_url: '/uploads/touch.png' },
    {
      url: 'https://forum.example.com/uploads/small.svg',
      fallbackUrl: 'https://forum.example.com/uploads/touch.png',
    },
  ],
  ['discourse', 'nothing for only a wordmark', { logo_url: '/wide.png' }, null],
  [
    'flarum',
    'the favicon',
    {
      data: {
        type: 'forums',
        id: '1',
        attributes: { faviconUrl: 'https://f/i.png', logoUrl: 'w' },
      },
    },
    { url: 'https://f/i.png' },
  ],
  ['flarum', 'nothing without one', { data: { type: 'forums', id: '1', attributes: {} } }, null],
  ['dev', 'the profile image', { profile_image: 'https://d/p.png' }, { url: 'https://d/p.png' }],
  ['dev', 'nothing without one', { profile_image: null }, null],
  [
    'luma',
    'the calendar picture',
    { avatar_url: 'https://l/a/x.png' },
    { url: 'https://l/a/x.png' },
  ],
  [
    'luma',
    'a custom image on a host named default',
    { avatar_url: 'https://default-cdn.example/custom/logo.png' },
    { url: 'https://default-cdn.example/custom/logo.png' },
  ],
  [
    'luma',
    'a custom image with default in its query string',
    { avatar_url: 'https://l/custom/logo.png?variant=default/regular' },
    { url: 'https://l/custom/logo.png?variant=default/regular' },
  ],
  ['luma', 'nothing for a stock one', { avatar_url: 'https://l/avatars-default/a.png' }, null],
  [
    'meetup',
    'the group photo',
    { data: { groupByUrlname: { keyGroupPhoto: { id: '9', baseUrl: 'https://m/images' } } } },
    { url: 'https://m/images/9/676x380.jpg' },
  ],
  ['meetup', 'nothing without one', { data: { groupByUrlname: { keyGroupPhoto: null } } }, null],
  [
    'bettermode',
    'the favicon before the wordmark',
    {
      data: { network: { id: 'n', favicon: { url: 'https://b/f' }, logo: { url: 'https://b/l' } } },
    },
    { url: 'https://b/f' },
  ],
  [
    'bettermode',
    'the logo when the favicon URL is null',
    { data: { network: { id: 'n', favicon: { url: null }, logo: { url: 'https://b/l' } } } },
    { url: 'https://b/l' },
  ],
  [
    'bettermode',
    'the logo when the favicon is blank',
    { data: { network: { id: 'n', favicon: { url: '  ' }, logo: { url: ' https://b/l ' } } } },
    { url: 'https://b/l' },
  ],
  [
    'bettermode',
    'nothing when both images are blank',
    { data: { network: { id: 'n', favicon: { url: '' }, logo: { url: ' ' } } } },
    null,
  ],
  [
    'bettermode',
    'the logo when that is all there is',
    { data: { network: { id: 'n', favicon: {}, logo: { url: 'https://b/l' } } } },
    { url: 'https://b/l' },
  ],
  [
    'github',
    'the avatar, which may be a generated one',
    { avatar_url: 'https://g/u/1' },
    { url: 'https://g/u/1', maybeIdenticon: true },
  ],
];

describe('the logo a source has for its community', () => {
  it.each(cases)('%s: %s', async (source, _what, answer, expected) => {
    const [create, config, credentials] = sources[source];
    const { logo } = await logoOf(create as never, config, credentials, answer);
    expect(logo).toEqual(expected);
  });

  it('refuses a Bettermode network the connection is not for', async () => {
    const [create, config, credentials] = sources.bettermode;
    await expect(
      logoOf(create as never, config, credentials, {
        data: { network: { id: 'other', favicon: { url: 'https://b/f' } } },
      }),
    ).rejects.toThrow();
  });

  const teams = () =>
    teamsConnector.logo?.({
      config: {
        tenantId: '12345678-1234-4000-9000-123456789012',
        teamId: '12345678-1234-4000-9000-123456789013',
      },
      credentials: { access_token: 'grant' },
      connectionId: 'c',
      ingestRunId: 'logo',
      now: () => '2027-01-02T12:00:00.000Z',
    } as never);
  it('reads the bytes of a Teams picture, which has no public address', async () => {
    graph.mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3])));
    expect(await teams()).toEqual({ bytes: Buffer.from([1, 2, 3]) });
    expect(String(graph.mock.lastCall?.[0])).toMatch(/\/photo\/\$value$/);
  });
  it('treats a Teams 404 as no picture', async () => {
    graph.mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect(await teams()).toBeNull();
  });
  it.each([403, 503])(
    'treats a Teams %i as a failure, not as a removed picture',
    async (status) => {
      graph.mockResolvedValueOnce(new Response(null, { status }));
      await expect(teams()).rejects.toMatchObject({ code: `teams_http_${status}` });
    },
  );
  it('treats a Discourse refusal as a failure', async () => {
    const connector = createDiscourseConnector({
      fetch: async () => new Response('{}', { status: 403 }),
    });
    await expect(
      connector.logo?.({
        config: connector.configSchema.parse(sources.discourse[1]),
        credentials: sources.discourse[2],
        connectionId: 'c',
        ingestRunId: 'logo',
        now: () => '2027-01-02T12:00:00.000Z',
      }),
    ).rejects.toThrow();
  });
});
