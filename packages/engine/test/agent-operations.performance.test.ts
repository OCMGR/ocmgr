import { randomUUID } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { createDb, rebuildMemberCache, schema, unlink } from '@ocmgr/db';
import { listOutbox, mcpLiveEventId, mcpTenantId, recordEvent } from '@ocmgr/events';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  databaseUrl,
  freshDatabase,
  linkPair,
  memberOf,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  seedWorkspaceWithOrganisation,
  type TestDatabase,
  userActor,
} from '../../db/test/harness.js';
import {
  reportingReference,
  reserveDispatch,
  routineReportContext,
} from '../../events/src/workflow-dispatch.js';
import { attentionQuery } from '../src/attention.js';
import { projectAttention, pruneOperations, scheduleSummaries } from '../src/attention-job.js';
import { runBackfill } from '../src/backfill.js';
import { describeAction, validateProtectedCall } from '../src/gateway-catalogue.js';
import { checkPolicy, findReferences, parseGatewayPolicy } from '../src/gateway-resolve.js';
import {
  bindContactDelivery,
  configureReporting,
  decideRunLink,
  getAction,
  getAttention,
  listActions,
  listAttention,
  listAutomations,
  listLinkAddresses,
  memberTimeline,
  mergeMembers,
  openAttention,
  openDeliveryIssues,
  operationsAccess,
  recoverAttention,
  redactMember,
  reportAction,
  reportProgress,
  resolveMemberIds,
  runInput,
  showRun,
  startRun,
  summariseAttention,
  triage,
  updateLinkAddress,
} from '../src/index.js';
import { readPieceStore } from '../src/piece-store.js';
import { writeProviderOutcomes } from '../src/provider-outcomes.js';
import { claimSources, projectSources } from '../src/source-attention.js';
import { measurePool } from './measure-pool.js';

