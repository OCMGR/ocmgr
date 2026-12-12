import type { ConnectorContext } from '@ocmgr/core';
import { describe, expect, it } from 'vitest';
import { CircleChat, chatActivity } from '../src/chat.js';
import { CircleClient } from '../src/client.js';
import { CircleConfig, CircleCursor, STATE_KEY, scope } from '../src/config.js';
import { createCircleConnector } from '../src/index.js';

const uuid = '78491644-48b5-4c66-9248-fb4287e5dcf9';
const at = '2026-11-01T09:00:00.000Z';
function message(id: number, member = 2, parent: number | null = null) {
  return {
    id,
    chat_room_uuid: uuid,
    parent_message_id: parent,
    sent_at: at,
    sender: {
      id: 999,
      community_member_id: member,
      name: 'DO NOT RETAIN',
      email: 'private@example.test',
    },
    body: 'PRIVATE CHAT TEXT',
    rich_text_body: { body: 'PRIVATE RICH TEXT' },
    reactions: [{ emoji: 'heart', count: 2 }],
    in_review: false,
    replies_count: parent === null && id === 60 ? 1 : 0,
    chat_thread_id: id === 60 || parent === 60 ? 50 : null,
  };
}
function fixture() {
  let now = Date.parse('2026-11-01T10:00:00Z');
  const ctx: ConnectorContext<CircleConfig> = {
    connectionId: '00000000-0000-4000-8000-000000000001',
    ingestRunId: '00000000-0000-4000-8000-000000000002',
    config: CircleConfig.parse({
      communityId: '1',
      monthlyRequestBudget: 1000,
      headlessMemberId: '2',
      chatAccessCheck: { spaceId: '10', roomUuid: uuid, threadId: '50' },
      chatEnabled: true,
      posts: false,
      comments: false,
      events: false,
      pageSize: 2,
    }),
    credentials: { token: 'synthetic-admin', headlessAuthToken: 'synthetic-headless' },
    now: () => new Date(now).toISOString(),
  };
  const room: Record<string, unknown> = { uuid, chat_room_kind: 'group_chat' };
  const thread = {
    id: 50,
    parent_message: message(60),
    replies: [message(61, 3, 60)],
    chat_room: { kind: 'group_chat', embedded_space: { id: 10 }, lesson: null },
  };
  let page: Record<string, unknown> = {
    has_previous_page: true,
    records: [message(60), message(70)],
  };
  const requests: URL[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    requests.push(url);
    now += 1000;
    const p = url.pathname;
    if (p.endsWith('/headless/auth_token')) {
      expect(init?.method).toBe('POST');
      expect(JSON.parse(String(init?.body))).toEqual({ community_member_id: 2 });
      return Response.json({
        access_token: 'synthetic-member',
        access_token_expires_at: '2026-11-01T11:00:00Z',
        community_member_id: 2,
        community_id: 1,
      });
    }
    expect(init?.method ?? 'GET').toBe('GET');
    if (p.endsWith('/community')) return Response.json({ id: 1 });
    if (p.endsWith('/community_members/2'))
      return Response.json({ id: 2, user_id: 30, community_id: 1 });
    if (p.endsWith('/community_members/3'))
      return Response.json({ id: 3, user_id: 40, community_id: 1 });
    if (p.endsWith('/community_member'))
      return Response.json({ id: 2, user_id: 30, roles: { admin: true } });
    if (p.endsWith('/spaces/10'))
      return Response.json({ id: 10, community_id: 1, space_type: 'chat' });
    if (p.endsWith(`/messages/${uuid}`)) return Response.json({ chat_room: room });
    if (p.endsWith('/chat_threads/50')) return Response.json(thread);
    if (p.endsWith('/chat_room_messages')) return Response.json(page);
    if (p.endsWith('/community_members'))
      return Response.json({
        page: 1,
        per_page: 2,
        has_next_page: false,
        records: [
          { id: 2, user_id: 30, community_id: 1, updated_at: at, name: 'Synthetic owner' },
          { id: 3, user_id: 40, community_id: 1, updated_at: at, name: 'Synthetic student' },
        ],
      });
    throw new Error(`Unexpected test request ${p}`);
  }) as typeof globalThis.fetch;
  const chat = new CircleChat(ctx, new CircleClient(ctx, { fetch }));
  return {
    ctx,
    room,
    thread,
    requests,
    fetch,
    chat,
    setPage: (value: Record<string, unknown>) => {
      page = value;
    },
  };
}

