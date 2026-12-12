import { workspaceAccess } from '@ocmgr/auth';
import { schema } from '@ocmgr/db';
import { directContext, invokeTool, TOOLS_BY_NAME } from '@ocmgr/mcp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type AuthHarness,
  authHarness,
  databaseUrl,
  jar,
  PUBLIC_URL,
} from '../../../packages/auth/test/harness.js';
import { emailSignIn } from '../../../packages/auth/test/two-factor-helpers.js';
import { createApp } from '../src/app.js';

describe.skipIf(databaseUrl() === null)('viewer history scope', () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await authHarness();
  });
  afterAll(async () => {
    await h?.close();
  });

  it('withholds other people from viewer history, and scopes feedback to the caller', async () => {
    const ws = await h.workspace('Viewer history');
    await emailSignIn(h, 'viewer-history@example.test');
    const userId = await h.joinWorkspace('viewer-history@example.test', ws, 'viewer');
    const cookies = jar([], (await emailSignIn(h, 'viewer-history@example.test')).cookies);
    const access = workspaceAccess(h.auth, { workspaceId: ws, viewerId: userId, admin: false });
    expect(await access.historyActor?.()).toEqual({ type: 'user', id: userId });
    await h.t.db.tenant(ws, async (tx) => {
      for (const [type, id] of [
        ['user', userId],
        ['user', 'other-person'],
        ['api', userId],
      ] as const) {
        await tx
          .insert(schema.auditEvents)
          .values({ actorType: type, actorId: id, action: 'settings.updated', subjects: {} });
        await tx.insert(schema.agentFeedback).values({
          createdByType: type,
          createdById: id,
          type: 'other',
          impact: 'none',
          message: `${type} history`,
          surface: 'web',
        });
      }
      // Access events: the viewer's own stays visible, another person's does not.
      for (const id of [userId, 'other-person'])
        await tx.insert(schema.auditEvents).values({
          actorType: 'user',
          actorId: id,
          action: 'workspace_user.two_factor_reset',
          subjects: {},
        });
    });
    const app = createApp({ db: h.t.db, auth: h.auth, publicUrl: PUBLIC_URL });
    const context = directContext({
      db: h.t.db,
      workspaceId: ws,
      actor: { type: 'user', id: userId },
      writeEnabled: false,
      workspaceAccess: access,
    });
    type Events = {
      events: { action: string; actor: { type: string; id?: string; name?: string } }[];
      total: number;
    };
    const audit = TOOLS_BY_NAME.get('list_audit');
    if (!audit) throw new Error('list_audit');
    const rest = (await (
      await app.request(`${PUBLIC_URL}/v1/audit`, { headers: { cookie: cookies.join('; ') } })
    ).json()) as Events;
    const mcp = (await invokeTool(audit, context, audit.input.parse({}))) as Events;
    for (const result of [rest, mcp]) {
      expect(result.total).toBe(4);
      const access = result.events.filter((e) => e.action === 'workspace_user.two_factor_reset');
      expect(access).toHaveLength(1);
      expect(access[0]?.actor).toMatchObject({ type: 'user', id: userId });
      const others = result.events.filter((e) => e.actor.id !== userId || e.actor.type !== 'user');
      expect(others).toHaveLength(2);
      for (const event of others) {
        expect(event.actor.id).toBeUndefined();
        expect(event.actor.name).toBe('Someone');
      }
      expect(JSON.stringify(result)).not.toContain('other-person');
    }

    const feedback = TOOLS_BY_NAME.get('list_feedback');
    if (!feedback) throw new Error('list_feedback');
    const restFeedback = await (
      await app.request(`${PUBLIC_URL}/v1/feedback`, { headers: { cookie: cookies.join('; ') } })
    ).json();
    const mcpFeedback = await invokeTool(feedback, context, feedback.input.parse({}));
    for (const result of [restFeedback, mcpFeedback] as {
      feedback: { createdBy: { type: string; id: string } }[];
    }[]) {
      expect(result.feedback).toHaveLength(1);
      expect(result.feedback[0]?.createdBy).toMatchObject({ type: 'user', id: userId });
    }

    // Terminal operators read everything.
    for (const [tool, key, min] of [
      [audit, 'events', 5],
      [feedback, 'feedback', 3],
    ] as const) {
      const { workspaceAccess: _access, ...terminal } = context;
      const ordinary = await invokeTool(tool, terminal, tool.input.parse({}));
      expect((ordinary as Record<string, unknown[]>)[key]?.length).toBeGreaterThanOrEqual(min);
    }
  });
});
