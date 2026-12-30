/**
 * The orders that the Runs and Approvals models (`models/`) call faulty, run
 * against the real code and a real database.
 */
import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { mcpLiveEventId, mcpTenantId } from '@ocmgr/events';
import { eq, isNull, sql } from 'drizzle-orm';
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
        steps: [step('invite'), step('check'), step('post')],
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
      const failures = () =>
        t.db.tenant(ws, async (tx) =>
          (await listAttention(tx, owner, { state: 'active', kind: 'issue', limit: 40 })).items.map(
            (item) => item.reason,
          ),
        );
      return { ws, report, asked, closed, failures, configure, start, run, second };
    }
    const question = {
      key: 'invite',
      attempt: 1,
      state: 'waiting' as const,
      reason: 'approval_required' as const,
    };
    const ask = { state: 'waiting' as const, steps: [question] };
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
      // Each question is news to people who asked for alerts about new ones.
      const history = await t.db.tenant(f.ws, (tx) =>
        tx
          .select({ action: schema.attentionActivity.action })
          .from(schema.attentionActivity)
          .orderBy(schema.attentionActivity.createdAt),
      );
      expect(history.map((h) => h.action)).toEqual(['opened', 'decided', 'opened', 'decided']);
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

    it.each(['completed', 'failed', 'skipped'] as const)(
      'R2: a last report that ends a run as %s asks nothing',
      async (state) => {
        const f = await fixture();
        await f.report(ask);
        await f.report({ ...ask, state });
        expect(await f.asked()).toEqual([]);
        expect(await f.closed()).toEqual(['superseded']);
      },
    );

    it('a question that is asked again shows its new reason', async () => {
      const f = await fixture();
      const askFor = (reason: 'approval_required' | 'input_required') =>
        f.report({ state: 'waiting', steps: [{ ...question, reason }] });
      const reasons = () =>
        t.db.tenant(f.ws, async (tx) =>
          (
            await tx
              .select({ reason: schema.attentionItems.reason })
              .from(schema.attentionItems)
              .where(isNull(schema.attentionItems.closedAt))
          ).map((item) => item.reason),
        );
      await askFor('approval_required');
      await f.report(proceed);
      await askFor('input_required');
      expect(await reasons()).toEqual(['input_required']);
      // The run can also need something else without continuing in between.
      await askFor('approval_required');
      expect(await reasons()).toEqual(['approval_required']);
    });

    it('a late result of an earlier attempt leaves the question of the next one', async () => {
      const f = await fixture();
      const again = { ...question, attempt: 2 };
      await f.report(ask);
      await f.report({ state: 'waiting', steps: [again] });
      // The next attempt replaces the first question.
      expect(await f.asked()).toEqual(['needs_input']);
      await f.report({
        state: 'waiting',
        steps: [{ ...question, state: 'failed', reason: 'unknown' }],
      });
      expect(await f.asked()).toEqual(['needs_input']);
      // Nor does the first attempt ask again.
      await f.report(ask);
      expect(await f.asked()).toEqual(['needs_input']);
      await f.report({
        state: 'running',
        steps: [{ key: 'invite', attempt: 2, state: 'running' }],
      });
      expect(await f.asked()).toEqual([]);
      await f.report(ask);
      expect(await f.asked()).toEqual([]);
    });

    it('a late result of an earlier attempt of a handed step does the same', async () => {
      const f = await fixture();
      const handed = await f.report({ state: 'waiting', steps: [], request_handoff: true });
      const executor = (attempt: number, step: 'ask' | 'running') =>
        f.report(
          {
            state: 'waiting',
            handoff_id: 'handoff_id' in handed ? handed.handoff_id : undefined,
            steps: [
              step === 'ask'
                ? { ...question, key: 'post', attempt }
                : { key: 'post', attempt, state: 'running' },
            ],
          },
          f.second,
        );
      await executor(1, 'ask');
      await executor(2, 'ask');
      expect(await f.asked()).toEqual(['needs_input']);
      await executor(1, 'running');
      expect(await f.asked()).toEqual(['needs_input']);
      await executor(2, 'running');
      expect(await f.asked()).toEqual([]);
    });

    it('a run that fails with a late result of an earlier attempt still shows a failure', async () => {
      const f = await fixture();
      await f.report({
        state: 'running',
        steps: [{ key: 'invite', attempt: 2, state: 'running' }],
      });
      await f.report({
        state: 'failed',
        steps: [{ key: 'invite', attempt: 1, state: 'failed' }],
      });
      expect(await f.failures()).toEqual(['workflow_failed']);
    });

    it('the job closes a question that an ended run left behind', async () => {
      const f = await fixture();
      await f.report(ask);
      await t.superuser.query("update workflow_runs set state='failed' where workspace_id=$1", [
        f.ws,
      ]);
      await t.db.tenant(f.ws, projectAttention);
      expect(await f.asked()).toEqual([]);
      expect(await f.closed()).toEqual(['superseded']);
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

    it('R3: the job does not wait for a report that is closing the same questions', async () => {
      const f = await fixture();
      await f.report({
        state: 'waiting',
        steps: ['invite', 'check'].map((key) => ({ ...question, key })),
      });
      const [low, high] = (
        await t.db.tenant(f.ws, (tx) =>
          tx
            .select({ id: schema.attentionItems.id })
            .from(schema.attentionItems)
            .orderBy(schema.attentionItems.id),
        )
      ).map((item) => item.id);
      await f.configure('Welcome again');
      // A report that began under the old plan holds the second question, and
      // then needs the first.
      const report = await t.superuser.connect();
      const lock = (id: string | undefined) =>
        report.query('select 1 from attention_items where id=$1 for update', [id]);
      try {
        await report.query('begin');
        await lock(high);
        await t.db.tenant(f.ws, async (tx) => {
          await tx.execute(sql`set local lock_timeout='2s'`);
          await projectAttention(tx);
        });
        await lock(low);
      } finally {
        await report.query('rollback');
        report.release();
      }
      expect(await f.asked()).toEqual(['needs_input']);
      await t.db.tenant(f.ws, projectAttention);
      expect(await f.asked()).toEqual([]);
    });

    it('R3: a change with very many questions is closed in parts', async () => {
      const f = await fixture();
      await f.report(ask);
      await t.superuser.query(
        `with seeded as (
           insert into attention_items(workspace_id,source,source_key,principal,client_id,kind,reason,service,state,impact)
           select workspace_id,source,source_key||n,principal,client_id,kind,reason,service,state,1
           from attention_items cross join generate_series(1,700) n where workspace_id=$1 returning id,source_key)
         insert into issue_occurrences(workspace_id,item_id,operation,run_id,dispatch_id,episode)
         select o.workspace_id,s.id,s.source_key,o.run_id,o.dispatch_id,1
         from seeded s cross join issue_occurrences o where o.workspace_id=$1`,
        [f.ws],
      );
      const open = async () =>
        (
          await t.superuser.query(
            'select 1 from attention_items where workspace_id=$1 and closed_at is null',
            [f.ws],
          )
        ).rowCount;
      await f.configure('Welcome again');
      await t.db.tenant(f.ws, projectAttention);
      expect(await open()).toBe(201);
      await t.db.tenant(f.ws, projectAttention);
      expect(await open()).toBe(0);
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
