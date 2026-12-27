import { randomUUID } from 'node:crypto';
import { createDb, lockWorkspace, schema, tryLockWorkspace, unlink } from '@ocmgr/db';
import { mcpLiveEventId, mcpTenantId } from '@ocmgr/events';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { reportingReference } from '../../events/src/workflow-dispatch.js';
import { projectAttention } from '../src/attention-job.js';
import { subjectHolders } from '../src/community-action-holders.js';
import {
  addToSegment,
  bindContactDelivery,
  checkTeamCard,
  configureReporting,
  confirmTeamCard,
  createSegment,
  getAction,
  listActions,
  memberTimeline,
  mergeMembers,
  operationsAccess,
  redactMember,
  reportAction,
  sendToSink,
  startRun,
  tagMember,
} from '../src/index.js';
import { rebuildKeys } from '../src/keys.js';
import { matchIdentities } from '../src/match.js';
import { resolveMemberIds } from '../src/member-resolution.js';
import { messageReceiptKey } from '../src/message-receipt.js';
import { writeThreadFacts } from '../src/thread-facts.js';
import { splitMemberIdentity } from '../src/unmerge.js';
import { measurePool } from './measure-pool.js';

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
  async function merged(eventName: 'member.created' | 'member.sent' = 'member.created') {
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
      "insert into mcp_subscriptions(workspace_id,id,principal,client_id,event_name,arguments,callback_hash,expires_at) values($1,$2,$3,$3,$4,'{}','test',now()+interval '1 day')",
      [ws, sub, actor.principal, eventName],
    );
    const connection = await t.db.tenant(ws, (tx) => seedConnection(tx));
    const [first, second, stranger] = await t.db.tenant(ws, async (tx) => [
      await seedIdentity(tx, connection),
      await seedIdentity(tx, connection),
      await seedIdentity(tx, connection, { activity: 1 }),
    ]);
    if (!first || !second || !stranger) throw new Error('Missing seeded identities');
    const report = (
      member_id: string,
      operation_key: string,
      links: {
        update_id?: string;
        run_id?: string;
        parent_id?: string;
        kind?: 'welcome' | 'contact' | 'team_card';
        state?: 'succeeded' | 'attempted';
      } = {},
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
    // Earlier actions on each, before anyone knew they were one person.
    const parents = new Map<string, string>();
    const pending = new Map<string, { contact: string; card: string }>();
    for (const { memberId } of [first, second]) {
      const parent = await report(memberId, `parent_${memberId}`);
      parents.set(memberId, parent.id);
      const contact = (
        await report(memberId, `contact_${memberId}`, { kind: 'contact', state: 'attempted' })
      ).id;
      const card = (
        await report(memberId, `card_${memberId}`, {
          kind: 'team_card',
          state: 'attempted',
          parent_id: parent.id,
        })
      ).id;
      pending.set(memberId, { contact, card });
    }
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
      if (eventName === 'member.sent') {
        await tx.insert(schema.agentMemberSends).values({
          id: event,
          subscriptionId: sub,
          principal: actor.principal,
          memberId: absorbed.memberId,
        });
      } else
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
      key,
      sub,
      report,
      survivor,
      absorbed,
      stranger: stranger.memberId,
      parent: parents.get(absorbed.memberId) as string,
      survivorParent: parents.get(survivor) as string,
      survivorPending: pending.get(survivor) as { contact: string; card: string },
      kept: survivor === first.memberId ? first : second,
      pending: pending.get(absorbed.memberId) as { contact: string; card: string },
      actor,
      connection,
      run: run.id,
    };
  }

  it('hides reporter, parent and run on both reads, also after the subscription expires', async () => {
    const { ws, actor, report, key, sub, parent, run, survivor } = await merged();
    const contact = await report(survivor, 'linked', {
      run_id: run,
      parent_id: parent,
      kind: 'contact',
    });
    const other = operationsAccess({ type: 'api', id: randomUUID() }, false, false);
    const check = async (reader: typeof actor) =>
      t.db.tenant(ws, async (tx) => {
        const { actions } = await listActions(tx, reader, {
          member_id: survivor,
          kind: 'contact',
          state: 'succeeded',
          limit: 10,
        });
        const { items } = await memberTimeline(tx, reader, { id: survivor, limit: 10 });
        const item = items.find((r) => r.id === contact.id);
        const fields = {
          id: contact.id,
          record_type: 'intervention',
          kind: 'contact',
          state: 'succeeded',
          evidence: 'reported',
          limited: true,
          actor: 'another_reporter',
          parent_id: null,
          run_id: null,
        };
        expect(actions).toEqual([
          { ...fields, member_id: survivor, occurred_at: contact.occurred_at },
        ]);
        expect(item).toEqual({ ...fields, type: 'action', at: expect.any(String) });
        for (const secret of [key, parent, run, sub])
          expect(JSON.stringify([actions, item])).not.toContain(secret);
        await expect(getAction(tx, reader, contact.id)).rejects.toMatchObject({
          code: 'NOT_FOUND',
        });
      });
    await check(other);
    await t.db.tenant(ws, async (tx) => {
      expect(await getAction(tx, actor, contact.id)).toMatchObject({
        run_id: run,
        parent_id: parent,
      });
      await tx.execute(sql`update mcp_subscriptions set expires_at=now() where id=${sub}`);
    });
    await check(actor);
  });

  it('accepts an action on a run or parent whose member was merged into another', async () => {
    const { report, survivor, absorbed, stranger, parent, run } = await merged();
    // The agent may name the member its event named, or the one holding it now.
    for (const member_id of [absorbed.memberId, survivor])
      expect((await report(member_id, `run_${member_id}`, { run_id: run })).member_id).toBe(
        survivor,
      );
    expect((await report(survivor, 'follow_up', { parent_id: parent })).parent_id).toBe(parent);
    const links = { run_id: run.toUpperCase(), parent_id: parent.toUpperCase() };
    const linked = await report(absorbed.memberId.toUpperCase(), 'linked', links);
    expect(await report(survivor, 'linked', { run_id: run, parent_id: parent })).toEqual(linked);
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
    await expect(report(stranger, `parent_${absorbed.memberId}`)).rejects.toThrow('another action');
  });

  it('binds and confirms a contact sync and a team card reported before the merge', async () => {
    const { ws, actor, connection, survivor, stranger, pending } = await merged();
    const sink = randomUUID(),
      delivery = randomUUID();
    await t.superuser.query(
      "insert into sinks(id,workspace_id,name,kind,mapping,connection_id) values($1,$2,'Contacts','crm','hubspot',$3)",
      [sink, ws, connection],
    );
    // The send resolves to the member who holds the person now.
    await t.superuser.query(
      "insert into sink_deliveries(workspace_id,id,event_id,sink_id,member_id,status,attempts) values($1,$2,gen_random_uuid(),$3,$4,'pending',1)",
      [ws, delivery, sink, survivor],
    );
    await t.db.tenant(ws, async (tx) => {
      await expect(bindContactDelivery(tx, actor, pending.contact, stranger)).rejects.toThrow(
        'unavailable',
      );
      await expect(checkTeamCard(tx, actor, pending.card, stranger)).rejects.toThrow('unavailable');
      expect(
        await confirmTeamCard(tx, actor, pending.card, stranger, 'slack_receipt', 'ts_0'),
      ).toBe(false);
      await bindContactDelivery(tx, actor, pending.contact, survivor, delivery);
      await checkTeamCard(tx, actor, pending.card, survivor);
      expect(
        await confirmTeamCard(tx, actor, pending.card, survivor, 'slack_receipt', 'ts_1'),
      ).toBe(true);
      await tx.execute(
        sql`update sink_deliveries set status='sent',sent_at=now(),far_id='contact_42' where id=${delivery}`,
      );
      await projectAttention(tx);
      expect(await getAction(tx, actor, pending.contact)).toMatchObject({
        state: 'succeeded',
        evidence: 'confirmed',
      });
      expect(await getAction(tx, actor, pending.card)).toMatchObject({
        state: 'succeeded',
        evidence: 'confirmed',
      });
    });
  });

  it('accepts a report on a hand send whose member was merged', async () => {
    const { report, survivor, run } = await merged('member.sent');
    expect((await report(survivor, 'hand_send', { run_id: run })).member_id).toBe(survivor);
  });

  it('confirms a posted card if the holder merges again before the response', async () => {
    const { ws, actor, pending, survivor, stranger } = await merged();
    await t.db.tenant(ws, (tx) => checkTeamCard(tx, actor, pending.card, survivor));
    const mergedAgain = await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, { memberId: survivor, otherMemberId: stranger }),
    );
    expect(mergedAgain.memberId).toBe(stranger);
    await t.db.tenant(ws, async (tx) => {
      for (let i = 0; i < 2; i++)
        expect(
          await confirmTeamCard(tx, actor, pending.card, survivor, 'teams_receipt', 'message'),
        ).toBe(true);
      const card = await getAction(tx, actor, pending.card);
      expect(card.history.filter((h) => h.source === 'teams_receipt')).toHaveLength(1);
    });
  });

  async function sendContacts(ws: string, key: string, member: string, actions: string[]) {
    const sink = randomUUID();
    const connection = await t.db.tenant(ws, (tx) => seedConnection(tx, 'generic'));
    await t.superuser.query(
      `update connections set config='{"connector":"piece:hubspot"}' where id=$1`,
      [connection],
    );
    await t.superuser.query(
      "insert into sinks(id,workspace_id,name,kind,mapping,connection_id,enabled,verified_at) values($1,$2,'Contacts','crm','hubspot',$3,true,now())",
      [sink, ws, connection],
    );
    for (const action_id of actions) {
      await t.db.tenant(ws, async (tx) => {
        const queued = await sendToSink(
          tx,
          { sink, action_id, member_ids: [member], confirm: true },
          { type: 'api', id: key },
        );
        expect(queued.queued).toBe(1);
        await tx.execute(
          sql`update sink_deliveries set status='sent',sent_at=now(),far_id='contact_42' where id=${queued.deliveryIds[0]}`,
        );
      });
    }
  }

  async function expectConfirmed(
    ws: string,
    actor: ReturnType<typeof operationsAccess>,
    actions: string[],
  ) {
    const meter = measurePool(t.pool);
    await createDb(meter.pool).tenant(ws, projectAttention);
    const writes = meter.statements.filter((q) =>
      /insert into community_action_evidence/i.test(q.text),
    );
    expect(writes.map((q) => q.rows)).toEqual([actions.length]);
    await t.db.tenant(ws, async (tx) => {
      await projectAttention(tx);
      for (const id of actions) {
        const action = await getAction(tx, actor, id);
        expect(action).toMatchObject({ state: 'succeeded', evidence: 'confirmed' });
        expect(action.history.filter((h) => h.source === 'crm_receipt')).toHaveLength(1);
      }
    });
  }

  it('confirms two receipts in one batch after another merge', async () => {
    const { ws, key, actor, pending, survivor, stranger, report } = await merged();
    const actions = [
      pending.contact,
      (await report(survivor, 'second', { kind: 'contact', state: 'attempted' })).id,
    ];
    await sendContacts(ws, key, survivor, actions);
    await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, { memberId: survivor, otherMemberId: stranger }),
    );
    await expectConfirmed(ws, actor, actions);
  });

  it('follows a split after the merge rather than the survivor', async () => {
    const { ws, actor, report, survivor, absorbed, parent, run, pending, connection } =
      await merged();
    const sink = randomUUID(),
      delivery = randomUUID();
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(
        sql`insert into sinks(id,name,kind,mapping,connection_id) values(${sink},'Contacts','crm','hubspot',${connection})`,
      );
      await tx.execute(
        sql`insert into sink_deliveries(id,event_id,sink_id,member_id,status,attempts) values(${delivery},gen_random_uuid(),${sink},${survivor},'pending',1)`,
      );
      await bindContactDelivery(tx, actor, pending.contact, survivor, delivery);
      await tx.execute(
        sql`update sink_deliveries set status='sent',sent_at=now(),far_id='contact_42' where id=${delivery}`,
      );
    });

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
    await t.db.tenant(ws, async (tx) => {
      expect(
        await confirmTeamCard(tx, actor, pending.card, survivor, 'slack_receipt', 'late'),
      ).toBe(false);
      await projectAttention(tx);
      expect((await getAction(tx, actor, pending.contact)).evidence).toBe('reported');
    });
    await t.db.tenant(ws, async (tx) => {
      // A legacy redirect without a recoverable account cannot follow the split.
      const [legacy] = await tx
        .insert(schema.members)
        .values({ status: 'tombstone', mergedInto: survivor })
        .returning();
      if (!legacy) throw Error('Missing legacy member');
      const refs = [legacy.id, randomUUID(), absorbed.memberId];
      expect(await resolveMemberIds(tx, refs, 'omit')).toEqual(
        new Map([[absorbed.memberId, split]]),
      );
      await expect(resolveMemberIds(tx, refs)).rejects.toThrow('cannot be recovered');
    });
    // The run and the parent were about the account that was split off.
    await expect(report(survivor, 'after_split', { run_id: run })).rejects.toThrow('unavailable');
    await expect(report(survivor, 'after_split_child', { parent_id: parent })).rejects.toThrow(
      'unavailable',
    );
    expect((await report(split, 'split_run', { run_id: run })).member_id).toBe(split);
    expect((await report(split, 'split_child', { parent_id: parent })).parent_id).toBe(parent);
  });

  it('shows an action under the member whose account it named after a split', async () => {
    const { ws, actor, report, survivor, absorbed, parent } = await merged();
    const after = (await report(survivor, 'after_merge')).id;
    const other = operationsAccess({ type: 'user', id: 'teammate' }, false, true);
    const limited = (id: string) =>
      t.db.tenant(ws, async (tx) => {
        const { actions } = await listActions(tx, other, { member_id: id, limit: 50 });
        const { items } = await memberTimeline(tx, other, { id, limit: 50 });
        expect(actions.find((r) => r.id === parent)).toMatchObject({
          member_id: id,
          limited: true,
        });
        expect(items.find((r) => r.id === parent)).toMatchObject({ limited: true });
      });
    await limited(survivor);
    const listed = (member_id: string) =>
      t.db.tenant(ws, async (tx) => {
        const page = await listActions(tx, actor, { member_id, limit: 50 });
        return new Map(page.actions.map((row) => [row.id, row.member_id]));
      });
    const timeline = (id: string) =>
      t.db.tenant(ws, async (tx) =>
        (await memberTimeline(tx, actor, { id, limit: 50 })).items.map((item) => item.id),
      );
    // Merged: both ids list both actions, shown against the member holding them.
    for (const id of [survivor, absorbed.memberId]) {
      const rows = await listed(id);
      expect(rows.get(parent)).toBe(survivor);
      expect(rows.get(after)).toBe(survivor);
    }
    expect(await t.db.tenant(ws, (tx) => getAction(tx, actor, parent))).toMatchObject({
      member_id: survivor,
    });

    await t.db.tenant(ws, (tx) =>
      splitMemberIdentity(tx, absorbed.id, {
        by: { type: 'user', id: 'reviewer' },
        allowPinned: true,
        reason: 'Different people after all',
      }),
    );
    const [row] = (
      await t.superuser.query<{ member_id: string }>(
        'select member_id from identities where id=$1',
        [absorbed.id],
      )
    ).rows;
    const split = row?.member_id as string;
    expect(split).not.toBe(survivor);
    // The action stored under the absorbed id follows its account. One stored
    // under the survivor after the merge names no account, so it stays.
    const kept = await listed(survivor);
    expect(kept.has(parent)).toBe(false);
    expect(kept.get(after)).toBe(survivor);
    const moved = await listed(split);
    expect(moved.get(parent)).toBe(split);
    expect(moved.has(after)).toBe(false);
    expect(await t.db.tenant(ws, (tx) => getAction(tx, actor, parent))).toMatchObject({
      member_id: split,
    });
    expect(await timeline(split)).toContain(parent);
    expect(await timeline(survivor)).not.toContain(parent);
    await limited(split);
    await redactMember(t.db, ws, { memberId: split, reason: 'erasure request' });
    await t.db.tenant(ws, async (tx) => {
      const { actions } = await listActions(tx, other, { limit: 50 });
      expect(actions.map((r) => r.id)).not.toContain(parent);
      await expect(memberTimeline(tx, other, { id: split, limit: 50 })).rejects.toThrow('erased');
    });
  });

  async function handedOver(
    beforeSplit?: (setup: Awaited<ReturnType<typeof merged>>) => Promise<void>,
  ) {
    const setup = await merged();
    const { ws, report, survivor, absorbed, kept, connection } = setup;
    const during = (await report(survivor, 'during_merge')).id;
    await beforeSplit?.(setup);
    // Before anchors were recorded, the side with more activity kept the
    // survivor id on an unmerge, whichever accounts the id had named.
    const swapped = await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`update members set anchor_identity_id=null where id=${survivor}`);
      await tx.insert(schema.activityEvents).values(
        [1, 2, 3].map((n) => ({
          connectionId: connection,
          externalId: `swap_${n}_${randomUUID()}`,
          identityId: absorbed.id,
          type: 'message',
          occurredAt: new Date(),
        })),
      );
      const [link] = (
        await tx.execute<{ id: string }>(
          sql`select id from links where removed_at is null and ${absorbed.id}::uuid in (a_identity_id,b_identity_id)`,
        )
      ).rows;
      await unlink(tx, link?.id as string, { by: { type: 'user', id: 'reviewer' } });
      const owners = (
        await tx.execute<{ id: string; member_id: string }>(
          sql`select id,member_id from identities where id in (${absorbed.id},${kept.id})`,
        )
      ).rows;
      return new Map(owners.map((row) => [row.id, row.member_id]));
    });
    // The survivor id now holds only the absorbed person's account.
    expect(swapped.get(absorbed.id)).toBe(survivor);
    const moved = swapped.get(kept.id) as string;
    expect(moved).not.toBe(survivor);
    return { ...setup, moved, during };
  }

  it('confirms a handed-over contact and an ordinary contact in the same batch', async () => {
    const { ws, key, actor, report, survivorPending, moved } = await handedOver();
    const ordinary = await report(moved, 'ordinary', { kind: 'contact', state: 'attempted' });
    const actions = [survivorPending.contact, ordinary.id];
    await sendContacts(ws, key, moved, actions);
    await expectConfirmed(ws, actor, actions);
  });

  it('accepts the recorded id only for a replay, even when the parent also changed hands', async () => {
    const { ws, actor, report, survivor, survivorParent, survivorPending, moved } =
      await handedOver();
    const parentKey = `parent_${survivor}`;
    const update = { update_id: 'follow_up', state: 'attempted' } as const;
    await expect(report(survivor, parentKey, update)).rejects.toThrow('another action');
    const parent = await t.db.tenant(ws, (tx) => getAction(tx, actor, survivorParent));
    expect(parent.history).toHaveLength(1);
    const updated = await report(moved, parentKey, update);
    expect(updated.id).toBe(survivorParent);
    expect(updated.history).toHaveLength(2);

    const child = { parent_id: survivorParent, kind: 'team_card', state: 'attempted' } as const;
    const key = `card_${survivor}`;
    const retry = await report(survivor, key, child);
    expect(retry).toMatchObject({ id: survivorPending.card, member_id: moved });
    expect(retry.history).toHaveLength(1);
    await expect(report(survivor, key, { ...child, ...update })).rejects.toThrow('unavailable');
    await expect(report(survivor, key, { ...child, state: 'succeeded' })).rejects.toThrow(
      'unavailable',
    );
    await expect(report(survivor, 'new_child', child)).rejects.toThrow('unavailable');
  });

  it('shows an action under its person after an old activity-based unmerge kept the other side', async () => {
    const { ws, actor, report, survivor, moved, during, parent, survivorParent, survivorPending } =
      await handedOver();
    const afterSwap = (await report(survivor, 'after_swap')).id;

    const listed = (member_id?: string) =>
      t.db.tenant(ws, async (tx) => {
        const page = await listActions(tx, actor, {
          ...(member_id ? { member_id } : {}),
          limit: 50,
        });
        return new Map(page.actions.map((row) => [row.id, row.member_id]));
      });
    const timeline = (id: string) =>
      t.db.tenant(ws, async (tx) =>
        (await memberTimeline(tx, actor, { id, limit: 50 })).items.map((item) => item.id),
      );
    // Recorded against the survivor before the merge: about the moved account.
    expect((await listed()).get(survivorParent)).toBe(moved);
    expect((await listed(moved)).get(survivorParent)).toBe(moved);
    expect((await listed(survivor)).has(survivorParent)).toBe(false);
    expect(await t.db.tenant(ws, (tx) => getAction(tx, actor, survivorParent))).toMatchObject({
      member_id: moved,
    });
    expect(await timeline(moved)).toContain(survivorParent);
    expect(await timeline(survivor)).not.toContain(survivorParent);
    // The absorbed id follows its account, which the survivor id now holds.
    expect((await listed(survivor)).get(parent)).toBe(survivor);
    // Recorded while merged or after the swap: the id names no single person
    // from the record, or the person it holds now, so it stays.
    expect((await listed(survivor)).get(during)).toBe(survivor);
    expect((await listed(survivor)).get(afterSwap)).toBe(survivor);
    expect(await timeline(survivor)).toEqual(expect.arrayContaining([parent, during, afterSwap]));
    // Cards and replays check the same person the history shows.
    await t.db.tenant(ws, async (tx) => {
      await expect(checkTeamCard(tx, actor, survivorPending.card, survivor)).rejects.toThrow(
        'unavailable',
      );
      await checkTeamCard(tx, actor, survivorPending.card, moved);
    });
    for (const member_id of [survivor, moved])
      expect((await report(member_id, `parent_${survivor}`)).id).toBe(survivorParent);
  });

  it('filters on the member who holds an action today, after a merge, a split and a handover', async () => {
    const { ws, actor, survivor, moved, during, parent, survivorParent, stranger } =
      await handedOver();
    // `survivorParent` is stored under the survivor's id and is about `moved`;
    // `parent` is stored under a merged-away id and is about the survivor.
    const { segment, key } = await t.db.tenant(ws, async (tx) => {
      const segment = await createSegment(tx, { name: 'Moved people' });
      await addToSegment(tx, { segment: segment.id, memberIds: [moved] });
      const [organisation] = await tx
        .insert(schema.organisations)
        .values({ key: 'domain:survivor.example', kind: 'email_domain', name: 'Survivor' })
        .returning();
      await tx
        .insert(schema.organisationMembers)
        .values({ organisationId: organisation?.id as string, memberId: survivor });
      await tagMember(tx, { memberId: moved, tag: 'team' });
      return { segment: segment.id, key: 'domain:survivor.example' };
    });
    const listed = (filters: Partial<Parameters<typeof listActions>[2]>) =>
      t.db.tenant(ws, async (tx) => {
        const page = await listActions(tx, actor, { ...filters, limit: 50 });
        return new Map(page.actions.map((row) => [row.id, row.member_id]));
      });
    for (const filters of [{ segment }, { team: true }, { actor_tags: ['team'] }]) {
      const rows = await listed(filters);
      expect(new Set(rows.values())).toEqual(new Set([moved]));
      expect(rows.has(survivorParent)).toBe(true);
    }
    const company = await listed({ organisation: key });
    expect(new Set(company.values())).toEqual(new Set([survivor]));
    expect([company.has(parent), company.has(during)]).toEqual([true, true]);
    const community = await listed({ team: false });
    expect(community).toEqual(company);
    // Together with the member filter, both follow the same person.
    expect((await listed({ member_id: moved, segment })).has(survivorParent)).toBe(true);
    expect((await listed({ member_id: survivor, segment })).size).toBe(0);
    expect((await listed({ member_id: stranger, team: false })).size).toBe(0);
  });

  it.each([false, true])(
    'groups merges from one matcher pass (reverse order %s)',
    async (reverse) => {
      const ws = await seedWorkspace(t.system);
      const actor = operationsAccess({ type: 'api', id: randomUUID() }, false, false);
      // A belonged to the survivor before it absorbed B and C. The split put
      // A on a new member and left B and C together under the survivor's id.
      const { a, b, c } = await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx);
        const a = await seedIdentity(tx, connection);
        const b = await seedIdentity(tx, connection);
        const c = randomUUID();
        await tx.insert(schema.identities).values({
          id: c,
          memberId: b.memberId,
          connectionId: connection,
          sourceKind: 'github',
          externalId: c,
        });
        return { a, b, c };
      });
      const survivor = b.memberId;
      const action = await t.db.tenant(ws, (tx) =>
        reportAction(tx, actor, {
          member_id: survivor,
          kind: 'welcome',
          state: 'succeeded',
          operation_key: 'welcome',
          update_id: 'sent',
        }),
      );
      await t.db.tenant(ws, async (tx) => {
        // Only the A-B link identifies the original account. Fix the audit id
        // order too so each link really is read first in one of the two cases.
        const links = [
          { id: randomUUID(), from: a.id, to: b.id },
          { id: randomUUID(), from: b.id, to: c },
        ];
        if (reverse) links.reverse();
        const ids = [randomUUID(), randomUUID()].sort();
        for (const [i, link] of links.entries()) {
          await tx.execute(sql`
          insert into links(id,a_identity_id,b_identity_id,confidence,method,created_by_type)
          values (${link.id},least(${link.from}::uuid,${link.to}::uuid),
            greatest(${link.from}::uuid,${link.to}::uuid),1,'manual','user')`);
          await tx.insert(schema.auditEvents).values({
            id: ids[i] as string,
            actorType: 'user',
            action: 'member.merged',
            createdAt: sql`now()`,
            subjects: { survivor, loser: randomUUID(), moved: [link.to], linkId: link.id },
          });
        }
        await tx.insert(schema.auditEvents).values({
          actorType: 'user',
          action: 'member.split',
          subjects: {
            from: survivor,
            kept: [b.id, c],
            moves: [{ to: a.memberId, identities: [a.id] }],
          },
        });
        const page = await listActions(tx, actor, { member_id: a.memberId, limit: 50 });
        expect(page.actions).toMatchObject([{ id: action.id, member_id: a.memberId }]);
        expect((await getAction(tx, actor, action.id)).member_id).toBe(a.memberId);
        const timeline = await memberTimeline(tx, actor, { id: a.memberId, limit: 50 });
        expect(timeline.items.map((item) => item.id)).toEqual([action.id]);
      });
    },
  );

  it('reads actions while another connection holds the exclusive graph fence', async () => {
    const { ws, actor, survivor, parent } = await merged();
    await t.db.tenant(ws, async (writer) => {
      await lockWorkspace(writer, 'exclusive');
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(sql`set local lock_timeout = '1s'`);
        const page = await listActions(tx, actor, { member_id: survivor, limit: 50 });
        expect(page.actions.map((a) => a.id)).toContain(parent);
        expect((await getAction(tx, actor, parent)).member_id).toBe(survivor);
        const timeline = await memberTimeline(tx, actor, { id: survivor, limit: 50 });
        expect(timeline.items.map((item) => item.id)).toContain(parent);
      });
    });
  });

  it('checks for swaps once when a split belongs to somebody outside the page', async () => {
    const { ws, actor, report, stranger } = await handedOver();
    const action = await report(stranger, 'unrelated');
    const meter = measurePool(t.pool);
    const page = await createDb(meter.pool).tenant(ws, (tx) =>
      listActions(tx, actor, { member_id: stranger, limit: 50 }),
    );
    expect(page.actions.map((a) => a.id)).toEqual([action.id]);
    // Exclude the two counts and memberAliasIds' own read of split history.
    const history = meter.statements.filter(
      ({ text }) =>
        /from audit_events/i.test(text) &&
        !/count\(\*\)|select action, subjects, created_at/i.test(text),
    );
    expect(history).toHaveLength(1);
    expect(history[0]?.rows).toBe(0);
  });

  /** A pool that runs `hook` once, on other connections, at the first
   * statement matching `pattern`. */
  function interleaved(
    pattern: RegExp,
    hook: () => Promise<void>,
    when: 'before' | 'after' = 'before',
  ) {
    let count = 0;
    const pool = new Proxy(t.pool, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (prop !== 'connect' || typeof value !== 'function')
          return typeof value === 'function' ? value.bind(target) : value;
        return async () => {
          const client = await value.call(target);
          const query = client.query.bind(client);
          const hookedQuery = async (...args: Parameters<typeof query>) => {
            const config = args[0] as string | { text?: string };
            const text = typeof config === 'string' ? config : (config.text ?? '');
            if (!pattern.test(text) || ++count !== 1) return query(...args);
            if (when === 'before') await hook();
            const result = await query(...args);
            if (when === 'after') await hook();
            return result;
          };
          return new Proxy(client, {
            get(target, prop, receiver) {
              if (prop === 'query') return hookedQuery;
              const value = Reflect.get(target, prop, receiver);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
        };
      },
    });
    return { pool, seen: () => count };
  }

  // The page uses Drizzle's quoted table names. The retired-id lookup does not.
  const pageSelect = /from "community_actions" inner join "community_action_subjects"/;

  it('does not show a team member when a merge commits just before the filtered page', async () => {
    const { ws, actor, survivor, stranger, survivorParent } = await merged();
    await t.db.tenant(ws, (tx) => tagMember(tx, { memberId: stranger, tag: 'team' }));
    const { pool, seen } = interleaved(pageSelect, async () => {
      const mergedAgain = await t.db.tenant(ws, (tx) =>
        mergeMembers(tx, { memberId: survivor, otherMemberId: stranger }),
      );
      expect(mergedAgain.memberId).toBe(stranger);
    });
    const page = await createDb(pool).tenant(ws, (tx) =>
      listActions(tx, actor, { team: false, limit: 50 }),
    );
    expect(seen()).toBe(1);
    expect(page.actions.find((row) => row.id === survivorParent)?.member_id).toBe(survivor);
    expect(page.actions.map((row) => row.member_id)).not.toContain(stranger);
  });

  it('keeps the tested holder when erasure follows the filtered page read', async () => {
    const { ws, actor, moved, survivorParent } = await handedOver();
    const { pool, seen } = interleaved(
      pageSelect,
      async () => {
        await redactMember(t.db, ws, { memberId: moved, reason: 'erasure request' });
      },
      'after',
    );
    const page = await createDb(pool).tenant(ws, (tx) =>
      listActions(tx, actor, { team: false, limit: 50 }),
    );
    expect(seen()).toBe(1);
    expect(page.actions.find((row) => row.id === survivorParent)?.member_id).toBe(moved);
  });

  it('reads a page from one view of the graph while a split commits', async () => {
    const { ws, actor, report, survivor, absorbed, parent } = await merged();
    const after = (await report(survivor, 'after_merge')).id;
    const reviewer = { type: 'user', id: 'reviewer' } as const;
    let committed = false;
    // A second connection splits the member just before the page's own read.
    const { pool, seen } = interleaved(/from "community_actions"/, async () => {
      await t.db.tenant(ws, async (tx) => {
        await tx.execute(sql`set local lock_timeout = '1s'`);
        await splitMemberIdentity(tx, absorbed.id, {
          by: reviewer,
          allowPinned: true,
          reason: 'Different people after all',
        });
      });
      committed = true;
    });
    const page = await createDb(pool).tenant(ws, (tx) =>
      listActions(tx, actor, { member_id: survivor, limit: 50 }),
    );
    expect(committed).toBe(true);
    expect(seen()).toBe(2);
    const shown = new Map(page.actions.map((row) => [row.id, row.member_id]));
    // The retry must discard the absorbed account from the original filter.
    expect(shown.get(after)).toBe(survivor);
    expect(shown.has(parent)).toBe(false);
    expect(new Set(shown.values())).toEqual(new Set([survivor]));
  });

  /** A signal webhook listening for community actions, and what it queued. */
  async function listening(ws: string) {
    await t.db.tenant(ws, (tx) =>
      tx.execute(sql`insert into signal_webhooks(name,destination,topics,filters,enabled)
        values('Actions','https://hooks.example.test/actions',
          array['community_action.recorded','community_action.updated'],'{}',true)`),
    );
    return async (action: string) =>
      (
        await t.superuser.query<{ member_id: string | null }>(
          `select member_id from signal_deliveries where workspace_id=$1 and data->>'action_id'=$2
           and topic like 'community_action.%' order by created_at`,
          [ws, action],
        )
      ).rows.map((row) => row.member_id);
  }

  it('does not confirm a receipt when the same stored and sent id changed hands', async () => {
    const { ws, actor, survivorPending } = await handedOver(
      ({ ws, key, survivor, survivorPending }) =>
        sendContacts(ws, key, survivor, [survivorPending.contact]),
    );
    const sent = await listening(ws);
    await t.db.tenant(ws, projectAttention);
    expect(await sent(survivorPending.contact)).toEqual([]);
    const action = await t.db.tenant(ws, (tx) => getAction(tx, actor, survivorPending.contact));
    expect(action.evidence).toBe('reported');
  });

  it.each([true, false])('serialises evidence with erasure (legacy writer %s)', async (legacy) => {
    const { ws, report, stranger } = await merged();
    const actionId = (await report(stranger, 'race')).id;
    const sent = await listening(ws);
    const evidence = {
      principal: 'system',
      clientId: '',
      actionId,
      source: 'receipt',
      evidenceKey: 'before',
      state: 'succeeded',
      memberId: legacy ? null : stranger,
    };
    await t.db.tenant(ws, async (tx) => {
      await tx.insert(schema.communityActionEvidence).values(evidence);
      // The redactor cannot sweep past an uncommitted signal.
      expect(await t.db.redactor(ws, (other) => tryLockWorkspace(other))).toBe(false);
    });
    expect(await sent(actionId)).toEqual([stranger]);
    await redactMember(t.db, ws, { memberId: stranger.toUpperCase(), reason: 'erasure request' });
    expect(
      (
        await t.superuser.query(
          'select member_id,state,data,next_try from signal_deliveries where workspace_id=$1',
          [ws],
        )
      ).rows,
    ).toEqual([{ member_id: null, state: 'erased', data: {}, next_try: null }]);
    // The other ordering: a stale holder or a legacy subject survives the sweep.
    await t.superuser.query(
      'update community_action_subjects set member_id=$2 where action_id=$1',
      [actionId, stranger],
    );
    await t.db.tenant(ws, (tx) =>
      tx.insert(schema.communityActionEvidence).values({ ...evidence, evidenceKey: 'after' }),
    );
    expect(await sent(actionId)).toEqual([]);
    expect(
      (
        await t.superuser.query(
          'select member_id from community_action_evidence where action_id=$1',
          [actionId],
        )
      ).rows,
    ).toEqual(Array(3).fill({ member_id: null }));
  });

  it('leaves signals and cases from before the erased person held the id to its earlier holder', async () => {
    const { ws, survivor } = await handedOver(async ({ ws, survivor }) => {
      await listening(ws);
      await t.db.tenant(ws, (tx) =>
        tx.execute(sql`
        insert into signal_deliveries(hook_id,topic,member_id,data,created_at)
        select id,'community_action.recorded',${survivor},'{}',now()-interval '1 day' from signal_webhooks`),
      );
      await t.db.tenant(ws, (tx) =>
        tx.execute(sql`
        with plan as (insert into outcome_plans(name,definition,state,request_key)
          values('Test','{}','active','old') returning id)
        insert into outcome_cases(plan_id,revision,definition,member_id,anchor_id,started_at,deadline,created_at)
        select id,1,'{}',${survivor},gen_random_uuid(),now(),now()+interval '1 day',now()-interval '1 day' from plan`),
      );
    });
    await redactMember(t.db, ws, { memberId: survivor, reason: 'erasure request' });
    // Dated before the handover, so about whoever the id named then: the
    // windowed sweep, not the erasure marker, decides what goes.
    expect(
      (await t.superuser.query('select 1 from signal_deliveries where member_id=$1', [survivor]))
        .rows,
    ).toHaveLength(1);
    expect(
      (
        await t.superuser.query('select member_id,state from outcome_cases where workspace_id=$1', [
          ws,
        ])
      ).rows,
    ).toEqual([expect.objectContaining({ member_id: survivor })]);
    expect(
      (
        await t.superuser.query(
          'select 1 from community_action_evidence where workspace_id=$1 and member_id=$2',
          [ws, survivor],
        )
      ).rows,
    ).toHaveLength(0);
  });

  it('uses the caller’s UUID spelling for a handed-over subject lookup', async () => {
    const { ws, survivor, survivorPending, moved } = await handedOver();
    const action = survivorPending.card.toUpperCase();
    const stored = survivor.toUpperCase();
    const holders = await t.db.tenant(ws, (tx) => subjectHolders(tx, [{ action, stored }]));
    expect(holders.get(`${action}:${stored}`)).toBe(moved);
  });

  it('withholds a legacy signal after a cache rebuild could have moved the subject', async () => {
    const { ws, report, stranger } = await merged();
    const actionId = (await report(stranger, 'old')).id;
    const sent = await listening(ws);
    await t.db.tenant(ws, async (tx) => {
      await tx
        .insert(schema.auditEvents)
        .values({ actorType: 'system', action: 'cache.rebuilt', subjects: {} });
      await tx.insert(schema.communityActionEvidence).values({
        principal: 'system',
        clientId: '',
        actionId,
        source: 'legacy',
        evidenceKey: 'old',
        state: 'succeeded',
      });
    });
    expect(await sent(actionId)).toEqual([]);
  });

  it('signals new evidence for the member holding a merged-away id', async () => {
    const { ws, actor, report, survivor, absorbed, parent, pending } = await merged();
    const sent = await listening(ws);
    await t.db.tenant(ws, (tx) =>
      confirmTeamCard(tx, actor, pending.card, survivor, 'slack_receipt', 'ts_signal'),
    );
    expect(await sent(pending.card)).toEqual([survivor]);
    await report(absorbed.memberId, `parent_${absorbed.memberId}`, {
      update_id: 'again',
      state: 'attempted',
    });
    expect(await sent(parent)).toEqual([survivor]);
  });

  describe('when the matcher merges the holder away during the write', () => {
    // The matcher shares the graph fence, so it can commit between a writer's
    // lookup and its insert. The signal must follow, not disappear.
    async function racing(ws: string, holder: string, stranger: string, pattern: RegExp) {
      await t.db.tenant(ws, async (tx) => {
        const people = await tx.execute<{ id: string; connection_id: string }>(
          sql`select distinct on (member_id) id,connection_id from identities
            where member_id in (${holder},${stranger}) order by member_id,id`,
        );
        expect(people.rows).toHaveLength(2);
        for (const { id, connection_id } of people.rows) {
          const ingestRunId = await seedIngestRun(tx, connection_id);
          for (const [field, value] of [
            ['name', 'Ada Example'],
            ['email', 'ada@example.org'],
          ] as const)
            await tx.insert(schema.observations).values({
              identityId: id,
              field,
              value,
              valueNorm: value.toLowerCase(),
              verified: field === 'email',
              observedAt: new Date('2026-01-01'),
              ingestRunId,
            });
        }
        await rebuildKeys(tx, 'all');
      });
      const { pool, seen } = interleaved(pattern, async () => {
        await t.db.tenant(ws, async (tx) => {
          // The writer's row locks must not hold the matcher up.
          await tx.execute(sql`set local lock_timeout = '2s'`);
          await matchIdentities(tx, 'all');
        });
        const { rows } = await t.superuser.query('select merged_into from members where id=$1', [
          holder,
        ]);
        expect(rows).toEqual([{ merged_into: stranger }]);
      });
      return { db: createDb(pool), seen };
    }

    it.each([
      ['before the action is written', /insert into "community_actions"/],
      ['before the evidence is written', /insert into "community_action_evidence"/],
    ])('signals a reported action, %s', async (_, pattern) => {
      const { ws, actor, survivor, stranger } = await merged();
      const sent = await listening(ws);
      const { db, seen } = await racing(ws, survivor, stranger, pattern);
      const action = await db.tenant(ws, (tx) =>
        reportAction(tx, actor, {
          member_id: survivor,
          kind: 'welcome',
          state: 'succeeded',
          operation_key: 'raced',
          update_id: 'sent',
        }),
      );
      expect(seen()).toBeGreaterThan(0);
      expect(action.member_id).toBe(stranger);
      expect(await sent(action.id)).toEqual([stranger]);
    });

    // Two statements would take two snapshots, and a merge committing between
    // them would still lose the signal. No test can pause inside a trigger.
    it('follows the merge and checks the result in one statement', async () => {
      const { rows } = await t.superuser.query<{ body: string }>(
        "select prosrc as body from pg_proc where oid='public.guard_action_evidence()'::regprocedure",
      );
      const named = rows[0]?.body.replace(/--.*$/gm, '').split(/\bELSE\s+WITH\b/)[1];
      const [follow, ...rest] = (named ?? '').split(';').map((part) => part.trim());
      expect(follow).toMatch(/merged_into[\s\S]*INTO NEW\.member_id[\s\S]*'member\.redacted'/);
      expect(follow).toContain("c.status='active'");
      expect(rest).toEqual(['END IF', 'RETURN NEW', 'END']);
    });

    it('signals a posted card', async () => {
      const { ws, actor, survivor, stranger, pending } = await merged();
      const sent = await listening(ws);
      const { db } = await racing(
        ws,
        survivor,
        stranger,
        /insert into "community_action_evidence"/,
      );
      await db.tenant(ws, async (tx) =>
        expect(
          await confirmTeamCard(tx, actor, pending.card, survivor, 'slack_receipt', 'raced'),
        ).toBe(true),
      );
      expect(await sent(pending.card)).toEqual([stranger]);
    });

    it('signals a contact receipt', async () => {
      const { ws, key, survivor, stranger, pending } = await merged();
      await sendContacts(ws, key, survivor, [pending.contact]);
      const sent = await listening(ws);
      const { db } = await racing(ws, survivor, stranger, /insert into community_action_evidence/);
      await db.tenant(ws, projectAttention);
      expect(await sent(pending.contact)).toEqual([stranger]);
    });
  });

  it('records the outcome of a run for the member holding a merged-away id', async () => {
    const { ws, key, report, survivor, absorbed, run } = await merged();
    const action = await report(survivor, 'run_welcome', { run_id: run, state: 'attempted' });
    // Recorded against the absorbed id before the merge reached this report.
    await t.superuser.query(
      'update community_action_subjects set member_id=$2 where action_id=$1',
      [action.id, absorbed.memberId],
    );
    const sub = (
      await t.superuser.query<{ id: string }>(
        'select source_subscription_id as id from community_actions where id=$1',
        [action.id],
      )
    ).rows[0]?.id as string;
    const plan = randomUUID();
    const definition = JSON.stringify({ start: 'workflow', follow: sub, action: 'welcome' });
    await t.superuser.query(
      `insert into outcome_plans(id,workspace_id,name,definition,state,request_key)
       values($1,$2,'Welcomes',$3,'active',$4)`,
      [plan, ws, definition, `plan_${key}`],
    );
    await t.superuser.query(
      `insert into outcome_cases(workspace_id,plan_id,revision,definition,member_id,anchor_id,started_at,deadline)
       values($1,$2,1,$3,$4,$5,now()-interval '1 hour',now()+interval '1 hour')`,
      [ws, plan, definition, survivor, run],
    );
    await report(survivor, 'run_welcome', { run_id: run, update_id: 'done' });
    const [outcome] = (
      await t.superuser.query<{ action_id: string | null; action_state: string | null }>(
        'select action_id,action_state from outcome_cases where plan_id=$1',
        [plan],
      )
    ).rows;
    expect(outcome).toEqual({ action_id: action.id, action_state: 'succeeded' });
  });

  it('signals evidence for the person an old unmerge handed the id away from', async () => {
    const { ws, actor, survivor, survivorPending, moved } = await handedOver();
    const sent = await listening(ws);
    await t.db.tenant(ws, (tx) =>
      confirmTeamCard(tx, actor, survivorPending.card, moved, 'slack_receipt', 'ts_moved'),
    );
    expect(await sent(survivorPending.card)).toEqual([moved]);
    expect(await sent(survivorPending.card)).not.toContain(survivor);
  });

  it('signals a mirrored card for the person an old unmerge handed the id away from', async () => {
    const { ws, actor, connection, survivorPending, moved } = await handedOver();
    const sent = await listening(ws);
    const ts = '171000000.00001';
    await t.db.tenant(ws, async (tx) => {
      const receipt = messageReceiptKey(connection, 'CGENERAL', ts);
      await confirmTeamCard(tx, actor, survivorPending.card, moved, 'slack_receipt', receipt);
      await writeThreadFacts(tx, connection, [
        {
          source: 'tightknit',
          origin: 'slack',
          threadRef: `slack:CGENERAL:${ts}`,
          title: null,
          url: null,
          rootExternalId: null,
          answerCount: 0,
          postedAt: new Date().toISOString(),
          answeredAt: null,
        },
      ]);
      const history = (await getAction(tx, actor, survivorPending.card)).history;
      expect(history.map((e) => e.source)).toContain('tightknit_mirror');
    });
    expect(await sent(survivorPending.card)).toEqual([moved, moved]);
  });

  it('keeps one anonymous mirror and suppresses legacy signals for ambiguous subjects', async () => {
    const { ws, actor, connection, survivorPending, survivor, stranger } = await merged();
    const ts = '171000000.00002';
    const actionId = survivorPending.card;
    await t.db.tenant(ws, async (tx) => {
      await confirmTeamCard(
        tx,
        actor,
        actionId,
        survivor,
        'slack_receipt',
        messageReceiptKey(connection, 'CGENERAL', ts),
      );
      await tx
        .insert(schema.communityActionSubjects)
        .values({ actionId, memberId: stranger, role: 'subject', occurredAt: new Date() });
    });
    const sent = await listening(ws);
    await t.db.tenant(ws, async (tx) => {
      const fact = {
        source: 'tightknit',
        origin: 'slack',
        threadRef: `slack:CGENERAL:${ts}`,
        title: null,
        url: null,
        rootExternalId: null,
        answerCount: 0,
        postedAt: new Date().toISOString(),
        answeredAt: null,
      } as const;
      await writeThreadFacts(tx, connection, [fact]);
      await writeThreadFacts(tx, connection, [fact]);
      expect(
        (
          await tx.execute(sql`select member_id from community_action_evidence
        where action_id=${actionId} and source='tightknit_mirror'`)
        ).rows,
      ).toEqual([{ member_id: null }]);
      await tx.insert(schema.communityActionEvidence).values({
        principal: 'system',
        clientId: '',
        actionId,
        source: 'legacy',
        evidenceKey: 'old',
        state: 'succeeded',
      });
    });
    expect(await sent(actionId)).toEqual([]);
  });

  it('never names an erased member in a new signal after a handover', async () => {
    const { ws, actor, survivor, survivorPending, moved } = await handedOver();
    const sent = await listening(ws);
    // The stored id now names somebody else, who asks to be erased. Erasure
    // clears the subject today; a row it did not reach must still not leak.
    await redactMember(t.db, ws, { memberId: survivor, reason: 'erasure request' });
    await t.superuser.query(
      'update community_action_subjects set member_id=$2 where action_id=$1',
      [survivorPending.card, survivor],
    );
    await t.db.tenant(ws, async (tx) => {
      await confirmTeamCard(tx, actor, survivorPending.card, moved, 'slack_receipt', 'ts_after');
      await tx.insert(schema.communityActionEvidence).values({
        principal: 'system',
        clientId: '',
        actionId: survivorPending.card,
        source: 'slack_receipt',
        evidenceKey: 'ts_legacy',
        state: 'succeeded',
      });
    });
    expect(await sent(survivorPending.card)).toEqual([moved]);
  });

  it('sends no signal for an action whose holder was erased', async () => {
    const { ws, actor, survivorPending, moved } = await handedOver();
    const sent = await listening(ws);
    await redactMember(t.db, ws, { memberId: moved, reason: 'erasure request' });
    await t.db.tenant(ws, async (tx) => {
      await confirmTeamCard(tx, actor, survivorPending.card, moved, 'slack_receipt', 'ts_gone');
      // A writer that does not say who the action is about.
      await tx.insert(schema.communityActionEvidence).values({
        principal: 'system',
        clientId: '',
        actionId: survivorPending.card,
        source: 'slack_receipt',
        evidenceKey: 'ts_legacy',
        state: 'succeeded',
      });
    });
    expect(await sent(survivorPending.card)).toEqual([]);
  });

  it('signals evidence from an older writer only when its stored id is plainly current', async () => {
    const { ws, report, survivor, survivorPending, pending, stranger } = await handedOver();
    const plain = (await report(stranger, 'plain')).id;
    const sent = await listening(ws);
    await t.db.tenant(ws, (tx) =>
      tx.insert(schema.communityActionEvidence).values(
        [plain, survivorPending.contact, pending.contact].map((actionId) => ({
          principal: 'system',
          clientId: '',
          actionId,
          source: 'legacy',
          evidenceKey: 'old_binary',
          state: 'succeeded',
        })),
      ),
    );
    expect(await sent(plain)).toEqual([stranger]);
    // Handed over, or merged away: the stored id cannot say who it is about.
    expect(await sent(survivorPending.contact)).toEqual([]);
    expect(await sent(pending.contact)).toEqual([]);
    expect(survivor).not.toBe(stranger);
  });

  it('records who evidence was about, and erasure clears it with the member', async () => {
    const { ws, report, survivor, stranger } = await merged();
    const mine = (await report(survivor, 'erase_me')).id;
    const theirs = (await report(stranger, 'keep_me')).id;
    const about = async (action: string) =>
      (
        await t.superuser.query<{ member_id: string | null }>(
          'select member_id from community_action_evidence where action_id=$1',
          [action],
        )
      ).rows.map((row) => row.member_id);
    expect(await about(mine)).toEqual([survivor]);
    await redactMember(t.db, ws, { memberId: survivor, reason: 'erasure request' });
    expect(await about(mine)).toEqual([null]);
    expect(await about(theirs)).toEqual([stranger]);
  });
});
