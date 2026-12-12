/**
 * The grant that is the whole security argument for billing (ADR 0018), and the
 * ledger's idempotency, asserted against a real database.
 *
 * Migration 0036 revokes `ocmgr_app`'s table-wide UPDATE on
 * `workspace_settings` and re-grants it column by column, leaving the four
 * billing ones out. Without that, any bug in any code path running inside
 * `db.tenant()` could set `plan_status = 'active'` — and the gate would be a
 * check the thing it gates could switch off. A comment saying so is not the
 * same as a test proving it, because the grant is one `GRANT UPDATE` away from
 * being widened by somebody adding a column.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBillingWriter, NO_PLAN, readPlan } from '../src/billing.js';
import { databaseUrl, freshDatabase, seedWorkspace, type TestDatabase } from './harness.js';

const DAY = 24 * 60 * 60 * 1000;

describe.skipIf(databaseUrl() === null)('billing columns', () => {
  let t: TestDatabase;
  let ws: string;
  let other: string;

  beforeAll(async () => {
    t = await freshDatabase();
    ws = await seedWorkspace(t.system, `billing-${Date.now()}`);
    other = await seedWorkspace(t.system, `billing-other-${Date.now()}`);
  });
  afterAll(async () => {
    await t?.close();
  });

  it('start at `none`, whatever the Phase 0 default said', async () => {
    expect(await t.db.tenant(ws, (tx) => readPlan(tx))).toEqual(NO_PLAN);
  });

  it('cannot be written by the app role, however the statement is spelled', async () => {
    /*
     * Drizzle re-throws as "Failed query: …" and keeps Postgres's own error as
     * the cause, so the assertion has to look there — otherwise this passes on
     * any failure at all, including a typo in the SQL.
     */
    const refused = async (statement: string): Promise<string> => {
      try {
        await t.db.tenant(ws, (tx) => tx.execute(sql.raw(statement)));
      } catch (err) {
        const cause = (err as { cause?: { message?: string } }).cause;
        return cause?.message ?? (err as Error).message;
      }
      throw new Error(`expected to be refused: ${statement}`);
    };

    expect(
      await refused('update workspace_settings set billing_workspace_id = workspace_id'),
    ).toMatch(/permission denied/i);
    expect(await refused("update workspace_settings set plan_status = 'active'")).toMatch(
      /permission denied/i,
    );
    // Not by naming another column beside it either: Postgres checks the
    // privilege on every column the statement writes.
    expect(
      await refused('update workspace_settings set reply_sla_hours = 6, plan_ends_at = now()'),
    ).toMatch(/permission denied/i);
    // Including the ordering column, which is what stops a stale webhook being
    // made to look like the newest thing Polar said.
    expect(await refused('update workspace_settings set plan_synced_at = now()')).toMatch(
      /permission denied/i,
    );

    // And the settings the product actually edits still work, which is the
    // other half of a column-scoped grant being right.
    await t.db.tenant(ws, (tx) =>
      tx.execute(sql`update workspace_settings set reply_sla_hours = 6`),
    );
  });

  it('are written by the owner-role writer, one workspace at a time', async () => {
    const writer = createBillingWriter(t.pool);
    const endsAt = new Date(Date.now() + 14 * DAY);
    expect(
      await writer.writePlan(ws, {
        status: 'trialing',
        endsAt,
        customerId: 'cus_1',
        subscriptionId: 'sub_1',
      }),
    ).toBe(true);

    const plan = await t.db.tenant(ws, (tx) => readPlan(tx));
    expect(plan.status).toBe('trialing');
    expect(plan.endsAt?.toISOString()).toBe(endsAt.toISOString());
    // The neighbouring workspace is untouched: the GUC scopes the statement
    // even though the role could otherwise see every row.
    expect(await t.db.tenant(other, (tx) => readPlan(tx))).toEqual(NO_PLAN);
  });

  it('refuse a status the five words do not include', async () => {
    // As the superuser, which is the only role that bypasses RLS here, so the
    // statement reaches the row and the *constraint* is what refuses it.
    await expect(
      t.superuser.query('update workspace_settings set plan_status = $1 where workspace_id = $2', [
        'trial',
        ws,
      ]),
    ).rejects.toThrow(/workspace_settings_plan_status/);
  });

  it('apply one Polar delivery exactly once, plan and ledger together', async () => {
    const writer = createBillingWriter(t.pool);
    const first = await writer.applyPolarEvent({
      workspaceId: ws,
      eventId: 'evt_1',
      type: 'subscription.updated',
      patch: { status: 'active', endsAt: null },
    });
    expect(first).toEqual({ applied: true });
    expect((await t.db.tenant(ws, (tx) => readPlan(tx))).status).toBe('active');

    // The retry. Same id, a payload that would have said something else.
    const second = await writer.applyPolarEvent({
      workspaceId: ws,
      eventId: 'evt_1',
      type: 'subscription.updated',
      patch: { status: 'canceled' },
    });
    expect(second).toEqual({ applied: false });
    expect((await t.db.tenant(ws, (tx) => readPlan(tx))).status).toBe('active');

    const { rows } = await t.superuser.query<{ n: string }>(
      'select count(*) as n from polar_events where event_id = $1',
      ['evt_1'],
    );
    expect(rows[0]?.n).toBe('1');
  });

  it('take the latest write rather than the last one to arrive', async () => {
    /*
     * Polar does not order its deliveries and retries failed ones with backoff,
     * so a `subscription.updated` from twenty minutes ago can arrive after the
     * event that superseded it. `plan_synced_at` is Polar's own `modified_at`
     * for the object each patch was read from, and it is what decides.
     */
    const writer = createBillingWriter(t.pool);
    const late = new Date('2026-09-09T12:00:00.000Z');
    const early = new Date('2026-09-09T11:40:00.000Z');

    await writer.applyPolarEvent({
      workspaceId: ws,
      eventId: 'evt_new',
      type: 'subscription.active',
      patch: { status: 'active', endsAt: null, syncedAt: late },
    });
    expect((await t.db.tenant(ws, (tx) => readPlan(tx))).status).toBe('active');

    // The overtaken delivery. A different id, so idempotency does not catch it;
    // an older `modified_at`, so this does.
    const overtaken = await writer.applyPolarEvent({
      workspaceId: ws,
      eventId: 'evt_old',
      type: 'subscription.canceled',
      patch: { status: 'canceled', endsAt: early, syncedAt: early },
    });
    // Consumed — it is in the ledger and a retry of it will find it there —
    // and without effect on what the workspace has paid for.
    expect(overtaken).toEqual({ applied: true });
    const after = await t.db.tenant(ws, (tx) => readPlan(tx));
    expect(after.status).toBe('active');
    expect(after.endsAt).toBeNull();

    // And the next genuinely newer one still lands.
    await writer.writePlan(ws, {
      status: 'canceled',
      endsAt: early,
      syncedAt: new Date(late.getTime() + 60_000),
    });
    expect((await t.db.tenant(ws, (tx) => readPlan(tx))).status).toBe('canceled');
  });

  it('write a patch that carries no clock at all, rather than refusing it', async () => {
    // `order.created` carries a customer id and no subscription state; a
    // hand-written plan in a test carries neither. Nothing to compare is not a
    // reason to drop the write.
    const writer = createBillingWriter(t.pool);
    expect(await writer.writePlan(ws, { customerId: 'cus_from_an_order' })).toBe(true);
    expect((await t.db.tenant(ws, (tx) => readPlan(tx))).customerId).toBe('cus_from_an_order');
  });

  it('answer a webhook for a workspace that is not here without raising', async () => {
    const writer = createBillingWriter(t.pool);
    // A uuid nothing here has ever heard of: an install that was deleted, or
    // somebody else's sandbox. A foreign-key violation would be a 503 that
    // Polar reads as "retry for a day".
    expect(
      await writer.applyPolarEvent({
        workspaceId: '11111111-2222-3333-4444-555555555555',
        eventId: 'evt_stranger',
        type: 'subscription.updated',
        patch: { status: 'active' },
      }),
    ).toEqual({ applied: false });
  });
});