describe('explicitly selected Circle chat collection', () => {
  it('is disabled by default and requires a selected room plus fixed admin', () => {
    expect(CircleConfig.parse({ communityId: '1', monthlyRequestBudget: 100 }).chatEnabled).toBe(
      false,
    );
    expect(() =>
      CircleConfig.parse({ communityId: '1', monthlyRequestBudget: 100, chatEnabled: true }),
    ).toThrow('Select a Circle chat space');
    const f = fixture();
    expect(() => CircleConfig.parse({ ...f.ctx.config, chatAccessCheck: undefined })).toThrow(
      'Select a Circle chat space',
    );
    expect(
      CircleConfig.parse({ ...f.ctx.config, chatEnabled: false, chatAccessCheck: undefined })
        .chatEnabled,
    ).toBe(false);
    expect(scope(f.ctx.config)).not.toBe(scope({ ...f.ctx.config, chatEnabled: false }));
  });
  it('uses current fixed-admin/space/thread binding before the selected-room page', async () => {
    const f = fixture();
    const batch = await f.chat.messages();
    expect(batch.threads).toEqual([{ threadId: '50', rootId: '60' }]);
    expect(batch.nextReference).toBe('60');
    const last = f.requests.at(-1);
    if (!last) throw new Error('missing test request');
    expect(last.pathname).toBe(`/api/headless/v1/messages/${uuid}/chat_room_messages`);
    expect(Object.fromEntries(last.searchParams)).toEqual({
      previous_per_page: '2',
      next_per_page: '0',
    });
    expect(f.requests.map((u) => u.pathname)).toEqual([
      '/api/admin/v2/community_members/2',
      '/api/v1/headless/auth_token',
      '/api/headless/v1/community_member',
      '/api/headless/v1/spaces/10',
      `/api/headless/v1/messages/${uuid}`,
      '/api/headless/v1/chat_threads/50',
      last.pathname,
    ]);
    expect(f.requests.some((u) => /mark_as_read|unread|participants/.test(u.pathname))).toBe(false);
  });
  it.each(['missing', 'wrong-space', 'direct', 'contradiction'] as const)(
    'does not read messages after %s binding',
    async (failure) => {
      const f = fixture();
      if (failure === 'missing')
        delete (f.thread.chat_room as Record<string, unknown>).embedded_space;
      if (failure === 'wrong-space') f.thread.chat_room.embedded_space.id = 11;
      if (failure === 'direct') f.thread.chat_room.kind = 'direct';
      if (failure === 'contradiction') f.room.community_id = 2;
      await expect(f.chat.messages()).rejects.toThrow('binding');
      expect(f.requests.some((u) => u.pathname.endsWith('/chat_room_messages'))).toBe(false);
    },
  );
  it('walks backwards past an inclusive anchor and refuses a repeated page', async () => {
    const f = fixture();
    f.setPage({ has_previous_page: true, records: [message(50), message(60)] });
    const page = await f.chat.messages('60');
    expect(page.records.map((r) => r.id)).toEqual([50]);
    expect(page.nextReference).toBe('50');
    expect(f.requests.at(-1)?.searchParams.get('id')).toBe('60');
    f.setPage({ has_previous_page: true, records: [message(60)] });
    await expect(f.chat.messages('60')).rejects.toThrow('did not advance');
  });
  it('rejects foreign-room records and duplicate message IDs', async () => {
    const f = fixture();
    f.setPage({
      has_previous_page: false,
      records: [{ ...message(60), chat_room_uuid: 'another' }],
    });
    await expect(f.chat.messages()).rejects.toThrow('another chat room');
    f.setPage({ has_previous_page: false, records: [message(60), message(60)] });
    await expect(f.chat.messages()).rejects.toThrow('repeated chat message');
  });
  it('checks every reply and reports incomplete snapshots instead of inventing pagination', async () => {
    const f = fixture();
    expect((await f.chat.thread('50', '60')).records).toHaveLength(2);
    f.thread.parent_message.replies_count = 5;
    expect((await f.chat.thread('50', '60')).warnings[0]).toContain('partial or unknown');
    const invalid = f.thread.replies[0];
    if (!invalid) throw new Error('missing test reply');
    invalid.parent_message_id = 70;
    await expect(f.chat.thread('50', '60')).rejects.toThrow('outside the selected chat thread');
  });
  it('omits moderated roots and replies and retains no text or profile data', async () => {
    const f = fixture();
    const root = chatActivity(f.ctx, message(60), '30');
    const reply = chatActivity(f.ctx, message(61, 3, 60), '40');
    if (!root || !reply) throw new Error('missing test activity');
    expect(root.payload.thread_ref).toBe('circle:chat:60');
    expect(reply.payload.thread_ref).toBe(root.payload.thread_ref);
    expect(reply.context).toMatchObject({
      response: { kind: 'reply', targetContentKey: 'chat-message:60' },
    });
    expect(reply.identityExternalId).toBe('1:user:40');
    expect(reply.occurredAt).toBe(at);
    expect(JSON.stringify([root, reply])).not.toMatch(
      /PRIVATE|DO NOT RETAIN|private@example|reactions|999/,
    );
    expect(chatActivity(f.ctx, { ...message(61), in_review: true }, '30')).toBeNull();
    expect(chatActivity(f.ctx, { ...message(61), sent_at: null }, '30')).toBeNull();
    f.thread.parent_message.in_review = true;
    expect((await f.chat.thread('50', '60')).records).toEqual([]);
  });
  it('leaves moderated chat out of a page, so it is not reported as an unusable record', async () => {
    const f = fixture();
    const connector = createCircleConnector({ fetch: f.fetch });
    f.setPage({
      has_previous_page: false,
      records: [
        { ...message(62), in_review: true },
        { ...message(61), deleted_at: at },
        message(60),
      ],
    });
    expect((await f.chat.messages()).records.map((record) => record.id)).toEqual([60]);
    f.thread.replies = [
      message(61, 3, 60),
      { ...message(63, 3, 60), in_review: true },
      { ...message(64, 3, 60), deleted_at: at } as ReturnType<typeof message>,
    ];
    expect((await f.chat.thread('50', '60')).records.map((record) => record.id)).toEqual([60, 61]);
    const skipped: number[] = [];
    let cursor: CircleCursor | null = null;
    for (let n = 0; n < 10; n++) {
      const page = await connector.backfill(f.ctx, cursor);
      skipped.push(page.stats.skipped ?? 0);
      f.ctx.pieceStore = page.pieceStore ?? {};
      cursor = page.nextCursor;
      if (cursor === null) break;
    }
    expect(cursor).toBeNull();
    expect(skipped.every((count) => count === 0)).toBe(true);
  });

  it('runs the complete selected-room phase after members and replays stable source IDs', async () => {
    const f = fixture();
    const connector = createCircleConnector({ fetch: f.fetch });
    f.setPage({ has_previous_page: false, records: [message(60)] });
    const collect = async () => {
      let cursor: CircleCursor | null = null;
      const events = [];
      for (let n = 0; n < 10; n++) {
        const page = await connector.backfill(f.ctx, cursor);
        events.push(...page.activities);
        f.ctx.pieceStore = page.pieceStore ?? {};
        cursor = page.nextCursor;
        if (cursor === null) break;
      }
      expect(cursor).toBeNull();
      return events;
    };
    const first = await collect(),
      repeated = await collect();
    expect([...new Set(first.map((a) => a.externalId))]).toEqual([
      '1:chat-message:60',
      '1:chat-message:61',
    ]);
    expect(repeated.map((a) => [a.externalId, a.occurredAt])).toEqual(
      first.map((a) => [a.externalId, a.occurredAt]),
    );
    expect(JSON.stringify(f.ctx.pieceStore)).not.toMatch(/PRIVATE|DO NOT RETAIN|synthetic-member/);
  });
  it('hydrates sender namespaces in separate Admin-only steps, never impersonating the sender', async () => {
    const f = fixture();
    f.ctx.pieceStore = {
      [STATE_KEY]: { communityId: '1', memberUsers: {}, memberOrder: [], unresolvedMembers: [] },
    };
    f.setPage({ has_previous_page: false, records: [message(70, 3)] });
    const connector = createCircleConnector({ fetch: f.fetch });
    const first = await connector.backfill(
      f.ctx,
      CircleCursor.parse({ scope: scope(f.ctx.config), phase: 'chat-messages', page: 1 }),
    );
    expect(first.nextCursor).toMatchObject({ phase: 'chat-member', chatPendingMemberIds: ['3'] });
    f.ctx.pieceStore = first.pieceStore ?? {};
    const lookup = await connector.backfill(f.ctx, first.nextCursor);
    expect(lookup.fragments).toEqual([]);
    expect(f.requests.at(-1)?.pathname).toBe('/api/admin/v2/community_members/3');
    f.ctx.pieceStore = lookup.pieceStore ?? {};
    const done = await connector.backfill(f.ctx, lookup.nextCursor);
    expect(done.activities[0]?.identityExternalId).toBe('1:user:40');
  });
});
