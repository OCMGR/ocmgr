import type { ConnectorContext } from '@ocmgr/core';
import { describe, expect, it } from 'vitest';
import { CircleChatAccess } from '../src/chat-access.js';
import { CircleClient } from '../src/client.js';
import { CircleConfig, scope } from '../src/config.js';
import { createCircleConnector } from '../src/index.js';

const uuid = '78491644-48b5-4c66-9248-fb4287e5dcf9';
function fixture() {
  let now = Date.parse('2026-11-01T10:00:00Z');
  const ctx: ConnectorContext<CircleConfig> = {
    connectionId: '00000000-0000-4000-8000-000000000001',
    ingestRunId: '00000000-0000-4000-8000-000000000002',
    config: CircleConfig.parse({
      communityId: '1',
      monthlyRequestBudget: 100,
      headlessMemberId: '2',
      chatAccessCheck: { spaceId: '10', roomUuid: uuid },
    }),
    credentials: { token: 'synthetic-admin', headlessAuthToken: 'synthetic-headless' },
    now: () => new Date(now).toISOString(),
  };
  const room = {
    id: 9,
    uuid,
    chat_room_kind: 'group_chat',
    community_id: 1,
    is_embedded: true,
    parent_type: 'Space',
    parent_id: 10,
    last_message: { body: 'private preview', sender: { email: 'private@example.test' } },
    other_participants_preview: ['private profile'],
  };
  const replies: unknown[] = [
    { id: 2, user_id: 30, community_id: 1 },
    {
      access_token: 'synthetic-member',
      access_token_expires_at: '2026-11-01T11:00:00Z',
      community_member_id: 2,
      community_id: 1,
    },
    { id: 2, user_id: 30, roles: { admin: true } },
    { id: 10, community_id: 1, space_type: 'chat' },
    { chat_room: room },
  ];
  const requests: { path: string; method: string; body: string | undefined }[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({
      path: new URL(String(input)).pathname,
      method: init?.method ?? 'GET',
      body: init?.body as string | undefined,
    });
    now += 1000;
    return Response.json(replies.shift());
  }) as typeof globalThis.fetch;
  const api = new CircleClient(ctx, { fetch });
  return { ctx, room, replies, requests, fetch, api, check: new CircleChatAccess(ctx, api) };
}

function threadFixture() {
  const f = fixture();
  if (!f.ctx.config.chatAccessCheck) throw new Error('missing fixture selection');
  f.ctx.config.chatAccessCheck.threadId = '50';
  for (const field of ['community_id', 'is_embedded', 'parent_type', 'parent_id'])
    delete (f.room as Record<string, unknown>)[field];
  const thread = {
    id: 50,
    parent_message: {
      id: 60,
      chat_room_uuid: uuid,
      body: 'private root',
      sender: { email: 'private@example.test' },
    },
    replies: [{ body: 'private reply' }],
    chat_room: {
      kind: 'group_chat',
      embedded_space: { id: 10, host: 'untrusted.invalid' },
      lesson: null,
    },
  };
  f.replies.push(thread);
  return { ...f, thread };
}

