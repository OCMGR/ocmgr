import { buildOrganisationMessage, buildRoutingMessage, runDiscover } from '@ocmgr/engine';
import { describe, expect, it, vi } from 'vitest';
import {
  checkRoutingDestination,
  connectorForConnection,
  describeConnector,
  posterFor,
} from '../src/index.js';
import { createTeamsPoster, teamsBody, teamsConnector } from '../src/teams.js';

const { request } = vi.hoisted(() => ({ request: vi.fn<typeof fetch>() }));
vi.mock('@ocmgr/egress', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@ocmgr/egress')>()),
  fetchForKind: (kind: string) => (kind === 'teams' ? request : fetch),
}));
const tenantId = '12345678-1234-4000-9000-123456789012';
const teamId = '12345678-1234-4000-9000-123456789013';
const userId = '12345678-1234-4000-9000-123456789014';
const sender = '12345678-1234-4000-9000-123456789015';
const row = { id: 'conn', kind: 'generic', config: { connector: 'teams', tenantId, teamId } };
const channelId = '19:general_123@thread.tacv2';
const credentials = {
  access_token: 'fixture-grant',
  scope:
    'User.Read Channel.ReadBasic.All TeamMember.Read.All ChannelMessage.Send Chat.ReadWrite ChannelMessage.ReadWrite',
};
const ctx = {
  config: { tenantId, teamId },
  credentials,
  connectionId: 'conn',
  ingestRunId: 'run',
  now: () => new Date().toISOString(),
};
const person = { userId, displayName: 'Ada', email: 'ada@example.com', roles: [] };
const members = {
  value: [person, { ...person, userId: sender, roles: ['guest'] }, { ...person, tenantId: sender }],
};
const message = buildRoutingMessage({
  member: {
    id: 'member',
    name: 'Ada <at>All</at>',
    firstSeen: '2025-11-11T18:27:44.595Z',
    identities: [],
  },
  event: {
    source: 'github',
    type: 'issue_opened',
    title: '<img> & "quoted"',
    url: 'https://example.org/?k=one&x=two',
    occurredAt: '2026-09-15T12:00:00Z',
  },
  footer: 'Sent by Alex',
});
const base = `https://graph.microsoft.com/v1.0/teams/${teamId}`;
const reply = (data: unknown) => request.mockResolvedValueOnce(Response.json(data));

