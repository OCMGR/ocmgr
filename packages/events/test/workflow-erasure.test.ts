import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { recordEvent } from '../src/log.js';
import { reserveWebhooks } from '../src/outbox-publish.js';

/**
 * Workflow history reachable by erasure (migration 0375): Common Room
 * compatibility keys, runs that outlive their dispatch, and webhook
 * reservations for an event that was redacted first.
 */
describe.skipIf(databaseUrl() === null)('workflow history and erasure', () => {
  let t: TestDatabase;
  let ws: string;
  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system);
  });
  afterAll(async () => {
    await t?.close();
  });

  const run = <T>(fn: Parameters<TestDatabase['db']['tenant']>[1]) =>
    t.db.tenant(ws, fn) as Promise<T>;
  const record = () =>
    run<{ id: string }>((tx) =>
      recordEvent(tx, {
        topic: 'member.created',
        data: { member_id: randomUUID(), sources: ['github'] },
      }),
    );
  const redact = (id: string) =>
    t.db.redactor(ws, (tx) =>
      tx.execute(
        sql`update outbound_events set payload = '{}'::jsonb, redacted_at = now() where id = ${id}`,
      ),
    );
  const history = (dispatch: string, runId: string) =>
    run(async (tx) => {
      const { rows } = await tx.execute(sql`
        select exists(select 1 from workflow_dispatches where id = ${dispatch}) as dispatch,
               exists(select 1 from workflow_runs where id = ${runId}) as run,
               exists(select 1 from workflow_steps where run_id = ${runId}) as step`);
      return rows[0];
    });
  const dispatchWithRun = async (eventKey: string) => {
    const dispatch = randomUUID();
    const runId = randomUUID();
    await run((tx) =>
      tx.execute(sql`with d as (
        insert into workflow_dispatches(id, definition_id, tenant, destination_id, event_key, transport_id)
        values (${dispatch}, gen_random_uuid(), ${ws}, 'des_hook', ${eventKey}, ${`tr_${dispatch}`}) returning id
      ), r as (
        insert into workflow_runs(id, dispatch_id, execution_key, principal)
        select ${runId}, id, 'first', 'api:test' from d returning id
      )
      insert into workflow_steps(run_id, source, update_id, sequence, digest)
      select id, 'agent', 'first', 1, 'test' from r`),
    );
    return { dispatch, runId };
  };

  it('erases the workflow history of an event’s Common Room delivery when the event is redacted', async () => {
    const event = await record();
    const plain = await dispatchWithRun(event.id);
    const commonRoom = await dispatchWithRun(`${event.id}.commonroom`);
    const other = await dispatchWithRun(`${(await record()).id}.commonroom`);
    await redact(event.id);
    expect(await history(plain.dispatch, plain.runId)).toEqual({
      dispatch: false,
      run: false,
      step: false,
    });
    expect(await history(commonRoom.dispatch, commonRoom.runId)).toEqual({
      dispatch: false,
      run: false,
      step: false,
    });
    expect(await history(other.dispatch, other.runId)).toEqual({
      dispatch: true,
      run: true,
      step: true,
    });
  });

  it('removes a run and its steps with their dispatch, however young the run is', async () => {
    const { dispatch, runId } = await dispatchWithRun(`${(await record()).id}`);
    await t.superuser.query(
      `update workflow_dispatches set created_at = now() - interval '15 days' where id = $1`,
      [dispatch],
    );
    const removed = await t.db.sweeper((tx) =>
      tx.execute(sql`delete from workflow_dispatches where id = ${dispatch} returning id`),
    );
    expect(removed.rows).toHaveLength(1);
    expect(await history(dispatch, runId)).toEqual({ dispatch: false, run: false, step: false });
  });

  it('skips redacted events and noncanonical outbound keys when reserving webhooks', async () => {
    const redacted = await record();
    const live = await record();
    await redact(redacted.id);
    const dest = 'des_reserve';
    await run((tx) =>
      tx.execute(sql`insert into workflow_definitions(principal, subscription_id, revision, enabled, plan, created_at)
        values ('api:test', ${dest}, 1, true, '{"webhook_key":"k"}'::jsonb, now() - interval '1 minute')`),
    );
    const keys = [
      ...new Set([
        `${redacted.id}.commonroom`,
        redacted.id,
        live.id,
        `${live.id}.commonroom`,
        live.id.toUpperCase(),
        `${live.id.toUpperCase()}.commonroom`,
        `${live.id}.CommonRoom`,
        'other-key',
      ]),
    ];
    await run((tx) =>
      tx.execute(sql`insert into outbox_deliveries(tenant, destination_id, event_key, transport_id, first_at, last_at, state)
        select ${ws}, ${dest}, k, 'tr_' || k, now(), now(), 'waiting' from unnest(${sql.param(keys)}::text[]) k`),
    );
    await reserveWebhooks(
      (fn) => t.db.tenant(ws, fn),
      keys.map((key) => ({ tenant: ws, dest, key, transport: `tr_${key}` })),
    );
    const reserved = await run(async (tx) => {
      const { rows } = await tx.execute<{ key: string }>(
        sql`select event_key as key from workflow_dispatches where destination_id = ${dest}`,
      );
      return rows.map((r) => r.key).sort();
    });
    expect(reserved).toEqual([live.id, `${live.id}.commonroom`, 'other-key'].sort());
  });
});
