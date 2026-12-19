import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import {
  recordOutboxReceipts,
  reserveWebhooks,
} from '../../../packages/events/src/outbox-publish.js';
import { apiHarness, databaseUrl, post } from './harness.js';

describe.skipIf(!databaseUrl())('Scoped workflow reporters', () => {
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
      const event = randomUUID();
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
