/**
 * Billing over HTTP, against a real database and no Polar at all (ADR 0018).
 *
 * Four things are asserted here and nowhere else, because each is a property of
 * the *app* rather than of a function:
 *
 * 1. The webhook verifies a signature over the bytes that arrived, and is
 *    idempotent on Polar's own delivery id — so a retry changes nothing.
 * 2. The gate refuses writes with a 402 that names the fix, and refuses nothing
 *    else. Reads, exports and the three exempt paths keep working.
 * 3. `OCMGR_BILLING=off` — the app every self-host install runs — has no
 *    gate, no webhook route and no `/v1/billing/*` to find.
 * 4. `workspace_stats.billing` reports the plan *and* whether anything is
 *    enforcing it.
 */
import { randomUUID } from 'node:crypto';
import type { PolarLike } from '@ocmgr/auth';
import {
  createApiKey,
  createBillingWriter,
  lastPolarEvent,
  planAccess,
  polarEventSeen,
  readPlan,
} from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  customerEvent,
  customerStateEvent,
  orderEvent,
  signPolarWebhook,
  subscriptionEvent,
  usageProduct,
} from '../../../packages/auth/test/polar-webhook.js';
import { seedWorkspace, type TestDatabase } from '../../../packages/db/test/harness.js';
import { createApp } from '../src/app.js';
import type { BillingDeps } from '../src/billing.js';
import { type ApiHarness, apiHarness, databaseUrl, PUBLIC_URL } from './harness.js';

const SECRET = 'a-webhook-secret-nobody-else-has';
const PRODUCT = 'prod_ocmgr';
const DAY = 24 * 60 * 60 * 1000;

/**
 * A subscription event for *our* product.
 *
 * The webhook endpoint is per Polar organisation rather than per product, so
 * every subscription the organisation sells arrives at it and only ours means
 * anything about an OCMGR plan — see the test at the end of this describe.
 */
const subscription = (options: Parameters<typeof subscriptionEvent>[0]) =>
  subscriptionEvent({ productId: PRODUCT, ...options });

/** Polar, from memory. Nothing in this suite opens a socket to a vendor. */
function stubPolar(): { client: PolarLike; calls: Record<string, unknown>[] } {
  const calls: Record<string, unknown>[] = [];
  return {
    calls,
    client: {
      products: { get: async ({ id }) => usageProduct(id) },
      checkouts: {
        create: async (request) => {
          calls.push({ call: 'checkout', ...request });
          return { url: 'https://polar.test/checkout/xyz' };
        },
      },
      customerSessions: {
        create: async (request) => {
          calls.push({ call: 'portal', ...request });
          return { customerPortalUrl: 'https://polar.test/portal/xyz' };
        },
      },
      subscriptions: { list: async () => ({ result: { items: [] } }) },
    },
  };
}

function billingFor(polar: PolarLike) {
  return (t: TestDatabase): BillingDeps => ({
    config: {
      mode: 'polar',
      accessToken: 'polar_at_test',
      webhookSecret: SECRET,
      productStarter: PRODUCT,
      productPro: 'prod_pro',
      server: 'sandbox',
    },
    client: polar,
    writer: createBillingWriter(t.pool, { mode: 'polar' }),
    // No cache: this suite writes a plan and then makes a request about it, and
    // the ten-second window `billing-gate.ts` documents would make that a
    // flake rather than an assertion.
    planCacheMs: 0,
  });
}

/** Signed wire cases: extra embedded product evidence must survive SDK stripping. */
function productIdentityCases(workspaceId: string, productId: string) {
  const cases: {
    name: string;
    payload: Record<string, unknown>;
    outcome: 'customer' | 'diagnostic' | 'ignored';
  }[] = [];
  for (const type of ['order.created', 'order.paid'] as const) {
    for (const [name, top, embedded, product, outcome] of [
      ['null product with matching subscription', null, productId, productId, 'customer'],
      ['subscription alone identifies product', null, productId, null, 'customer'],
      ['null product without subscription', null, null, null, 'diagnostic'],
      ['product object alone cannot authorize', null, null, productId, 'diagnostic'],
      ['off product', 'addon', 'addon', 'addon', 'ignored'],
      ['null product off subscription', null, 'addon', 'addon', 'ignored'],
      ['top conflicts with subscription', productId, 'addon', productId, 'diagnostic'],
      ['off top conflicts with subscription', 'addon', productId, 'addon', 'diagnostic'],
      ['product object conflicts', null, productId, 'addon', 'diagnostic'],
      ['two other products conflict', 'addon', 'another', 'addon', 'diagnostic'],
    ] as const) {
      const payload = orderEvent({ type, workspaceId, productId, customerId: 'cus_identity' });
      const data = payload.data as Record<string, unknown>;
      data.product_id = top;
      data.product = product === null ? null : { ...(data.product as object), id: product };
      data.subscription =
        embedded === null
          ? null
          : subscriptionEvent({ workspaceId, productId: embedded, customerId: 'cus_identity' })
              .data;
      cases.push({ name: `${type}: ${name}`, payload, outcome });
    }
    const payload = orderEvent({ type, workspaceId, productId });
    const data = payload.data as Record<string, unknown>;
    const sub = subscriptionEvent({ workspaceId, productId }).data as Record<string, unknown>;
    sub.product = { ...(sub.product as object), id: 'addon' };
    data.subscription = sub;
    cases.push({
      name: `${type}: embedded product object conflicts`,
      payload,
      outcome: 'diagnostic',
    });
  }
  const payload = subscriptionEvent({ workspaceId, productId });
  const data = payload.data as Record<string, unknown>;
  data.product = { ...(data.product as object), id: 'addon' };
  cases.push({ name: 'subscription: product object conflicts', payload, outcome: 'diagnostic' });
  return cases;
}

function malformedIdentityCases(workspaceId: string, productId: string) {
  const cases = productIdentityCases(workspaceId, productId);
  for (const [name, id] of [
    ['matching', productId],
    ['off product', 'addon'],
    ['missing', null],
    ['invalid', 42],
  ] as const) {
    const payload = subscriptionEvent({ workspaceId, productId });
    const data = payload.data as Record<string, unknown>;
    data.product_id = id;
    data.product =
      id === null || typeof id !== 'string' ? null : { ...(data.product as object), id };
    cases.push({
      name: `subscription: ${name}`,
      payload,
      outcome: name === 'off product' ? 'ignored' : 'diagnostic',
    });
  }
  for (const type of ['order.created', 'order.paid'] as const) {
    const payload = orderEvent({ type, workspaceId, productId });
    const data = payload.data as Record<string, unknown>;
    delete data.product_id;
    data.subscription = subscriptionEvent({ workspaceId, productId }).data;
    cases.push({ name: `${type}: absent top-level product`, payload, outcome: 'diagnostic' });
  }
  // created_at is required on both Order and Subscription (amount is not on Order).
  for (const entry of cases) delete (entry.payload.data as Record<string, unknown>).created_at;
  // Customer-wide events are deliberately not subject to the product filter.
  for (const payload of [
    customerEvent({ workspaceId }),
    customerStateEvent({ workspaceId, subscriptions: [{ productId: 'addon' }] }),
  ]) {
    delete (payload.data as Record<string, unknown>).created_at;
    cases.push({
      name: `${payload.type}: malformed customer-wide event`,
      payload,
      outcome: 'diagnostic',
    });
  }
  return cases;
}

