/**
 * The orders that the Runs and Approvals models (`models/`) call faulty, run
 * against the real code and a real database.
 */
import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { mcpLiveEventId, mcpTenantId } from '@ocmgr/events';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  seedWorkspaceWithOrganisation,
  type TestDatabase,
} from '../../db/test/harness.js';
import { reportingReference } from '../../events/src/workflow-dispatch.js';
import { projectAttention } from '../src/attention-job.js';
import { createGatewayServer } from '../src/gateway.js';
import { catalogue, decide, propose } from '../src/gateway-requests.js';
import {
  configureReporting,
  listAttention,
  operationsAccess,
  type progressInput,
  reportProgress,
  startRun,
} from '../src/index.js';

const upstream = vi.hoisted(() => ({
  tools: [
    { name: 'send', inputSchema: { type: 'object', properties: { email: { type: 'string' } } } },
  ],
}));
// The service that a protected connection reaches. Only its list of actions matters here.
vi.mock('../src/gateway-transport.js', async (load) => ({
  ...(await load<typeof import('../src/gateway-transport.js')>()),
  gatewayListTools: async () => ({ tools: upstream.tools }),
}));

describe.skipIf(databaseUrl() === null)('decisions that agents wait for', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    await t?.close();
  });

  describe('a run that asks for a decision', () => {
    async function fixture() {
      const ws = await seedWorkspace(t.system);
      const id = randomUUID();
      const executorId = randomUUID();
      const sub = `sub_${randomUUID()}`;
      const agent = operationsAccess({ type: 'api', id }, false, false);
      const second = operationsAccess({ type: 'api', id: executorId }, false, false);
      const owner = { ...agent, human: true, owner: true };
      for (const [key, scopes] of [
        [id, ['read', 'write']],
        [executorId, []],
      ] as const)
        await t.superuser.query(
          "insert into api_keys(id,workspace_id,name,prefix,secret_hash,scopes,created_by_type) values($1::uuid,$2,'Test',$1::uuid::text,repeat(replace($1::uuid::text,'-',''),2),$3,'user')",
          [key, ws, scopes],
        );
      await t.superuser.query(
        "insert into mcp_subscriptions(workspace_id,id,principal,client_id,event_name,arguments,callback_hash,expires_at) values($1,$2,$3,$3,'member.created','{}','test',now()+interval '1 day')",
        [ws, sub, agent.principal],
      );
      const step = (key: string) => ({ key, label: key, optional: false });
      const plan = {
        name: 'Welcome',
        steps: [step('invite'), step('post')],
        executor: { key_id: executorId, steps: ['post'] },
      };
      const configure = (name: string) =>
        t.db.tenant(ws, (tx) =>
          configureReporting(tx, owner, { id: sub, enabled: true, plan: { ...plan, name } }),
        );
      await configure('Welcome');
      const tenant = mcpTenantId(ws, agent.principal);
      const event = randomUUID();
      const delivery = mcpLiveEventId(ws, event, tenant, sub);
      await t.db.tenant(ws, (tx) => reportingReference(tx, tenant, sub, event, delivery));
      const start = (key: string, previous?: string) =>
        t.db.tenant(ws, (tx) =>
          startRun(tx, agent, {
            delivery,
            subscription: sub,
            execution_key: key,
            ...(previous ? { previous_run: previous } : {}),
          }),
        );
      const run = await start('first');
      let sequence = 0;
      type Report = Omit<z.infer<typeof progressInput>, 'run_id' | 'update_id' | 'sequence'>;
      const report = (q: Report, as = agent) => {
        sequence += 1;
        return t.db.tenant(ws, (tx) =>
          reportProgress(tx, as, {
            run_id: run.id,
            update_id: `update-${sequence}`,
            sequence,
            ...q,
          }),
        );
      };
      /** What the workspace's owner sees as waiting for a decision. */
      const asked = () =>
        t.db.tenant(ws, async (tx) =>
          (
            await listAttention(tx, owner, { state: 'active', kind: 'request', limit: 40 })
          ).items.map((item) => item.state),
        );
      const closed = () =>
        t.db.tenant(ws, async (tx) =>
          (
            await listAttention(tx, owner, { state: 'closed', kind: 'request', limit: 40 })
          ).items.map((item) => item.state),
        );
      return { ws, report, asked, closed, configure, start, run, second };
    }
    const ask = {
      state: 'waiting' as const,
      steps: [
        {
          key: 'invite',
          attempt: 1,
          state: 'waiting' as const,
          reason: 'approval_required' as const,
        },
      ],
    };
    const proceed = {
      state: 'running' as const,
      steps: [{ key: 'invite', attempt: 1, state: 'running' as const }],
    };

    it('R1: a second question on the same step is shown again', async () => {
      const f = await fixture();
      await f.report(ask);
      expect(await f.asked()).toEqual(['needs_input']);
      await f.report(proceed);
      expect(await f.asked()).toEqual([]);
      await f.report(ask);
      expect(await f.asked()).toEqual(['needs_input']);
      // Reporting that it still waits adds nothing.
      await f.report(ask);
      expect(await f.asked()).toEqual(['needs_input']);
      await f.report(proceed);
      expect(await f.asked()).toEqual([]);
      const { rows } = await t.db.tenant(f.ws, (tx) =>
        tx.execute(sql`select impact, episode from attention_items`),
      );
      expect(rows).toEqual([{ impact: 0, episode: 2 }]);
    });

    it('R1: an answer that a teammate reviewed stays closed when a failure repeats', async () => {
      const f = await fixture();
      const failing = (state: 'running' | 'waiting') => ({
        state,
        steps: [{ key: 'invite', attempt: 1, state: 'failed' as const }],
      });
      await f.report(failing('running'));
      await t.db.tenant(f.ws, (tx) =>
        tx.update(schema.issueOccurrences).set({ state: 'reviewed' }),
      );
      await t.db.tenant(f.ws, (tx) =>
        tx
          .update(schema.attentionItems)
          .set({ closedAt: new Date(), impact: 0, state: 'resolved' }),
      );
      await f.report(failing('waiting'));
      const items = await t.db.tenant(f.ws, (tx) => tx.select().from(schema.attentionItems));
      expect(items).toMatchObject([{ state: 'resolved', impact: 0, episode: 1 }]);
    });

    it.each(['completed', 'failed', 'skipped'] as const)(
      'R2: a run that ends as %s leaves no question behind',
      async (state) => {
        const f = await fixture();
        const handed = await f.report({ ...ask, request_handoff: true });
        await f.report(
          {
            state: 'waiting',
            handoff_id: 'handoff_id' in handed ? handed.handoff_id : undefined,
            steps: [{ key: 'post', attempt: 1, state: 'waiting', reason: 'input_required' }],
          },
          f.second,
        );
        expect(await f.asked()).toHaveLength(2);
        await f.report({ state, steps: [] });
        expect(await f.asked()).toEqual([]);
        expect(await f.closed()).toEqual(['superseded', 'superseded']);
      },
    );

    it('R2: the last report of a run can still ask, until a new run starts', async () => {
      const f = await fixture();
      await f.report(ask);
      await f.report({ ...ask, state: 'failed' });
      expect(await f.asked()).toEqual(['needs_input']);
      await f.start('second', f.run.id);
      expect(await f.asked()).toEqual([]);
    });

    it('R3: a changed plan leaves no question that its runs cannot take back', async () => {
      const f = await fixture();
      const other = await fixture();
      await f.report(ask);
      await other.report(ask);
      await f.configure('Welcome again');
      await expect(f.report(proceed)).rejects.toThrow('Item unavailable.');
      for (const each of [f, other]) await t.db.tenant(each.ws, projectAttention);
      expect(await f.asked()).toEqual([]);
      expect(await f.closed()).toEqual(['superseded']);
      expect(await other.asked()).toEqual(['needs_input']);
    });
  });

  describe('access that an agent asks for', () => {
    async function fixture() {
      const ws = await seedWorkspaceWithOrganisation(t.system, 'Approvals');
      const person = async (role: 'owner' | 'member') => {
        const id = randomUUID();
        await t.superuser.query(
          'insert into auth_user(id,name,email,email_verified) values($1,$1,$2,true)',
          [id, `${id}@example.com`],
        );
        await t.superuser.query(
          'insert into auth_member(id,organization_id,user_id,role) values($1,$2,$3,$4)',
          [randomUUID(), ws, id, role],
        );
        const actor = { type: 'user' as const, id };
        return { id, actor, access: operationsAccess(actor, role === 'owner', true) };
      };
      const owner = await person('owner');
      const server = await t.db.tenant(ws, (tx) =>
        createGatewayServer(
          tx,
          {
            slug: 'vendor',
            display_name: 'Vendor',
            url: 'https://vendor.example/mcp',
            auth_mode: 'none',
          },
          owner.actor,
        ),
      );
      const list = await catalogue(t.db, ws, server.id);
      const agent = operationsAccess({ type: 'api', id: randomUUID() }, false, false);
      const request = await propose(t.db, ws, agent, {
        id: server.id,
        revision: list.revision,
        reason: 'setup',
        rules: [{ tool: 'send', fingerprint: list.actions[0]?.fingerprint ?? '', inputs: {} }],
      });
      const state = async () => {
        const [row] = await t.db.tenant(ws, (tx) =>
          tx
            .select({ policy: schema.gatewayServers.policy })
            .from(schema.gatewayServers)
            .where(eq(schema.gatewayServers.id, server.id)),
        );
        const [asked] = await t.db.tenant(ws, (tx) =>
          tx
            .select({ state: schema.gatewayPolicyRequests.state })
            .from(schema.gatewayPolicyRequests),
        );
        return { request: asked?.state, tools: row?.policy.tools ?? [] };
      };
      return { ws, owner, person, server, request, state };
    }

    it.each(['approved', 'declined'] as const)(
      'R4: a decision is refused when its owner was demoted a moment before (%s)',
      async (decision) => {
        const f = await fixture();
        const second = await f.person('owner');
        const input = { id: f.request.id, digest: f.request.digest, decision };
        const holder = await t.superuser.connect();
        let late: Promise<unknown> | undefined;
        try {
          await holder.query('begin');
          await holder.query('select 1 from gateway_servers where id=$1 for update', [f.server.id]);
          late = decide(t.db, f.ws, second.access, second.actor, input);
          late.catch(() => {});
          await vi.waitFor(async () => {
            const { rowCount } = await t.superuser.query(
              `select 1 from pg_stat_activity where datname=current_database()
               and wait_event_type='Lock' and query ilike '%gateway_servers%'`,
            );
            expect(rowCount).toBe(1);
          });
          await t.superuser.query("update auth_member set role='member' where user_id=$1", [
            second.id,
          ]);
        } finally {
          await holder.query('rollback');
          holder.release();
        }
        await expect(late).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(await f.state()).toEqual({ request: 'pending', tools: [] });
        // Another owner still decides the same request.
        await decide(t.db, f.ws, f.owner.access, f.owner.actor, input);
        expect(await f.state()).toEqual({
          request: decision,
          tools: decision === 'approved' ? ['send'] : [],
        });
      },
    );

    it('two owners who decide together: the first decision stands', async () => {
      const f = await fixture();
      const second = await f.person('owner');
      const input = { id: f.request.id, digest: f.request.digest };
      const both = await Promise.all([
        decide(t.db, f.ws, f.owner.access, f.owner.actor, { ...input, decision: 'approved' }),
        decide(t.db, f.ws, second.access, second.actor, { ...input, decision: 'declined' }),
      ]);
      const { request, tools } = await f.state();
      expect(both.map((r) => r.state)).toEqual([request, request]);
      expect(tools).toEqual(request === 'approved' ? ['send'] : []);
    });
  });
});
