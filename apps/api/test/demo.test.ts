import { randomUUID } from 'node:crypto';
import { resolveSession } from '@ocmgr/auth';
import { schema } from '@ocmgr/db';
import { operationsAccess, reportAction, workflowAccess } from '@ocmgr/engine';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type AuthHarness,
  authHarness,
  databaseUrl,
  jar,
  PUBLIC_URL,
} from '../../../packages/auth/test/harness.js';
import { seedConnection, seedIdentity } from '../../../packages/db/test/harness.js';
import { createApp } from '../src/app.js';
import { SIGN_IN_EMAIL_RATE_LIMIT } from '../src/auth-mount.js';
import { mcpRouter } from '../src/mcp.js';
import type { ApiEnv } from '../src/principal.js';
import { RateLimiter } from '../src/rate-limit.js';

import { v1Router } from '../src/v1/router.js';

describe.skipIf(databaseUrl() === null)('public demo entry', () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await authHarness({ demo: true });
  });
  afterAll(async () => {
    await h?.close();
  });
  it('bounds actual mail sends across demo and magic-link entry for one recipient', async () => {
    const app = createApp({ db: h.t.db, auth: h.auth, publicUrl: PUBLIC_URL });
    const before = h.links.length;
    const { limit } = SIGN_IN_EMAIL_RATE_LIMIT;
    for (let i = 0; i < limit + 2; i++) {
      const email = i % 2 ? 'Recipient-Budget@example.com' : 'recipient-budget@example.com';
      const response =
        i % 2
          ? await app.request('/demo', {
              method: 'POST',
              headers: { origin: PUBLIC_URL },
              body: new URLSearchParams({ email }),
            })
          : await app.request('/auth/sign-in/magic-link', {
              method: 'POST',
              headers: { origin: PUBLIC_URL, 'content-type': 'application/json' },
              body: JSON.stringify({ email, callbackURL: '/' }),
            });
      expect(response.status).toBe(i < limit ? 200 : 429);
    }
    expect(h.links.length - before).toBe(limit);
  });

  it('sends the normal link and activates the demo after consumption', async () => {
    const app = createApp({ db: h.t.db, auth: h.auth, publicUrl: PUBLIC_URL });
    expect((await app.request('/demo')).status).toBe(200);
    const asked = await app.request('/demo', {
      method: 'POST',
      headers: { origin: PUBLIC_URL, 'content-type': 'application/x-www-form-urlencoded' },
      body: 'email=api-demo%40example.com',
    });
    expect(asked.status).toBe(200);
    expect(await asked.text()).toContain('Check your email');
    const followed = await app.request(required(h.links.at(-1)).url);
    const cookies = jar([], followed.headers.getSetCookie());
    const session = await resolveSession(h.auth, new Headers({ cookie: cookies.join('; ') }));
    expect(session).toMatchObject({ workspaceId: h.auth.demoWorkspaceId, role: 'viewer' });
  });
  it('keeps two demo visitors private across REST, MCP and auth directory routes', async () => {
    const app = createApp({ db: h.t.db, auth: h.auth, publicUrl: PUBLIC_URL });
    const workspaceId = required(h.auth.demoWorkspaceId);
    const visitors: { email: string; cookie: string; userId: string }[] = [];
    for (const email of ['visitor-a@example.com', 'visitor-b@example.com']) {
      expect(
        (
          await app.request('/demo', {
            method: 'POST',
            headers: { origin: PUBLIC_URL, 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ email }).toString(),
          })
        ).status,
      ).toBe(200);
      const followed = await app.request(required(h.links.at(-1)).url);
      const cookie = jar([], followed.headers.getSetCookie()).join('; ');
      const session = required(await resolveSession(h.auth, new Headers({ cookie })));
      visitors.push({ email, cookie, userId: session.userId });
    }
    const clientId = 'demo-privacy-client';
    await h.t.system.insert(schema.oauthClient).values({ id: randomUUID(), clientId });
    await h.t.system.insert(schema.authInvitation).values({
      id: randomUUID(),
      organizationId: workspaceId,
      email: 'pending-private@example.com',
      role: 'member',
      status: 'pending',
      expiresAt: new Date(Date.now() + 60_000),
      inviterId: required(visitors[0]).userId,
    });
    const serverId = randomUUID();
    await h.t.db.tenant(workspaceId, async (tx) => {
      for (const visitor of visitors)
        await tx.insert(schema.auditEvents).values({
          action: 'member.fields_resolved',
          actorType: 'user',
          actorId: visitor.userId,
          subjects: { serverId, memberIds: [] },
          after: { members: [], tool: 'demo', surface: 'mcp' },
        });
    });
    const member = await h.t.db.tenant(workspaceId, async (tx) => {
      const { memberId } = await seedIdentity(tx, await seedConnection(tx));
      await reportAction(
        tx,
        operationsAccess(
          { type: 'user', id: required(visitors[0]).userId, clientId: `oauth:${clientId}` },
          false,
          false,
        ),
        {
          member_id: memberId,
          kind: 'welcome',
          state: 'succeeded',
          operation_key: 'welcome',
          update_id: 'sent',
        },
      );
      return memberId;
    });
    for (const visitor of visitors) {
      const resolutions = await app.request('/v1/resolutions', {
        headers: { cookie: visitor.cookie },
      });
      expect(resolutions.status).toBe(200);
      const page = (await resolutions.json()) as { resolutions: { actor: { id: string } }[] };
      expect(page.resolutions.map((r) => r.actor.id)).toEqual([visitor.userId]);
      const grantId = randomUUID();
      await h.t.system.insert(schema.oauthConsent).values({
        id: grantId,
        clientId,
        userId: visitor.userId,
        resources: [`${PUBLIC_URL}/mcp/${workspaceId}`],
        scopes: ['read'],
      });
      // Stand in only for signature verification; use the real transport,
      // live membership/consent checks, tool context and handler.
      const mcp = mcpRouter({
        db: h.t.db,
        auth: h.auth,
        publicUrl: PUBLIC_URL,
        limiter: new RateLimiter(),
        guard: {
          protect: (_resource, handler) => (request) =>
            handler(request, {
              sub: visitor.userId,
              client_id: clientId,
              scope: 'read',
              ocmgr_grant: grantId,
            }),
        },
      });
      const rest = await app.request('/v1/workspace-users', {
        headers: { cookie: visitor.cookie },
      });
      expect(rest.status).toBe(200);
      const expected = {
        callerId: visitor.userId,
        users: [
          expect.objectContaining({
            userId: visitor.userId,
            email: visitor.email,
            role: 'viewer',
            isCaller: true,
          }),
        ],
        invitations: [],
      };
      expect(await rest.json()).toEqual(expected);
      const call = async (name: string, args: Record<string, unknown>) => {
        const rpc = await mcp.request(`/mcp/${workspaceId}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            authorization: 'Bearer test',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name, arguments: args },
          }),
        });
        expect(rpc.status).toBe(200);
        const result = (await rpc.json()) as {
          result: { structuredContent: unknown; content: { text: string }[] };
        };
        expect(JSON.parse(required(result.result.content[0]).text)).toEqual(
          result.result.structuredContent,
        );
        return result.result.structuredContent;
      };
      expect(await call('list_workspace_users', {})).toEqual(expected);
      const own = visitor === visitors[0] ? [{ kind: 'welcome' }] : [];
      const headers = {
        cookie: visitor.cookie,
        origin: PUBLIC_URL,
        'content-type': 'application/json',
      };
      // /v1 authentication currently issues only session and key principals.
      const oauth = new Hono<ApiEnv>();
      oauth.use('*', async (c, next) => {
        c.set('principal', {
          kind: 'oauth',
          userId: visitor.userId,
          clientId,
          workspaceId,
          scopes: ['read'],
        });
        await next();
      });
      oauth.route('/v1', v1Router({ db: h.t.db, auth: h.auth, limiter: new RateLimiter() }));
      for (const [path, name, args, key] of [
        [
          `/v1/community-actions?member_id=${member}`,
          'list_community_actions',
          { member_id: member },
          'actions',
        ],
        [`/v1/members/${member}/timeline`, 'list_member_timeline', { id: member }, 'items'],
      ] as const) {
        expect(await (await app.request(path, { headers })).json()).toMatchObject({ [key]: own });
        expect(await (await oauth.request(path)).json()).toMatchObject({ [key]: own });
        expect(await call(name, args)).toMatchObject({ [key]: own });
      }
      const explored = await app.request('/v1/explore', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          code: `return [await ocmgr.call('list_community_actions',{member_id:'${member}'}),await ocmgr.call('list_member_timeline',{id:'${member}'})]`,
        }),
      });
      // The session in Explore is an agent without the reporting OAuth client.
      expect(await explored.json()).toMatchObject({ value: [{ actions: [] }, { items: [] }] });
      for (const route of ['list-members', 'get-full-organization', 'list-invitations']) {
        const response = await app.request(
          `/auth/organization/${route}?organizationId=${workspaceId}`,
          {
            headers: { cookie: visitor.cookie },
          },
        );
        expect(response.status, route).toBe(403);
        const body = await response.text();
        for (const other of visitors) expect(body).not.toContain(other.email);
        expect(body).not.toContain('pending-private@example.com');
      }
    }
  });
  it("shows demo visitors the runs and tests of the demo, and no other visitor's agent", async () => {
    const app = createApp({ db: h.t.db, auth: h.auth, publicUrl: PUBLIC_URL });
    const workspaceId = required(h.auth.demoWorkspaceId);
    const visit = async (email: string) => {
      await app.request('/demo', {
        method: 'POST',
        headers: { origin: PUBLIC_URL, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ email }).toString(),
      });
      const followed = await app.request(required(h.links.at(-1)).url);
      const cookie = jar([], followed.headers.getSetCookie()).join('; ');
      const session = required(await resolveSession(h.auth, new Headers({ cookie })));
      return { cookie, userId: session.userId };
    };
    const reader = await visit('runs-a@example.com');
    const other = await visit('runs-b@example.com');
    const add = (
      workspace: string,
      name: string,
      principal = `api:${randomUUID()}`,
      clientId = principal,
    ) =>
      h.t.db.tenant(workspace, async (tx) => {
        const base = { principal, clientId };
        const target = `sub_${randomUUID()}`;
        const [definition] = await tx
          .insert(schema.workflowDefinitions)
          .values({
            ...base,
            subscriptionId: target,
            revision: 1,
            enabled: true,
            plan: {
              name,
              agent: 'Discourse',
              steps: [{ key: 'step_1', label: 'Send the welcome' }],
              link: 'https://forum.example.com/runs/{id}',
            },
          })
          .returning();
        const delivery = {
          tenant: 'agent',
          destinationId: target,
          eventKey: randomUUID(),
          transportId: randomUUID(),
        };
        const [dispatch] = await tx
          .insert(schema.workflowDispatches)
          .values({ ...delivery, definitionId: required(definition).id, state: 'completed' })
          .returning();
        const now = new Date();
        await tx
          .insert(schema.outboxDeliveries)
          .values({ ...delivery, firstAt: now, lastAt: now, state: 'received' });
        const [run] = await tx
          .insert(schema.workflowRuns)
          .values({
            ...base,
            dispatchId: required(dispatch).id,
            executionKey: 'one',
            externalId: '7',
            state: 'completed',
          })
          .returning();
        return { id: required(run).id, target, ...base };
      });
    const demo = await add(workspaceId, 'Welcome new members');
    const clientId = 'demo-runs-client';
    const grantId = randomUUID();
    const resource = `${PUBLIC_URL}/mcp/${workspaceId}`;
    await h.t.system.insert(schema.oauthClient).values({ id: randomUUID(), clientId });
    await h.t.system.insert(schema.oauthConsent).values({
      id: grantId,
      clientId,
      userId: other.userId,
      resources: [resource],
      scopes: ['read'],
    });
    const theirs = await add(
      workspaceId,
      'Private agent',
      `user:${other.userId}`,
      `oauth:${clientId}`,
    );
    const seeded = await h.t.db.tenant(workspaceId, async (tx) => {
      await tx.insert(schema.mcpSubscriptions).values({
        id: theirs.target,
        principal: theirs.principal,
        clientId: theirs.clientId,
        grantId,
        resource,
        eventName: 'member.created',
        arguments: {},
        callbackHash: 'test',
        expiresAt: new Date(Date.now() + 60_000),
      });
      for (const id of ['cr_demo', 'cr_unused'])
        await tx.insert(schema.routineDestinations).values({
          id,
          url: `https://example.com/${id}`,
          topics: ['member.created'],
          tokenEnc: Buffer.from('unused'),
        });
      const privateDefinition = {
        start: 'workflow',
        workflow: theirs.target,
        goal: 'contribution',
        hours: 72,
      };
      const hidden = randomUUID();
      await tx.insert(schema.outcomePlans).values({
        id: hidden,
        name: 'Private outcome',
        state: 'active',
        key: randomUUID(),
        definition: privateDefinition,
      });
      const [plan] = await tx
        .insert(schema.outcomePlans)
        .values({
          name: 'Welcome message test',
          revision: 2,
          state: 'active',
          key: randomUUID(),
          definition: {
            start: 'first',
            goal: 'contribution',
            hours: 72,
            groups: [{}, { workflow: 'cr_demo' }],
            change: 20,
            people: 20,
          },
        })
        .returning();
      const planId = required(plan).id;
      await tx.insert(schema.outcomeCases).values({
        planId,
        revision: 1,
        definition: privateDefinition,
        memberId: randomUUID(),
        anchorId: randomUUID(),
        startedAt: new Date(),
        deadline: new Date(),
      });
      const demoAccess = operationsAccess({ type: 'user', id: reader.userId }, false, true, true);
      await expect(workflowAccess(tx, demoAccess, demo.id, true)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      return { demo: demo.id, theirs: theirs.id, plan: planId, hidden };
    });
    const get = (from: typeof app, path: string) =>
      from.request(path, { headers: { cookie: reader.cookie } });
    type Outcomes = {
      plans: { id: string }[];
      workflows: { name: string }[];
      starts: { id: string }[];
    };
    const json = async <T>(from: typeof app, path: string) =>
      (await (await get(from, path)).json()) as T;

    const list = await json<{ runs: unknown[] }>(app, '/v1/automations');
    expect(list.runs).toEqual([
      expect.objectContaining({
        id: seeded.demo,
        name: 'Welcome new members',
        delivery: 'received',
        receipt: null,
        session_url: null,
      }),
    ]);
    const run = await (await get(app, `/v1/workflow-runs/${seeded.demo}`)).json();
    expect(run).toMatchObject({ name: 'Welcome new members', state: 'completed', link: null });
    expect(run).not.toHaveProperty('receipt_id');
    const privateRun = `/v1/workflow-runs/${seeded.theirs}`;
    expect((await app.request(privateRun, { headers: { cookie: other.cookie } })).status).toBe(200);
    expect((await get(app, privateRun)).status).toBe(404);
    expect(await json(app, '/v1/automations?workflow=Private%20agent')).toMatchObject({ runs: [] });
    const outcomes = await json<Outcomes>(app, '/v1/outcomes');
    expect(outcomes.plans.map((p) => p.id)).toEqual([seeded.plan]);
    expect(outcomes.workflows.map((w) => w.name)).toEqual(['Welcome new members']);
    expect(outcomes.starts.map((s) => s.id)).toEqual(['cr_demo']);
    expect((await get(app, `/v1/outcomes/${seeded.hidden}`)).status).toBe(404);
    expect((await get(app, `/v1/outcomes/${seeded.plan}?revision=1`)).status).toBe(404);
    const current = await get(app, `/v1/outcomes/${seeded.plan}`);
    expect(current.status).toBe(200);
    expect(await current.json()).toMatchObject({ revisions: [2] });
    const change = await app.request('/v1/outcomes', {
      method: 'POST',
      headers: { cookie: reader.cookie, origin: PUBLIC_URL, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(change.status).toBe(403);

    // The same viewer, in a workspace that is not the demo.
    const ordinary = createApp({
      db: h.t.db,
      auth: { ...h.auth, demoWorkspaceId: undefined },
      publicUrl: PUBLIC_URL,
    });
    expect(await json(ordinary, '/v1/automations')).toMatchObject({ runs: [] });
    expect((await get(ordinary, `/v1/workflow-runs/${seeded.demo}`)).status).toBe(404);
    expect(await json(ordinary, '/v1/outcomes')).toMatchObject({
      plans: [],
      starts: [],
      workflows: [],
    });
    expect((await get(ordinary, `/v1/outcomes/${seeded.plan}`)).status).toBe(404);

    const elsewhere = await h.workspace('Other workspace');
    await h.joinWorkspace('runs-a@example.com', elsewhere, 'viewer');
    const local = await add(elsewhere, 'Local workflow');
    const cookies = reader.cookie.split('; ');
    const active = await h.call('/auth/organization/set-active', {
      cookies,
      body: { organizationId: elsewhere },
    });
    expect(active.status).toBe(200);
    reader.cookie = jar(cookies, active.cookies).join('; ');
    expect(await json(app, '/v1/automations')).toMatchObject({ runs: [] });
    expect((await get(app, `/v1/workflow-runs/${local.id}`)).status).toBe(404);
  });
  it('returns 404 when demo is unset, with and without sign-in configured', async () => {
    const other = await authHarness();
    try {
      for (const auth of [other.auth, undefined]) {
        const app = createApp({ db: other.t.db, ...(auth ? { auth } : {}) });
        expect((await app.request('/demo')).status).toBe(404);
        expect(
          (await app.request('/demo', { method: 'POST', body: 'email=x%40example.com' })).status,
        ).toBe(404);
      }
    } finally {
      await other.close();
    }
  });
  it('rejects cross-origin forms and shares the normal sign-in rate limit', async () => {
    const app = createApp({ db: h.t.db, auth: h.auth, publicUrl: PUBLIC_URL });
    expect(
      (
        await app.request('/demo', {
          method: 'POST',
          headers: { origin: 'https://elsewhere.example' },
          body: 'email=x%40example.com',
        })
      ).status,
    ).toBe(403);
  });
  it('charges demo mail to the same anonymous bucket as ordinary sign-in', async () => {
    const app = createApp({
      db: h.t.db,
      auth: h.auth,
      publicUrl: PUBLIC_URL,
      limiter: new RateLimiter({ limit: 1, intervalSeconds: 60 }),
    });
    expect(
      (
        await app.request('/demo', {
          method: 'POST',
          headers: { origin: PUBLIC_URL },
          body: 'email=limited%40example.com',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await app.request('/auth/sign-in/magic-link', {
          method: 'POST',
          headers: { origin: PUBLIC_URL, 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'limited@example.com' }),
        })
      ).status,
    ).toBe(429);
  });
});

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error('Expected test fixture');
  return value;
}