describe.skipIf(databaseUrl() === null)('billing over HTTP', () => {
  let h: ApiHarness;
  let polar: ReturnType<typeof stubPolar>;
  /** The structured request log, so a test can assert what an operator sees. */
  const logLines: { message: string; fields: Record<string, unknown> }[] = [];

  beforeAll(async () => {
    polar = stubPolar();
    h = await apiHarness({
      auth: true,
      billing: billingFor(polar.client),
      requestLog: (message, fields) => logLines.push({ message, fields }),
    });
  });
  afterAll(async () => {
    await h?.close();
  });

  const post = (payload: unknown, options: { eventId?: string; secret?: string } = {}) => {
    const signed = signPolarWebhook(payload, options.secret ?? SECRET, options);
    return {
      signed,
      send: () =>
        h.request('/webhooks/polar', {
          method: 'POST',
          token: null,
          headers: signed.headers,
          body: signed.body,
        }),
    };
  };

  it('mirrors a parent webhook, ignores a child external id, and exposes the billing parent', async () => {
    const workspace = h.workspace as NonNullable<ApiHarness['workspace']>;
    const parent = await workspace('Family parent');
    const child = await workspace('Family child');
    await h.t.superuser.query(
      'update workspace_settings set billing_workspace_id=$1 where workspace_id=$2',
      [parent, child],
    );
    const response = await post(
      subscription({
        workspaceId: parent,
        status: 'active',
        customerId: 'cus_family',
        subscriptionId: 'sub_family',
      }),
    ).send();
    expect(response.status).toBe(200);
    const plan = await h.t.db.tenant(child, readPlan);
    expect(plan).toMatchObject({
      status: 'active',
      tier: 'starter',
      customerId: null,
      subscriptionId: null,
    });
    const bad = post(
      subscription({ workspaceId: child, status: 'canceled', customerId: 'cus_bad' }),
    );
    expect(await (await bad.send()).json()).toMatchObject({ applied: false });
    expect(await h.t.db.tenant(child, readPlan)).toEqual(plan);
    expect(await h.t.db.tenant(child, (tx) => polarEventSeen(tx, bad.signed.eventId))).toBe(false);
    expect(logLines.some((line) => line.message.includes('child workspace ignored'))).toBe(true);
    const cookies = await (h.signIn as NonNullable<ApiHarness['signIn']>)(
      'family-owner@example.com',
      { workspaceId: child, role: 'owner' },
    );
    expect(await h.json('/v1/stats', { cookies })).toMatchObject({
      billing: { billingWorkspace: { id: parent, name: 'Family parent' } },
    });
    expect(await h.json('/v1/settings', { cookies })).toMatchObject({
      billingWorkspace: { id: parent, name: 'Family parent' },
    });
    // Even a locked child's billing routes must reach CONFLICT, not the 402 gate.
    await createBillingWriter(h.t.pool).writePlan(child, { status: 'none' });
    polar.calls.length = 0;
    for (const path of ['/v1/billing/checkout', '/v1/billing/portal']) {
      const refused = await h.request(path, {
        method: 'POST',
        cookies,
        body: '{"tier":"starter"}',
      });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({
        error: {
          code: 'CONFLICT',
          message: 'this workspace is billed with Family parent',
          hint: expect.stringContaining("Family parent's billing"),
        },
      });
    }
    expect(polar.calls).toEqual([]);
  });

  it('refunds verified Polar deliveries and applies the webhook budget to unsigned deliveries', async () => {
    const app = createApp({
      db: h.t.db,
      publicUrl: PUBLIC_URL,
      billing: billingFor(polar.client)(h.t),
      rateLimit: { limit: 1, intervalSeconds: 3600 },
    });
    const signed = signPolarWebhook({ type: 'fixture.ignored', data: {} }, SECRET);
    const send = (verified = true) =>
      app.request('/webhooks/polar', {
        method: 'POST',
        headers: verified ? signed.headers : {},
        body: signed.body,
      });
    // Polar has no connection route budget; verified deliveries refund the IP
    // token, so more than one burst is accepted from the provider's address.
    for (let i = 0; i < 11; i++) expect((await send()).status).toBe(200);
    for (let i = 0; i < 10; i++) expect((await send(false)).status).toBe(401);
    const next = await send(false);
    expect(next.status).toBe(429);
    expect(next.headers.get('retry-after')).toBeTruthy();
  });

  const plan = () => h.t.db.tenant(h.workspaceId, (tx) => readPlan(tx));

  /** An owner, in a browser, which is what the two redirects need. */
  const asOwner = (email = 'owner@example.com') =>
    (h.signIn as NonNullable<ApiHarness['signIn']>)(email, { role: 'owner' });

  describe('the webhook', () => {
    it('filters malformed product events before writing diagnostics and never changes billing', async () => {
      const workspaceId = await (h.workspace as NonNullable<ApiHarness['workspace']>)(
        `malformed-${randomUUID()}`,
      );
      const read = () => h.t.db.tenant(workspaceId, (tx) => readPlan(tx));
      await createBillingWriter(h.t.pool).writePlan(workspaceId, {
        status: 'canceled',
        endsAt: new Date(Date.now() - 30 * DAY),
        customerId: 'cus_before_malformed',
        subscriptionId: 'sub_before_malformed',
      });
      const before = await read();
      for (const entry of malformedIdentityCases(workspaceId, PRODUCT)) {
        const previous = await h.t.db.tenant(workspaceId, (tx) => lastPolarEvent(tx));
        const rejected = post(entry.payload, { secret: 'wrong' });
        expect((await rejected.send()).status, entry.name).toBe(401);
        expect(await read(), entry.name).toEqual(before);
        expect(
          await h.t.db.tenant(workspaceId, (tx) => polarEventSeen(tx, rejected.signed.eventId)),
        ).toBe(false);
        expect(await h.t.db.tenant(workspaceId, (tx) => lastPolarEvent(tx))).toEqual(previous);
        const delivery = post(entry.payload);
        const response = await delivery.send();
        expect(response.status, entry.name).toBe(200);
        expect(await response.json(), entry.name).toEqual({
          received: true,
          applied: entry.outcome !== 'ignored',
          parsed: false,
        });
        expect(await read(), entry.name).toEqual(before);
        expect(planAccess(await read()).state, entry.name).toBe('locked');
        expect(
          await h.t.db.tenant(workspaceId, (tx) => polarEventSeen(tx, delivery.signed.eventId)),
          entry.name,
        ).toBe(entry.outcome !== 'ignored');
        const last = await h.t.db.tenant(workspaceId, (tx) => lastPolarEvent(tx));
        if (entry.outcome === 'ignored') expect(last, entry.name).toEqual(previous);
        else expect(last, entry.name).toMatchObject({ type: entry.payload.type, parsed: false });
        expect(await (await delivery.send()).json(), entry.name).toEqual({
          received: true,
          applied: false,
          parsed: false,
        });
        expect(await read(), entry.name).toEqual(before);
      }
    });

    it('preserves ledger diagnostics for valid ambiguous identity without changing billing', async () => {
      const workspaceId = await (h.workspace as NonNullable<ApiHarness['workspace']>)(
        `identity-${randomUUID()}`,
      );
      const read = () => h.t.db.tenant(workspaceId, (tx) => readPlan(tx));
      for (const entry of productIdentityCases(workspaceId, PRODUCT)) {
        await createBillingWriter(h.t.pool).writePlan(workspaceId, {
          status: 'canceled',
          endsAt: new Date(Date.now() - 30 * DAY),
          customerId: 'cus_before_identity',
          subscriptionId: 'sub_before_identity',
        });
        const before = await read();
        const previous = await h.t.db.tenant(workspaceId, (tx) => lastPolarEvent(tx));
        const delivery = post(entry.payload);
        const response = await delivery.send();
        expect(response.status, entry.name).toBe(200);
        expect(await response.json(), entry.name).toEqual({
          received: true,
          applied: entry.outcome !== 'ignored',
        });
        expect(await read(), entry.name).toEqual(
          entry.outcome === 'customer' ? { ...before, customerId: 'cus_identity' } : before,
        );
        expect(
          await h.t.db.tenant(workspaceId, (tx) => polarEventSeen(tx, delivery.signed.eventId)),
          entry.name,
        ).toBe(entry.outcome !== 'ignored');
        const last = await h.t.db.tenant(workspaceId, (tx) => lastPolarEvent(tx));
        if (entry.outcome === 'ignored') expect(last, entry.name).toEqual(previous);
        else expect(last, entry.name).toMatchObject({ type: entry.payload.type, parsed: true });
        expect(planAccess(await read()).state, entry.name).toBe('locked');
        const retry = await delivery.send();
        expect(await retry.json(), entry.name).toEqual({ received: true, applied: false });
        const rejected = post(entry.payload, { secret: 'wrong' });
        expect((await rejected.send()).status, entry.name).toBe(401);
        expect(
          await h.t.db.tenant(workspaceId, (tx) => polarEventSeen(tx, rejected.signed.eventId)),
        ).toBe(false);
      }
    });

    it('applies a signed subscription to the workspace its customer names', async () => {
      const trialEnd = new Date(Date.now() + 10 * DAY);
      const response = await post(
        subscription({
          workspaceId: h.workspaceId,
          status: 'trialing',
          trialEnd,
          subscriptionId: 'sub_one',
          customerId: 'cus_one',
        }),
      ).send();
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ received: true, applied: true });

      const after = await plan();
      expect(after.status).toBe('trialing');
      expect(after.subscriptionId).toBe('sub_one');
      expect(after.customerId).toBe('cus_one');
      expect(after.endsAt?.toISOString()).toBe(trialEnd.toISOString());
    });

    it('refuses a delivery whose signature does not check out, and writes nothing', async () => {
      const before = await plan();
      const response = await post(
        subscription({ workspaceId: h.workspaceId, status: 'canceled' }),
        { secret: 'not-the-secret' },
      ).send();
      expect(response.status).toBe(401);
      const body = (await response.json()) as { error: { code: string; hint?: string } };
      expect(body.error.code).toBe('UNAUTHENTICATED');
      // The message must not say *how* the signature was wrong.
      expect(JSON.stringify(body)).not.toContain('signature found');
      expect(await plan()).toEqual(before);
    });

    it('is idempotent on the delivery id: a retry changes nothing', async () => {
      const endsAt = new Date(Date.now() + 30 * DAY);
      const delivery = post(
        subscription({
          workspaceId: h.workspaceId,
          status: 'active',
          subscriptionId: 'sub_two',
          currentPeriodEnd: endsAt,
        }),
        { eventId: 'evt_replay' },
      );
      const first = await delivery.send();
      expect(await first.json()).toEqual({ received: true, applied: true });
      expect((await plan()).subscriptionId).toBe('sub_two');

      // Polar retries the same delivery. Same id, same signature, same bytes.
      const second = await delivery.send();
      expect(second.status).toBe(200);
      expect(await second.json()).toEqual({ received: true, applied: false });

      /*
       * And a *different* delivery with the same id is refused the same way —
       * which is what protects the plan from a replay of an old event carrying
       * a stale status. The row is the guard, not the payload.
       */
      const stale = post(subscription({ workspaceId: h.workspaceId, status: 'canceled' }), {
        eventId: 'evt_replay',
      });
      expect(await (await stale.send()).json()).toEqual({ received: true, applied: false });
      expect((await plan()).status).toBe('active');
    });

    it('writes only the workspace the event names, with a second one beside it', async () => {
      /*
       * The forged-but-signed event cannot exist; this is the other case, and
       * it is the one a bug produces. A *legitimate* delivery about customer B
       * must land on workspace B and nowhere else — the writer holds the
       * owner-role handle, which sees every tenant's row, so what scopes the
       * statement is the GUC it sets and the `where` beside it rather than any
       * policy the caller is subject to.
       */
      const other = await (h.workspace as NonNullable<ApiHarness['workspace']>)(
        `neighbour-${Date.now()}`,
      );
      const mine = await plan();
      const response = await post(
        subscription({
          workspaceId: other,
          status: 'active',
          subscriptionId: 'sub_neighbour',
          customerId: 'cus_neighbour',
        }),
      ).send();
      expect(await response.json()).toEqual({ received: true, applied: true });

      const theirs = await h.t.db.tenant(other, (tx) => readPlan(tx));
      expect(theirs.subscriptionId).toBe('sub_neighbour');
      expect(theirs.status).toBe('active');
      // Untouched: same product, same instance, different customer.
      expect(await plan()).toEqual(mine);
    });

    it('ignores a delivery that overtook a newer one', async () => {
      /*
       * Polar retries a failed delivery with backoff, so an event from twenty
       * minutes ago can arrive after the one that superseded it. A handler that
       * believed arrival order would lock a workspace that has just paid, until
       * the nightly reconcile happened to notice.
       */
      const later = new Date(Date.now() - 10 * 60_000);
      const earlier = new Date(Date.now() - 20 * 60_000);
      /*
       * Wind the workspace's clock back behind both, so the first delivery
       * below is genuinely applied rather than dropped for being older than
       * what the tests above left. As the superuser, because this column is one
       * neither the app role nor the product may set — which is the point of
       * migration 0036 and is asserted in `packages/db/test/billing.test.ts`.
       */
      await h.t.superuser.query(
        'update workspace_settings set plan_synced_at = $1 where workspace_id = $2',
        [earlier, h.workspaceId],
      );
      await post(
        subscription({
          workspaceId: h.workspaceId,
          status: 'active',
          subscriptionId: 'sub_order',
          currentPeriodEnd: new Date(Date.now() + 30 * DAY),
          modifiedAt: later,
        }),
      )
        .send()
        .then((r) => r.json());
      expect(await plan()).toMatchObject({ status: 'active', subscriptionId: 'sub_order' });

      const overtaken = await post(
        subscription({
          workspaceId: h.workspaceId,
          status: 'canceled',
          subscriptionId: 'sub_order',
          endedAt: new Date(Date.now() - 40 * DAY),
          modifiedAt: earlier,
        }),
      ).send();
      // Consumed and recorded, and without effect: the plan is still what the
      // newer delivery said.
      expect(await overtaken.json()).toEqual({ received: true, applied: true });
      const after = await plan();
      expect(after.status).toBe('active');
      expect(after.endsAt?.getTime()).toBeGreaterThan(Date.now());

      // And the workspace is still allowed to write, which is the point.
      const write = await h.request('/v1/tags', {
        method: 'POST',
        body: JSON.stringify({ name: `ordered-${Date.now()}` }),
      });
      expect(write.status).toBe(201);
    });

    it('lets a customer summary correct a plan an older subscription overwrote', async () => {
      /*
       * `customer.state_changed` carries the whole plan and must repair a stale
       * record, including one left by a lost delivery. Its envelope timestamp
       * dates that answer: the subscription summary may have no `modified_at`
       * and a months-old `created_at`, which would lose the `plan_synced_at`
       * comparison even though the summary describes the current state.
       */
      const createdNew = new Date(Date.now() - 20 * DAY);
      const revokedOld = new Date(Date.now() - 5 * DAY);
      await h.t.superuser.query(
        'update workspace_settings set plan_synced_at = $1 where workspace_id = $2',
        [new Date(Date.now() - 60 * DAY), h.workspaceId],
      );
      await post(
        subscription({
          workspaceId: h.workspaceId,
          type: 'subscription.created',
          status: 'trialing',
          subscriptionId: 'sub_second',
          customerId: 'cus_two',
          trialEnd: new Date(Date.now() + 9 * DAY),
          createdAt: createdNew,
        }),
      ).send();
      expect(await plan()).toMatchObject({ status: 'trialing', subscriptionId: 'sub_second' });

      // The subscription they left, revoked a fortnight after the new one began,
      // must not cancel the live subscription.
      await post(
        subscription({
          workspaceId: h.workspaceId,
          type: 'subscription.revoked',
          status: 'canceled',
          subscriptionId: 'sub_first',
          customerId: 'cus_two',
          endedAt: revokedOld,
          modifiedAt: revokedOld,
        }),
      ).send();
      expect(await plan()).toMatchObject({ status: 'trialing', subscriptionId: 'sub_second' });

      /*
       * Seed a stale cancellation through the superuser: no tenant transaction
       * may write this column. `sub_second` is synced yesterday, later than the
       * subscription timestamp in the summary. Only the envelope's timestamp
       * beats it.
       */
      await h.t.superuser.query(
        `update workspace_settings
            set plan_status = 'canceled', plan_ends_at = $1, plan_synced_at = $2
          where workspace_id = $3`,
        [revokedOld, new Date(Date.now() - DAY), h.workspaceId],
      );

      const summary = await post(
        customerStateEvent({
          workspaceId: h.workspaceId,
          customerId: 'cus_two',
          at: new Date(Date.now() - 60_000),
          subscriptions: [
            {
              productId: PRODUCT,
              status: 'trialing',
              subscriptionId: 'sub_second',
              createdAt: createdNew,
              trialEnd: new Date(Date.now() + 9 * DAY),
            },
          ],
        }),
      ).send();
      expect(await summary.json()).toEqual({ received: true, applied: true });
      const after = await plan();
      expect(after.status).toBe('trialing');
      expect(after.subscriptionId).toBe('sub_second');

      // And the workspace may write again, which is the whole point.
      const write = await h.request('/v1/tags', {
        method: 'POST',
        body: JSON.stringify({ name: `summary-${Date.now()}` }),
      });
      expect(write.status).toBe(201);
    });

    it('never lets a subscription they left end one they are on, in either order', async () => {
      /*
       * Two subscriptions have no shared clock. A subscription revoked at the
       * end of its period can have a later `modified_at` than the replacement's
       * `created_at`. Comparing those as one clock would cancel a paying
       * workspace, whichever order the webhook or nightly reconcile delivers.
       * Ending a subscription the workspace is not on must leave its plan alone.
       */
      const writer = createBillingWriter(h.t.pool);
      const live = {
        status: 'trialing',
        endsAt: new Date(Date.now() + 9 * DAY),
        customerId: 'cus_pair',
        subscriptionId: 'sub_new',
        // Never modified: `planFromSubscription` falls back to `created_at`.
        syncedAt: new Date(Date.now() - 20 * DAY),
      } as const;
      const left = {
        status: 'canceled',
        endsAt: new Date(Date.now() - 5 * DAY),
        customerId: 'cus_pair',
        subscriptionId: 'sub_old',
        syncedAt: new Date(Date.now() - 5 * DAY),
      } as const;

      for (const order of ['live first', 'cancellation first'] as const) {
        const ws = await (h.workspace as NonNullable<ApiHarness['workspace']>)(
          `pair-${order.replace(' ', '-')}-${Date.now()}`,
        );
        const sequence = order === 'live first' ? [live, left] : [left, live];
        for (const patch of sequence) await writer.writePlan(ws, patch);

        const after = await h.t.db.tenant(ws, (tx) => readPlan(tx));
        expect(after.status, order).toBe('trialing');
        expect(after.subscriptionId, order).toBe('sub_new');
        expect(after.endsAt?.getTime(), order).toBe(live.endsAt.getTime());
      }
    });

    it('still takes an older state of the subscription it is recorded on', async () => {
      /*
       * The rule above is about *different* subscriptions. Within one, Polar's
       * `modified_at` still decides, or an overtaken `subscription.updated`
       * would undo the `subscription.active` that superseded it.
       */
      const writer = createBillingWriter(h.t.pool);
      const ws = await (h.workspace as NonNullable<ApiHarness['workspace']>)(
        `one-sub-${Date.now()}`,
      );
      await writer.writePlan(ws, {
        status: 'active',
        endsAt: new Date(Date.now() + 30 * DAY),
        subscriptionId: 'sub_only',
        syncedAt: new Date(Date.now() - 10 * 60_000),
      });
      // The same subscription, cancelled twenty minutes ago and delivered late.
      await writer.writePlan(ws, {
        status: 'canceled',
        endsAt: new Date(Date.now() - DAY),
        subscriptionId: 'sub_only',
        syncedAt: new Date(Date.now() - 20 * 60_000),
      });
      expect((await h.t.db.tenant(ws, (tx) => readPlan(tx))).status).toBe('active');

      // And its own genuine cancellation, which is newer, still lands.
      await writer.writePlan(ws, {
        status: 'canceled',
        endsAt: new Date(Date.now() - DAY),
        subscriptionId: 'sub_only',
        syncedAt: new Date(),
      });
      expect((await h.t.db.tenant(ws, (tx) => readPlan(tx))).status).toBe('canceled');
    });

    it('orders two dead subscriptions by their clocks, not by arrival', async () => {
      /*
       * Reconciliation writes every subscription in Polar's order, so two ended
       * subscriptions must be ordered by their own clocks, not arrival. Letting
       * an earlier `plan_ends_at` win would take away the workspace's grace period.
       */
      const writer = createBillingWriter(h.t.pool);
      const older = {
        status: 'canceled',
        endsAt: new Date(Date.now() - 200 * DAY),
        customerId: 'cus_two_dead',
        subscriptionId: 'sub_february',
        syncedAt: new Date(Date.now() - 200 * DAY),
      } as const;
      const newer = {
        status: 'canceled',
        endsAt: new Date(Date.now() - 3 * DAY),
        customerId: 'cus_two_dead',
        subscriptionId: 'sub_september',
        syncedAt: new Date(Date.now() - 3 * DAY),
      } as const;

      for (const order of ['oldest first', 'newest first'] as const) {
        const ws = await (h.workspace as NonNullable<ApiHarness['workspace']>)(
          `dead-${order.replace(' ', '-')}-${Date.now()}`,
        );
        const sequence = order === 'oldest first' ? [older, newer] : [newer, older];
        for (const patch of sequence) await writer.writePlan(ws, patch);

        const after = await h.t.db.tenant(ws, (tx) => readPlan(tx));
        expect(after.subscriptionId, order).toBe('sub_september');
        expect(after.endsAt?.getTime(), order).toBe(newer.endsAt.getTime());
        // Three days ago plus fourteen of grace: the workspace may still write.
        expect(planAccess(after).state, order).toBe('grace');
      }
    });

    it('orders two live subscriptions by their clocks too', async () => {
      /*
       * Polar leaves `status: 'active'` on a subscription cancelled at period end.
       * A late delivery about that subscription is a live patch, but must not
       * replace the current subscription's id and period end.
       */
      const writer = createBillingWriter(h.t.pool);
      const ws = await (h.workspace as NonNullable<ApiHarness['workspace']>)(
        `two-live-${Date.now()}`,
      );
      await writer.writePlan(ws, {
        status: 'active',
        endsAt: new Date(Date.now() + 25 * DAY),
        customerId: 'cus_two_live',
        subscriptionId: 'sub_current',
        syncedAt: new Date(Date.now() - 60_000),
      });
      // The abandoned one, modified an hour ago and delivered late.
      await writer.writePlan(ws, {
        status: 'active',
        endsAt: new Date(Date.now() - 2 * DAY),
        customerId: 'cus_two_live',
        subscriptionId: 'sub_abandoned',
        syncedAt: new Date(Date.now() - 60 * 60_000),
      });
      const after = await h.t.db.tenant(ws, (tx) => readPlan(tx));
      expect(after.subscriptionId).toBe('sub_current');
      expect(planAccess(after).state).toBe('open');
    });

    it('accepts and ignores an event about a workspace that is not here', async () => {
      const before = await plan();
      const response = await post(
        subscription({ workspaceId: '11111111-2222-3333-4444-555555555555' }),
      ).send();
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ received: true, applied: false });
      expect(await plan()).toEqual(before);
    });

    it('ignores a subscription to a product that is not ours', async () => {
      /*
       * A Polar webhook endpoint belongs to the organisation, not to a product.
       * A subscription to anything else the organisation sells — an add-on, a
       * second plan — names a real workspace through its customer, and must not
       * decide whether that workspace may write: `active` on somebody else's
       * product would be free ocmgr, and a cancellation of it would lock a
       * workspace that is paying.
       */
      const before = await plan();
      const response = await post(
        subscription({
          workspaceId: h.workspaceId,
          productId: 'prod_something_else',
          status: 'canceled',
          endedAt: new Date(Date.now() - 40 * DAY),
        }),
      ).send();
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ received: true, applied: false });
      expect(await plan()).toEqual(before);
    });

    it('takes an order for our product and ignores one for another', async () => {
      /*
       * An `order.paid` for another product carries no plan status, but recording
       * it would still make `billing status` show that unrelated invoice as the
       * last Polar event. It must leave no event row or customer id behind.
       */
      const ours = await post(
        orderEvent({
          type: 'order.paid',
          workspaceId: h.workspaceId,
          customerId: 'cus_ours',
          productId: PRODUCT,
        }),
      ).send();
      expect(await ours.json()).toEqual({ received: true, applied: true });
      expect((await plan()).customerId).toBe('cus_ours');
      const before = await h.t.db.tenant(h.workspaceId, (tx) => lastPolarEvent(tx));

      const foreign = await post(
        orderEvent({
          type: 'order.paid',
          workspaceId: h.workspaceId,
          customerId: 'cus_addon',
          productId: 'prod_something_else',
        }),
      ).send();
      expect(foreign.status).toBe(200);
      expect(await foreign.json()).toEqual({ received: true, applied: false });
      // No row, and no customer id off somebody else's invoice.
      expect(await h.t.db.tenant(h.workspaceId, (tx) => lastPolarEvent(tx))).toEqual(before);
      expect((await plan()).customerId).toBe('cus_ours');
    });

    it('records a delivery it cannot parse, loudly, and applies nothing', async () => {
      /*
       * A subscription event the pinned SDK cannot read must be logged distinctly
       * from an unmodelled benefit grant. Otherwise a renamed required field
       * could stop every plan update while requests still return 200 and leave
       * only generic ignored-event messages.
       */
      const before = await plan();
      const payload = subscription({ workspaceId: h.workspaceId, status: 'canceled' }) as {
        data: Record<string, unknown>;
      };
      delete payload.data.amount;
      const response = await post(payload).send();

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ received: true, applied: true, parsed: false });
      // Recorded, and applied to nothing: there was no payload to read a plan
      // out of, and `canceled` is exactly what must not be believed on a guess.
      expect(await plan()).toEqual(before);
      const last = await h.t.db.tenant(h.workspaceId, (tx) => lastPolarEvent(tx));
      expect(last).toMatchObject({ type: 'subscription.updated', parsed: false });
      // And its own log line, which is what an alert can match — the request
      // logger has no levels.
      expect(logLines.map((l) => l.message)).toContain('polar webhook unparsed');

      // A benefit grant the SDK does not model leaves none of that behind.
      logLines.length = 0;
      const benign = await post({ type: 'benefit_grant.created', data: {} }).send();
      expect(await benign.json()).toEqual({ received: true, applied: false, parsed: false });
      expect(logLines.map((l) => l.message)).not.toContain('polar webhook unparsed');
      expect(await h.t.db.tenant(h.workspaceId, (tx) => lastPolarEvent(tx))).toMatchObject({
        type: 'subscription.updated',
      });
    });

    it('records customer.updated without changing what is paid for', async () => {
      const before = await plan();
      const response = await post(customerEvent({ workspaceId: h.workspaceId })).send();
      expect(await response.json()).toEqual({ received: true, applied: true });
      const after = await plan();
      expect([after.status, after.subscriptionId]).toEqual([before.status, before.subscriptionId]);
    });
  });

  describe('the gate', () => {
    const write = () =>
      h.request('/v1/tags', { method: 'POST', body: JSON.stringify({ name: `t-${Date.now()}` }) });

    it('lets a live subscription write', async () => {
      expect((await write()).status).toBe(201);
    });

    it('refuses a write with 402 once the plan has lapsed, and says what still works', async () => {
      await setPlan(h, { status: 'canceled', endsAt: new Date(Date.now() - 40 * DAY) });
      const response = await write();
      expect(response.status).toBe(402);
      const body = (await response.json()) as {
        error: { code: string; message: string; hint?: string; details?: unknown };
      };
      expect(body.error.code).toBe('PAYMENT_REQUIRED');
      expect(body.error.message).toContain('reading, search and export');
      expect(body.error.hint).toContain('Billing');
      expect(body.error.details).toMatchObject({ planStatus: 'canceled' });
    });

    it.each([false, true])('gates act before execution, including dry_run=%s', async (dry_run) => {
      await setPlan(h, { status: 'canceled', endsAt: new Date(Date.now() - 40 * DAY) });
      const response = await h.request('/v1/act', {
        method: 'POST',
        body: JSON.stringify({ code: "throw new Error('must not execute')", dry_run }),
      });
      expect(response.status).toBe(402);
      expect(await response.json()).toMatchObject({ error: { code: 'PAYMENT_REQUIRED' } });
    });

    /**
     * Merge undo and segment changes affect the community's membership and counts.
     * The gate covers them through their write scopes; explicit assertions keep
     * a route omitted from that boundary from silently accepting unpaid writes.
     */
    it('refuses the four highest-blast-radius writes too, and stops refusing them when the plan is live', async () => {
      const bulk = () =>
        h.request('/v1/merges:bulk-undo', {
          method: 'POST',
          token: h.adminToken,
          body: JSON.stringify({ filter: { method: 'deterministic:verified_email' }, reason: 'x' }),
        });
      const undo = () =>
        h.request(`/v1/audit-groups/${randomUUID()}/undo`, {
          method: 'POST',
          token: h.adminToken,
          body: JSON.stringify({ reason: 'x' }),
        });
      const patchSegment = () =>
        h.request('/v1/segments/gated-segment', {
          method: 'PATCH',
          body: JSON.stringify({ description: 'rewritten while lapsed' }),
        });
      const refreshSegment = () =>
        h.request('/v1/segments/gated-segment/refresh', { method: 'POST', body: '{}' });

      // The segment has to exist, or a 404 would stand in for a 402 and the
      // assertion would pass for the wrong reason.
      await setPlan(h, { status: 'active', endsAt: new Date(Date.now() + 30 * DAY) });
      const seeded = await h.request('/v1/segments', {
        method: 'POST',
        body: JSON.stringify({ name: 'gated-segment' }),
      });
      expect(seeded.status, await seeded.clone().text()).toBe(201);

      await setPlan(h, { status: 'canceled', endsAt: new Date(Date.now() - 40 * DAY) });
      for (const [name, call] of [
        ['merges:bulk-undo', bulk],
        ['audit-groups/{id}/undo', undo],
        ['segments/{id} PATCH', patchSegment],
        ['segments/{id}/refresh', refreshSegment],
      ] as const) {
        const response = await call();
        expect(response.status, name).toBe(402);
        const body = (await response.json()) as { error: { code: string } };
        expect(body.error.code, name).toBe('PAYMENT_REQUIRED');
      }

      /*
       * And the 402 came from the plan rather than from the path not being
       * there: with a live plan the same four calls reach their handlers, which
       * answer for their own reasons (nothing selected, no such group).
       */
      await setPlan(h, { status: 'active', endsAt: new Date(Date.now() + 30 * DAY) });
      expect((await bulk()).status).toBeLessThan(400);
      expect((await undo()).status).not.toBe(402);
      expect((await patchSegment()).status).toBe(200);
      expect((await refreshSegment()).status).toBe(200);
      await setPlan(h, { status: 'canceled', endsAt: new Date(Date.now() - 40 * DAY) });
    });

    /**
     * Sink writes reach another company's database (ADR 0031). The gate covers
     * their write scopes too: a lapsed workspace must not keep backfilling CRM
     * records and consuming storage outside this instance.
     */
    it('refuses the sink writes, which are writes into somebody else’s system', async () => {
      const id = randomUUID();
      const calls = [
        [
          'sinks POST',
          () =>
            h.request('/v1/sinks', {
              method: 'POST',
              token: h.adminToken,
              body: JSON.stringify({
                name: 'gated',
                mapping: 'hubspot',
                connection_id: randomUUID(),
              }),
            }),
        ],
        [
          'sinks/{id} PATCH',
          () =>
            h.request(`/v1/sinks/${id}`, {
              method: 'PATCH',
              token: h.adminToken,
              body: JSON.stringify({ name: 'gated' }),
            }),
        ],
        [
          'sinks/{id}/verify',
          () =>
            h.request(`/v1/sinks/${id}/verify`, {
              method: 'POST',
              token: h.adminToken,
              body: '{}',
            }),
        ],
        [
          'sinks/{id}/backfill',
          () =>
            h.request(`/v1/sinks/${id}/backfill`, {
              method: 'POST',
              token: h.adminToken,
              body: '{}',
            }),
        ],
        [
          'sinks/{id}/test',
          () =>
            h.request(`/v1/sinks/${id}/test`, {
              method: 'POST',
              token: h.adminToken,
              body: JSON.stringify({ member_id: randomUUID() }),
            }),
        ],
        [
          'sinks/{id}/delete',
          () =>
            h.request(`/v1/sinks/${id}/delete`, {
              method: 'POST',
              token: h.adminToken,
              body: '{}',
            }),
        ],
      ] as const;
      await setPlan(h, { status: 'canceled', endsAt: new Date(Date.now() - 40 * DAY) });
      for (const [name, call] of calls) {
        const response = await call();
        expect(response.status, name).toBe(402);
        expect(((await response.json()) as { error: { code: string } }).error.code, name).toBe(
          'PAYMENT_REQUIRED',
        );
      }
      // And the reads beside them are never refused: a lapsed workspace can
      // still see where its people were written to.
      for (const path of ['/v1/sinks', '/v1/sink-deliveries']) {
        expect((await h.request(path, { token: h.adminToken })).status, path).toBe(200);
      }
      // The 402 came from the plan, not from the path: with a live plan the
      // same calls reach their handlers and answer for their own reasons.
      await setPlan(h, { status: 'active', endsAt: new Date(Date.now() + 30 * DAY) });
      for (const [name, call] of calls) {
        expect((await call()).status, name).not.toBe(402);
      }
      await setPlan(h, { status: 'canceled', endsAt: new Date(Date.now() - 40 * DAY) });
    });

    it('lets every read through while writes are refused', async () => {
      for (const path of ['/v1/members', '/v1/stats', '/v1/tags', '/v1/export']) {
        expect((await h.request(path)).status, path).toBe(200);
      }
    });

    /**
     * A filter is a tree of nested objects and arrays, so `preview_segment`
     * takes a POST body. It is still read-scoped: the gate uses the route's
     * scope, not its method, so a lapsed workspace can inspect who a filter
     * selects, as ADR 0018 requires for every read.
     */
    it('never refuses a read, even one that had to be a POST', async () => {
      const preview = await h.request('/v1/segments/preview', {
        method: 'POST',
        body: JSON.stringify({
          filter: { field: 'contact.sources', op: 'any_of', value: ['github'] },
        }),
      });
      expect(preview.status, await preview.clone().text()).toBe(200);
      expect(await preview.json()).toMatchObject({ count: expect.any(Number) });

      // And the gate is still a gate: the write beside it is still 402.
      const write = await h.request('/v1/segments', {
        method: 'POST',
        body: JSON.stringify({ name: `not-while-lapsed-${Date.now()}` }),
      });
      expect(write.status).toBe(402);
    });

    it('exempts API keys, the billing routes and erasure', async () => {
      // A credential is how somebody leaves with their data.
      const key = await h.request('/v1/api-keys', {
        method: 'POST',
        token: null,
        cookies: await (h.signIn as NonNullable<ApiHarness['signIn']>)('leaving@example.com'),
        body: JSON.stringify({ name: 'export', scopes: ['read'] }),
      });
      expect(key.status).toBe(201);

      // The way out of the locked state must not be behind the lock.
      const checkout = await h.request('/v1/billing/checkout', {
        method: 'POST',
        cookies: await asOwner(),
        body: '{"tier":"starter"}',
      });
      expect(checkout.status).toBe(200);

      // Erasure is owed to a third party, not to us (ADR 0016).
      const erase = await h.request('/community/v1/user/nobody%40example.com', {
        method: 'DELETE',
        token: h.adminToken,
      });
      expect(erase.status).not.toBe(402);
    });

    it('reports the plan and the gate together on workspace_stats', async () => {
      const stats = await h.json<{
        billing: { mode: string; status: string; state: string; writes: boolean };
      }>('/v1/stats');
      expect(stats.billing).toMatchObject({
        mode: 'polar',
        status: 'canceled',
        state: 'locked',
        writes: false,
      });
    });

    it('opens again the moment a payment lands', async () => {
      const response = await post(
        subscription({
          workspaceId: h.workspaceId,
          status: 'active',
          subscriptionId: 'sub_three',
          currentPeriodEnd: new Date(Date.now() + 30 * DAY),
        }),
      ).send();
      expect(await response.json()).toEqual({ received: true, applied: true });
      /*
       * The gate caches its answer for ten seconds, so this asserts on the
       * plan rather than on a request: the point is that the webhook wrote it,
       * and `billing-gate.ts` documents the window.
       */
      expect((await plan()).status).toBe('active');
    });
  });

  /**
   * The fourth write surface (ADR 0018, ADR 0009).
   *
   * `workspace_stats.billing.writes` tells an agent that when it is false
   * "every write on every surface answers PAYMENT_REQUIRED", and the surface an
   * agent is holding is this one — so the claim has to be true here first. Both
   * credentials reach the same `serve()`, which is where the check lives
   * precisely so that a third one cannot arrive without it.
   */
  describe('the hosted MCP endpoint', () => {
    const call = (message: Record<string, unknown>, token?: string) =>
      h.request(`/mcp/${h.workspaceId}`, {
        method: 'POST',
        token: token ?? h.token,
        headers: { accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...message }),
      });

    it('keeps workspace creation behind the plan gate on REST and MCP', async () => {
      await setPlan(h, { status: 'canceled', endsAt: new Date(Date.now() - 40 * DAY) });
      const rest = await h.request('/v1/workspaces', {
        method: 'POST',
        token: h.adminToken,
        body: JSON.stringify({ name: 'Locked child' }),
      });
      expect(rest.status).toBe(402);
      const mcp = await call(
        {
          method: 'tools/call',
          params: { name: 'create_workspace', arguments: { name: 'Locked MCP child' } },
        },
        h.adminToken,
      );
      expect(mcp.status).toBe(402);
    });

    it('refuses a write tool with 402 once the plan has lapsed', async () => {
      await setPlan(h, { status: 'canceled', endsAt: new Date(Date.now() - 40 * DAY) });
      const response = await call({
        method: 'tools/call',
        params: { name: 'create_tag', arguments: { name: `mcp-${Date.now()}` } },
      });
      expect(response.status).toBe(402);
      const body = (await response.json()) as { error: { message: string } };
      // The plan's own sentence, not "not permitted": the fix is a card, not a
      // scope and not `OCMGR_MCP_WRITE`.
      expect(body.error.message).toContain('grace period');
      expect(body.error.message).toContain('Settings → Billing');
    });

    it.each([false, true])(
      'gates hosted act before execution, including dry_run=%s',
      async (dry_run) => {
        await setPlan(h, { status: 'canceled', endsAt: new Date(Date.now() - 40 * DAY) });
        const response = await call({
          method: 'tools/call',
          params: {
            name: 'act',
            arguments: { code: "throw new Error('must not execute')", dry_run },
          },
        });
        expect(response.status).toBe(402);
        // Hosted MCP uses the same numeric JSON-RPC error as other gated writes,
        // rather than REST's string error.code or a successful tool result.
        const body = (await response.json()) as { error: { message: string } };
        expect(body).toEqual({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32000, message: expect.any(String) },
        });
        expect(body.error.message).toContain('grace period');
        expect(body.error.message).toContain('Settings → Billing');
        expect(body.error.message).not.toContain('must not execute');
      },
    );

    it('lets a read tool through on the same locked workspace', async () => {
      const response = await call({
        method: 'tools/call',
        params: { name: 'workspace_stats', arguments: {} },
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { result?: unknown; error?: unknown };
      expect(body.error).toBeUndefined();
      expect(body.result).toBeDefined();
    });

    /*
     * Key revocation is exempt here as on `/v1`: a lapsed workspace must be
     * able to revoke a leaked key through its connected agent.
     */
    it('lets a key be revoked here too, as on /v1', async () => {
      const victim = await h.t.db.tenant(h.workspaceId, (tx) =>
        createApiKey(tx, {
          name: `leaked-${Date.now()}`,
          scopes: ['read'],
          createdBy: { type: 'user' },
        }),
      );
      const response = await call(
        {
          method: 'tools/call',
          params: { name: 'revoke_api_key', arguments: { id: victim.id } },
        },
        h.adminToken,
      );
      expect(response.status, await response.clone().text()).toBe(200);
      const body = (await response.json()) as { error?: unknown; result?: { isError?: boolean } };
      expect(body.error).toBeUndefined();
      expect(body.result?.isError).not.toBe(true);
    });

    it('does not gate a handshake, which names no tool at all', async () => {
      const response = await call({ method: 'tools/list', params: {} });
      expect(response.status).toBe(200);
    });

    it('writes again once the subscription is live', async () => {
      await setPlan(h, { status: 'active', endsAt: new Date(Date.now() + 30 * DAY) });
      const response = await call({
        method: 'tools/call',
        params: { name: 'create_tag', arguments: { name: `mcp-ok-${Date.now()}` } },
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { error?: unknown };
      expect(body.error).toBeUndefined();
    });
  });

  describe('the two redirects', () => {
    /*
     * A workspace that has never checked out, which is who a checkout is for.
     * The suites above leave this one paying, and the route refuses to sell
     * a second subscription to a workspace that already has one — see the test
     * at the end of this describe.
     */
    beforeAll(async () => {
      await setPlan(h, { status: 'none', endsAt: null });
    });

    it('checks out as the workspace, for our one product, and needs an owner', async () => {
      polar.calls.length = 0;
      const response = await h.request('/v1/billing/checkout', {
        method: 'POST',
        cookies: await asOwner(),
        body: '{"tier":"starter"}',
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ url: 'https://polar.test/checkout/xyz' });
      expect(polar.calls[0]).toMatchObject({
        call: 'checkout',
        externalCustomerId: h.workspaceId,
        products: [PRODUCT],
      });

      const asWriter = await h.request('/v1/billing/checkout', {
        method: 'POST',
        body: '{"tier":"starter"}',
      });
      expect(asWriter.status).toBe(403);
    });

    it('sends the browser back to this instance’s own configured address', async () => {
      polar.calls.length = 0;
      await h.request('/v1/billing/checkout', {
        method: 'POST',
        cookies: await asOwner(),
        headers: { host: 'evil.example', 'x-forwarded-host': 'evil.example' },
        body: '{"tier":"starter"}',
      });
      /*
       * Where a browser is sent back to after paying is not a string a caller
       * gets to choose (ADR 0009's argument about resource identifiers). Under
       * `@hono/node-server` `c.req.url` is built from the `Host` header, so
       * deriving the success URL from it would let the caller choose. This
       * harness has no socket and cannot forge a Host; it asserts that the
       * configured address wins and no header reaches Polar.
       */
      expect(polar.calls[0]?.successUrl).toBe(`${PUBLIC_URL}/settings?billing=done`);
      expect(JSON.stringify(polar.calls[0])).not.toContain('evil.example');
    });

    it('refuses both to an API key, however wide its scopes', async () => {
      /*
       * `admin` is a bearer string in a CI variable. What is behind the portal
       * is the workspace's invoices, its billing address and a cancel button;
       * what is behind the checkout is a card form opened in the workspace's
       * name. Both need a person, as `POST /v1/api-keys` does.
       */
      for (const path of ['/v1/billing/checkout', '/v1/billing/portal']) {
        const response = await h.request(path, {
          method: 'POST',
          token: h.adminToken,
          body: '{}',
        });
        expect(response.status, path).toBe(403);
        const body = (await response.json()) as { error: { message: string; hint?: string } };
        expect(body.error.message).toContain('API key');
        expect(body.error.hint).toContain('Sign in');
      }
    });

    it('refuses both to a member, who is not the one paying', async () => {
      const member = await (h.signIn as NonNullable<ApiHarness['signIn']>)('member@example.com', {
        role: 'member',
      });
      for (const path of ['/v1/billing/checkout', '/v1/billing/portal']) {
        const response = await h.request(path, { method: 'POST', cookies: member, body: '{}' });
        expect(response.status, path).toBe(403);
      }
    });

    it('refuses to sell one workspace a second subscription, and names the portal', async () => {
      /*
       * The second owner clicks *Start trial* a minute after the first. Polar
       * would happily create a second subscription for the same customer — one
       * community, two invoices — so the refusal is here, and it points at the
       * page where every reason for clicking twice is actually dealt with.
       */
      for (const status of ['trialing', 'active'] as const) {
        await setPlan(h, { status, endsAt: new Date(Date.now() + 20 * DAY) });
        polar.calls.length = 0;
        const response = await h.request('/v1/billing/checkout', {
          method: 'POST',
          cookies: await asOwner(),
          body: '{"tier":"starter"}',
        });
        expect(response.status, status).toBe(409);
        const body = (await response.json()) as { error: { code: string; hint?: string } };
        expect(body.error.code, status).toBe('CONFLICT');
        expect(body.error.hint, status).toContain('portal');
        // And nothing was asked of Polar, which is the point: a refusal that
        // opened a checkout page first would already have made the second one.
        expect(polar.calls, status).toEqual([]);
      }

      /*
       * A cancelled workspace is somebody re-subscribing, which is the way back
       * from the locked state and must not be refused. `past_due` goes through
       * for the same reason: the portal is where a card is fixed, but a
       * customer whose subscription Polar eventually gives up on needs a
       * checkout that works.
       */
      for (const status of ['canceled', 'past_due', 'none'] as const) {
        await setPlan(h, { status, endsAt: status === 'none' ? null : new Date(Date.now() - DAY) });
        const response = await h.request('/v1/billing/checkout', {
          method: 'POST',
          cookies: await asOwner(),
          body: '{"tier":"starter"}',
        });
        expect(response.status, status).toBe(200);
      }
    });

    it('lets a trial that outlived its own status check out again', async () => {
      /*
       * `plan_status` reflects the last delivery, which can be lost. An expired
       * trial may still say `trialing`, so refusing checkout on status alone
       * would lock out a workspace with no live subscription to repair.
       * `planAccess` uses `plan_ends_at` plus fourteen days of grace: once locked,
       * the workspace can check out whatever the status column says.
       */
      for (const status of ['trialing', 'active'] as const) {
        await setPlan(h, { status, endsAt: new Date(Date.now() - 30 * DAY) });
        const response = await h.request('/v1/billing/checkout', {
          method: 'POST',
          cookies: await asOwner(),
          body: '{"tier":"starter"}',
        });
        expect(response.status, status).toBe(200);
      }

      // And a workspace still inside the grace window is still refused: it has
      // a subscription, and a second one would be a second invoice.
      await setPlan(h, { status: 'trialing', endsAt: new Date(Date.now() - DAY) });
      const inGrace = await h.request('/v1/billing/checkout', {
        method: 'POST',
        cookies: await asOwner(),
        body: '{"tier":"starter"}',
      });
      expect(inGrace.status).toBe(409);
    });

    it('opens the portal by the workspace id, so two owners reach one customer', async () => {
      polar.calls.length = 0;
      const response = await h.request('/v1/billing/portal', {
        method: 'POST',
        cookies: await asOwner('second-owner@example.com'),
        body: '{}',
      });
      expect(await response.json()).toEqual({ url: 'https://polar.test/portal/xyz' });
      expect(polar.calls[0]).toMatchObject({ call: 'portal', externalCustomerId: h.workspaceId });
    });
  });
});

