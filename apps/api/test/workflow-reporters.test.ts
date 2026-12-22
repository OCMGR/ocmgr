import { randomUUID } from 'node:crypto';
import { recordEvent } from '@ocmgr/events';
import { sql } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import {
  recordOutboxReceipts,
  reserveWebhooks,
} from '../../../packages/events/src/outbox-publish.js';
import { apiHarness, databaseUrl, post } from './harness.js';

describe.skipIf(!databaseUrl())('Scoped workflow reporters', () => {
  it('permits only the paired reporting key to verify a native automation without Outpost', async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${Buffer.alloc(32, 7).toString('base64')}`);
    const h = await apiHarness({ auth: true, eventsClient: () => null });
    try {
      const cookies = await h.signIn?.('owner@automation.example', {
        workspaceId: h.workspaceId,
        role: 'owner',
      });
      if (!cookies) throw Error('Missing session');
      const admin = { cookies, token: null };
      const mint = await h.request('/v1/api-keys', {
        ...admin,
        ...post({ name: 'Workflow', scopes: ['report'] }),
      });
      const key = (await mint.json()) as { id: string; token: string };
      const create = await h.request('/v1/destinations', {
        ...admin,
        ...post({
          type: 'n8n',
          topics: ['member.created'],
          config: {
            reporter_key: key.id,
            workflow: 'Member onboarding',
            steps: 'Welcome',
            workflow_id: 'test',
          },
          credentials: {
            endpoint: 'https://example.org/webhook/hidden-path',
            token: 'private-token',
          },
        }),
      });
      expect(create.status, await create.clone().text()).toBe(200);
      const reply = (await create.json()) as { destination: { id: string } };
      expect(JSON.stringify(reply)).not.toMatch(/hidden-path|private-token/);
      const verify = (token: string) =>
        h.request('/v1/automations/callback', {
          token,
          ...post({ action: 'verify', subscription: reply.destination.id }),
        });
      const res = await verify(key.token);
      expect(res.status, await res.clone().text()).toBe(200);
      expect(await res.json()).toEqual({ ok: true, steps: ['step_1'] });
      expect((await verify(h.adminToken)).status).not.toBe(200);
      expect((await h.request('/v1/automations', { token: key.token })).status).toBe(403);
    } finally {
      await h.close();
      vi.unstubAllEnvs();
    }
  });
  it('limits a paired webhook and its temporary executor to the matched delivery and approved steps', async () => {
    vi.stubEnv('OCMGR_WORKFLOWS', 'on');
    const h = await apiHarness({ auth: true });
    try {
      const ws = h.workspaceId;
      const cookies = await h.signIn?.('owner@workflow.example', {
        workspaceId: ws,
        role: 'owner',
      });
      if (!cookies) throw Error('Missing session');
      const admin = { cookies, token: null };
      async function mint(name: string) {
        const res = await h.request('/v1/api-keys', {
          ...admin,
          ...post({ name, scopes: ['report'] }),
        });
        expect(res.status, await res.clone().text()).toBe(201);
        const k = (await res.json()) as { id: string; token: string; scopes: string[] };
        expect(k.scopes).toEqual([]);
        return k;
      }
      const first = await mint('Workflow'),
        second = await mint('Executor');
      for (const path of ['/v1/members', '/v1/attention', '/v1/community-actions'])
        expect((await h.request(path, { token: second.token })).status).toBe(403);
      const plan = {
        webhook_key: first.id,
        executor: { key_id: second.id, steps: ['send'] },
        name: 'Welcome',
        steps: [
          { key: 'send', label: 'Send' },
          { key: 'review', label: 'Review' },
        ],
      };
      const response = await h.request('/v1/events/subscriptions/des_welcome/reporting', {
        ...admin,
        ...post({ enabled: true, plan }),
        method: 'PUT',
      });
      expect(response.status, await response.clone().text()).toBe(200);
      const { id: event } = await h.t.db.tenant(ws, (tx) =>
        recordEvent(tx, {
          topic: 'member.created',
          data: { member_id: randomUUID(), sources: ['github'] },
        }),
      );
      const receipts = [
        {
          tenant: ws,
          dest: 'des_welcome',
          key: event,
          original: event,
          transport: event,
          topic: 'member.created',
        },
      ];
      let writes = 0;
      await recordOutboxReceipts(async (fn) => {
        if (++writes === 2) throw Error('Simulated tracking outage');
        return h.t.db.tenant(ws, fn);
      }, receipts);
      expect(
        await h.t.db.tenant(
          ws,
          async (tx) =>
            (
              await tx.execute(
                sql`select transport_id from outbox_deliveries where event_key=${event}`,
              )
            ).rows,
        ),
      ).toHaveLength(1);
      await reserveWebhooks((fn) => h.t.db.tenant(ws, fn), receipts);
      const input = {
        subscription: 'des_welcome',
        delivery: `webhook.${ws}.${event}.des_welcome`,
        update: {
          sequence: 1,
          state: 'running',
          steps: [],
          update_id: 'start',
          request_handoff: true,
        },
      };
      const start = (token: string) => h.request('/v1/workflow-runs', { token, ...post(input) });
      expect((await start(second.token)).status).toBe(404);
      const started = await start(first.token);
      expect(started.status, await started.clone().text()).toBe(200);
      const run = (await started.json()) as { id: string; handoff_id: string };
      expect(run.handoff_id).toBeTruthy();
      const detail = await h.request(`/v1/automations?id=${run.id}`, admin);
      expect(await detail.json()).toMatchObject({
        runs: [{ id: run.id, trigger: 'member.created' }],
      });
      const other = await h.request(`/v1/automations?id=${randomUUID()}`, admin);
      expect(await other.json()).toMatchObject({ runs: [] });
      expect(run).toMatchObject({ plan: [], updates: [], link: null });
      const path = `/v1/workflow-runs/${run.id}`;
      const report = (token: string, body: unknown) =>
        h.request(`${path}/updates`, { token, ...post(body) });
      const sent = {
        sequence: 1,
        update_id: 'done',
        handoff_id: run.handoff_id,
        state: 'completed',
        steps: [{ key: 'send', state: 'completed' }],
      };
      expect((await report(second.token, { ...sent, handoff_id: randomUUID() })).status).toBe(404);
      expect(
        (await report(second.token, { ...sent, steps: [{ key: 'review', state: 'completed' }] }))
          .status,
      ).toBe(403);
      for (let i = 0; i < 2; i++)
        expect(await (await report(second.token, sent)).json()).toMatchObject({
          plan: [],
          updates: [],
        });
      expect(
        (await report(first.token, { ...input.update, sequence: 2, update_id: 'renew' })).status,
      ).toBe(200);
      expect((await report(second.token, { ...sent, traceparent: 'not-a-trace' })).status).toBe(
        400,
      );
      // An acknowledgement remains retryable after rotation. Fresh writes need the new handoff.
      expect(
        (
          await report(second.token, {
            ...sent,
            traceparent: '00-12345678901234567890123456789012-1234567890123456-01',
          })
        ).status,
      ).toBe(200);
      expect(
        (await report(second.token, { ...sent, sequence: 2, update_id: 'stale' })).status,
      ).toBe(404);
      expect(await h.json(path, admin)).toMatchObject({
        state: 'running',
        updates: [{ source: 'reported' }, { source: 'executor' }, { source: 'reported' }],
      });
      expect((await h.request(path, { token: second.token })).status).toBe(403);
      await h.request(`/v1/api-keys/${second.id}`, { ...admin, method: 'DELETE' });
      expect((await report(second.token, sent)).status).toBe(401);
      const stopped = await h.request('/v1/events/subscriptions/des_welcome/reporting', {
        ...admin,
        ...post({ enabled: false, plan: { name: 'Welcome', steps: plan.steps } }),
        method: 'PUT',
      });
      expect(stopped.status).toBe(200);
      expect((await start(first.token)).status).toBe(404);
    } finally {
      await h.close();
      vi.unstubAllEnvs();
    }
  }, 60000);
});
