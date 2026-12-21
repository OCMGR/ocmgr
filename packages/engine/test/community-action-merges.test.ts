import { randomUUID } from 'node:crypto';
import { createDb, schema, unlink } from '@ocmgr/db';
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
import { projectAttention } from '../src/attention-job.js';
import {
  bindContactDelivery,
  checkTeamCard,
  configureReporting,
  confirmTeamCard,
  getAction,
  listActions,
  memberTimeline,
  mergeMembers,
  operationsAccess,
  reportAction,
  sendToSink,
  startRun,
} from '../src/index.js';
import { resolveMemberIds } from '../src/member-resolution.js';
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
      parents.set(memberId, (await report(memberId, `parent_${memberId}`)).id);
      const contact = (
        await report(memberId, `contact_${memberId}`, { kind: 'contact', state: 'attempted' })
      ).id;
      const card = (
        await report(memberId, `card_${memberId}`, { kind: 'team_card', state: 'attempted' })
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

  it('confirms two receipts in one batch after another merge', async () => {
    const { ws, key, actor, pending, survivor, stranger, report } = await merged();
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
    const actions = [
      pending.contact,
      (await report(survivor, 'second', { kind: 'contact', state: 'attempted' })).id,
    ];
    for (const action_id of actions) {
      await t.db.tenant(ws, async (tx) => {
        const queued = await sendToSink(
          tx,
          { sink, action_id, member_ids: [survivor], confirm: true },
          { type: 'api', id: key },
        );
        expect(queued.queued).toBe(1);
        await tx.execute(
          sql`update sink_deliveries set status='sent',sent_at=now(),far_id='contact_42' where id=${queued.deliveryIds[0]}`,
        );
      });
    }
    await t.db.tenant(ws, (tx) =>
      mergeMembers(tx, { memberId: survivor, otherMemberId: stranger }),
    );
    const meter = measurePool(t.pool);
    await createDb(meter.pool).tenant(ws, projectAttention);
    expect(
      meter.statements.filter((q) => /insert into community_action_evidence/i.test(q.text)),
    ).toHaveLength(1);
    await t.db.tenant(ws, async (tx) => {
      for (const id of actions) expect((await getAction(tx, actor, id)).evidence).toBe('confirmed');
    });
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
  });

  it('shows an action under its person after an old activity-based unmerge kept the other side', async () => {
    const {
      ws,
      actor,
      report,
      survivor,
      absorbed,
      kept,
      parent,
      survivorParent,
      survivorPending,
      connection,
    } = await merged();
    const during = (await report(survivor, 'during_merge')).id;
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

  it('reads a page from one view of the graph while a split commits', async () => {
    const { ws, actor, report, survivor, absorbed, parent } = await merged();
    const after = (await report(survivor, 'after_merge')).id;
    const reviewer = { type: 'user', id: 'reviewer' } as const;
    let split: Promise<unknown> | undefined;
    // A second connection splits the member just before the page's own read.
    const hooked = new Proxy(t.pool, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (prop !== 'connect' || typeof value !== 'function')
          return typeof value === 'function' ? value.bind(target) : value;
        return async () => {
          const client = await value.call(target);
          const query = client.query.bind(client);
          client.query = (async (...args: Parameters<typeof query>) => {
            const config = args[0] as string | { text?: string };
            const text = typeof config === 'string' ? config : (config.text ?? '');
            if (split === undefined && /from "community_actions"/.test(text)) {
              split = t.db.tenant(ws, (tx) =>
                splitMemberIdentity(tx, absorbed.id, {
                  by: reviewer,
                  allowPinned: true,
                  reason: 'Different people after all',
                }),
              );
              // Until it commits, or waits for the reader's fence.
              for (let i = 0; i < 100; i++) {
                const settled = await Promise.race([
                  split.then(
                    () => true,
                    () => true,
                  ),
                  Promise.resolve(false),
                ]);
                const waiting = await t.superuser.query(
                  "select 1 from pg_stat_activity where wait_event_type='Lock' and wait_event='advisory' and datname=current_database()",
                );
                if (settled || waiting.rowCount) break;
                await new Promise((resolve) => setTimeout(resolve, 20));
              }
            }
            return query(...args);
          }) as typeof query;
          return client;
        };
      },
    });
    const page = await createDb(hooked).tenant(ws, (tx) =>
      listActions(tx, actor, { member_id: survivor, limit: 50 }),
    );
    await split;
    const shown = new Map(page.actions.map((row) => [row.id, row.member_id]));
    // Either before the split (both, under the survivor) or after it (only
    // the survivor's own), never the absorbed action under its new member.
    expect(shown.get(after)).toBe(survivor);
    if (shown.has(parent)) expect(shown.get(parent)).toBe(survivor);
    expect(new Set(shown.values())).toEqual(new Set([survivor]));
  });
});