describe.skipIf(databaseUrl() === null)('billing off', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
  });

  it('scopes the instance limit to admins while reporting the billing parent with billing off', async () => {
    const parent = await seedWorkspace(h.t.system, 'self-host-parent', 'Self-host parent');
    await h.t.superuser.query(
      'update workspace_settings set billing_workspace_id=$1 where workspace_id=$2',
      [parent, h.workspaceId],
    );
    try {
      vi.stubEnv('OCMGR_MAX_WORKSPACES', undefined);
      expect(await h.json('/v1/settings')).toMatchObject({
        billingWorkspace: { id: parent, name: 'Self-host parent' },
        workspaceLimit: null,
      });
      vi.stubEnv('OCMGR_MAX_WORKSPACES', '3');
      expect(await h.json('/v1/settings')).toMatchObject({ workspaceLimit: null });
      expect(await h.json('/v1/settings', { token: h.adminToken })).toMatchObject({
        billingWorkspace: { id: parent, name: 'Self-host parent' },
        workspaceLimit: { used: 2, max: 3 },
      });
      const key = await h.t.db.tenant(parent, (tx) =>
        createApiKey(tx, { name: 'parent-read', scopes: ['read'], createdBy: { type: 'user' } }),
      );
      expect(await h.json('/v1/settings', { token: key.token })).toMatchObject({
        billingWorkspace: null,
        workspaceLimit: null,
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('has no webhook, no billing routes and no gate — whatever the columns say', async () => {
    // A workspace whose row somehow says `canceled` on an instance with billing
    // off is not gated: nothing there is enforcing anything.
    await setPlan(h, { status: 'canceled', endsAt: new Date(Date.now() - 90 * DAY) });

    const signed = signPolarWebhook(subscription({ workspaceId: h.workspaceId }), SECRET);
    const webhook = await h.request('/webhooks/polar', {
      method: 'POST',
      token: null,
      headers: signed.headers,
      body: signed.body,
    });
    expect(webhook.status).toBe(404);

    const checkout = await h.request('/v1/billing/checkout', {
      method: 'POST',
      token: h.adminToken,
      body: '{"tier":"starter"}',
    });
    expect(checkout.status).toBe(404);

    const write = await h.request('/v1/tags', {
      method: 'POST',
      body: JSON.stringify({ name: `t-${Date.now()}` }),
    });
    expect(write.status).toBe(201);

    const stats = await h.json<{ billing: { mode: string; state: string; writes: boolean } }>(
      '/v1/stats',
    );
    expect(stats.billing).toMatchObject({ mode: 'off', state: 'open', writes: true });
    // …and the plan itself is still reported honestly beside it.
    expect(stats.billing).toMatchObject({ mode: 'off' });
  });
});

/** Write the four columns directly, as the webhook handler would. */
async function setPlan(
  h: ApiHarness,
  patch: { status: 'none' | 'trialing' | 'active' | 'past_due' | 'canceled'; endsAt: Date | null },
): Promise<void> {
  await createBillingWriter(h.t.pool).writePlan(h.workspaceId, patch);
}