describe('selected Circle chat metadata diagnostic', () => {
  it('checks fixed actor, selected community/space and only the named room; returns no previews', async () => {
    const f = fixture();
    const result = await f.check.check();
    expect(result).toEqual({
      spaceId: '10',
      roomUuid: uuid,
      status: 'verified',
      roomMatches: true,
      communityMatches: true,
      spaceMatches: true,
      embedded: true,
      groupChat: true,
    });
    expect(f.requests.map((r) => r.path)).toEqual([
      '/api/admin/v2/community_members/2',
      '/api/v1/headless/auth_token',
      '/api/headless/v1/community_member',
      '/api/headless/v1/spaces/10',
      `/api/headless/v1/messages/${uuid}`,
    ]);
    expect(f.requests.filter((r) => r.method !== 'GET')).toEqual([
      { path: '/api/v1/headless/auth_token', method: 'POST', body: '{"community_member_id":2}' },
    ]);
    expect(JSON.stringify(result)).not.toMatch(/private|synthetic|last_message|participants|email/);
  });

  it.each(['community_id', 'is_embedded', 'parent_type', 'parent_id'])(
    'reports missing %s as unsupported without guessing from group_chat',
    async (field) => {
      const f = fixture();
      delete (f.room as Record<string, unknown>)[field];
      expect(await f.check.check()).toMatchObject({ status: 'unsupported' });
      expect(f.requests).toHaveLength(5);
    },
  );

  it.each([
    { uuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
    { community_id: 9 },
    { parent_type: 'LiveRoom' },
    { parent_id: 11 },
    { is_embedded: false },
    { chat_room_kind: 'direct' },
  ])('refuses mismatched binding %j', async (change) => {
    const f = fixture();
    Object.assign(f.room, change);
    expect(await f.check.check()).toMatchObject({ status: 'mismatch' });
    expect(f.requests).toHaveLength(5);
  });

  it.each([
    [0, { id: 2, user_id: 30, community_id: 9 }],
    [
      1,
      {
        access_token: 'secret',
        access_token_expires_at: '2026-11-01T11:00:00Z',
        community_member_id: 3,
        community_id: 1,
      },
    ],
    [2, { id: 2, user_id: 30, roles: { admin: false } }],
    [3, { id: 10, community_id: 9, space_type: 'chat' }],
    [3, { id: 11, community_id: 1, space_type: 'chat' }],
    [3, { id: 10, community_id: 1, space_type: 'course' }],
  ] as const)(
    'does not read room metadata if actor or selected space check %s fails',
    async (index, response) => {
      const f = fixture();
      f.replies[index] = response;
      await expect(f.check.check()).rejects.toThrow();
      expect(f.requests.some((r) => r.path.includes('/messages/'))).toBe(false);
    },
  );

  it('does not authorize inbox enumeration, message reads, thread reads or another named room', async () => {
    const f = fixture();
    for (const path of [
      'messages',
      `messages/${uuid}/chat_room_messages`,
      'chat_threads/1',
      'messages/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    ])
      await expect(f.api.headlessGet(path, 'synthetic-member')).rejects.toThrow();
    expect(f.requests).toHaveLength(0);
  });

  it('exposes unsupported status through ordinary verification and never enables import', async () => {
    const f = fixture();
    delete (f.room as Record<string, unknown>).community_id;
    f.replies.unshift({ id: 1, name: 'Test community' });
    const result = await createCircleConnector({ fetch: f.fetch }).verify(f.ctx);
    expect(result).toMatchObject({
      ok: false,
      details: {
        headless: 'verified',
        chatIngestionEnabled: false,
        chatAccess: { status: 'unsupported' },
      },
    });
    expect(result.message).toContain('No chat is imported');
    expect(JSON.stringify(result)).not.toMatch(/private|synthetic|last_message|participants/);
    expect(f.requests).toHaveLength(6);
  });

  it('requires a fixed actor and keeps the same actor scope when only the diagnostic changes', () => {
    const f = fixture();
    expect(() => CircleConfig.parse({ ...f.ctx.config, headlessMemberId: undefined })).toThrow();
    expect(scope(f.ctx.config)).toBe(
      scope(CircleConfig.parse({ ...f.ctx.config, chatAccessCheck: undefined })),
    );
  });

  it('uses only a selected documented thread to bind the room to the independently verified space', async () => {
    const f = threadFixture();
    const result = await f.check.check();
    expect(result).toMatchObject({
      status: 'verified',
      bindingSource: 'thread',
      threadId: '50',
      threadMatches: true,
      roomMatches: true,
      spaceMatches: true,
      communityMatches: true,
      embedded: true,
      groupChat: true,
    });
    expect(f.requests).toHaveLength(6);
    expect(f.requests.at(-1)?.path).toBe('/api/headless/v1/chat_threads/50');
    expect(f.requests.filter((r) => r.method !== 'GET')).toHaveLength(1);
    expect(JSON.stringify(result)).not.toMatch(/private|untrusted|body|replies|sender|email/);
  });

  it('reports verified thread binding without enabling chat ingestion', async () => {
    const f = threadFixture();
    f.replies.unshift({ id: 1, name: 'Test community' });
    const result = await createCircleConnector({ fetch: f.fetch }).verify(f.ctx);
    expect(result).toMatchObject({
      ok: true,
      details: {
        chatIngestionEnabled: false,
        chatAccess: { status: 'verified', bindingSource: 'thread' },
      },
    });
    expect(JSON.stringify(result)).not.toMatch(/private|body|replies|sender|email/);
  });

  it.each([
    { id: 51 },
    { parent_message: { chat_room_uuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } },
    { chat_room: { kind: 'direct', embedded_space: { id: 10 } } },
    { chat_room: { kind: 'group_chat', embedded_space: { id: 11 } } },
    { chat_room: { kind: 'group_chat', embedded_space: null } },
    { chat_room: { kind: 'group_chat', embedded_space: { id: 10 }, lesson: { id: 99 } } },
  ])('rejects a contradictory selected-thread binding %j', async (change) => {
    const f = threadFixture();
    Object.assign(f.thread, change);
    expect(await f.check.check()).toMatchObject({ status: 'mismatch' });
  });

  it.each([
    { id: undefined },
    { parent_message: {} },
    { chat_room: { kind: 'group_chat' } },
    { chat_room: { kind: 'group_chat', embedded_space: {} } },
  ])('does not infer missing thread bindings %j', async (change) => {
    const f = threadFixture();
    Object.assign(f.thread, change);
    expect(await f.check.check()).toMatchObject({ status: 'unsupported' });
  });

  it.each([
    { community_id: 9 },
    { parent_id: 99 },
    { parent_type: 'LiveRoom' },
    { is_embedded: false },
    { chat_room_kind: 'direct' },
  ])('never uses a thread to override contradictory room metadata %j', async (change) => {
    const f = threadFixture();
    Object.assign(f.room, change);
    expect(await f.check.check()).toMatchObject({ status: 'mismatch' });
    expect(f.requests).toHaveLength(5);
  });

  it('refuses another thread, thread enumeration and read-marking even when a thread is selected', async () => {
    const f = threadFixture();
    for (const path of [
      'chat_threads',
      'chat_threads/51',
      'chat_threads/50/mark_as_read',
      'chat_threads/50?other=1',
    ])
      await expect(f.api.headlessGet(path, 'synthetic-member')).rejects.toThrow();
    expect(f.requests).toHaveLength(0);
  });

  it('requires the fallback request budget before authentication', async () => {
    const f = threadFixture();
    f.ctx.config.monthlyRequestBudget = 6; // floor(90%) is five, below the six-call operation.
    await expect(f.check.check()).rejects.toThrow('budget');
    expect(f.requests).toHaveLength(0);
  });
});
