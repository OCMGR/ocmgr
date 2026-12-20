import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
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
import { syncOutboxPage } from '../src/outbox-sync.js';
import type { EventsClient } from '../src/outpost.js';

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
  it('reads a page again when its webhook reservation fails, instead of moving past it', async () => {
    const event = await record();
    const dest = 'des_scan';
    await run((tx) =>
      tx.execute(sql`insert into workflow_definitions(principal, subscription_id, revision, enabled, plan, created_at)
        values ('api:test', ${dest}, 1, true, '{"webhook_key":"k"}'::jsonb, now() - interval '1 minute')`),
    );
    const at = new Date();
    const client = {
      attempts: async () => ({
        attempts: [
          {
            id: 'att_scan',
            destinationId: dest,
            eventId: event.id,
            time: at.toISOString(),
            attemptNumber: 1,
            status: 'success',
            code: '200',
            manual: false,
          },
        ],
      }),
    } as unknown as EventsClient;
    const state = () =>
      run(async (tx) => {
        const { rows } = await tx.execute(sql`
          select exists(select 1 from workflow_dispatches where destination_id = ${dest}) as dispatch,
                 exists(select 1 from outbox_deliveries where destination_id = ${dest}) as receipt,
                 exists(select 1 from outbox_scans where tenant = ${ws} and through is not null) as scanned`);
        return rows[0];
      });
    // A deadlock or timeout in the reservation, simulated where the dispatch is written.
    await t.superuser.query(`create function pg_temp_fail_dispatch() returns trigger language plpgsql as $$
      begin raise exception 'simulated reservation failure'; end $$`);
    await t.superuser.query(
      'create trigger fail_dispatch before insert on workflow_dispatches for each row execute function pg_temp_fail_dispatch()',
    );
    try {
      const failure = await syncOutboxPage(t.db, client, ws, ws, new Date()).catch((e) => e);
      expect(String((failure as Error).cause ?? failure)).toMatch(/simulated reservation failure/);
      expect(await state()).toEqual({ dispatch: false, receipt: false, scanned: false });
    } finally {
      await t.superuser.query('drop trigger fail_dispatch on workflow_dispatches');
      await t.superuser.query('drop function pg_temp_fail_dispatch()');
    }
    await syncOutboxPage(t.db, client, ws, ws, new Date());
    expect(await state()).toEqual({ dispatch: true, receipt: true, scanned: true });
  });
  it('repairs dispatches an erasure before 0375 left behind for redacted events', async () => {
    const redacted = await record();
    const live = await record();
    await redact(redacted.id);
    // Reserved after the redaction, as a late receipt or the old trigger left them.
    const plain = await dispatchWithRun(redacted.id);
    const commonroom = await dispatchWithRun(`${redacted.id}.commonroom`);
    const kept = await dispatchWithRun(`${live.id}.commonroom`);
    const repair = await readFile(
      new URL('../../db/migrations/0377_workflow_erasure_repair.sql', import.meta.url),
      'utf8',
    );
    await t.superuser.query(repair);
    expect(await history(plain.dispatch, plain.runId)).toEqual({
      dispatch: false,
      run: false,
      step: false,
    });
    expect(await history(commonroom.dispatch, commonroom.runId)).toEqual({
      dispatch: false,
      run: false,
      step: false,
    });
    expect(await history(kept.dispatch, kept.runId)).toEqual({
      dispatch: true,
      run: true,
      step: true,
    });
  });
});