it('binds every protected reference to a tool, exact pointer and live generation', () => {
  const schema = {
    type: 'object',
    properties: { email: { type: 'string' }, notes: { type: 'string' } },
  };
  const action = describeAction({ name: 'send', inputSchema: schema });
  const p = parseGatewayPolicy({
    version: 2,
    generation: 3,
    tools: ['send'],
    rules: [{ tool: 'send', fingerprint: action.fingerprint, inputs: { '/email': ['email'] } }],
  });
  const ref = `{{datum:${randomUUID()}.email}}`;
  checkPolicy(p, 'send', findReferences({ email: ref }));
  expect(() => checkPolicy(p, 'send', findReferences({ notes: ref }))).toThrow();
  expect(() => checkPolicy(p, 'other', [])).toThrow();
  expect(() => validateProtectedCall(p, 4, 'send', schema, {})).toThrow();
  expect(() =>
    validateProtectedCall(p, 3, 'send', { ...schema, required: ['email'] }, {}),
  ).toThrow();
  expect(() => parseGatewayPolicy({ ...p, version: 3 })).toThrow();
});
describe.skipIf(databaseUrl() === null)('agent operations', () => {
  let t: TestDatabase;
  let meter: ReturnType<typeof measurePool>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_WORKFLOWS', undefined);
    t = await freshDatabase();
    // Each createDb registers pool listeners. Share one instrumented client.
    meter = measurePool(t.pool);
    db = createDb(meter.pool);
  });
  beforeEach(() => {
    meter.statements.length = 0;
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await t?.close();
  });
  const owner = operationsAccess({ type: 'user', id: 'gareth' }, true, true);
  const other = operationsAccess({ type: 'user', id: 'ana' }, false, true);
  it('opens fresh source issues in bulk and still journals and notifies once per item', async () => {
    const ws = await seedWorkspace(t.system);
    const batch = await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`insert into attention_preferences(recipient,settings)
        values ('workspace','{"events":["opened"]}'),('user:other','{"events":["opened"]}')`);
      await tx.execute(sql`insert into signal_webhooks(name,destination,topics,filters,enabled)
        values('Issues','test',array['attention.opened'],'{}',true)`);
      await tx.execute(sql`insert into connections(kind,name,status)
        select 'generic','Source '||n,'needs_reauth' from generate_series(1,50)n`);
      return claimSources(tx);
    });
    await db.tenant(ws, (tx) => projectSources(tx, {}, batch));
    expect(
      meter.statements.filter((q) => /insert into "attention_items"/i.test(q.text)),
    ).toHaveLength(1);
    await t.db.tenant(ws, async (tx) => {
      await projectSources(tx, {}, batch);
      expect(
        (await tx.execute(sql`select 1 from attention_activity where action='opened'`)).rows,
      ).toHaveLength(50);
      expect((await tx.execute(sql`select recipient from attention_notifications`)).rows).toEqual(
        Array(50).fill({ recipient: 'workspace' }),
      );
      expect(
        (
          await tx.execute(sql`select 1 from signal_deliveries where topic='attention.opened'
        and data->>'source'='source_connection' and data->>'affected_count'='1'`)
        ).rows,
      ).toHaveLength(50);
    });
    const restored = await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`update connections set status='active',last_verify_ok=true,
        last_verify_at=clock_timestamp()+interval '1 second',last_success_at=clock_timestamp()+interval '2 seconds'`);
      return claimSources(tx);
    });
    meter.statements.length = 0;
    await db.tenant(ws, (tx) => projectSources(tx, {}, restored));
    expect(meter.statements.filter((q) => /update issue_occurrences/i.test(q.text))).toHaveLength(
      1,
    );
    await t.db.tenant(ws, async (tx) => {
      expect(
        (await tx.execute(sql`select 1 from attention_activity where action='resolved'`)).rows,
      ).toHaveLength(50);
      expect((await summariseAttention(tx, owner)).issues).toBe(0);
    });
  });
  it('keeps source work independent of workflow reporting and verifies recovery before closing', async () => {
    const ws = await seedWorkspace(t.system);
    vi.stubEnv('OCMGR_WORKFLOWS', 'off');
    try {
      await t.db.tenant(ws, async (tx) => {
        const id = await seedConnection(tx, 'generic');
        await tx.execute(sql`update connections set status='needs_reauth' where id=${id}`);
        await projectSources(tx);
        await tx.execute(sql`update connections set status='needs_reauth' where id=${id}`);
        await projectSources(tx);
        const page = await listAttention(
          tx,
          owner,
          attentionQuery.parse({ area: 'sources', connection_id: id.toUpperCase(), limit: 20 }),
        );
        expect(page.items).toMatchObject([
          { reason: 'reconnect_required', impact: 1, connection_id: id },
        ]);
        expect(
          (await listAttention(tx, owner, { area: 'automations', limit: 20 })).items,
        ).toHaveLength(0);
        await tx.execute(
          sql`update connections set status='active',last_verify_at=clock_timestamp()+interval '1 second',last_verify_ok=true where id=${id}`,
        );
        await projectSources(tx);
        expect((await summariseAttention(tx, owner)).issues).toBe(1);
        expect((await getAttention(tx, owner, page.items[0]?.id ?? '')).connection?.stage).toBe(
          'waiting_for_sync',
        );
        await tx.execute(
          sql`update connections set last_success_at=clock_timestamp()+interval '2 seconds' where id=${id}`,
        );
        await projectSources(tx);
        expect((await summariseAttention(tx, owner)).issues).toBe(0);
        await tx.execute(sql`insert into signal_webhooks(name,destination,topics,filters,enabled)
          values('Issues','test',array['attention.reopened'],'{}',true)`);
        for (let pass = 0; pass < 2; pass++) {
          await tx.execute(sql`update connections set status='needs_reauth' where id=${id}`);
          await projectSources(tx);
          expect((await summariseAttention(tx, owner)).items).toMatchObject([
            { id: page.items[0]?.id, impact: 1, reason: 'reconnect_required' },
          ]);
          const detail = await getAttention(tx, owner, page.items[0]?.id ?? '');
          expect(detail.connection?.action).toBe('settings');
          expect(detail.activity.filter((a) => a.action === 'reopened')).toHaveLength(1);
        }
        expect(
          (
            await tx.execute(sql`select data->>'reason_code' as reason from signal_deliveries
          where topic='attention.reopened'`)
          ).rows,
        ).toEqual([{ reason: 'reconnect_required' }]);
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('commits Tightknit outcomes alongside new identities and the page checkpoint on replay', async () => {
    const ws = await seedWorkspace(t.system);
    const c = await t.db.tenant(ws, async (tx) => {
      const id = await seedConnection(tx, 'generic');
      await tx.execute(
        sql`update connections set config='{"connector":"tightknit","communityName":"Community"}' where id=${id}`,
      );
      return id;
    });
    const at = new Date().toISOString();
    const externalId = 'prof_SAMPLE000001';
    const reader: Connector = {
      name: 'tightknit',
      source: 'generic',
      durableState: true,
      configSchema: z.record(z.string(), z.unknown()),
      cursorSchema: z.unknown(),
      setup: { inputs: [], humanSteps: [], verify: { description: 'Fixture' } },
      async verify() {
        return { ok: true, message: 'Fixture', details: {} };
      },
      async discover() {
        return [];
      },
      async backfill(ctx) {
        return {
          fragments: [
            {
              source: 'generic',
              externalId,
              field: 'name',
              value: 'Ada',
              verified: false,
              observedAt: at,
              connectionId: c,
              ingestRunId: ctx.ingestRunId,
            },
          ],
          outcomes: [
            {
              provider: 'tightknit',
              externalId,
              kind: 'journey_completed',
              key: 'alog_SAMPLE000001',
              at,
            },
          ],
          nextCursor: null,
          activities: [],
          stats: { requests: 2 },
          pieceStore: { communityThrough: Date.parse(at) },
        };
      },
    };
    for (let i = 0; i < 2; i++) {
      await runBackfill(t.db, ws, c, reader, {});
      await t.db.tenant(ws, async (tx) => {
        const actions = await listActions(tx, other, { provider: 'tightknit', limit: 10 });
        expect(
          (await listActions(tx, other, { record_type: 'intervention', limit: 1 })).actions,
        ).toEqual([]);
        expect(actions.actions).toMatchObject([
          { member_id: expect.any(String), kind: 'journey_completed' },
        ]);
        expect((await readPieceStore(tx, c)).store.communityThrough).toBe(Date.parse(at));
        expect((await tx.execute(sql`select 1 from activity_events`)).rows).toHaveLength(0);
      });
    }
  });
  it('moves a Slack run to a late start while keeping its result and exact cutoff', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx, 'generic');
      await tx.execute(
        sql`update connections set config='{"connector":"slack-workflows"}' where id=${c}`,
      );
      const end = {
        provider: 'slack-workflows',
        key: 'Tr12345',
        at: '2026-12-15T00:00:01.000Z',
        micros: 1797292801000000,
        kind: 'workflow_execution_result',
        state: 'succeeded',
      } as const;
      const start = {
        ...end,
        at: '2026-12-15T00:00:00.000719Z',
        micros: end.micros - 1000000 + 719,
        kind: 'workflow_execution_started',
        state: 'attempted',
      } as const;
      await writeProviderOutcomes(tx, c, 'slack-workflows', [end]);
      await writeProviderOutcomes(tx, c, 'slack-workflows', [start]);
      await writeProviderOutcomes(tx, c, 'slack-workflows', [start, end]);
      const q = { limit: 10, until: '2026-12-15T00:00:00.001Z' };
      expect((await listAutomations(tx, other, q)).runs).toMatchObject([
        { at: start.at, state: 'completed' },
      ]);
      expect((await listActions(tx, other, q)).actions).toMatchObject([
        { occurred_at: start.at, state: 'succeeded' },
      ]);
      expect((await listActions(tx, other, { ...q, until: start.at })).actions).toEqual([]);
    });
  });
  it('keeps a selected Slack execution separate from members, resolves provider corrections and resists replay', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const c = await seedConnection(tx, 'generic');
      await tx.execute(
        sql`update connections set config='{"connector":"slack-workflows"}' where id=${c}`,
      );
      const fact = {
        provider: 'slack-workflows',
        key: 'Tr12345',
        at: '2026-12-15T00:00:01.000Z',
        micros: 1797292801000000,
        kind: 'workflow_execution_result',
        state: 'failed',
      } as const;
      await writeProviderOutcomes(tx, c, 'slack-workflows', [fact, fact]);
      const action = (await listActions(tx, other, { provider: 'slack-workflows', limit: 10 }))
        .actions[0];
      if (!action) throw Error('Missing workflow');
      // Both feeds expose the same event. The cutoff is just after it, even
      // though a direct timestamptz cast would round back onto the event.
      const cutoff = '2026-12-15T01:00:01.0000001+01:00';
      const before = { limit: 10, until: cutoff };
      const after = { limit: 10, since: cutoff };
      expect({
        actionsBefore: (await listActions(tx, other, before)).actions.length,
        actionsAfter: (await listActions(tx, other, after)).actions.length,
        runsBefore: (await listAutomations(tx, other, before)).runs.length,
        runsAfter: (await listAutomations(tx, other, after)).runs.length,
      }).toEqual({ actionsBefore: 1, actionsAfter: 0, runsBefore: 1, runsAfter: 0 });
      expect((await listAutomations(tx, other, { limit: 10 })).runs).toMatchObject([
        { type: 'provider_execution', state: 'failed', id: action.id, receipt: null },
      ]);
      expect(
        (await listActions(tx, other, { record_type: 'member_event', limit: 1 })).actions,
      ).toEqual([]);
      expect(action).toMatchObject({ member_id: null, state: 'failed', kind: 'slack_workflow' });
      const issue = (await summariseAttention(tx, other)).items[0];
      if (!issue) throw Error('Missing failed workflow issue');
      expect((await getAttention(tx, other, issue.id)).occurrences).toMatchObject([
        { actionId: action.id },
      ]);
      const started = {
        ...fact,
        at: '2026-12-15T00:00:00.000Z',
        micros: fact.micros - 1000000,
        kind: 'workflow_step_started',
        state: 'attempted',
        step: 2,
        stepRef: 'Fx12345',
      } as const;
      await writeProviderOutcomes(tx, c, 'slack-workflows', [started, fact]);
      const detail = await getAction(tx, other, action.id);
      expect(detail.history).toHaveLength(2);
      expect(detail.state).toBe('failed');
      expect(JSON.stringify(detail)).not.toContain('Tr12345');
      await writeProviderOutcomes(tx, c, 'slack-workflows', [
        {
          ...fact,
          state: 'succeeded',
          micros: fact.micros + 1000000,
          at: '2026-12-15T00:00:02.000Z',
        },
      ]);
      expect((await summariseAttention(tx, other)).issues).toBe(0);
      expect((await getAction(tx, other, action.id)).state).toBe('succeeded');
      expect((await listActions(tx, other, { provider: 'tightknit', limit: 10 })).actions).toEqual(
        [],
      );
      expect((await tx.execute(sql`select 1 from members`)).rows).toHaveLength(0);
    });
  });
  it('attributes a Tightknit milestone to its own member once, and never restores an erased subject', async () => {
    const ws = await seedWorkspace(t.system),
      member = randomUUID();
    const c = await t.db.tenant(ws, (tx) => seedConnection(tx, 'generic'));
    await t.superuser.query('insert into members(id,workspace_id) values($1,$2)', [member, ws]);
    const fact = {
      provider: 'tightknit',
      externalId: 'prof_SAMPLE000001',
      key: 'alog_SAMPLE000001',
      at: '2026-12-15T00:00:01.000Z',
      kind: 'milestone_completed',
    } as const;
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(
        sql`update connections set config='{"connector":"tightknit"}' where id=${c}`,
      );
      await tx.execute(
        sql`insert into identities(connection_id,source_kind,external_id,member_id) values (${c},'generic',${fact.externalId},${member})`,
      );
      await writeProviderOutcomes(tx, c, 'tightknit', [fact]);
      await writeProviderOutcomes(tx, c, 'tightknit', [fact]);
      expect(
        (await listActions(tx, other, { provider: 'tightknit', member_id: member, limit: 10 }))
          .actions,
      ).toMatchObject([{ kind: 'milestone_completed', member_id: member, evidence: 'confirmed' }]);
      expect((await tx.execute(sql`select 1 from activity_events`)).rows).toHaveLength(0);
      await expect(writeProviderOutcomes(tx, c, 'slack-workflows', [fact])).rejects.toThrow(
        'mismatch',
      );
    });
    await t.superuser.query(
      'update community_action_subjects set member_id=null where workspace_id=$1',
      [ws],
    );
    await t.db.tenant(ws, async (tx) => {
      await writeProviderOutcomes(tx, c, 'tightknit', [fact]);
      expect((await listActions(tx, owner, { provider: 'all', limit: 10 })).actions).toEqual([]);
    });
  });
  it('makes Outbox available by default but reserves only enabled workflows', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      expect((await summariseAttention(tx, owner)).issues).toBe(0);
      await reserveDispatch(tx, 'tenant', 'no-subscription', 'event', 'id');
      expect((await tx.execute(sql`select 1 from workflow_dispatches`)).rows).toHaveLength(0);
    });
    vi.stubEnv('OCMGR_WORKFLOWS', 'off');
    try {
      expect((await t.db.tenant(ws, (tx) => summariseAttention(tx, owner))).issues).toBe(0);
      await expect(
        t.db.tenant(ws, (tx) => listAutomations(tx, owner, { limit: 20 })),
      ).rejects.toThrow('Enable OCMGR_WORKFLOWS');
    } finally {
      vi.stubEnv('OCMGR_WORKFLOWS', undefined);
    }
  });
  it('keeps long-term action evidence after cleanup and hides erased subjects', async () => {
    const ws = await seedWorkspace(t.system),
      member = randomUUID();
    await t.superuser.query('insert into members(id,workspace_id) values($1,$2)', [member, ws]);
    const action = await t.db.tenant(ws, (tx) =>
      reportAction(tx, owner, {
        member_id: member,
        kind: 'welcome',
        state: 'succeeded',
        operation_key: 'history',
        update_id: 'reported',
      }),
    );
    for (const table of [
      'community_actions',
      'community_action_subjects',
      'community_action_evidence',
    ])
      await t.superuser.query(
        `update ${table} set created_at=now()-interval '4 years' where workspace_id=$1`,
        [ws],
      );
    await pruneOperations(t.db);
    expect((await t.db.tenant(ws, (tx) => getAction(tx, owner, action.id))).history).toHaveLength(
      1,
    );
    await t.superuser.query(
      'update community_action_subjects set member_id=null where workspace_id=$1',
      [ws],
    );
    await expect(t.db.tenant(ws, (tx) => getAction(tx, owner, action.id))).rejects.toThrow();
  });
  it('counts distinct operations in a fresh batch and ignores old operations on reopen', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const cause = {
        source: 'remote',
        key: 'hook:failed',
        service: 'hook',
        reason: 'failed',
        principal: 'workspace',
        client: '',
      };
      const first = { operation: 'remote:first:1', deliveryId: 'first' };
      const next = { operation: 'remote:next:1', deliveryId: 'next' };
      await openDeliveryIssues(tx, cause, [first, first]);
      expect(
        (await tx.execute(sql`select episode,impact,version from attention_items`)).rows,
      ).toEqual([{ episode: 1, impact: 1, version: 1 }]);
      await recoverAttention(tx, sql`delivery_id='first'`);
      await openDeliveryIssues(tx, cause, [first, next, next]);
      expect(
        (await tx.execute(sql`select episode,impact,version from attention_items`)).rows,
      ).toEqual([{ episode: 2, impact: 1, version: 3 }]);
    });
  });
  it('batches Slack execution results and preserves impact and version through corrections', async () => {
    const ws = await seedWorkspace(t.system);
    const c = await t.db.tenant(ws, async (tx) => {
      const id = await seedConnection(tx, 'generic');
      await tx.execute(
        sql`update connections set config='{"connector":"slack-workflows"}' where id=${id}`,
      );
      return id;
    });
    const page = async (state: 'succeeded' | 'failed', second: number) => {
      const facts = Array.from({ length: 100 }, (_, i) => ({
        provider: 'slack-workflows' as const,
        key: `Tr12345${i}`,
        at: `2026-12-15T00:00:0${second}.000Z`,
        micros: 1797292800000000 + second * 1000000,
        kind: 'workflow_execution_result' as const,
        state,
      }));
      meter.statements.length = 0;
      await db.tenant(ws, (tx) => writeProviderOutcomes(tx, c, 'slack-workflows', facts));
      expect.soft(meter.statements.length).toBeLessThan(25);
    };
    await page('succeeded', 1);
    await page('failed', 2);
    await page('succeeded', 3);
    await page('succeeded', 3);
    // A later correction to failed still names the same executions. None
    // can open a second occurrence, even when the whole page is a replay.
    await page('failed', 4);
    await t.db.tenant(ws, async (tx) => {
      expect(
        (await tx.execute(sql`select impact,state,version from attention_items`)).rows,
      ).toEqual([{ impact: 0, state: 'resolved', version: 200 }]);
      expect(
        (await tx.execute(sql`select action from attention_activity order by action`)).rows,
      ).toEqual([{ action: 'opened' }, { action: 'resolved' }]);
    });
  });
  it('opens and recovers independent issues in bulk and respects followers and mutes', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`insert into attention_signals(source,delivery,service,reason,state)
        select 'remote',n::text,'hook'||n,'failed','open' from generate_series(1,50)n`);
    });
    expect(await db.tenant(ws, projectAttention)).toBe(50);
    expect.soft(meter.statements.length).toBeLessThan(25);
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`insert into attention_preferences(recipient,settings)
        values ('workspace','{"events":["resolved"]}'),('user:other','{"events":["resolved"]}')`);
      await tx.execute(sql`insert into signal_webhooks(name,destination,topics,filters,enabled)
        values('Issues','test',array['attention.resolved'],'{}',true)`);
      await tx.execute(sql`insert into attention_followers(item_id,recipient,following,muted_until)
        select id,'workspace',false,now()+interval '1 hour' from attention_items where service='hook1'
        union all select id,'user:other',true,null from attention_items where service='hook2'`);
      await tx.execute(sql`update attention_signals set state='recovered',pending=true`);
    });
    meter.statements.length = 0;
    expect(await db.tenant(ws, projectAttention)).toBe(50);
    expect.soft(meter.statements.length).toBeLessThan(25);
    await t.db.tenant(ws, async (tx) => {
      expect(
        (
          await tx.execute(
            sql`select 1 from attention_items where state='resolved' and impact=0 and version=2`,
          )
        ).rows,
      ).toHaveLength(50);
      expect(
        (await tx.execute(sql`select 1 from attention_activity where action='resolved'`)).rows,
      ).toHaveLength(50);
      expect(
        (await tx.execute(sql`select 1 from signal_deliveries where topic='attention.resolved'`))
          .rows,
      ).toHaveLength(49);
      expect(
        (
          await tx.execute(
            sql`select recipient,count(*)::int n from attention_notifications group by recipient order by recipient`,
          )
        ).rows,
      ).toEqual([
        { recipient: 'user:other', n: 1 },
        { recipient: 'workspace', n: 49 },
      ]);
    });
  });
  it('batches repeat failures and reopens once per issue, ignoring replayed operations', async () => {
    const ws = await seedWorkspace(t.system);
    async function project(phase: string, expected: number) {
      meter.statements.length = 0;
      expect(await db.tenant(ws, projectAttention)).toBe(expected);
      expect.soft(meter.statements.length, phase).toBeLessThan(25);
    }
    async function fail(page: number) {
      await t.db.tenant(ws, (tx) =>
        tx.execute(sql`insert into attention_signals(source,delivery,service,reason,state)
          select 'remote',${page}::text||'-'||n,'hook'||n,'failed','open' from generate_series(1,50)n`),
      );
    }
    await fail(1);
    await project('first', 50);
    await fail(2);
    await project('more', 50);
    await t.db.tenant(ws, (tx) =>
      tx.execute(sql`update attention_signals set state='recovered',pending=true`),
    );
    await project('recover', 100);
    await t.db.tenant(ws, (tx) =>
      tx.execute(sql`update attention_signals set state='open',pending=true`),
    );
    await project('replay', 100);
    await t.db.tenant(ws, async (tx) => {
      expect(
        (
          await tx.execute(
            sql`select 1 from attention_items where state='resolved' and impact=0 and version=4 and episode=1`,
          )
        ).rows,
      ).toHaveLength(50);
    });
    await t.db.tenant(ws, (tx) =>
      tx.execute(sql`insert into signal_webhooks(name,destination,topics,filters,enabled)
        values('Issues','test',array['attention.reopened'],'{}',true)`),
    );
    await fail(3);
    await fail(4);
    await project('reopen', 100);
    await t.db.tenant(ws, async (tx) => {
      expect(
        (
          await tx.execute(
            sql`select 1 from attention_items where state='open' and impact=2 and version=6 and episode=2`,
          )
        ).rows,
      ).toHaveLength(50);
      // The notification records the first new occurrence, even though the
      // second has already been folded into the stored impact and revision.
      expect(
        (
          await tx.execute(sql`select 1 from signal_deliveries where topic='attention.reopened'
        and data->>'episode'='2' and data->>'affected_count'='1' and data->>'revision'='5'`)
        ).rows,
      ).toHaveLength(50);
      expect(
        (await tx.execute(sql`select 1 from attention_activity where action='reopened'`)).rows,
      ).toHaveLength(50);
      expect(
        (await tx.execute(sql`select 1 from issue_occurrences where state='open' and episode=2`))
          .rows,
      ).toHaveLength(100);
    });
  });
  it('keeps missing and private subscriptions out of workspace alerts in a mixed batch', async () => {
    const { ws, actor, sub } = await testSubscription();
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`insert into attention_preferences(recipient,settings)
        values ('workspace','{"events":["opened","resolved"]}')`);
      await tx.execute(sql`insert into signal_webhooks(name,destination,topics,filters,enabled)
        values('Issues','test',array['attention.opened','attention.resolved'],'{}',true)`);
      await tx.execute(sql`insert into attention_signals(source,delivery,service,reason,state)
        values ('remote','1','hook','failed','open'),('remote','2',${sub},'failed','open'),
               ('remote','3','sub_missing','failed','open'),('remote','4','hook','failed','open')`);
      expect(await projectAttention(tx)).toBe(4);
      expect((await listAttention(tx, other, { limit: 10 })).items).toMatchObject([
        { service: 'hook', impact: 2, version: 2 },
      ]);
      expect((await listAttention(tx, actor, { limit: 10 })).items).toHaveLength(2);
      await tx.execute(sql`update attention_signals set state='recovered',pending=true`);
      expect(await projectAttention(tx)).toBe(4);
      expect(
        (await tx.execute(sql`select kind from attention_notifications order by kind`)).rows,
      ).toEqual([{ kind: 'opened' }, { kind: 'resolved' }]);
      expect(
        (
          await tx.execute(
            sql`select topic,data->>'affected_count' impact,data->>'revision' revision from signal_deliveries order by topic`,
          )
        ).rows,
      ).toEqual([
        { topic: 'attention.opened', impact: '1', revision: '1' },
        { topic: 'attention.resolved', impact: '0', revision: '4' },
      ]);
    });
  });
  it('bounds statements for a page of failures and recoveries of one destination', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, (tx) =>
      tx.execute(
        sql`insert into outbox_deliveries(tenant,destination_id,event_key,transport_id,first_at,last_at,state)
        select ${ws},'hook',n::text,n::text,now(),now(),'failed' from generate_series(1,100)n`,
      ),
    );
    expect(await db.tenant(ws, projectAttention)).toBe(100);
    const opened = meter.statements.length;
    expect((await t.db.tenant(ws, (tx) => summariseAttention(tx, owner))).items[0]?.impact).toBe(
      100,
    );
    await t.db.tenant(ws, (tx) => tx.execute(sql`update outbox_deliveries set state='received'`));
    meter.statements.length = 0;
    expect(await db.tenant(ws, projectAttention)).toBe(100);
    const recovered = meter.statements.length;
    await t.db.tenant(ws, async (tx) => {
      expect(
        (await tx.execute(sql`select impact,state,version from attention_items`)).rows,
      ).toEqual([{ impact: 0, state: 'resolved', version: 200 }]);
      expect(
        (await tx.execute(sql`select action from attention_activity order by action`)).rows,
      ).toEqual([{ action: 'opened' }, { action: 'resolved' }]);
      expect(await projectAttention(tx)).toBe(0);
    });
    expect.soft(opened).toBeLessThan(25);
    expect(recovered).toBeLessThan(25);
  });
  it('closes the previous episode before grouping new failures and keeps uncertain sends separate', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`insert into attention_signals(source,delivery,service,reason,state)
        values ('remote','first','hook','failed','open')`);
      await projectAttention(tx);
      await tx.execute(sql`update attention_signals set state='recovered',pending=true,updated_at=now()
        where delivery='first'`);
      await tx.execute(sql`insert into attention_signals(source,delivery,service,reason,state,updated_at)
        select 'remote',n::text,'hook',case when n<=2 then 'failed' else 'uncertain' end,
          'open',now()+n*interval '1 second' from generate_series(1,4)n`);
      expect(await projectAttention(tx)).toBe(5);
      expect(
        (
          await tx.execute(sql`select source_key,episode,impact,version from attention_items
          where closed_at is null order by source_key`)
        ).rows,
      ).toEqual([
        { source_key: 'hook:failed', episode: 2, impact: 2, version: 4 },
        { source_key: 'hook:uncertain:3', episode: 1, impact: 1, version: 1 },
        { source_key: 'hook:uncertain:4', episode: 1, impact: 1, version: 1 },
      ]);
      expect(
        (
          await tx.execute(sql`select operation,state,episode from issue_occurrences
          where delivery_id='first'`)
        ).rows,
      ).toEqual([{ operation: 'remote:first:1', state: 'recovered', episode: 1 }]);
    });
  });
  it('coalesces delivery signals, alerts once, recovers and prunes only expired items', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(
        sql`insert into attention_preferences(recipient,settings) values('workspace','{"enabled":true,"events":["opened","reopened"]}')`,
      );
      await tx.execute(
        sql`insert into outbox_deliveries(tenant,destination_id,event_key,transport_id,first_at,last_at,state) select ${ws},'hook',n::text,n::text,now(),now(),'failed' from generate_series(1,143)n`,
      );
      await projectAttention(tx);
      await projectAttention(tx);
      await scheduleSummaries(tx);
      expect((await summariseAttention(tx, owner)).items[0]?.impact).toBe(143);
      expect((await tx.execute(sql`select 1 from attention_notifications`)).rows).toHaveLength(1);
      await tx.execute(
        sql`update outbox_deliveries set state='received' where event_key::int<=141`,
      );
      await projectAttention(tx);
      await projectAttention(tx);
      const summary = await summariseAttention(tx, owner);
      expect(summary.items[0]?.impact).toBe(2);
      const active = summary.items[0];
      if (!active) throw Error('Missing issue');
      const occurrence = (await getAttention(tx, owner, active.id)).occurrences[0];
      if (!occurrence) throw Error('Missing update');
      const reviewed = await triage(tx, owner, {
        id: active.id,
        action: 'review',
        occurrence: occurrence.id,
        version: active.version,
        key: 'verified',
        comment: 'Verified this update.',
      });
      expect(reviewed.item.impact).toBe(1);
      const remaining = reviewed.occurrences.find((o) => o.state === 'open');
      if (!remaining) throw Error('Missing second update');
      await expect(
        triage(tx, owner, {
          id: active.id,
          action: 'review',
          occurrence: remaining.id,
          version: active.version,
          key: 'verified',
          comment: 'Verified this update.',
        }),
      ).rejects.toThrow('already in use');
      const checked = await triage(tx, owner, {
        id: active.id,
        action: 'review',
        occurrence: remaining.id,
        version: reviewed.item.version,
        key: 'verified-two',
        comment: 'Second verified.',
      });
      expect(checked.item.state).toBe('resolved');
      const reopened = await triage(tx, owner, {
        id: active.id,
        action: 'reopen',
        version: checked.item.version,
        key: 'reopen',
      });
      expect(reopened.item.impact).toBe(2);
      expect(reopened.activity.some((entry) => entry.action === 'reopen')).toBe(true);
      expect(
        (await tx.execute(sql`select kind from attention_notifications where kind='reopened'`))
          .rows,
      ).toHaveLength(1);
      await tx.execute(sql`update outbox_deliveries set state='received'`);
      await projectAttention(tx);
      expect((await summariseAttention(tx, owner)).issues).toBe(0);
      await tx.execute(sql`update attention_items set closed_at=now()-interval '91 days'`);
    });
    await pruneOperations(t.db);
    await t.db.tenant(ws, async (tx) => {
      expect((await tx.execute(sql`select 1 from issue_occurrences`)).rows).toHaveLength(0);
    });
  });
  it('groups incidents, handles partial recovery and keeps human review separate', async () => {
    const ws = await seedWorkspace(t.system),
      second = await seedWorkspace(t.system);
    const cause = {
      key: 'contacts',
      source: 'sink',
      reason: 'reconnect',
      principal: 'workspace',
      client: '',
      service: 'HubSpot',
    };
    const item = await t.db.tenant(ws, async (tx) => {
      const first = await openAttention(tx, cause, { operation: 'one' });
      await openAttention(tx, cause, { operation: 'two' });
      await openAttention(tx, cause, { operation: 'one' });
      expect((await getAttention(tx, owner, first.id)).item.impact).toBe(2);
      await recoverAttention(tx, sql`operation='one'`);
      return (await getAttention(tx, owner, first.id)).item;
    });
    expect(item.impact).toBe(1);
    await expect(t.db.tenant(second, (tx) => getAttention(tx, owner, item.id))).rejects.toThrow();
    await t.db.tenant(ws, async (tx) => {
      const command = {
        key: 'done',
        id: item.id,
        action: 'resolve' as const,
        comment: 'Verified manually',
        version: item.version,
      };
      await triage(tx, owner, command);
      await triage(tx, owner, command);
      await openAttention(tx, cause, { operation: 'two' });
      expect((await summariseAttention(tx, owner)).issues).toBe(0);
      const active = await openAttention(tx, cause, { operation: 'three' });
      await tx.execute(
        sql`insert into attention_preferences(recipient,settings) values('user:ana','{"enabled":true,"events":["mention","comment"]}')`,
      );
      const mention = {
        id: active.id,
        version: active.version,
        action: 'comment' as const,
        key: 'consult',
        comment: 'Please check',
        mention: 'user:ana',
      };
      await expect(triage(tx, owner, mention, [])).rejects.toThrow();
      await triage(tx, owner, mention, ['user:ana']);
      await triage(tx, owner, mention, ['user:ana']);
      expect(
        (await tx.execute(sql`select kind from attention_notifications where recipient='user:ana'`))
          .rows,
      ).toEqual([{ kind: 'mention' }]);
      expect((await summariseAttention(tx, owner)).issues).toBe(1);
    });
  });
  it('preserves one reported action across retries without creating contributions', async () => {
    const ws = await seedWorkspace(t.system),
      member = randomUUID();
    await t.superuser.query('insert into members(id,workspace_id) values($1,$2)', [member, ws]);
    const input = {
      kind: 'welcome' as const,
      state: 'succeeded' as const,
      operation_key: 'welcome',
      update_id: 'sent',
      member_id: member,
    };
    await t.db.tenant(ws, async (tx) => {
      const first = await reportAction(tx, owner, input);
      expect(await reportAction(tx, owner, input)).toEqual(first);
      expect((await memberTimeline(tx, owner, { id: member, limit: 5 })).items).toMatchObject([
        { id: first.id, type: 'action' },
      ]);
      expect((await memberTimeline(tx, other, { id: member, limit: 5 })).items).toMatchObject([
        { id: first.id, limited: true, kind: 'welcome', state: 'succeeded' },
      ]);
      expect(first.evidence).toBe('reported');
      expect((await listActions(tx, other, { limit: 10 })).actions).toMatchObject([
        { id: first.id, limited: true, actor: 'another_reporter' },
      ]);
      expect((await listActions(tx, owner, { member_id: member, limit: 10 })).actions).toHaveLength(
        1,
      );
      expect((await tx.execute(sql`select 1 from activity_events`)).rows).toHaveLength(0);
    });
  });
  it.each(['google-sheets', 'bigquery', 's3', 'snowflake', 'postgres'])(
    'requires an exact %s write receipt before confirming a profile sync',
    async (mapping) => {
      const ws = await seedWorkspace(t.system),
        member = randomUUID(),
        sink = randomUUID(),
        id = randomUUID();
      const connection = await t.db.tenant(ws, (tx) => seedConnection(tx));
      await t.superuser.query(
        "insert into sinks(id,workspace_id,name,kind,mapping,connection_id) values($1,$2,'Profiles','warehouse',$3,$4)",
        [sink, ws, mapping, connection],
      );
      await t.superuser.query('insert into members(id,workspace_id) values($1,$2)', [member, ws]);
      await t.superuser.query(
        "insert into sink_deliveries(workspace_id,id,event_id,sink_id,member_id,status,attempts) values($1,$2,gen_random_uuid(),$3,$4,'pending',1)",
        [ws, id, sink, member],
      );
      await t.db.tenant(ws, async (tx) => {
        const action = await reportAction(tx, owner, {
          member_id: member,
          kind: 'profile_sync',
          operation_key: 'sync',
          state: 'attempted',
          update_id: 'one',
        });
        await bindContactDelivery(tx, owner, action.id, member, id, 'profile_sync');
        await tx.execute(
          sql`update sink_deliveries set status='sent',sent_at=now(),far_id='12' where id=${id}`,
        );
        await projectAttention(tx);
        expect((await getAction(tx, owner, action.id)).evidence).toBe('reported');
        await tx.execute(
          sql`update sink_deliveries set provider_receipt=${mapping} where id=${id}`,
        );
        await projectAttention(tx);
        await projectAttention(tx);
        const read = await getAction(tx, owner, action.id);
        expect(read).toMatchObject({ state: 'succeeded', evidence: 'confirmed' });
        expect(read.history.filter((e) => e.source === `${mapping}_receipt`)).toHaveLength(1);
      });
    },
  );
  it('confirms only an explicitly linked CRM operation with a provider receipt', async () => {
    const ws = await seedWorkspace(t.system),
      member = randomUUID(),
      sink = randomUUID(),
      id = randomUUID();
    const connection = await t.db.tenant(ws, (tx) => seedConnection(tx));
    await t.superuser.query(
      "insert into sinks(id,workspace_id,name,kind,mapping,connection_id) values($1,$2,'Contacts','crm','hubspot',$3)",
      [sink, ws, connection],
    );
    await t.superuser.query('insert into members(id,workspace_id) values($1,$2)', [member, ws]);
    await t.superuser.query(
      "insert into sink_deliveries(workspace_id,id,event_id,sink_id,member_id,status,attempts) values($1,$2,gen_random_uuid(),$3,$4,'pending',1)",
      [ws, id, sink, member],
    );
    await t.db.tenant(ws, async (tx) => {
      const input = {
        member_id: member,
        kind: 'contact' as const,
        operation_key: 'upsert',
        state: 'attempted' as const,
        update_id: 'one',
      };
      await tx.execute(sql`update sink_deliveries set last_error='try again' where id=${id}`);
      await projectAttention(tx);
      expect((await summariseAttention(tx, owner)).issues).toBe(0);
      await tx.execute(
        sql`insert into attention_preferences(recipient,settings) values('workspace','{"enabled":true,"first_failure":true,"events":[]}'),('user:gareth','{"enabled":true,"summary":true,"time":"09:00","timezone":"Europe/London","daily":["assign"],"events":[]}')`,
      );
      await tx.execute(sql`update sink_deliveries set last_error='try again' where id=${id}`);
      await projectAttention(tx);
      const issue = (await summariseAttention(tx, owner)).items[0];
      if (!issue) throw Error('Missing first-failure issue');
      await triage(tx, owner, {
        action: 'claim',
        id: issue.id,
        key: 'claim',
        version: issue.version,
      });
      for (const at of ['2026-12-21T09:05:00Z', '2026-12-21T09:10:00Z'])
        await scheduleSummaries(tx, new Date(at));
      expect(
        (await tx.execute(sql`select 1 from attention_notifications where kind='summary'`)).rows,
      ).toHaveLength(1);
      const action = await reportAction(tx, owner, input);
      const declined = await reportAction(tx, owner, {
        ...input,
        operation_key: 'decline',
        state: 'declined',
      });
      await expect(bindContactDelivery(tx, owner, declined.id, member)).rejects.toThrow(
        'approved or attempted',
      );
      await bindContactDelivery(tx, owner, action.id, member);
      await bindContactDelivery(tx, owner, action.id, member, id);
      await tx.execute(
        sql`update sink_deliveries set status='sent',sent_at=now(),far_id='contact_42' where id=${id}`,
      );
      await projectAttention(tx);
      await projectAttention(tx);
      expect((await summariseAttention(tx, owner)).issues).toBe(0);
      const read = await getAction(tx, owner, action.id);
      expect(read).toMatchObject({ evidence: 'confirmed', state: 'succeeded' });
      expect(read.history.filter((e) => e.source === 'crm_receipt')).toHaveLength(1);
      expect(await reportAction(tx, owner, input)).toEqual(read);
    });
  });
  it('preserves writes made between claiming and projecting a source', async () => {
    const ws = await seedWorkspace(t.system);
    const id = await t.db.tenant(ws, (tx) => seedConnection(tx, 'generic'));
    const claimed = await t.db.tenant(ws, claimSources);
    await t.db.tenant(ws, (tx) =>
      tx.execute(sql`update connections set status='needs_reauth' where id=${id}`),
    );
    await t.db.tenant(ws, (tx) => projectSources(tx, {}, claimed));
    const changed = await t.db.tenant(ws, claimSources);
    expect(changed).toMatchObject([{ delivery: id }]);
    await t.db.tenant(ws, async (tx) => {
      await projectSources(tx, {}, changed);
      expect((await summariseAttention(tx, owner)).issues).toBe(1);
      expect((await tx.execute(sql`select 1 from issue_occurrences`)).rows).toHaveLength(1);
    });
  });
  async function pendingSource() {
    const ws = await seedWorkspace(t.system);
    const id = await t.db.tenant(ws, (tx) => seedConnection(tx, 'generic'));
    await t.db.tenant(ws, (tx) =>
      tx.execute(
        sql`insert into inbound_events(connection_id,provider_event_id,status,verified) values(${id},'first','failed',true)`,
      ),
    );
    const readSignal = () =>
      t.db.tenant(ws, async (tx) => {
        const { rows } = await tx.execute<{ id: string; pending: boolean; reason: string }>(
          sql`select id,pending,reason from attention_signals where source='source_dirty' and delivery=${id}`,
        );
        return rows[0];
      });
    const signal = await readSignal();
    expect(signal).toMatchObject({ pending: true, reason: 'changed' });
    return { ws, id, signal, readSignal };
  }
  it('lets concurrent intake on one source skip a signal that is already pending', async () => {
    const { ws, id, signal, readSignal } = await pendingSource();
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(
        sql`insert into inbound_events(connection_id,provider_event_id,status,verified) values(${id},'second','failed',true)`,
      );
      // The first transaction is still open. Before 0372 its skipped upsert held
      // the signal row's lock, so this insert waited for it.
      await t.db.tenant(ws, async (other) => {
        await other.execute(sql`set local lock_timeout = '1s'`);
        await other.execute(
          sql`insert into inbound_events(connection_id,provider_event_id,status,verified) values(${id},'third','failed',true)`,
        );
      });
    });
    expect(await readSignal()).toEqual(signal);
  });
  it('skips a pending source claim while a delivery is still open', async () => {
    const { ws, id, signal, readSignal } = await pendingSource();
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(
        sql`insert into inbound_events(connection_id,provider_event_id,status,verified) values(${id},'second','failed',true)`,
      );
      const claimed = await t.db.tenant(ws, claimSources);
      expect(claimed.map((row) => row.id)).not.toContain(signal?.id);
    });
    expect(await readSignal()).toEqual(signal);
  });
  it('retains an intake failure after the detection window until its own successful replay', async () => {
    const ws = await seedWorkspace(t.system);
    const id = await t.db.tenant(ws, (tx) => seedConnection(tx, 'generic')),
      intake = randomUUID();
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(
        sql`insert into inbound_events(id,connection_id,provider_event_id,status,verified) values(${intake},${id},'original','failed',true)`,
      );
      await projectSources(tx);
      const page = await listAttention(tx, owner, { area: 'sources', limit: 10 });
      expect(page.items).toMatchObject([{ reason: 'delivery_failed' }]);
      expect((await getAttention(tx, owner, page.items[0]?.id ?? '')).connection).toMatchObject({
        action: 'intake',
        intake_id: intake,
      });
    });
    // Retention time is immutable to the application role.
    await t.superuser.query(
      "update inbound_events set received_at=now()-interval '8 days' where id=$1",
      [intake],
    );
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(
        sql`insert into inbound_events(connection_id,provider_event_id,status,verified,replayed_from) values(${id},'other#replay-1','processed',true,${intake})`,
      );
      await projectSources(tx);
      expect((await summariseAttention(tx, owner)).issues).toBe(1);
      await tx.execute(
        sql`insert into inbound_events(connection_id,provider_event_id,status,verified,replayed_from) values(${id},'original#replay-1','processed',true,${intake})`,
      );
      await projectSources(tx);
      expect((await summariseAttention(tx, owner)).issues).toBe(0);
    });
  });
  it('ties routine receipts and manual reports to single sends, checking revocation and safe links', async () => {
    const ws = await seedWorkspace(t.system);
    const key = randomUUID(),
      subscription = `cr_${randomUUID()}`,
      event = randomUUID(),
      delivery = `rd_${randomUUID()}`,
      reporter = operationsAccess({ type: 'api', id: key }, false, false);
    await t.superuser.query(
      "insert into api_keys(id,workspace_id,name,prefix,secret_hash,scopes,created_by_type) values($1::uuid,$2,'Routine',$1::uuid::text,repeat('b',64),'{}','user')",
      [key, ws],
    );
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(
        sql`insert into routine_destinations(id,url,topics,token_enc) values(${subscription},'https://example.invalid','{}','test')`,
      );
      await tx.execute(
        sql`insert into outbound_events(id,topic,payload,occurred_at) values(${event},'member.tagged','{}',now())`,
      );
      await tx.execute(
        sql`insert into routine_deliveries(id,destination_id,event_id,status,manual,session_url) values(${delivery},${subscription},${event},'success',true,'https://claude.ai/code/session_valid')`,
      );
      expect(await routineReportContext(tx, subscription, event, delivery)).toBe('');
      await configureReporting(tx, owner, {
        enabled: true,
        id: subscription,
        plan: { webhook_key: key, name: 'Welcomes', agent: 'Claude', steps: [] },
      });
      const context = await routineReportContext(tx, subscription, event, delivery);
      expect(context).toContain(delivery);
      expect(context).not.toContain(key);
      const pending = await listAutomations(tx, owner, { limit: 10 });
      expect(pending.runs).toMatchObject([
        {
          type: 'pending_dispatch',
          receipt: delivery,
          session_url: 'https://claude.ai/code/session_valid',
          trigger: 'member.tagged',
        },
      ]);
      const run = await startRun(tx, reporter, {
        subscription,
        delivery,
        execution_key: 'initial',
      });
      expect(run).not.toHaveProperty('session_url');
      expect((await listAutomations(tx, other, { limit: 10 })).runs).toEqual([]);
      expect((await listAutomations(tx, owner, { limit: 10 })).runs).toMatchObject([
        { type: 'run', id: run.id, receipt: delivery, trigger: 'member.tagged' },
      ]);
      await tx.execute(
        sql`update routine_deliveries set session_url='https://claude.ai.example.invalid/code/session_fake' where id=${delivery}`,
      );
      expect((await listAutomations(tx, owner, { limit: 10 })).runs[0]?.session_url).toBeNull();
      const created = randomUUID(),
        erased = randomUUID();
      await tx.execute(
        sql`insert into outbound_events(id,topic,payload,occurred_at,redacted_at) values(${created},'member.created','{}',now(),null),(${erased},'member.created','{}',now(),now())`,
      );
      for (const [key, trigger] of [
        [created, 'member.created'],
        [`${created}.commonroom`, 'commonroom.contact'],
        [`${created}.other`, null],
        [erased, null],
      ] as const) {
        const send = `rd_${randomUUID()}`;
        await tx.execute(
          sql`insert into routine_deliveries(id,destination_id,event_id,status,manual) values(${send},${subscription},${key},'success',true)`,
        );
        await reserveDispatch(tx, 'routine', subscription, key, send);
        const { runs } = await listAutomations(tx, owner, { limit: 20 });
        expect(runs.find((r) => r.receipt === send)).toMatchObject({ trigger });
      }
      for (const sent of ['member', 'organisation']) {
        const byHand = `rd_${randomUUID()}`,
          sentEvent = `${sent}_${randomUUID()}`;
        await tx.execute(
          sql`insert into routine_deliveries(id,destination_id,event_id,status,manual) values(${byHand},${subscription},${sentEvent},'success',true)`,
        );
        await routineReportContext(tx, subscription, sentEvent, byHand);
        const { runs } = await listAutomations(tx, owner, { limit: 10 });
        expect(runs.find((r) => r.receipt === byHand)?.trigger).toBe(`${sent}.sent`);
      }
    });
    await t.superuser.query('update api_keys set revoked_at=now() where id=$1', [key]);
    await expect(
      t.db.tenant(ws, (tx) =>
        startRun(tx, reporter, { subscription, delivery, execution_key: 'initial' }),
      ),
    ).rejects.toThrow();
  });
  async function testSubscription() {
    const ws = await seedWorkspace(t.system),
      id = randomUUID(),
      sub = `sub_${randomUUID()}`;
    const actor = operationsAccess({ type: 'api', id }, false, false),
      tenant = mcpTenantId(ws, actor.principal);
    await t.superuser.query(
      "insert into api_keys(id,workspace_id,name,prefix,secret_hash,scopes,created_by_type) values($1::uuid,$2,'Test',$1::uuid::text,repeat(replace($1::uuid::text,'-',''),2),array['read','write'],'user')",
      [id, ws],
    );
    await t.superuser.query(
      "insert into mcp_subscriptions(workspace_id,id,principal,client_id,event_name,arguments,callback_hash,expires_at) values($1,$2,$3,$3,'member.created','{}','test',now()+interval '1 day')",
      [ws, sub, actor.principal],
    );
    return { ws, actor, tenant, sub, id };
  }
  it('starts a received event after the same plan is saved again, but not after it changes', async () => {
    const { ws, actor, tenant, sub } = await testSubscription();
    const steps = [{ key: 'review', label: 'Review', optional: false }];
    const saved = { id: sub, enabled: true, plan: { name: 'Updates', steps } };
    const save = (q: Parameters<typeof configureReporting>[2]) =>
      t.db.tenant(ws, (tx) => configureReporting(tx, actor, q));
    const receive = async () => {
      const event = randomUUID();
      const delivery = mcpLiveEventId(ws, event, tenant, sub);
      await t.db.tenant(ws, (tx) => reportingReference(tx, tenant, sub, event, delivery));
      return () =>
        t.db.tenant(ws, (tx) =>
          startRun(tx, actor, { delivery, subscription: sub, execution_key: 'initial' }),
        );
    };
    expect(await save(saved)).toEqual({ revision: 1, enabled: true });
    const start = await receive();
    for (const same of [
      { steps, name: 'Updates' },
      { ...saved.plan, allow_trace_links: false },
    ])
      expect(await save({ ...saved, plan: same })).toEqual({ revision: 1, enabled: true });
    expect(await start()).toMatchObject({ name: 'Updates' });
    const superseded = await receive();
    expect(await save({ ...saved, plan: { name: 'Renamed', steps } })).toMatchObject({
      revision: 2,
    });
    await expect(superseded()).rejects.toThrow('Item unavailable.');
    expect(await save({ ...saved, enabled: false })).toMatchObject({ revision: 3 });
    expect(await save(saved)).toMatchObject({ revision: 4 });
    const owner = { ...actor, human: true, owner: true };
    const traced = { ...saved, plan: { ...saved.plan, allow_trace_links: true } };
    expect(await t.db.tenant(ws, (tx) => configureReporting(tx, owner, traced))).toMatchObject({
      revision: 5,
    });
  });
  it('turns a webhook reporting plan off once', async () => {
    const { ws, actor } = await testSubscription();
    const owner = { ...actor, human: true, owner: true };
    const plan = { name: 'Welcome', steps: [], webhook_key: randomUUID() };
    await t.db.tenant(ws, (tx) =>
      tx.execute(
        sql`insert into workflow_definitions(principal,subscription_id,revision,enabled,plan) values('workspace','des_welcome',1,true,${JSON.stringify(plan)}::jsonb)`,
      ),
    );
    for (let i = 0; i < 2; i++)
      expect(
        await t.db.tenant(ws, (tx) =>
          configureReporting(tx, owner, {
            id: 'des_welcome',
            enabled: false,
            plan: { name: 'Welcome', steps: [] },
          }),
        ),
      ).toEqual({ revision: 2, enabled: false });
  });
  it('bounds recovery queries for a full workflow update and closes only matching steps', async () => {
    const { ws, actor, tenant, sub } = await testSubscription();
    const event = randomUUID();
    const delivery = mcpLiveEventId(ws, event, tenant, sub);
    const keys = Array.from({ length: 21 }, (_, i) => `step_${i}`);
    const run = await t.db.tenant(ws, async (tx) => {
      await configureReporting(tx, actor, {
        id: sub,
        enabled: true,
        plan: { name: 'Batch', steps: keys.map((key) => ({ key, label: key, optional: false })) },
      });
      await reportingReference(tx, tenant, sub, event, delivery);
      const r = await startRun(tx, actor, { delivery, subscription: sub, execution_key: 'first' });
      await reportProgress(tx, actor, {
        run_id: r.id,
        update_id: 'one',
        sequence: 1,
        state: 'waiting',
        steps: [
          { key: 'step_0', attempt: 1, state: 'waiting', reason: 'approval_required' },
          { key: 'step_1', attempt: 1, state: 'failed' },
          { key: 'step_20', attempt: 1, state: 'waiting', reason: 'input_required' },
        ],
      });
      return r;
    });
    await db.tenant(ws, (tx) =>
      reportProgress(tx, actor, {
        run_id: run.id,
        update_id: 'two',
        sequence: 2,
        state: 'running',
        steps: keys.slice(0, 20).map((key) => ({ key, attempt: 2, state: 'completed' })),
      }),
    );
    expect(
      (
        await t.db.tenant(ws, (tx) =>
          tx.execute(sql`select operation,state from issue_occurrences order by operation`),
        )
      ).rows,
    ).toEqual([
      { operation: `${run.id}:step_0:1:request`, state: 'decided' },
      { operation: `${run.id}:step_1:1:failure`, state: 'recovered' },
      { operation: `${run.id}:step_20:1:request`, state: 'open' },
    ]);
    expect(
      meter.statements.filter((q) => /from issue_occurrences where state='open'/i.test(q.text)),
    ).toHaveLength(2);
  });
  it('checks the host and plan before recording any part of a plugin update', async () => {
    const { ws, actor, tenant, sub } = await testSubscription();
    const setup = (keys: string[], host: 'OpenClaw' | 'Hermes' = 'OpenClaw') =>
      t.db.tenant(ws, async (tx) => {
        const next = randomUUID();
        const transport = mcpLiveEventId(ws, next, tenant, sub);
        await configureReporting(tx, actor, {
          id: sub,
          enabled: true,
          plan: {
            agent: host,
            name: 'Welcome',
            steps: keys.map((key) => ({ key, label: key, optional: false })),
          },
        });
        await reportingReference(tx, tenant, sub, next, transport);
        return transport;
      });
    const basic = { key: 'execution', state: 'completed' };
    const send = (delivery: string, host: string, extra = false, sequence = 1) =>
      t.db.tenant(ws, (tx) =>
        startRun(
          tx,
          actor,
          runInput.parse({
            subscription: sub,
            delivery,
            reporting_host: host,
            execution_key: 'host_run',
            update: {
              update_id: `update_${sequence}`,
              sequence,
              state: 'completed',
              steps: extra ? [basic, { key: 'announcement', state: 'failed' }] : [basic],
            },
          }),
        ),
      );
    const custom = await setup(['step_1']);
    await expect(send(custom, 'OpenClaw')).rejects.toThrow('matching host');
    const one = await setup(['execution']);
    await expect(send(one, 'Hermes')).rejects.toThrow('matching host');
    expect((await t.db.tenant(ws, (tx) => listAutomations(tx, owner, { limit: 20 }))).runs).toEqual(
      [],
    );
    const first = await send(one, 'OpenClaw', true);
    expect(first.state).toBe('completed');
    expect(first.updates[0]?.steps).toEqual([expect.objectContaining(basic)]);
    expect((await send(one, 'OpenClaw', true)).id).toBe(first.id);
    const both = await setup(['execution', 'announcement']);
    const missing = await send(both, 'OpenClaw');
    expect(missing.state).toBe('waiting');
    expect(missing.updates[0]?.steps[1]).toMatchObject({
      key: 'announcement',
      state: 'waiting',
      reason: 'unknown',
    });
    expect((await t.db.tenant(ws, (tx) => summariseAttention(tx, owner))).requests).toBe(0);
    const failed = await send(both, 'OpenClaw', true, 2);
    expect(failed.state).toBe('failed');
    expect(failed.updates).toHaveLength(2);
    expect((await send(both, 'OpenClaw', true, 2)).updates).toHaveLength(2);
    const hermes = await setup(['execution'], 'Hermes');
    await expect(send(hermes, 'Hermes', true)).rejects.toThrow('execution result');
    expect((await send(hermes, 'Hermes')).state).toBe('completed');
  });
  it('links a Hermes chat apart from an OpenClaw gateway at the same address', async () => {
    const { ws, actor, tenant, sub } = await testSubscription();
    const address = 'https://agents.example.com';
    const user = { type: 'user' as const, id: 'owner' };
    const configure = (agent: 'OpenClaw' | 'Hermes') =>
      t.db.tenant(ws, (tx) =>
        configureReporting(tx, actor, {
          id: sub,
          enabled: true,
          plan: {
            agent,
            name: 'Welcome',
            steps: [{ key: 'execution', label: 'Run agent', optional: false }],
          },
        }),
      );
    const send = (reporting_host: string, ids: object) =>
      t.db.tenant(ws, async (tx) => {
        const next = randomUUID();
        const delivery = mcpLiveEventId(ws, next, tenant, sub);
        await reportingReference(tx, tenant, sub, next, delivery);
        return startRun(
          tx,
          actor,
          runInput.parse({
            subscription: sub,
            delivery,
            reporting_host,
            host_run: { address, ...ids },
            update: {
              update_id: 'done',
              sequence: 1,
              state: 'completed',
              steps: [{ key: 'execution', state: 'completed' }],
            },
          }),
        );
      });
    await configure('Hermes');
    const session = { session: '20261222_010203_ab12cd' };
    for (const ids of [
      { job: 'a', run: 'b' },
      { ...session, job: 'a' },
    ]) {
      const report = await send('Hermes', ids);
      expect(report.state).toBe('completed');
      const run = await t.db.tenant(ws, (tx) => showRun(tx, owner, report.id));
      expect(run.link_address).toBeUndefined();
      expect(run.link).toBeNull();
    }
    const chat = await send('Hermes', session);
    expect(chat.link).toBeNull();
    const allowed = await t.db.tenant(ws, (tx) =>
      decideRunLink(tx, owner, user, { id: chat.id, address, allowed: true }),
    );
    expect(allowed.link).toBe(`${address}/#/20261222_010203_ab12cd`);
    await configure('OpenClaw');
    expect((await send('OpenClaw', { job: 'a', run: 'b' })).link).toBeNull();
  });
  it('links an OpenClaw run only after an owner allows the address it reported', async () => {
    const { ws, actor, tenant, sub } = await testSubscription();
    const address = 'https://gateway.example.com/openclaw';
    const host = { address, job: 'welcome', run: `event:${'f'.repeat(64)}` };
    const send = (host_run: unknown, extra: object = {}) =>
      t.db.tenant(ws, async (tx) => {
        const next = randomUUID();
        const delivery = mcpLiveEventId(ws, next, tenant, sub);
        await reportingReference(tx, tenant, sub, next, delivery);
        return startRun(
          tx,
          actor,
          runInput.parse({
            subscription: sub,
            delivery,
            reporting_host: 'OpenClaw',
            host_run,
            update: {
              update_id: 'done',
              sequence: 1,
              state: 'completed',
              steps: [{ key: 'execution', state: 'completed' }],
            },
            ...extra,
          }),
        );
      });
    await t.db.tenant(ws, (tx) =>
      configureReporting(tx, actor, {
        id: sub,
        enabled: true,
        plan: {
          agent: 'OpenClaw',
          name: 'Welcome',
          steps: [{ key: 'execution', label: 'Run agent', optional: false }],
        },
      }),
    );
    const badAddresses = [
      'http://gateway.example.com',
      'https://user:secret@gateway.example.com',
      'https://gateway.example.com/',
      'https://gateway.example.com?next=https://evil.example',
      'https://gateway.example.com/#x',
      'https://gateway.example.com/a/../b',
      'https://GATEWAY.example.com',
      'javascript:alert(1)',
    ];
    const badReports = [];
    for (const address of badAddresses) badReports.push(await send({ ...host, address }));
    for (const report of [
      ...badReports,
      await send({ ...host, job: 'two words' }),
      await send({ address, session: 's1' }),
      await send(host, { reporting_host: undefined }),
    ]) {
      expect(report.state).toBe('completed');
      const run = await t.db.tenant(ws, (tx) => showRun(tx, owner, report.id));
      expect(run.link_address).toBeUndefined();
      expect(run.link).toBeNull();
    }
    const first = await send(host);
    expect(first).toMatchObject({ link: null, agent: 'OpenClaw' });
    // The reporter and teammates never see an undecided address.
    expect(first.link_address).toBeUndefined();
    const show = (a = owner, id = first.id) => t.db.tenant(ws, (tx) => showRun(tx, a, id));
    expect((await show()).link_address).toEqual({ address, state: 'undecided' });

    const user = { type: 'user' as const, id: 'owner' };
    const decide = (a: typeof owner, q: { address?: string; allowed: boolean }) =>
      t.db.tenant(ws, (tx) => decideRunLink(tx, a, user, { id: first.id, address, ...q }));
    await expect(decide(actor, { allowed: true })).rejects.toThrow('owner');
    await expect(decide({ ...owner, owner: false }, { allowed: true })).rejects.toThrow('owner');
    await expect(
      decide(owner, { address: 'https://other.example.com', allowed: true }),
    ).rejects.toThrow('again');
    const link = `${address}/automations?job=welcome&run=event%3A${'f'.repeat(64)}`;
    // Concurrent first approvals must record only one change in the audit below.
    const approvals = await Promise.all([
      decide(owner, { allowed: true }),
      decide(owner, { allowed: true }),
    ]);
    for (const approval of approvals)
      expect(approval).toMatchObject({
        link,
        link_address: { address, state: 'allowed' },
      });
    // One decision covers later runs from the same address, and no other.
    const later = await send({ ...host, run: `event:${'a'.repeat(64)}` });
    expect(later.link).toContain('a'.repeat(64));
    expect(later.link_address).toBeUndefined();
    const moved = await send({ ...host, address: 'https://gateway.example.net' });
    expect((await show(owner, moved.id)).link_address?.state).toBe('undecided');
    expect(moved.link).toBeNull();

    const list = (a = owner) => t.db.tenant(ws, (tx) => listLinkAddresses(tx, a));
    await expect(list(actor)).rejects.toThrow('owner');
    const [approved] = (await list()).addresses;
    expect(approved).toMatchObject({ agent: 'OpenClaw', address, allowed: true });
    const change = (a: typeof owner, allowed: boolean, id = approved?.id ?? '') =>
      t.db.tenant(ws, (tx) => updateLinkAddress(tx, a, user, { id, allowed }));
    await expect(change(actor, false)).rejects.toThrow('owner');
    await expect(change(owner, false, randomUUID())).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const elsewhere = await seedWorkspace(t.system);
    await expect(
      t.db.tenant(elsewhere, (tx) =>
        updateLinkAddress(tx, owner, user, { id: approved?.id ?? '', allowed: false }),
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect((await show()).link).toBe(link);
    expect(await t.db.tenant(elsewhere, (tx) => listLinkAddresses(tx, owner))).toEqual({
      addresses: [],
    });

    // Both entry points must see the same prior state and record just one withdrawal.
    await Promise.all([change(owner, false), decide(owner, { allowed: false })]);
    expect(await show(owner, later.id)).toMatchObject({
      link: null,
      link_address: { state: 'declined' },
    });
    const audits = await t.superuser.query(
      "select action, before, after from audit_events where workspace_id=$1 and action like 'agent_link.%' order by created_at",
      [ws],
    );
    expect(audits.rows).toEqual([
      {
        action: 'agent_link.allowed',
        before: null,
        after: { agent: 'OpenClaw', address, allowed: true },
      },
      {
        action: 'agent_link.declined',
        before: { allowed: true },
        after: { agent: 'OpenClaw', address, allowed: false },
      },
    ]);
    // Runs expire. The decision stays, so an owner can still find and reverse it.
    await t.superuser.query('delete from workflow_dispatches where workspace_id=$1', [ws]);
    await expect(show()).rejects.toThrow();
    const [kept] = (await list()).addresses;
    expect(kept).toMatchObject({ id: approved?.id, agent: 'OpenClaw', address, allowed: false });
    expect(await change(owner, true)).toMatchObject({ id: kept?.id, allowed: true });
    expect(await change(owner, false)).toMatchObject({ id: kept?.id, allowed: false });
    const reversed = await t.superuser.query(
      "select action, subjects from audit_events where workspace_id=$1 and action like 'agent_link.%' order by created_at offset $2",
      [ws, audits.rows.length],
    );
    expect(reversed.rows).toEqual([
      { action: 'agent_link.allowed', subjects: { addressId: kept?.id } },
      { action: 'agent_link.declined', subjects: { addressId: kept?.id } },
    ]);
  });
  it('allows an early report only on its exact binding and preserves the later receipt', async () => {
    const { ws, actor, tenant, sub, id } = await testSubscription();
    const event = randomUUID();
    const delivery = mcpLiveEventId(ws, event, tenant, sub);
    await t.db.tenant(ws, async (tx) => {
      await configureReporting(tx, actor, {
        id: sub,
        enabled: true,
        plan: {
          agent: 'Hermes',
          name: 'Welcome',
          steps: [{ key: 'invite', label: 'Invitation', optional: false }],
        },
      });
      expect(await reportingReference(tx, tenant, sub, event, delivery)).toEqual({
        subscription: sub,
        delivery,
        steps: ['invite'],
      });
      expect(await reportingReference(tx, tenant, sub, event, delivery)).toMatchObject({
        delivery,
      });
      await reserveDispatch(tx, tenant, sub, event, `mcp.${ws}.${event}.${tenant}`);
      await reserveDispatch(tx, tenant, sub, event, `mcp.${ws}.${event}.${sub}`);
    });
    expect((await t.db.tenant(ws, (tx) => listAutomations(tx, owner, { limit: 10 }))).runs).toEqual(
      [],
    );
    const start = { delivery, subscription: sub, execution_key: 'first' };
    await expect(
      t.db.tenant(ws, (tx) => startRun(tx, actor, { ...start, delivery: event })),
    ).rejects.toThrow();
    await expect(
      t.db.tenant(ws, (tx) => startRun(tx, { ...actor, client: 'wrong' }, start)),
    ).rejects.toThrow();
    const browser = { ...actor, human: true, client: '' };
    await expect(t.db.tenant(ws, (tx) => startRun(tx, browser, start))).rejects.toThrow();
    const r = await t.db.tenant(ws, (tx) => startRun(tx, actor, start));
    expect(
      (await t.db.tenant(ws, (tx) => listAutomations(tx, owner, { limit: 10 }))).runs,
    ).toMatchObject([{ type: 'run', name: 'Welcome', id: r.id }]);
    expect((await t.db.tenant(ws, (tx) => listAutomations(tx, other, { limit: 10 }))).runs).toEqual(
      [],
    );
    expect(
      (
        await t.db.tenant(ws, (tx) =>
          startRun(tx, actor, { ...start, delivery: `mcp.${ws}.${event}.${tenant}` }),
        )
      ).id,
    ).toBe(r.id);
    expect(
      (
        await t.db.tenant(ws, (tx) =>
          startRun(tx, actor, { ...start, delivery: `mcp.${ws}.${event}.${sub}` }),
        )
      ).id,
    ).toBe(r.id);
    const report = {
      run_id: r.id,
      sequence: 1,
      update_id: 'one',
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
    await t.db.tenant(ws, async (tx) => {
      const linked = randomUUID();
      await tx.execute(sql`insert into community_actions(id,run_id,source_subscription_id,principal,client_id,kind,state,evidence,operation_key,occurred_at)
        values(${linked},${r.id},${sub},${actor.principal},${actor.client},'team_card','succeeded','confirmed','post',now())`);
      await tx.execute(
        sql`insert into community_action_subjects(action_id,member_id,role,occurred_at) values(${linked},gen_random_uuid(),'subject',now())`,
      );
      await tx.execute(sql`insert into community_action_evidence(action_id,principal,client_id,source,evidence_key,state)
        values(${linked},'system','','slack_receipt','private-key','succeeded')`);
      const visible = await startRun(tx, actor, start);
      expect(visible.actions).toMatchObject([{ kind: 'team_card', receipts: ['slack_receipt'] }]);
      expect(JSON.stringify(visible)).not.toContain('private-key');
      await expect(reportProgress(tx, browser, report)).rejects.toThrow();
      await reportProgress(tx, actor, report);
      expect((await reportProgress(tx, actor, report)).updates).toHaveLength(1);
      await tx.execute(
        sql`insert into outbox_deliveries(tenant,destination_id,event_key,transport_id,first_at,last_at,state)values(${tenant},${sub},${event},${delivery},now(),now(),'received')`,
      );
      expect(
        (
          await listOutbox(
            tx,
            { attention: 'input' },
            { workspace: ws, agents: [{ tenant, destination: sub }], reader: actor },
          )
        ).deliveries[0],
      ).toMatchObject({
        status: 'received',
        issueKind: 'request',
        workflow: 'waiting',
        result: 'needs_input',
      });
      const scope = { workspace: ws, agents: [{ tenant, destination: sub }], reader: actor };
      const [receipt] = (await listOutbox(tx, { attention: 'input' }, scope)).deliveries;
      if (!receipt) throw new Error('Missing receipt');
      const cutoff = receipt.createdAt.replace(/Z$/, '1Z');
      expect({
        before: (await listOutbox(tx, { until: cutoff }, scope)).deliveries.length,
        after: (await listOutbox(tx, { since: cutoff }, scope)).deliveries.length,
      }).toEqual({ before: 1, after: 0 });
      expect((await summariseAttention(tx, other)).requests).toBe(0);
      expect((await summariseAttention(tx, actor)).requests).toBe(1);
      await openAttention(
        tx,
        {
          source: 'gateway_call',
          key: 'fail',
          service: 'CRM',
          reason: 'unknown',
          principal: actor.principal,
          client: actor.client,
        },
        {
          dispatchId: (await tx.execute<{ id: string }>(sql`select id from workflow_dispatches`))
            .rows[0]?.id as string,
          operation: 'call',
          runId: r.id,
        },
      );
      for (const attention of ['input', 'workflow'] as const)
        expect(
          (
            await listOutbox(
              tx,
              { attention },
              {
                workspace: ws,
                agents: [{ tenant, destination: sub }],
                reader: actor,
              },
            )
          ).deliveries,
        ).toMatchObject([
          {
            status: 'received',
            issueKind: 'issue',
            result: 'check_outcome',
            attention_reasons: ['workflow', 'input'],
          },
        ]);
      const again = await startRun(tx, actor, {
        ...start,
        execution_key: 'retry',
        previous_run: r.id,
      });
      expect(again.executions).toHaveLength(2);
      expect(again.executions?.find((e) => e.latest)?.id).toBe(again.id);
      await tx.execute(sql`update api_keys set revoked_at=now() where id=${id}`);
      expect((await summariseAttention(tx, actor)).issues).toBe(0);
      expect((await summariseAttention(tx, actor)).requests).toBe(0);
    });
    await expect(
      t.db.tenant(ws, (tx) => reportProgress(tx, actor, { ...report, state: 'completed' })),
    ).rejects.toThrow();
  });
  it('keeps workflow and gateway_call items visible to their principal after the dispatch expires', async () => {
    const { ws, actor, tenant, sub, id } = await testSubscription();
    const event = randomUUID();
    const delivery = mcpLiveEventId(ws, event, tenant, sub);
    const r = await t.db.tenant(ws, async (tx) => {
      await configureReporting(tx, actor, {
        id: sub,
        enabled: true,
        plan: {
          agent: 'Hermes',
          name: 'Welcome',
          steps: [
            { key: 'invite', label: 'Invitation', optional: false },
            { key: 'announce', label: 'Announcement', optional: false },
          ],
        },
      });
      await reportingReference(tx, tenant, sub, event, delivery);
      const run = await startRun(tx, actor, { delivery, subscription: sub, execution_key: 'one' });
      // A run-keyed request and a definition-keyed failure, as the reporter sends them.
      await reportProgress(tx, actor, {
        run_id: run.id,
        sequence: 1,
        update_id: 'one',
        state: 'waiting',
        steps: [
          { key: 'invite', attempt: 1, state: 'waiting', reason: 'approval_required' },
          { key: 'announce', attempt: 1, state: 'failed' },
        ],
      });
      const [d] = (await tx.execute<{ id: string }>(sql`select id from workflow_dispatches`)).rows;
      await openAttention(
        tx,
        {
          source: 'gateway_call',
          key: 'blocked',
          service: 'Protected action',
          reason: 'blocked',
          principal: actor.principal,
          client: actor.client,
        },
        { dispatchId: d?.id as string, operation: 'call', runId: run.id },
      );
      return run;
    });
    const visible = (a: typeof owner) =>
      t.db.tenant(ws, async (tx) =>
        (await listAttention(tx, a, { area: 'automations', limit: 20 })).items
          .map((i) => `${i.kind}:${i.sourceKey.startsWith(r.id) ? 'run' : i.reason}`)
          .sort(),
      );
    const all = ['issue:blocked', 'issue:workflow_failed', 'request:run'];
    expect(await visible(actor)).toEqual(all);
    expect(await visible(owner)).toEqual(all);
    expect(await visible(other)).toEqual([]);
    const ids = await t.db.tenant(ws, async (tx) =>
      (await listAttention(tx, owner, { area: 'automations', limit: 20 })).items.map((i) => i.id),
    );

    // Retention removes the dispatch, its run and steps; the open items stay.
    await t.superuser.query(
      "update workflow_dispatches set created_at=now()-interval '15 days' where workspace_id=$1",
      [ws],
    );
    await pruneOperations(t.db);
    expect(
      (await t.superuser.query('select 1 from workflow_dispatches where workspace_id=$1', [ws]))
        .rows,
    ).toHaveLength(0);
    expect(await visible(actor)).toEqual(all);
    expect(await visible(owner)).toEqual(all);
    expect(await visible(other)).toEqual([]);
    await t.db.tenant(ws, async (tx) => {
      for (const item of ids) expect((await getAttention(tx, actor, item)).item.id).toBe(item);
      expect(await summariseAttention(tx, actor)).toMatchObject({ issues: 2, requests: 1 });
    });

    // Revoking the grant hides them from the principal, never from owners.
    await t.superuser.query('update api_keys set revoked_at=now() where id=$1', [id]);
    expect(await visible(actor)).toEqual([]);
    expect(await visible(owner)).toEqual(all);
    await t.db.tenant(ws, async (tx) => {
      for (const item of ids) await expect(getAttention(tx, actor, item)).rejects.toThrow();
      expect(await summariseAttention(tx, actor)).toMatchObject({ issues: 0, requests: 0 });
    });
  });
  it('summarises a person’s workflow request after its dispatch expires, while their grant lasts', async () => {
    const ws = await seedWorkspaceWithOrganisation(t.system, 'Summaries');
    const user = `person-${randomUUID()}`,
      client = `app-${randomUUID()}`,
      consent = `consent-${randomUUID()}`,
      sub = `sub_${randomUUID()}`,
      resource = `https://datum.example/mcp/${ws}`,
      recipient = `user:${user}`;
    await t.superuser.query(
      "insert into auth_user(id,name,email)values($1,'Zoe',$1||'@example.test')",
      [user],
    );
    await t.superuser.query(
      "insert into auth_member(id,user_id,organization_id,role)values($1,$1,$2,'member')",
      [user, ws],
    );
    await t.superuser.query('insert into auth_oauth_client(id,client_id,name)values($1,$1,$1)', [
      client,
    ]);
    await t.superuser.query(
      `insert into auth_oauth_consent(id,client_id,user_id,resources,scopes)values($1,$2,$3,jsonb_build_array($4::text),'["read","write"]')`,
      [consent, client, user, resource],
    );
    await t.superuser.query(
      "insert into mcp_subscriptions(workspace_id,id,principal,client_id,grant_id,resource,event_name,arguments,callback_hash,expires_at) values($1,$2,$3,$4,$5,$6,'member.created','{}','test',now()+interval '1 day')",
      [ws, sub, recipient, client, consent, resource],
    );
    const agent = operationsAccess({ type: 'user', id: user, clientId: client }, false, false);
    const human = operationsAccess({ type: 'user', id: user }, false, true);
    const wrongClient = operationsAccess(
      { type: 'user', id: user, clientId: 'other' },
      false,
      false,
    );
    const issue = randomUUID();
    await t.db.tenant(ws, async (tx) => {
      const [d] = (
        await tx.execute<{ id: string }>(sql`with f as (
          insert into workflow_definitions(principal,client_id,subscription_id,revision,enabled,plan)
          values(${recipient},${client},${sub},1,true,'{}') returning id)
          insert into workflow_dispatches(definition_id,tenant,destination_id,event_key,transport_id)
          select id,'tenant',${sub},'event','transport' from f returning id`)
      ).rows;
      const run = randomUUID();
      // An old worker opens an issue during rollout, omitting subscription_id.
      await tx.execute(sql`insert into attention_items(id,principal,client_id,kind,source,source_key,service,reason)
        values(${issue},${recipient},${client},'issue','gateway_call','hash','Protected action','blocked')`);
      await tx.execute(sql`insert into issue_occurrences(item_id,episode,operation,dispatch_id,run_id)
        values(${issue},1,'blocked',${d?.id},${run})`);
      expect((await getAttention(tx, agent, issue)).item.id).toBe(issue);
      await openAttention(
        tx,
        {
          source: 'workflow',
          key: `${run}:invite:1:request`,
          principal: recipient,
          client,
          service: 'Welcome',
          reason: 'approval_required',
          request: true,
          assignee: recipient,
        },
        { operation: `${run}:invite:1:request`, runId: run, dispatchId: d?.id as string },
      );
      await tx.execute(
        sql`insert into attention_preferences(recipient,settings) values(${recipient},'{"enabled":true,"summary":true,"time":"09:00","timezone":"UTC","daily":[],"events":[]}')`,
      );
      expect((await summariseAttention(tx, agent)).requests).toBe(1);
    });
    await t.superuser.query(
      "update workflow_dispatches set created_at=now()-interval '15 days' where workspace_id=$1",
      [ws],
    );
    await pruneOperations(t.db);
    const summaries = (at: string) =>
      t.db.tenant(ws, async (tx) => {
        await scheduleSummaries(tx, new Date(at));
        return (
          await tx.execute(
            sql`select key from attention_notifications where kind='summary' and recipient=${recipient}`,
          )
        ).rows.length;
      });
    await t.db.tenant(ws, async (tx) => {
      expect(await summariseAttention(tx, agent)).toMatchObject({ requests: 1, issues: 1 });
      expect(await summariseAttention(tx, wrongClient)).toMatchObject({ requests: 0, issues: 0 });
      const first = await listAttention(tx, human, { limit: 1 });
      expect(first.nextCursor).toBeTruthy();
      const cursor = first.nextCursor as string;
      expect((await listAttention(tx, human, { cursor, limit: 1 })).items).toHaveLength(1);
      expect((await listAttention(tx, wrongClient, { cursor, limit: 1 })).items).toEqual([]);
      const closed = await triage(tx, human, {
        id: issue,
        version: 1,
        action: 'resolve',
        key: 'close',
        comment: 'Checked',
      });
      expect((await listAttention(tx, agent, { state: 'closed', limit: 1 })).items).toMatchObject([
        { id: issue },
      ]);
      await triage(tx, human, {
        id: issue,
        version: closed.item.version,
        action: 'reopen',
        key: 'again',
      });
      await tx.execute(sql`update mcp_subscriptions set expires_at=now() where id=${sub}`);
      expect(await summariseAttention(tx, human)).toMatchObject({ requests: 0, issues: 0 });
      await tx.execute(
        sql`update mcp_subscriptions set expires_at=now()+interval '1 day' where id=${sub}`,
      );
    });
    // 2026-12-21 and 2026-12-22 are weekdays.
    expect(await summaries('2026-12-21T09:05:00Z')).toBe(1);
    await t.superuser.query('delete from auth_oauth_consent where id=$1', [consent]);
    expect(await summaries('2026-12-22T09:05:00Z')).toBe(1);
    await t.db.tenant(ws, async (tx) => {
      expect(await summariseAttention(tx, agent)).toMatchObject({ requests: 0, issues: 0 });
      await expect(
        triage(tx, human, { id: issue, version: 3, action: 'claim', key: 'claim' }),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
  });
  it('does not expose an erased episode through a retained subscription or an earlier episode', async () => {
    const { ws, actor, tenant, sub } = await testSubscription();
    const definition = randomUUID(),
      send = randomUUID(),
      member = randomUUID();
    await t.superuser.query('insert into members(id,workspace_id) values($1,$2)', [member, ws]);
    const item = await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`insert into workflow_definitions(id,principal,client_id,subscription_id,revision,enabled)
        values(${definition},${actor.principal},${actor.client},${sub},1,true)`);
      await tx.execute(sql`insert into agent_member_sends(id,subscription_id,principal,member_id)
        values(${send},${sub},${actor.principal},${member})`);
      const report = async (event: string) => {
        const dispatchId = randomUUID();
        await tx.execute(sql`insert into workflow_dispatches(id,definition_id,tenant,destination_id,event_key,transport_id)
          values(${dispatchId},${definition},${tenant},${sub},${event},${event})`);
        return openAttention(
          tx,
          {
            source: 'workflow',
            key: `${definition}:failed`,
            service: 'Welcome',
            reason: 'workflow_failed',
            principal: actor.principal,
            client: actor.client,
          },
          { operation: event, dispatchId },
        );
      };
      const first = await report(randomUUID());
      await triage(tx, owner, {
        id: first.id,
        version: first.version,
        action: 'resolve',
        key: 'resolve',
        comment: 'Checked',
      });
      const next = await report(send);
      expect(next.episode).toBe(2);
      expect((await getAttention(tx, actor, next.id)).occurrences).toHaveLength(1);
      return next.id;
    });
    await t.db.redactor(ws, (tx) =>
      tx.execute(sql`delete from agent_member_sends where id=${send}`),
    );
    await t.db.tenant(ws, async (tx) => {
      expect((await getAttention(tx, owner, item)).occurrences).toEqual([]);
      await expect(getAttention(tx, actor, item)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect((await listAttention(tx, actor, { state: 'closed', limit: 10 })).items).toEqual([]);
    });
  });
  it('shows Outbox issue details to an agent only while its subscription and grant are live', async () => {
    const { ws, actor, tenant, sub, id } = await testSubscription();
    const definition = randomUUID(),
      dispatch = randomUUID(),
      event = randomUUID();
    const item = await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`insert into workflow_definitions(id,principal,client_id,subscription_id,revision,enabled)
        values(${definition},${actor.principal},${actor.client},${sub},1,true)`);
      await tx.execute(sql`insert into workflow_dispatches(id,definition_id,tenant,destination_id,event_key,transport_id)
        values(${dispatch},${definition},${tenant},${sub},${event},${event})`);
      await tx.execute(
        sql`insert into outbox_deliveries(tenant,destination_id,event_key,transport_id,first_at,last_at,state)values(${tenant},${sub},${event},${event},now(),now(),'received')`,
      );
      return openAttention(
        tx,
        {
          source: 'workflow',
          key: `${definition}:failed`,
          service: 'Welcome',
          reason: 'workflow_failed',
          principal: actor.principal,
          client: actor.client,
        },
        { operation: event, dispatchId: dispatch },
      );
    });
    const read = (reader: typeof owner, query = {}) =>
      t.db.tenant(ws, async (tx) => {
        const page = await listOutbox(tx, query, {
          workspace: ws,
          agents: [{ tenant, destination: sub }],
          reader,
        });
        return page.deliveries.map((d) => ({
          issueId: d.issueId,
          issueKind: d.issueKind,
          result: d.result,
          attention_reasons: d.attention_reasons,
        }));
      });
    const shown = [
      {
        issueId: item.id,
        issueKind: 'issue',
        result: 'workflow_failed',
        attention_reasons: ['workflow'],
      },
    ];
    const hidden = [{ issueId: null, issueKind: null, result: 'no_update', attention_reasons: [] }];
    expect(await read(actor)).toEqual(shown);
    expect(await read(owner)).toEqual(shown);
    expect(await read(other)).toEqual(hidden);

    // A revoked grant hides the issue, and the workflow filter no longer matches.
    await t.superuser.query('update api_keys set revoked_at=now() where id=$1', [id]);
    expect(await read(actor)).toEqual(hidden);
    expect(await read(actor, { attention: 'workflow' })).toEqual([]);
    expect(await read(owner)).toEqual(shown);
    await t.superuser.query('update api_keys set revoked_at=null where id=$1', [id]);
    expect(await read(actor)).toEqual(shown);

    // So do an expired and a cancelled subscription.
    await t.superuser.query('update mcp_subscriptions set expires_at=now() where id=$1', [sub]);
    expect(await read(actor)).toEqual(hidden);
    expect(await read(owner)).toEqual(shown);
    await t.superuser.query('delete from mcp_subscriptions where id=$1', [sub]);
    expect(await read(actor)).toEqual(hidden);
    expect(await read(owner)).toEqual(shown);
  });
  async function memberOutbox() {
    const { ws, actor, tenant, sub } = await testSubscription();
    const connection = await t.db.tenant(ws, (tx) => seedConnection(tx));
    await t.db.tenant(ws, (tx) =>
      configureReporting(tx, actor, {
        id: sub,
        enabled: true,
        plan: { name: 'Welcome', agent: 'Hermes', steps: [] },
      }),
    );
    const seed = (activity = 0) =>
      t.db.tenant(ws, (tx) => seedIdentity(tx, connection, { activity }));
    const name = (member: string, value: string) =>
      t.db.tenant(ws, (tx) =>
        tx.execute(sql`
        insert into member_profiles(member_id,attrs) values(${member},jsonb_build_object('name',${value}::text))
        on conflict (workspace_id,member_id) do update set attrs=excluded.attrs`),
      );
    const send = async (member: string) => {
      const eventId = randomUUID();
      const run = await t.db.tenant(ws, async (tx) => {
        await reserveDispatch(tx, tenant, sub, eventId, eventId);
        await tx.execute(sql`insert into agent_member_sends(id,subscription_id,principal,member_id)
          values(${eventId},${sub},${actor.principal},${member})`);
        await tx.execute(sql`insert into outbox_deliveries(tenant,destination_id,event_key,original_id,transport_id,first_at,last_at,state)
          values(${tenant},${sub},${eventId},${eventId},${eventId},now(),now(),'received')`);
        return startRun(tx, actor, {
          subscription: sub,
          delivery: eventId,
          execution_key: 'first',
        });
      });
      return () =>
        t.db.tenant(ws, async (tx) => {
          const page = await listOutbox(
            tx,
            { eventId, channel: 'agent' },
            {
              workspace: ws,
              agents: [{ tenant, destination: sub }],
              memberNames: (ids) => resolveMemberIds(tx, ids, 'omit'),
              reader: actor,
            },
          );
          expect(page.deliveries).toHaveLength(1);
          expect(JSON.stringify(page)).not.toContain(member);
          const subject = page.deliveries[0]?.subject;
          const detail = await listAutomations(tx, owner, { id: run.id, limit: 1 });
          expect(detail.runs).toMatchObject([{ id: run.id, subject }]);
          expect(JSON.stringify(detail)).not.toContain(member);
          return subject;
        });
    };
    return { ws, seed, name, send, actor, tenant, sub };
  }

  it('resolves automation subjects on event deliveries before and after reporting, respecting privacy and erasure', async () => {
    const { ws, seed, name, actor, tenant, sub } = await memberOutbox();
    const a = await seed(),
      b = await seed(4);
    const delivery = await t.db.tenant(ws, async (tx) => {
      const { id } = await recordEvent(tx, {
        topic: 'member.created',
        data: { member_id: a.memberId, sources: ['github'] },
      });
      const transport = mcpLiveEventId(ws, id, tenant, sub);
      await reserveDispatch(tx, tenant, sub, id, transport);
      await tx.execute(sql`insert into outbox_deliveries(tenant,destination_id,event_key,original_id,transport_id,first_at,last_at,state)
        values(${tenant},${sub},${id},${id},${transport},now(),now(),'received')`);
      return transport;
    });
    await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, { memberId: a.memberId, otherMemberId: b.memberId, reason: 'Duplicate' }),
    );
    await name(b.memberId, 'Bea Survivor');
    const read = (access: typeof owner) =>
      t.db.tenant(ws, (tx) => listAutomations(tx, access, { limit: 10 }));
    expect((await read(owner)).runs).toMatchObject([
      { type: 'pending_dispatch', subject: 'Bea Survivor' },
    ]);
    await t.db.tenant(ws, (tx) =>
      startRun(tx, actor, { subscription: sub, delivery, execution_key: 'first' }),
    );
    expect((await read(owner)).runs).toMatchObject([{ type: 'run', subject: 'Bea Survivor' }]);
    const agent = await read(actor);
    expect(agent.runs).toMatchObject([{ subject: null }]);
    expect(JSON.stringify(agent)).not.toContain(a.memberId);
    expect(JSON.stringify(agent)).not.toContain(b.memberId);
    await redactMember(t.db, ws, { memberId: b.memberId, reason: 'Erase' });
    expect((await read(owner)).runs).toEqual([]);
  });

  it('names the same surviving member in Outbox and Automations after successive merges', async () => {
    const { ws, seed, name, send } = await memberOutbox();
    const a = await seed(),
      b = await seed(2),
      c = await seed(5);
    await name(a.memberId, 'Ada');
    const before = await send(a.memberId);
    expect(await before()).toBe('Ada');
    const merge = (memberId: string, otherMemberId: string) =>
      t.db.tenant(ws, (tx) => mergeMembers(tx, { memberId, otherMemberId, reason: 'test' }));
    expect((await merge(a.memberId, b.memberId)).memberId).toBe(b.memberId);
    await name(b.memberId, 'Bea Survivor');
    expect(await before()).toBe('Bea Survivor');
    expect((await merge(b.memberId, c.memberId)).memberId).toBe(c.memberId);
    await name(c.memberId, 'Cy Survivor');
    expect(await before()).toBe('Cy Survivor');
    const active = await send(c.memberId);
    expect(await active()).toBe('Cy Survivor');

    const legacy = randomUUID();
    await t.db.tenant(ws, (tx) =>
      tx.insert(schema.members).values({
        id: legacy,
        status: 'tombstone',
        mergedInto: c.memberId,
      }),
    );
    const old = await send(legacy);
    expect(await old()).toBe('Cy Survivor');
    await t.db.tenant(ws, (tx) =>
      tx.execute(sql`insert into audit_events(actor_type,action,subjects)
        values('system','member.split',jsonb_build_object('from',${c.memberId}::text))`),
    );
    expect(await old()).toBeNull();
    expect(await before()).toBe('Cy Survivor');
  });

  it('ignores a stale Outbox anchor after an activity-driven rebuild and automatic merge', async () => {
    const { ws, seed, name, send } = await memberOutbox();
    const a = await seed(1),
      b = await seed(),
      c = await seed(5);
    const separate = await t.db.tenant(ws, async (tx) => {
      const { linkId } = await linkPair(tx, a.id, b.id);
      await tx.insert(schema.activityEvents).values(
        ['one', 'two'].map((externalId) => ({
          connectionId: b.connectionId,
          identityId: b.id,
          externalId,
          type: 'message',
          occurredAt: new Date(),
        })),
      );
      await tx
        .update(schema.links)
        .set({ removedAt: new Date(), removedByType: 'user' })
        .where(eq(schema.links.id, linkId));
      await rebuildMemberCache(tx, ws, { apply: true });
      expect(await memberOf(tx, b.id)).toBe(a.memberId);
      return memberOf(tx, a.id);
    });
    expect(separate).not.toBe(a.memberId);
    const subject = await send(a.memberId);
    await t.db.tenant(ws, async (tx) => {
      await linkPair(tx, b.id, c.id);
      // An older release left the anchor on the account that had moved away.
      await tx
        .update(schema.members)
        .set({ anchorIdentityId: a.id })
        .where(eq(schema.members.id, a.memberId));
    });
    await name(separate, 'Ada');
    await name(c.memberId, 'Cy');
    const current = await t.db.tenant(ws, async (tx) => {
      const [alias] = await tx
        .select()
        .from(schema.members)
        .where(eq(schema.members.id, a.memberId));
      expect(alias).toMatchObject({ anchorIdentityId: a.id, mergedInto: c.memberId });
      return resolveMemberIds(tx, [a.memberId], 'omit');
    });
    expect(current.get(a.memberId)).toBe(c.memberId);
    expect(await subject()).toBe('Cy');
  });

  it.each([true, false])(
    'checks the split on the raw Outbox redirect chain (moved=%s)',
    async (moved) => {
      const { ws, seed, name, send } = await memberOutbox();
      const u = await seed(),
        b = await seed(1),
        a = await seed(5);
      const subject = await send(u.memberId);
      const separate = await t.db.tenant(ws, async (tx) => {
        // Legacy U → B had no cached representative.
        const linkId = randomUUID();
        await tx.insert(schema.links).values({
          id: linkId,
          aIdentityId: u.id < b.id ? u.id : b.id,
          bIdentityId: u.id < b.id ? b.id : u.id,
          method: 'manual',
          confidence: 1,
          createdByType: 'user',
        });
        await tx
          .update(schema.identities)
          .set({ memberId: b.memberId })
          .where(eq(schema.identities.id, u.id));
        await tx
          .update(schema.members)
          .set({ status: 'tombstone', mergedInto: b.memberId })
          .where(eq(schema.members.id, u.memberId));
        await tx.insert(schema.auditEvents).values({
          actorType: 'user',
          action: 'member.merged',
          subjects: {
            linkId,
            loser: u.memberId,
            survivor: b.memberId,
            ...(moved ? { moved: [u.id] } : {}),
          },
        });
        await tx
          .update(schema.members)
          .set({ anchorIdentityId: b.id })
          .where(eq(schema.members.id, b.memberId));
        await linkPair(tx, u.id, a.id);
        await unlink(tx, linkId, { by: userActor });
        expect(await memberOf(tx, u.id)).toBe(a.memberId);
        return memberOf(tx, b.id);
      });
      expect(separate).not.toBe(a.memberId);
      await name(separate, 'Bea');
      await name(a.memberId, 'Ada');
      const current = await t.db.tenant(ws, (tx) => resolveMemberIds(tx, [u.memberId], 'omit'));
      expect(current.get(u.memberId)).toBe(moved ? a.memberId : undefined);
      expect(await subject()).toBe(current.has(u.memberId) ? 'Ada' : null);
    },
  );

  it('names the Outbox survivor after restoring a singleton merge from decisions', async () => {
    const { ws, seed, name, send } = await memberOutbox();
    const a = await seed(3),
      b = await seed();
    await name(a.memberId, 'Ada');
    await name(b.memberId, 'Bea');
    const subject = await send(b.memberId);
    await t.db.tenant(ws, async (tx) => {
      await tx.insert(schema.links).values({
        aIdentityId: a.id < b.id ? a.id : b.id,
        bIdentityId: a.id < b.id ? b.id : a.id,
        method: 'manual',
        confidence: 1,
        createdByType: 'user',
        evidence: { members: [a.memberId, b.memberId], representatives: [a.id, b.id] },
      });
      expect((await rebuildMemberCache(tx, ws, { apply: true })).tombstoned).toEqual([b.memberId]);
    });
    expect(await subject()).toBe('Ada');
  });
  it('removes a hand send and linked run together under the redactor role', async () => {
    const ws = await seedWorkspace(t.system),
      id = randomUUID(),
      run = randomUUID(),
      dispatch = randomUUID(),
      member = randomUUID();
    await t.superuser.query('insert into members(id,workspace_id) values($1,$2)', [member, ws]);
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(
        sql`insert into agent_member_sends(id,subscription_id,principal,member_id) values(${id},'sub_test','user:test',${member})`,
      );
      await tx.execute(
        sql`insert into workflow_dispatches(id,definition_id,tenant,destination_id,event_key,transport_id) values(${dispatch},gen_random_uuid(),'a','b',${id},'c')`,
      );
      await tx.execute(
        sql`insert into workflow_runs(id,dispatch_id,execution_key,principal) values(${run},${dispatch},'first','user:test')`,
      );
      await openAttention(
        tx,
        {
          source: 'workflow',
          key: 'welcome',
          reason: 'failed',
          principal: 'user:test',
          client: '',
          service: 'Welcome',
        },
        { operation: 'check', runId: run, dispatchId: dispatch },
      );
    });
    await t.db.redactor(ws, (tx) => tx.execute(sql`delete from agent_member_sends where id=${id}`));
    await t.db.tenant(ws, async (tx) => {
      expect((await tx.execute(sql`select 1 from workflow_runs`)).rows).toHaveLength(0);
      expect((await summariseAttention(tx, owner)).issues).toBe(0);
    });
  });
  it.skipIf(process.env.DATABASE_PERFORMANCE_BENCHMARK !== '1')(
    'coalesces 10k observations across 1k sources without creating repeated incidents',
    async () => {
      const ws = await seedWorkspace(t.system);
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(
          sql`insert into connections(kind,name,status) select 'generic','source-'||n,'needs_reauth' from generate_series(1,1000)n`,
        );
        for (let i = 0; i < 10; i++)
          await tx.execute(sql`update connections set status='needs_reauth'`);
        expect(
          (await tx.execute(sql`select 1 from attention_signals where pending`)).rows,
        ).toHaveLength(1000);
      });
      const started = performance.now();
      for (let i = 0; i < 11; i++) {
        const batch = await t.db.tenant(ws, claimSources);
        await t.db.tenant(ws, (tx) => projectSources(tx, {}, batch));
      }
      expect(performance.now() - started).toBeLessThan(30000);
      await t.db.tenant(ws, async (tx) => {
        expect((await summariseAttention(tx, owner)).issues).toBe(1000);
        expect((await tx.execute(sql`select 1 from issue_occurrences`)).rows).toHaveLength(1000);
        expect(
          (await tx.execute(sql`select 1 from attention_signals where pending`)).rows,
        ).toHaveLength(0);
      });
    },
    60000,
  );
  it.skipIf(process.env.DATABASE_PERFORMANCE_BENCHMARK !== '1')(
    'pages through tied times in 100k runs without counting completed dispatches twice',
    async () => {
      const ws = await seedWorkspace(t.system);
      await t.superuser.query(
        `with plan as (insert into workflow_definitions(workspace_id,principal,subscription_id,revision,enabled,plan) values($1,'workspace','welcome',1,true,'{"name":"Welcome","agent":"OpenClaw","steps":[]}') returning id),
 d as(insert into workflow_dispatches(workspace_id,definition_id,tenant,destination_id,event_key,transport_id,state) select $1,id,'workspace','welcome',gen_random_uuid()::text,n::text,'completed' from plan cross join generate_series(1,100000)n returning id)
 insert into workflow_runs(workspace_id,dispatch_id,principal,execution_key,state,created_at) select $1,id,'workspace','initial','completed',now() from d`,
        [ws],
      );
      // Exercise profile resolution on every measured page, with a distinct
      // retired reference for each send. The other runs stay outside the page.
      await t.superuser.query(
        `with sample as materialized (
          select r.id as run,d.event_key::uuid as send,gen_random_uuid() as retired,gen_random_uuid() as current_id
          from workflow_runs r join workflow_dispatches d on d.id=r.dispatch_id
          where r.workspace_id=$1 order by r.created_at desc,r.id desc limit 440
        ), survivors as (
          insert into members(workspace_id,id) select $1,current_id from sample
        ), aliases as (
          insert into members(workspace_id,id,status,merged_into) select $1,retired,'tombstone',current_id from sample
        ), profiles as (
          insert into member_profiles(workspace_id,member_id,attrs) select $1,current_id,jsonb_build_object('name','Profile '||run) from sample
        ) insert into agent_member_sends(workspace_id,id,subscription_id,principal,member_id)
          select $1,send,'welcome','workspace',retired from sample`,
        [ws],
      );
      await t.superuser.query('analyze workflow_runs; analyze workflow_dispatches');
      const durations: number[] = [];
      const seen = new Set<string>();
      let cursor: string | undefined;
      for (let i = 0; i < 11; i++) {
        const start = performance.now();
        const page = await t.db.tenant(ws, (tx) =>
          listAutomations(tx, owner, { limit: 40, cursor, executor: 'OpenClaw' }),
        );
        expect(page.runs).toHaveLength(40);
        expect(page.runs.every((run) => run.subject === `Profile ${run.id}`)).toBe(true);
        expect(page.runs.every((run) => run.trigger === 'member.sent')).toBe(true);
        expect(page.runs[0]).not.toHaveProperty('event_uuid');
        for (const run of page.runs) seen.add(run.id);
        cursor = page.nextCursor ?? undefined;
        if (i) durations.push(performance.now() - start);
      }
      expect(seen.size).toBe(440);
      expect(Math.max(...durations)).toBeLessThan(300);
    },
    90000,
  );
  it.skipIf(process.env.DATABASE_PERFORMANCE_BENCHMARK !== '1')(
    'reads 1k active cases independently of 100k closed rows and 10k occurrences',
    async () => {
      const ws = await seedWorkspace(t.system);
      await t.superuser.query(
        "insert into attention_items(workspace_id,principal,kind,source,source_key,service,reason,closed_at) select $1,'workspace','issue','sink',i::text,'CRM','failed',case when i>1000 then now() end from generate_series(1,101000)i",
        [ws],
      );
      await t.superuser.query(
        "insert into issue_occurrences(workspace_id,item_id,episode,operation) select $1,id,1,i::text from attention_items cross join generate_series(1,10000)i where source_key='1' and workspace_id=$1",
        [ws],
      );
      await t.superuser.query('analyze attention_items');
      const timings: number[] = [];
      for (let i = 0; i < 21; i++) {
        const start = performance.now();
        expect((await t.db.tenant(ws, (tx) => summariseAttention(tx, owner))).issues).toBe(1000);
        if (i) timings.push(performance.now() - start);
      }
      expect(timings.sort((a, b) => a - b)[18]).toBeLessThan(100);
    },
    60000,
  );
});