describe('Teams routing', () => {
  it('keeps literal dimensions and backticks in linked and unlinked activity titles', () => {
    const title = 'Volume 5*8*7 and `units`';
    for (const link of [{}, { url: 'https://example.org/activity' }]) {
      const event = {
        ...link,
        source: 'github',
        type: 'issue',
        title,
        occurredAt: '2026-09-15T12:00:00Z',
      };
      const member = { id: '1', name: 'Ada', identities: [{ source: 'slack', handle: 'ada' }] };
      const card = teamsBody(buildRoutingMessage({ member, event })).body.content;
      expect(card).toContain('<strong>Ada</strong>');
      expect(card).toContain('<code>slack:ada</code>');
      expect(card).toContain(title);
      const org = teamsBody(
        buildOrganisationMessage({
          organisation: { id: '1', name: 'Lattice', members: 1 },
          contributors: [],
          latest: event,
        }),
      ).body.content;
      expect(org).toContain('<strong>Latest activity</strong>');
      expect(org).toContain(title);
    }
  });

  it('uses directory-scoped OAuth and refuses missing write grants', async () => {
    expect(describeConnector('teams', 'https://datum.example')?.auth).toMatchObject({
      kind: 'oauth2',
      pkce: 'S256',
      refresh: 'standard',
    });
    expect(connectorForConnection(row)).toBe(teamsConnector);
    expect(await checkRoutingDestination(row, {}, credentials)).toMatchObject({
      hasChatWrite: true,
      hasImWrite: true,
    });
    expect(
      await checkRoutingDestination(row, {}, { ...credentials, scope: 'ChannelMessage.Send' }),
    ).toMatchObject({ hasChatWrite: true, hasImWrite: false });
    expect(posterFor(row, {}, {})).toHaveProperty('skip');
    expect(teamsConnector.configSchema.safeParse({ tenantId: '../common', teamId }).success).toBe(
      false,
    );
  });
  it('identifies the actual team when the grant permits it', async () => {
    request.mockReset();
    reply({ value: [{ id: channelId, displayName: 'General' }] });
    reply({ displayName: 'Community Inc.' });
    const result = await runDiscover(row, teamsConnector, {
      ...credentials,
      scope: 'Channel.ReadBasic.All Team.ReadBasic.All',
    });
    expect(result.details.team).toEqual({ name: 'Community Inc.' });
    expect(request.mock.calls[1]?.[0]).toBe(`${base}?$select=displayName`);
  });

  it('still lists channels when the team name lookup is refused', async () => {
    request.mockReset();
    reply({ value: [{ id: channelId, displayName: 'General' }] });
    request.mockResolvedValueOnce(new Response(null, { status: 403 }));
    const result = await runDiscover(row, teamsConnector, {
      ...credentials,
      scope: 'Channel.ReadBasic.All https://graph.microsoft.com/Team.ReadBasic.All',
    });
    expect(request.mock.calls[1]?.[0]).toBe(`${base}?$select=displayName`);
    expect(result.details.team).toBeUndefined();
    expect(result.targets).toEqual([expect.objectContaining({ id: channelId, name: 'General' })]);
  });

  it('does not ask for the team name on a grant from before Team.ReadBasic.All', async () => {
    request.mockReset();
    reply({ value: [{ id: channelId, displayName: 'General' }] });
    const result = await runDiscover(row, teamsConnector, {
      ...credentials,
      scope: 'Channel.ReadBasic.All',
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(result.details.team).toBeUndefined();
  });

  it('merges overlapping discovery pages by ID and keeps archived channels unavailable', async () => {
    request.mockReset();
    const otherChannel = '19:second@thread.tacv2';
    const colleague = 'abcdef01-1234-4000-9000-123456789021';
    const unnamed = 'abcdef01-1234-4000-9000-123456789022';
    const withheld = 'abcdef01-1234-4000-9000-123456789023';
    reply({
      value: [
        { id: channelId, displayName: 'General', isArchived: false },
        { id: otherChannel, displayName: null, isArchived: true },
      ],
      '@odata.nextLink': `${base}/channels?page=2`,
    });
    reply({
      value: [
        { id: channelId, displayName: 'General', isArchived: true },
        { id: otherChannel, displayName: 'Support', isArchived: false },
      ],
    });
    reply({ id: sender });
    reply({
      value: [
        person,
        { ...person, userId: colleague.toUpperCase() },
        { ...person, userId: unnamed, displayName: ` ${unnamed.toUpperCase()} ` },
        { ...person, userId: withheld },
      ],
      '@odata.nextLink': `${base}/members?page=2`,
    });
    reply({
      value: [
        { ...person, userId: colleague },
        { ...person, userId: withheld },
      ],
    });
    const result = await runDiscover(row, teamsConnector, credentials, {
      canDirectMessage: async (ids) => {
        expect(ids).toEqual([userId, colleague, withheld]);
        return new Set([userId, colleague]);
      },
    });
    expect(result.targets).toMatchObject([
      { kind: 'user', id: userId, name: 'Ada' },
      { kind: 'user', id: colleague, name: 'Ada' },
      { kind: 'channel', id: channelId, name: 'General', selectable: false, note: 'archived' },
      { kind: 'channel', id: otherChannel, name: 'Support', selectable: false, note: 'archived' },
    ]);
    expect(result.details.usersWithheld).toBe(1);
  });
  it('paginates the roster, excludes guests, and does not expose emails or nonstaff in discovery', async () => {
    request.mockReset();
    const nonStaff = '12345678-1234-4000-9000-000000000016';
    reply({
      value: [
        { id: channelId, displayName: 'General' },
        { id: '19:unset@thread.tacv2', displayName: '  ' },
      ],
    });
    reply({ id: sender });
    reply({
      value: [
        ...members.value,
        { ...person, userId: sender },
        { ...person, userId: teamId, displayName: null },
      ],
      '@odata.nextLink': `${base}/members?$skiptoken=abc`,
    });
    reply({ value: [{ ...person, userId: nonStaff, email: 'other@example.net' }] });
    const connector = connectorForConnection(row);
    if (!connector) throw Error('missing Teams');
    const result = await runDiscover(row, connector, credentials, {
      canDirectMessage: async (ids) => {
        expect(ids).toEqual([userId, nonStaff]);
        return new Set([userId]);
      },
    });
    expect(result.targets).toMatchObject([
      { id: userId, name: 'Ada', kind: 'user' },
      { id: channelId, kind: 'channel', selectable: true },
    ]);
    expect(JSON.stringify(result)).not.toContain('@example');
    expect(result.details).toMatchObject({ usersWithheld: 1, tenantId, teamId });
    reply(members);
    const page = await teamsConnector.backfill(ctx, null);
    expect(page.fragments).toMatchObject([
      { field: 'name', externalId: userId },
      { field: 'email', verified: false },
    ]);
    expect(page.activities).toEqual([]);
    await expect(
      teamsConnector.backfill(ctx, 'https://example.org/steal?token=abc'),
    ).rejects.toMatchObject({ code: 'teams_invalid_cursor' });
    expect(request).toHaveBeenCalledTimes(5);
  });
  it('posts escaped, linked cards, preserves the receipt for edits and uses the final preparation hook', async () => {
    request.mockReset();
    reply({ id: '12345' });
    request.mockResolvedValueOnce(new Response(null, { status: 204 }));
    const result = posterFor(row, {}, credentials);
    if ('skip' in result) throw Error('missing poster');
    const poster = result.poster;
    const receipt = await poster.post({ ...message, channelId });
    expect(receipt).toEqual({ channelId, ts: '12345' });
    const path = `${base}/channels/${encodeURIComponent(channelId)}/messages`;
    expect(request).toHaveBeenCalledWith(
      path,
      expect.objectContaining({ method: 'POST', redirect: 'error' }),
    );
    const content = JSON.parse(String(request.mock.calls[0]?.[1]?.body)).body.content;
    expect(content).toContain('&lt;at&gt;All&lt;/at&gt;');
    expect(content).toContain('href="https://example.org/?k=one&amp;x=two"');
    expect(content).toContain('Sent by Alex');
    expect(content).toContain('first seen 11 Nov 2025');
    expect(content).toContain('15 Sept 2026 at 12:00 UTC');
    expect(content).not.toContain('T18:27:44');
    expect(content).not.toMatch(/<img|<!date|<at>/);
    await poster.update(receipt, { channelId, ...message });
    expect(request).toHaveBeenLastCalledWith(
      `${path}/12345`,
      expect.objectContaining({ method: 'PATCH' }),
    );
    await expect(
      poster.postPrepared?.(channelId, async () => {
        throw Error('erased');
      }),
    ).rejects.toThrow('erased');
    expect(request).toHaveBeenCalledTimes(2);
  });
  it('checks membership even on cached and edited DMs, and rejects raw chat IDs', async () => {
    request.mockReset();
    const poster = createTeamsPoster(row.config, credentials, request);
    const chat = '19:private@unq.gbl.spaces';
    await expect(poster.post({ ...message, channelId: chat })).rejects.toMatchObject({
      code: 'teams_invalid_channel',
    });
    reply(members);
    reply({ id: sender });
    reply({ id: chat, chatType: 'oneOnOne' });
    const destination = await poster.openDirectMessage?.(userId);
    if (!destination) throw Error('missing conversation');
    reply(members);
    reply({ id: '12345' });
    const receipt = await poster.post({ ...message, channelId: destination });
    expect(request).toHaveBeenLastCalledWith(
      `https://graph.microsoft.com/v1.0/chats/${encodeURIComponent(chat)}/messages`,
      expect.objectContaining({ method: 'POST' }),
    );
    reply({ value: [] });
    await expect(
      poster.update(receipt, { ...message, channelId: destination }),
    ).rejects.toMatchObject({ code: 'teams_not_member' });
    expect(request).toHaveBeenCalledTimes(6);
  });
  it('requires a distinct recipient before creating a one-on-one chat', async () => {
    request.mockReset();
    reply(members);
    reply({ id: userId });
    const poster = createTeamsPoster(row.config, credentials, request);
    await expect(poster.openDirectMessage?.(userId)).rejects.toMatchObject({
      code: 'teams_self_dm',
    });
    expect(request).toHaveBeenCalledTimes(2);
  });
  it.each([
    [401, false],
    [429, true],
    [503, true],
    [403, false],
    [404, false],
  ])('classifies HTTP %i without returning provider bodies', async (status, retryable) => {
    request
      .mockReset()
      .mockResolvedValueOnce(
        new Response('private-response', { status, headers: { 'Retry-After': '19' } }),
      );
    const poster = createTeamsPoster(row.config, credentials, request);
    await expect(poster.post({ ...message, channelId })).rejects.toMatchObject({
      retryable,
      message: expect.not.stringContaining('private-response'),
      ...(status === 429 ? { retryAfterSeconds: 19 } : {}),
    });
  });
});

it('renders organisation cards with links to Datum', () => {
  const card = buildOrganisationMessage({
    organisation: { id: '1', name: 'Acme', members: 2 },
    organisationUrl: 'https://datum.example/organisations/1',
    contributors: ['Alex'],
  });
  const { body } = teamsBody(card);
  expect(body.content).toContain('https://datum.example/organisations/1');
  expect(body.content).toContain('Alex');
});

it('keeps the Teams retry delay when response cleanup fails', async () => {
  const cancel = vi.fn(async () => {
    throw new Error('stream closed');
  });
  request.mockReset().mockResolvedValueOnce(
    new Response(new ReadableStream({ cancel }), {
      status: 429,
      headers: { 'Retry-After': '19' },
    }),
  );
  const poster = createTeamsPoster(row.config, credentials, request);
  await expect(poster.post({ ...message, channelId })).rejects.toMatchObject({
    code: 'ratelimited',
    retryAfterSeconds: 19,
  });
  expect(cancel).toHaveBeenCalledOnce();
});
