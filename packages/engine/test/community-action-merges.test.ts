import { randomUUID } from 'node:crypto';
import { mcpLiveEventId, mcpTenantId } from '@ocmgr/events';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { reportingReference } from '../../events/src/workflow-dispatch.js';
import {
  configureReporting,
  mergeMembers,
  operationsAccess,
  reportAction,
  startRun,
} from '../src/index.js';
import { splitMemberIdentity } from '../src/unmerge.js';

// Actions, runs and sends keep the member they were recorded against. These
// check that a merge or split since then is followed, not compared raw.
describe.skipIf(databaseUrl() === null)('community actions across merges', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_WORKFLOWS', undefined);
    t = await freshDatabase();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await t?.close();
  });

  /** Three people, a parent action on the first two, then the two merged. */
  async function merged() {
    const ws = await seedWorkspace(t.system),
      key = randomUUID(),
      sub = `sub_${randomUUID()}`;
    const actor = operationsAccess({ type: 'api', id: key }, false, false),
      tenant = mcpTenantId(ws, actor.principal);
    await t.superuser.query(
      "insert into api_keys(id,workspace_id,name,prefix,secret_hash,scopes,created_by_type) values($1::uuid,$2,'Test',$1::uuid::text,repeat(replace($1::uuid::text,'-',''),2),array['read','write'],'user')",
      [key, ws],
    );
    await t.superuser.query(
      "insert into mcp_subscriptions(workspace_id,id,principal,client_id,event_name,arguments,callback_hash,expires_at) values($1,$2,$3,$3,'member.created','{}','test',now()+interval '1 day')",
      [ws, sub, actor.principal],
    );
    const connection = await t.db.tenant(ws, (tx) => seedConnection(tx));
    const [first, second, stranger] = await t.db.tenant(ws, async (tx) => [
      await seedIdentity(tx, connection),
      await seedIdentity(tx, connection),
      await seedIdentity(tx, connection),
    ]);
    if (!first || !second || !stranger) throw new Error('Missing seeded identities');
    const report = (
      member_id: string,
      operation_key: string,
      links: { run_id?: string; parent_id?: string } = {},
    ) =>
      t.db.tenant(ws, (tx) =>
        reportAction(tx, actor, {
          member_id,
          kind: 'welcome',
          state: 'succeeded',
          operation_key,
          update_id: 'sent',
          ...links,
        }),
      );
    // One earlier action on each, before anyone knew they were one person.
    const parents = new Map<string, string>();
    for (const { memberId } of [first, second])
      parents.set(memberId, (await report(memberId, `parent_${memberId}`)).id);
    const { memberId: survivor } = await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, {
        memberId: first.memberId,
        otherMemberId: second.memberId,
        reason: 'same person',
      }),
    );
    const absorbed = survivor === first.memberId ? second : first;
    // An event recorded before the merge names the member it folded away.
    const event = randomUUID();
    const delivery = mcpLiveEventId(ws, event, tenant, sub);
    const run = await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`insert into outbound_events(id,topic,payload)
        values(${event},'member.created',${JSON.stringify({ member_id: absorbed.memberId })}::jsonb)`);
      await configureReporting(tx, actor, {
        id: sub,
        enabled: true,
        plan: {
          agent: 'Hermes',
          name: 'Welcome',
          steps: [{ key: 'invite', label: 'Invitation', optional: false }],
        },
      });
      await reportingReference(tx, tenant, sub, event, delivery);
      return startRun(tx, actor, { delivery, subscription: sub, execution_key: 'initial' });
    });
    return {
      ws,
      report,
      survivor,
      absorbed,
      stranger: stranger.memberId,
      parent: parents.get(absorbed.memberId) as string,
      run: run.id,
    };
  }

  it('accepts an action on a run or parent whose member was merged into another', async () => {
    const { report, survivor, absorbed, stranger, parent, run } = await merged();
    // The agent may name the member its event named, or the one holding it now.
    for (const member_id of [absorbed.memberId, survivor])
      expect((await report(member_id, `run_${member_id}`, { run_id: run })).member_id).toBe(
        survivor,
      );
    expect((await report(survivor, 'follow_up', { parent_id: parent })).parent_id).toBe(parent);
    await expect(report(stranger, 'stranger', { run_id: run })).rejects.toThrow('unavailable');
    await expect(report(stranger, 'stranger_child', { parent_id: parent })).rejects.toThrow(
      'unavailable',
    );
  });

  it('replays an action recorded before the merge, under either id', async () => {
    const { report, survivor, absorbed, stranger, parent } = await merged();
    // A retry with the same operation key is the same action, not a conflict.
    for (const member_id of [absorbed.memberId, survivor])
      expect((await report(member_id, `parent_${absorbed.memberId}`)).id).toBe(parent);
    await expect(report(stranger, `parent_${absorbed.memberId}`)).rejects.toThrow(
      'another action',
    );
  });

  it('follows a split after the merge rather than the survivor', async () => {
    const { ws, report, survivor, absorbed, parent, run } = await merged();
    const { split } = await t.db.tenant(ws, async (tx) => {
      await splitMemberIdentity(tx, absorbed.id, {
        by: { type: 'user', id: 'reviewer' },
        allowPinned: true,
        reason: 'Different people after all',
      });
      const [row] = (
        await tx.execute<{ member_id: string }>(
          sql`select member_id from identities where id=${absorbed.id}`,
        )
      ).rows;
      return { split: row?.member_id as string };
    });
    expect(split).not.toBe(survivor);
    // The run and the parent were about the account that was split off.
    await expect(report(survivor, 'after_split', { run_id: run })).rejects.toThrow('unavailable');
    await expect(report(survivor, 'after_split_child', { parent_id: parent })).rejects.toThrow(
      'unavailable',
    );
    expect((await report(split, 'split_run', { run_id: run })).member_id).toBe(split);
    expect((await report(split, 'split_child', { parent_id: parent })).parent_id).toBe(parent);
  });
});
