import { schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  getInbound,
  listInbound,
  processInbound,
  recordInbound,
  replayInbound,
} from '../src/inbound.js';
import { previewTransaction } from '../src/preview.js';

describe.skipIf(databaseUrl() === null)('Provider intake inspection credential boundary', () => {
  let t: TestDatabase;
  let workspace: string;
  let slack: string;
  let bettermode: string;
  let generic: string;
  beforeAll(async () => {
    t = await freshDatabase();
    workspace = await seedWorkspace(t.system);
    await t.db.tenant(workspace, async (tx) => {
      slack = await seedConnection(tx, 'slack');
      await tx
        .update(schema.connections)
        .set({ config: { teamId: 'T_TEST', includeArchived: true } })
        .where(eq(schema.connections.id, slack));
      bettermode = await seedConnection(tx, 'bettermode');
      generic = await seedConnection(tx, 'generic');
      await tx.update(schema.workspaceSettings).set({
        privacy: { events_include_personal_data: true },
      });
    });
  });
  afterAll(async () => t?.close());
  const run = <T>(fn: (tx: import('@ocmgr/db').TenantTx) => Promise<T>) =>
    t.db.tenant(workspace, fn);

  it('retains selected Bettermode posts and members while hiding excluded spaces and anonymous or unpublished authors', async () => {
    const post = {
      spaceId: 'b',
      status: 'PUBLISHED',
      publishedAt: '2026-11-20',
      isAnonymous: false,
    };
    const received = await run(async (tx) => {
      const id = await seedConnection(tx, 'bettermode');
      const select = (spaceIds: string[]) =>
        tx
          .update(schema.connections)
          .set({ config: { networkId: 'Network-Ab', spaceIds } })
          .where(eq(schema.connections.id, id));
      const receive = async (name: string, object: unknown, networkId = 'Network-Ab') =>
        (
          await recordInbound(tx, {
            connectionId: id,
            verified: true,
            raw: Buffer.from(
              JSON.stringify({ type: 'SUBSCRIPTION', networkId, data: { name, object } }),
            ),
          })
        ).inbound_event_id;
      await select(['a', 'b']);
      expect(
        (await getInbound(tx, await receive('member.updated', { id: 'member' }, 'network-ab')))
          .redacted,
      ).toBe(true);
      const earlier = await receive('post.published', post);
      const reply = await receive('post.published', {
        ...post,
        spaceId: 'a',
        repliedTo: { id: 'parent', spaceId: 'b', isAnonymous: false, createdById: 'parent-author' },
      });
      expect(JSON.stringify(await getInbound(tx, reply))).toContain('parent-author');
      await select(['a']);
      expect(JSON.stringify(await getInbound(tx, reply))).not.toContain('parent-author');
      const copy = await replayInbound(tx, reply);
      expect(JSON.stringify((await getInbound(tx, copy.inbound_event_id)).payload)).not.toContain(
        'parent-author',
      );
      for (const [name, object] of [
        ['reaction.added', { spaceId: 'b' }],
        ['space_membership.created', { spaceId: 'b' }],
        ['post.published', { ...post, spaceId: 'a', isAnonymous: true }],
        ['post.published', { ...post, spaceId: 'a', status: 'DRAFT' }],
        ['post.created', { ...post, spaceId: 'a' }],
      ] as const) {
        const receipt = await receive(name, object);
        expect(await getInbound(tx, receipt)).toMatchObject({
          redacted: true,
          status: 'ignored',
          payloadVisible: false,
        });
      }
      expect(
        (await getInbound(tx, await receive('member.updated', { spaceId: 'b' }))).payloadVisible,
      ).toBe(true);
      expect(
        (await getInbound(tx, await receive('post.published', { ...post, spaceId: 'a' })))
          .payloadVisible,
      ).toBe(true);
      return earlier;
    });
    expect((await run((tx) => getInbound(tx, received))).payloadVisible).toBe(false);
    const replay = await run((tx) => replayInbound(tx, received));
    expect((await run((tx) => getInbound(tx, replay.inbound_event_id))).redacted).toBe(true);
    expect(await processInbound(t.db, workspace, received)).toBeNull();
    expect((await run((tx) => getInbound(tx, received))).redacted).toBe(true);
  });

  it('checks Circle attendance selection and pinned HubSpot portals before inspecting or replaying references', async () => {
    for (const kind of ['circle', 'generic'] as const) {
      const receipt = await run(async (tx) => {
        const id = await seedConnection(tx, kind);
        const configure = (selected: boolean) =>
          tx
            .update(schema.connections)
            .set({
              config:
                kind === 'circle'
                  ? {
                      communityId: '42',
                      attendanceEvents: selected ? [{ eventId: '30', spaceId: '20' }] : [],
                    }
                  : { connector: 'piece:hubspot', ...(selected ? {} : { hubspotPortalId: '42' }) },
            })
            .where(eq(schema.connections.id, id));
        await configure(true);
        const body =
          kind === 'circle'
            ? {
                type: 'live_event_ended',
                data: { community_id: 42, event_id: 30, space_id: 20, community_member_id: 5 },
              }
            : [{ objectId: 10, portalId: 15 }];
        const { inbound_event_id } = await recordInbound(tx, {
          connectionId: id,
          raw: Buffer.from(JSON.stringify(body)),
          verified: true,
        });
        expect((await getInbound(tx, inbound_event_id)).payloadVisible).toBe(true);
        await configure(false);
        expect((await getInbound(tx, inbound_event_id)).payloadVisible).toBe(false);
        const replay = await replayInbound(tx, inbound_event_id);
        expect((await getInbound(tx, replay.inbound_event_id)).redacted).toBe(true);
        return inbound_event_id;
      });
      expect(await processInbound(t.db, workspace, receipt)).toBeNull();
    }
  });

  it('confirms Slack channel names before inspection and checks the current team and selection again', async () => {
    const received = await run(async (tx) => {
      const id = await seedConnection(tx, 'slack');
      const configure = (channels: string[], teamId = 'T_SELECTED') =>
        tx
          .update(schema.connections)
          .set({ config: { channels, teamId } })
          .where(eq(schema.connections.id, id));
      await configure(['general']);
      const receive = async (channel: string) =>
        (
          await recordInbound(tx, {
            connectionId: id,
            verified: true,
            raw: Buffer.from(
              JSON.stringify({
                type: 'event_callback',
                team_id: 'T_SELECTED',
                event: { type: 'message', channel_type: 'channel', channel },
              }),
            ),
          })
        ).inbound_event_id;
      const allowed = await receive('C_GENERAL'),
        excluded = await receive('C_OTHER');
      expect((await getInbound(tx, allowed)).payloadVisible).toBe(false);
      return { id, allowed, excluded };
    });
    await processInbound(t.db, workspace, received.excluded, async () => ({
      page: { fragments: [], activities: [], discardUnselectedChannel: true },
    }));
    await processInbound(t.db, workspace, received.allowed, async () => ({
      page: { fragments: [], activities: [], confirmedSlackChannel: true },
    }));
    await run(async (tx) => {
      expect((await getInbound(tx, received.excluded)).redacted).toBe(true);
      expect((await getInbound(tx, received.allowed)).payloadVisible).toBe(true);
      await tx
        .update(schema.connections)
        .set({ config: { teamId: 'T_SELECTED', channels: ['other'] } })
        .where(eq(schema.connections.id, received.id));
      expect((await getInbound(tx, received.allowed)).payloadVisible).toBe(false);
      await tx
        .update(schema.connections)
        .set({ config: { teamId: 'T_REPLACED', channels: ['C_GENERAL'] } })
        .where(eq(schema.connections.id, received.id));
      const replay = await replayInbound(tx, received.allowed);
      expect((await getInbound(tx, replay.inbound_event_id)).redacted).toBe(true);
    });
  });

  it.each([{ channels: undefined }, { channels: ['C_GENERAL'] }])(
    'requires current Slack archive selection evidence when channels are $channels',
    async ({ channels }) => {
      const id = await run((tx) => seedConnection(tx, 'slack'));
      const select = (includeArchived: boolean) =>
        run((tx) =>
          tx
            .update(schema.connections)
            .set({
              config: { teamId: 'T_SELECTED', ...(channels ? { channels } : {}), includeArchived },
            })
            .where(eq(schema.connections.id, id)),
        );
      await select(true);
      const received = await run((tx) =>
        recordInbound(tx, {
          connectionId: id,
          verified: true,
          raw: Buffer.from(
            JSON.stringify({
              type: 'event_callback',
              team_id: 'T_SELECTED',
              event: { type: 'message', channel_type: 'channel', channel: 'C_GENERAL' },
            }),
          ),
        }),
      );
      const confirm = (receipt: string) =>
        processInbound(t.db, workspace, receipt, async () => ({
          page: { fragments: [], activities: [], confirmedSlackChannel: true },
        }));
      await confirm(received.inbound_event_id);
      const inspect = (receipt: string) => run((tx) => getInbound(tx, receipt));
      expect((await inspect(received.inbound_event_id)).payloadVisible).toBe(true);
      await select(false);
      expect((await inspect(received.inbound_event_id)).payloadVisible).toBe(false);
      const replay = await run((tx) => replayInbound(tx, received.inbound_event_id));
      expect((await inspect(replay.inbound_event_id)).payloadVisible).toBe(false);
      await confirm(replay.inbound_event_id);
      expect((await inspect(replay.inbound_event_id)).payloadVisible).toBe(true);
    },
  );

  it('keeps Slack profile updates inside the current deactivated-member selection', async () => {
    await run(async (tx) => {
      const id = await seedConnection(tx, 'slack');
      const select = (includeDeleted: boolean) =>
        tx
          .update(schema.connections)
          .set({ config: { teamId: 'T_TEST', includeDeleted } })
          .where(eq(schema.connections.id, id));
      const receive = async (deleted: boolean) =>
        (
          await recordInbound(tx, {
            connectionId: id,
            verified: true,
            raw: Buffer.from(
              JSON.stringify({
                type: 'event_callback',
                team_id: 'T_TEST',
                event: {
                  type: 'user_change',
                  user: { id: 'U_TEST', deleted, profile: { email: 'member@example.test' } },
                },
              }),
            ),
          })
        ).inbound_event_id;
      await select(true);
      const prior = await receive(true);
      expect((await getInbound(tx, prior)).payloadVisible).toBe(true);
      await select(false);
      expect((await getInbound(tx, prior)).payloadVisible).toBe(false);
      const replay = await replayInbound(tx, prior);
      expect((await getInbound(tx, replay.inbound_event_id)).redacted).toBe(true);
      expect((await getInbound(tx, await receive(false))).payloadVisible).toBe(true);
    });
  });

  it.each(['instance', 'personal'])(
    'applies the current Calendly host selection to %s receipts admitted under organisation scope',
    async (app) => {
      const user = 'https://api.calendly.com/users/selected';
      const colleague = 'https://api.calendly.com/users/colleague';
      const config = { connector: 'piece:calendly', ...(app === 'instance' ? { app } : {}), user };
      const saved = await run(async (tx) => {
        const id = await seedConnection(tx, 'generic');
        await tx
          .update(schema.connections)
          .set({ config: { ...config, scope: 'organization' } })
          .where(eq(schema.connections.id, id));
        const receive = async (host: string) =>
          recordInbound(tx, {
            connectionId: id,
            verified: true,
            headers: { 'x-ocmgr-calendly-verified': '1' },
            raw: Buffer.from(
              JSON.stringify({
                event: 'invitee.created',
                created_by: user,
                payload: { scheduled_event: { event_memberships: [{ user: host }] } },
              }),
            ),
          });
        const other = await receive(colleague);
        const selected = await receive(user);
        expect((await getInbound(tx, other.inbound_event_id)).payloadVisible).toBe(true);
        await tx
          .update(schema.connections)
          .set({ config: { ...config, scope: 'user' } })
          .where(eq(schema.connections.id, id));
        return { other: other.inbound_event_id, selected: selected.inbound_event_id };
      });
      expect(await run((tx) => getInbound(tx, saved.other))).toMatchObject({
        payloadVisible: false,
        sizeBytes: null,
      });
      const listed = (await run((tx) => listInbound(tx))).events;
      expect(listed.find((row) => row.id === saved.other)).toMatchObject({ sizeBytes: null });
      expect(listed.find((row) => row.id === saved.selected)?.sizeBytes).toBeGreaterThan(0);
      const replay = await run((tx) => replayInbound(tx, saved.other));
      expect(await run((tx) => getInbound(tx, replay.inbound_event_id))).toMatchObject({
        status: 'ignored',
        redacted: true,
      });
      expect(await processInbound(t.db, workspace, saved.other)).toBeNull();
      expect(await run((tx) => getInbound(tx, saved.other))).toMatchObject({
        status: 'ignored',
        redacted: true,
      });
      expect((await run((tx) => getInbound(tx, saved.selected))).payloadVisible).toBe(true);
      const selectedReplay = await run((tx) => replayInbound(tx, saved.selected));
      expect(await run((tx) => getInbound(tx, selectedReplay.inbound_event_id))).toMatchObject({
        payloadVisible: true,
        redacted: false,
      });
    },
  );

  it.each([true, false])(
    'withholds a legacy GitHub receipt from a previous installation (raw=%s)',
    async (raw) => {
      const github = await run(async (tx) => {
        const id = await seedConnection(tx, 'github');
        await tx
          .update(schema.connections)
          .set({ config: { org: 'example', installation_id: 42 } })
          .where(eq(schema.connections.id, id));
        return id;
      });
      const payload = { installation: { id: 40 }, repository: { full_name: 'example/docs' } };
      const headers = { 'x-github-event': 'push' };
      const [row] = await run((tx) =>
        tx
          .insert(schema.inboundEvents)
          .values({
            connectionId: github,
            providerEventId: 'before-reinstall',
            verified: true,
            headers,
            ...(raw ? { rawPayload: Buffer.from(JSON.stringify(payload)) } : { payload }),
          })
          .returning({ id: schema.inboundEvents.id }),
      );
      if (!row) throw new Error('Expected a legacy GitHub receipt');
      expect(await run((tx) => getInbound(tx, row.id))).toMatchObject({
        payloadVisible: false,
        sizeBytes: null,
      });
      const current = await run((tx) =>
        recordInbound(tx, {
          connectionId: github,
          verified: true,
          headers,
          raw: Buffer.from(JSON.stringify({ ...payload, installation: { id: 42 } })),
        }),
      );
      const listed = (await run((tx) => listInbound(tx, { connection: github }))).events;
      expect(listed.find((item) => item.id === row.id)).toMatchObject({
        sizeBytes: null,
        eventType: null,
      });
      expect(listed.find((item) => item.id === current.inbound_event_id)).toMatchObject({
        sizeBytes: expect.any(Number),
        eventType: 'push',
      });
      const replay = await run((tx) => replayInbound(tx, row.id));
      expect(await run((tx) => getInbound(tx, replay.inbound_event_id))).toMatchObject({
        status: 'ignored',
        redacted: true,
      });
      expect(await processInbound(t.db, workspace, row.id)).toBeNull();
      expect(await run((tx) => getInbound(tx, row.id))).toMatchObject({
        status: 'ignored',
        redacted: true,
      });
    },
  );

  it.each([false, true])(
    'drops private Slack receipt content, including older rows (raw=%s)',
    async (raw) => {
      const payload = {
        type: 'event_callback',
        event: {
          type: 'message',
          channel_type: 'group',
          text: raw ? 'private\u0000text' : 'private text',
        },
      };
      const bytes = Buffer.from(JSON.stringify(payload));
      const receipt = await run((tx) =>
        recordInbound(tx, { connectionId: slack, raw: bytes, verified: true }),
      );
      const [stored] = await run((tx) =>
        tx
          .select()
          .from(schema.inboundEvents)
          .where(eq(schema.inboundEvents.id, receipt.inbound_event_id)),
      );
      expect(stored).toMatchObject({ status: 'ignored', payload: null, rawPayload: null });
      const [old] = await run((tx) =>
        tx
          .insert(schema.inboundEvents)
          .values({
            connectionId: slack,
            providerEventId: `legacy-private-${raw}`,
            verified: true,
            ...(raw ? { rawPayload: bytes } : { payload }),
          })
          .returning({ id: schema.inboundEvents.id }),
      );
      if (!old) throw new Error('Expected a legacy receipt');
      const inspected = await run((tx) => getInbound(tx, old.id));
      expect(inspected.payloadVisible).toBe(false);
      expect(inspected).not.toHaveProperty('rawPayload');
      expect(inspected).not.toHaveProperty('payload');
      const replay = await run((tx) => replayInbound(tx, old.id));
      expect(await run((tx) => getInbound(tx, replay.inbound_event_id))).toMatchObject({
        status: 'ignored',
        redacted: true,
        payloadVisible: false,
      });
      await processInbound(t.db, workspace, old.id);
      expect(await run((tx) => getInbound(tx, old.id))).toMatchObject({
        status: 'ignored',
        redacted: true,
        payloadVisible: false,
      });
    },
  );

  it('hides unclassified Slack channel receipts and erases confirmed private events', async () => {
    const payload = {
      type: 'event_callback',
      team_id: 'T_TEST',
      event: {
        type: 'reaction_added',
        item: { type: 'message', channel: 'C123', ts: '1700000000.0' },
        reaction: 'wave',
      },
    };
    const receipt = await run((tx) =>
      recordInbound(tx, {
        connectionId: slack,
        raw: Buffer.from(JSON.stringify(payload)),
        verified: true,
      }),
    );
    const replay = await run((tx) => replayInbound(tx, receipt.inbound_event_id));
    for (const id of [receipt.inbound_event_id, replay.inbound_event_id]) {
      const pending = await run((tx) => getInbound(tx, id));
      expect(pending).toMatchObject({ payloadVisible: false, redacted: false });
      expect(pending).not.toHaveProperty('payload');
      await processInbound(t.db, workspace, id, async () => ({
        page: { activities: [], fragments: [], discardPrivateContent: true },
      }));
      expect(await run((tx) => getInbound(tx, id))).toMatchObject({
        payloadVisible: false,
        redacted: true,
        status: 'ignored',
      });
    }
  });

  it.each(['user_badge_granted', 'user_badge_revoked'])(
    'stores only the Discourse grant fields for %s',
    async (event) => {
      const connectionId = await run((tx) => seedConnection(tx, 'discourse'));
      const grant = { id: 31, badge_id: 5, user_id: 12, granted_at: '2024-03-01T10:00:00Z' };
      const receive = (raw: string) =>
        run((tx) =>
          recordInbound(tx, {
            connectionId,
            raw: Buffer.from(raw),
            headers: { 'x-discourse-event': event },
            verified: true,
            rememberDelivery: true,
          }),
        );
      const stored = (id: string) =>
        run(async (tx) => {
          const e = schema.inboundEvents;
          return (
            await tx
              .select({ payload: e.payload, rawPayload: e.rawPayload })
              .from(e)
              .where(eq(e.id, id))
          )[0];
        });
      for (const extra of ['text', 'raw\0']) {
        const raw = JSON.stringify({
          extra,
          user_badge: { ...grant, granted_by_id: 2, post_id: 3, post_number: 4, topic_id: 5 },
        });
        const receipt = await receive(raw);
        expect(receipt.duplicate).toBe(false);
        expect((await receive(raw)).duplicate).toBe(true);
        expect(await stored(receipt.inbound_event_id)).toEqual({
          payload: { user_badge: grant },
          rawPayload: null,
        });
      }
      expect(await stored((await receive('{bad')).inbound_event_id)).toEqual({
        payload: {},
        rawPayload: null,
      });
    },
  );

  it('discards the transport copy of a like on a Discourse whisper', async () => {
    const discourse = await run((tx) => seedConnection(tx, 'discourse'));
    const receipt = await run((tx) =>
      recordInbound(tx, {
        connectionId: discourse,
        raw: Buffer.from(
          JSON.stringify({ like: { post: { post_type: 4, raw: 'staff discussion' } } }),
        ),
        verified: true,
      }),
    );
    expect(await run((tx) => getInbound(tx, receipt.inbound_event_id))).toMatchObject({
      status: 'ignored',
      redacted: true,
      payloadVisible: false,
    });
  });

  it.each([false, true])(
    'redacts Bettermode invitation tokens without changing replay (raw=%s)',
    async (raw) => {
      const marker = `synthetic-invitation-credential-${raw}`;
      const payload = {
        type: 'SUBSCRIPTION',
        data: {
          name: 'member.created',
          with: { invitationToken: marker },
          object: { id: 'member-test', name: raw ? 'Test\u0000member' : 'Test member' },
        },
      };
      const bytes = Buffer.from(JSON.stringify(payload));
      const receipt = await run((tx) =>
        recordInbound(tx, { connectionId: bettermode, raw: bytes, verified: true }),
      );
      const before = await run((tx) => listInbound(tx));
      await previewTransaction(run, (tx) => replayInbound(tx, receipt.inbound_event_id));
      expect(await run((tx) => listInbound(tx))).toEqual(before);
      const replay = await run((tx) => replayInbound(tx, receipt.inbound_event_id));
      for (const id of [receipt.inbound_event_id, replay.inbound_event_id]) {
        const detail = await run((tx) => getInbound(tx, id));
        const body = raw
          ? JSON.parse(Buffer.from(detail.rawPayload ?? '', 'base64').toString())
          : detail.payload;
        expect(body).toEqual({
          ...payload,
          data: { ...payload.data, with: { invitationToken: '[REDACTED]' } },
        });
        expect(JSON.stringify(detail)).not.toContain(marker);
        const [stored] = await run((tx) =>
          tx.select().from(schema.inboundEvents).where(eq(schema.inboundEvents.id, id)),
        );
        if (raw) expect(stored?.rawPayload).toEqual(bytes);
        else expect(stored?.payload).toEqual(payload);
      }
      const malformed = await run((tx) =>
        recordInbound(tx, {
          connectionId: bettermode,
          raw: Buffer.from('{"invitationToken":"synthetic-broken",'),
          verified: true,
        }),
      );
      const detail = await run((tx) => getInbound(tx, malformed.inbound_event_id));
      expect(detail.payload).toBe(
        '[REDACTED: malformed Bettermode payload cannot be safely displayed.]',
      );
      expect(detail).not.toHaveProperty('rawPayload');
    },
  );

  it.each([false, true])(
    'redacts JSON and raw JSON, retaining replay bytes (raw=%s)',
    async (raw) => {
      const marker = `synthetic-verification-credential-${raw}`;
      const payload = {
        type: 'event_callback',
        token: marker,
        team_id: 'T_TEST',
        event_id: `synthetic-${raw}`,
        event: {
          type: 'message',
          channel: 'C_TEST',
          channel_type: 'channel',
          user: 'U_TEST',
          text: raw ? 'ordinary text\u0000 with a NUL' : 'ordinary text',
          nested: [{ access_token: marker, useful: 7 }],
        },
      };
      const bytes = Buffer.from(JSON.stringify(payload));
      const receipt = await run((tx) =>
        recordInbound(tx, {
          connectionId: slack,
          raw: bytes,
          verified: true,
          headers: { 'x-slack-request-timestamp': '1700000000', authorization: marker },
        }),
      );
      const inspected = await run((tx) => getInbound(tx, receipt.inbound_event_id));
      expect(inspected.payloadVisible).toBe(true);
      const body = raw
        ? JSON.parse(Buffer.from(inspected.rawPayload ?? '', 'base64').toString())
        : inspected.payload;
      expect(body).toEqual({
        ...payload,
        token: '[REDACTED]',
        event: { ...payload.event, nested: [{ access_token: '[REDACTED]', useful: 7 }] },
      });
      expect(JSON.stringify(inspected)).not.toContain(marker);
      expect(inspected.headers).toEqual({ 'x-slack-request-timestamp': '1700000000' });
      const before = await run((tx) => listInbound(tx));
      await previewTransaction(run, (tx) => replayInbound(tx, receipt.inbound_event_id));
      expect(await run((tx) => listInbound(tx))).toEqual(before);
      const replay = await run((tx) => replayInbound(tx, receipt.inbound_event_id));
      for (const id of [receipt.inbound_event_id, replay.inbound_event_id]) {
        const [stored] = await run((tx) =>
          tx.select().from(schema.inboundEvents).where(eq(schema.inboundEvents.id, id)),
        );
        if (raw) expect(stored?.rawPayload).toEqual(bytes);
        else expect(stored?.payload).toEqual(payload);
        const detail = await run((tx) => getInbound(tx, id));
        const output = raw
          ? Buffer.from(detail.rawPayload ?? '', 'base64').toString()
          : JSON.stringify(detail.payload);
        expect(output).not.toContain(marker);
      }
    },
  );

  it('withholds malformed Slack bytes while preserving other providers and privacy opt-in', async () => {
    const bytes = Buffer.from('{"token":"synthetic-malformed-secret",');
    const receipt = await run((tx) =>
      recordInbound(tx, { connectionId: slack, raw: bytes, verified: true }),
    );
    const detail = await run((tx) => getInbound(tx, receipt.inbound_event_id));
    expect(detail).toMatchObject({
      payloadVisible: true,
      redacted: false,
      payload: '[REDACTED: malformed Slack payload cannot be safely displayed.]',
    });
    expect(detail).not.toHaveProperty('rawPayload');
    expect(JSON.stringify(detail)).not.toContain('synthetic-malformed-secret');
    const ordinary = await run((tx) =>
      recordInbound(tx, {
        connectionId: generic,
        raw: Buffer.from('{"token":"response-identifier","value":3}'),
        verified: true,
      }),
    );
    expect((await run((tx) => getInbound(tx, ordinary.inbound_event_id))).payload).toEqual({
      token: 'response-identifier',
      value: 3,
    });
    const isolated = await seedWorkspace(t.system);
    await t.db.tenant(isolated, async (tx) => {
      const source = await seedConnection(tx, 'slack');
      const hidden = await recordInbound(tx, {
        connectionId: source,
        raw: Buffer.from('{"token":"hidden"}'),
        verified: true,
      });
      expect(await getInbound(tx, hidden.inbound_event_id)).toMatchObject({
        payloadVisible: false,
      });
      await expect(getInbound(tx, receipt.inbound_event_id)).rejects.toThrow('not found');
    });
  });

  it.each(['Provider rejected', 'JSON record rejected'])(
    'keeps processing failures and metadata-only lists free of provider credentials (%s)',
    async (prefix) => {
      const marker = `synthetic-provider-credential-error-${prefix}`;
      const receipt = await run((tx) =>
        recordInbound(tx, {
          connectionId: slack,
          raw: Buffer.from(JSON.stringify({ token: marker })),
          verified: true,
        }),
      );
      await expect(
        processInbound(t.db, workspace, receipt.inbound_event_id, async () => {
          throw new Error(`${prefix} token ${marker}`);
        }),
      ).rejects.toThrow('Mapping or connector processing failed');
      const detail = await run((tx) => getInbound(tx, receipt.inbound_event_id));
      expect(detail.status).toBe('failed');
      expect(JSON.stringify(detail)).not.toContain(marker);
      expect(JSON.stringify(await run((tx) => listInbound(tx)))).not.toContain(marker);
    },
  );
});
