import { schema } from '@ocmgr/db';
import { tagMember } from '@ocmgr/engine';
import { directContext, TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { seedIngestRun } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

const slack = vi.hoisted(() => ({ post: vi.fn(), openDirectMessage: vi.fn() }));
vi.mock('@ocmgr/connectors', async (original) => ({
  ...(await original<typeof import('@ocmgr/connectors')>()),
  posterFor: () => ({ poster: slack }),
}));

describe.skipIf(databaseUrl() === null)(
  'B17 member reads and card inputs across REST and MCP',
  () => {
    let h: ApiHarness;
    let member: string;
    let connection: string;
    let activity: string;
    beforeAll(async () => {
      h = await apiHarness({ auth: true });
      slack.post.mockResolvedValue({ channelId: 'DTEAM', ts: '123.456' });
      slack.openDirectMessage.mockResolvedValue('DTEAM');
      await h.t.db.tenant(h.workspaceId, async (tx) => {
        const [c] = await tx
          .insert(schema.connections)
          .values({ kind: 'slack', name: 'Slack', config: {} })
          .returning();
        const [m, teammate] = await tx.insert(schema.members).values([{}, {}]).returning();
        if (!c || !m || !teammate) throw new Error('missing seed');
        member = m.id;
        connection = c.id;
        const [i, team] = await tx
          .insert(schema.identities)
          .values([
            {
              connectionId: connection,
              sourceKind: 'slack',
              externalId: 'UPERSON',
              memberId: member,
            },
            {
              connectionId: connection,
              sourceKind: 'slack',
              externalId: 'UTEAM',
              memberId: teammate.id,
            },
          ])
          .returning();
        if (!i || !team) throw new Error('missing identities');
        await tagMember(tx, {
          memberId: member,
          tag: 'champion',
          actor: { type: 'api', id: 'private@example.com' },
        });
        await tagMember(tx, { memberId: teammate.id, tag: 'team' });
        const run = await seedIngestRun(tx, connection);
        await tx.insert(schema.observations).values({
          identityId: team.id,
          ingestRunId: run,
          field: 'email',
          value: 'team@example.com',
          verified: true,
          observedAt: new Date(),
        });
        const [a] = await tx
          .insert(schema.activityEvents)
          .values({
            connectionId: connection,
            externalId: 'selected',
            identityId: i.id,
            type: 'message',
            occurredAt: new Date(),
            payload: { title: 'Selected activity', text: 'PRIVATE BODY' },
            ref: 'https://example.com/thread',
          })
          .returning();
        if (!a) throw new Error('missing activity');
        activity = a.id;
      });
    });
    afterAll(async () => {
      await h?.close();
    });

    it('returns tag assignment metadata on both read surfaces without actor ids', async () => {
      const rest = await h.json(`/v1/members/${member}`, { token: h.readToken });
      const tool = TOOL_DEFINITIONS.get_member;
      const mcp = await tool.handler(directContext({ db: h.t.db, workspaceId: h.workspaceId }), {
        id: member,
      });
      expect(rest).toMatchObject({
        tagAssignments: [
          { name: 'champion', addedAt: expect.any(String), addedBy: { type: 'api_key' } },
        ],
      });
      expect(rest).toEqual(mcp);
      expect(JSON.stringify(rest)).not.toContain('private@example.com');
    });

    it('moves a channel rule to a teammate by email through PATCH', async () => {
      const rule = await h.json<{ id: string }>('/v1/routing-rules', {
        method: 'POST',
        token: h.adminToken,
        body: JSON.stringify({
          name: 'Move to teammate',
          source: 'slack',
          destination_connection_id: connection,
          destination_channel_id: 'CCHANNEL',
          enabled: false,
        }),
      });
      const moved = await h.request(`/v1/routing-rules/${rule.id}`, {
        method: 'PATCH',
        token: h.adminToken,
        body: JSON.stringify({ destination_user_email: 'team@example.com' }),
      });
      expect(moved.status).toBe(200);
      expect(await moved.json()).toMatchObject({ destination: { kind: 'user', userId: 'UTEAM' } });
      const outsider = await h.request(`/v1/routing-rules/${rule.id}`, {
        method: 'PATCH',
        token: h.adminToken,
        body: JSON.stringify({ destination_user_email: 'outsider@example.com' }),
      });
      expect(outsider.status).toBe(400);
    });

    it('requires admin and refuses two destinations before a Slack call', async () => {
      const input = {
        connection_id: connection,
        user_email: 'team@example.com',
        activity_id: activity,
      };
      const denied = await h.request(`/v1/members/${member}/send-card`, {
        method: 'POST',
        body: JSON.stringify(input),
      });
      expect(denied.status).toBe(403);
      const ambiguous = await h.request(`/v1/members/${member}/send-card`, {
        token: h.adminToken,
        method: 'POST',
        body: JSON.stringify({ ...input, channel_id: 'CGENERAL' }),
      });
      expect(ambiguous.status).toBe(400);
      expect(slack.post).not.toHaveBeenCalled();
    });

    it('previews the signed-in sender by name and never exposes their account identifier', async () => {
      const email = 'router@example.test';
      const cookies = await h.signIn?.(email);
      if (!cookies) throw new Error('no session');
      const [sender] = await h.t.system
        .update(schema.authUser)
        .set({ name: 'Riley Sender' })
        .where(eq(schema.authUser.email, email))
        .returning({ id: schema.authUser.id });
      if (!sender) throw new Error('missing sender');
      const response = await h.json<{ preview: unknown }>(`/v1/members/${member}/send-card`, {
        method: 'POST',
        cookies,
        body: JSON.stringify({ dryRun: true, connection_id: connection, channel_id: 'CGENERAL' }),
      });
      expect(response).toMatchObject({ sent: false, dryRun: true, wouldSend: true });
      const preview = JSON.stringify(response.preview);
      expect(preview).toContain('Sent by Riley Sender');
      expect(preview).not.toContain(sender.id);
      expect(preview).not.toContain(email);
      expect(slack.post).not.toHaveBeenCalled();
    });

    it('sends and replays the selected activity through REST and refuses non-team email through MCP', async () => {
      const input = {
        member_id: member,
        connection_id: connection,
        user_email: 'team@example.com',
        activity_id: activity,
        idempotency_key: 'b17-shared-surfaces',
      };
      const response = await h.request(`/v1/members/${member}/send-card`, {
        token: h.adminToken,
        method: 'POST',
        body: JSON.stringify(input),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ sent: true, userId: 'UTEAM' });
      const tool = TOOL_DEFINITIONS.send_member_card;
      // A replay is scoped to its actor. Repeating the REST request uses the same API key.
      const replay = await h.request(`/v1/members/${member}/send-card`, {
        token: h.adminToken,
        method: 'POST',
        body: JSON.stringify(input),
      });
      expect(await replay.json()).toMatchObject({ sent: true, replayed: true });
      // MCP's handler accepts the same arguments and applies the team-only resolver.
      const ctx = directContext({
        db: h.t.db,
        workspaceId: h.workspaceId,
        writeEnabled: true,
        adminEnabled: true,
      });
      await expect(
        tool.handler(
          ctx,
          tool.input.parse({
            ...input,
            user_email: 'unknown@example.com',
            idempotency_key: 'unknown',
          }),
        ),
      ).rejects.toThrow(/your team/);
      expect(slack.post).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(slack.post.mock.calls)).toContain('Selected activity');
      expect(JSON.stringify(slack.post.mock.calls)).toContain('Sent by Datum');
      expect(JSON.stringify(slack.post.mock.calls)).not.toContain('PRIVATE BODY');
    });
  },
);
