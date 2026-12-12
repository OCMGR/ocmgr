/**
 * Billing without a Polar (ADR 0018): the configuration, the signature, the
 * status mapping and the grace window.
 *
 * Nothing here touches the network and nothing here holds a token. A suite that
 * needed a Polar account to run would be a suite nobody runs, and a suite that
 * held a live key would be a key in CI.
 *
 * A stranger's request is trusted on the strength of a shared secret, so the
 * three signature cases are asserted separately: a valid delivery parses,
 * a tampered body does not, and a delivery from five minutes ago does not
 * either — the replay window is Standard Webhooks' and it is easy to lose by
 * verifying a re-serialised object instead of the bytes that arrived.
 */
import { randomUUID } from 'node:crypto';
import { NO_PLAN, type WorkspacePlan } from '@ocmgr/db';
import { describe, expect, it } from 'vitest';
import {
  type BillingPolar,
  billingConfigProblem,
  billingFromEnv,
  createCheckout,
  GRACE_DAYS,
  isPlanEventType,
  listSubscriptions,
  PolarSignatureError,
  planAccess,
  planFromSubscription,
  planStatusFor,
  portalUrl,
  readWebhook,
  workspaceOfSubscription,
} from '../src/billing.js';
import {
  customerEvent,
  customerStateEvent,
  orderEvent,
  signPolarWebhook,
  subscriptionEvent,
  subscriptionObject,
  usageProduct,
} from './polar-webhook.js';

const SECRET = 'whsec-test-secret-value';
const WORKSPACE = randomUUID();

const config: BillingPolar = {
  mode: 'polar',
  accessToken: 'polar_at_test',
  webhookSecret: SECRET,
  productStarter: 'prod_test',
  productPro: 'prod_pro',
  server: 'sandbox',
};

const day = 24 * 60 * 60 * 1000;
const plan = (over: Partial<WorkspacePlan>): WorkspacePlan => ({ ...NO_PLAN, ...over });

describe('the environment', () => {
  it('is off when nothing says otherwise, and off is not a problem', () => {
    expect(billingConfigProblem({})).toBeNull();
    expect(billingFromEnv({}).mode).toBe('off');
    expect(billingFromEnv({ OCMGR_BILLING: 'off' }).mode).toBe('off');
  });

  it('names what is missing rather than starting half-configured', () => {
    const problem = billingConfigProblem({
      OCMGR_BILLING: 'polar',
      POLAR_ACCESS_TOKEN: 'polar_at_test',
    });
    expect(problem).toContain('POLAR_WEBHOOK_SECRET');
    expect(problem).toContain('POLAR_PRODUCT_STARTER');
    // …and a misconfigured `polar` is `off`, not a thrown error: an instance
    // that cannot reach Polar must still serve the graph it already has.
    expect(billingFromEnv({ OCMGR_BILLING: 'polar', POLAR_ACCESS_TOKEN: 'x' }).mode).toBe('off');
  });

  it('says what happened to POLAR_PRODUCT_ID, to the instance that still has one', () => {
    /*
     * An instance may still set the unsupported single-product variable.
     * "needs POLAR_PRODUCT_STARTER, POLAR_PRODUCT_PRO" would confuse somebody
     * who can see a product id in their environment, so the message names the
     * ignored variable. `doctor`'s billing check renders this same string.
     */
    const problem = billingConfigProblem({
      OCMGR_BILLING: 'polar',
      POLAR_ACCESS_TOKEN: 'x',
      POLAR_WEBHOOK_SECRET: 'y',
      POLAR_PRODUCT_ID: 'prod_legacy',
    });
    expect(problem).toContain('POLAR_PRODUCT_ID is no longer read');
    expect(problem).toContain('POLAR_PRODUCT_STARTER');
    expect(problem).toContain('POLAR_PRODUCT_PRO');
  });

  it('does not mention POLAR_PRODUCT_ID to somebody who never had one', () => {
    const problem = billingConfigProblem({
      OCMGR_BILLING: 'polar',
      POLAR_ACCESS_TOKEN: 'x',
      POLAR_WEBHOOK_SECRET: 'y',
    });
    expect(problem).not.toContain('POLAR_PRODUCT_ID');
  });

  it('refuses a server that is neither sandbox nor production', () => {
    expect(
      billingConfigProblem({
        OCMGR_BILLING: 'polar',
        POLAR_ACCESS_TOKEN: 'x',
        POLAR_WEBHOOK_SECRET: 'y',
        POLAR_PRODUCT_STARTER: 'z',
        POLAR_PRODUCT_PRO: 'p',
        POLAR_SERVER: 'staging',
      }),
    ).toContain('POLAR_SERVER');
  });

  it('defaults the server to production', () => {
    const c = billingFromEnv({
      OCMGR_BILLING: 'polar',
      POLAR_ACCESS_TOKEN: 'x',
      POLAR_WEBHOOK_SECRET: 'y',
      POLAR_PRODUCT_STARTER: 'z',
      POLAR_PRODUCT_PRO: 'p',
    });
    expect(c.mode === 'polar' && c.server).toBe('production');
  });
});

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

describe('webhook signatures', () => {
  it.each(malformedIdentityCases(WORKSPACE, config.productStarter))(
    '$name filters malformed product diagnostics after verification',
    ({ payload, outcome }) => {
      const signed = signPolarWebhook(payload, SECRET);
      const event = readWebhook(signed.body, signed.headers, config);
      expect(event.parsed).toBe(false);
      expect(event.workspaceId).toBe(outcome === 'ignored' ? null : WORKSPACE);
      expect(event.patch).toBeUndefined();
      expect(() =>
        readWebhook(signed.body, signed.headers, { ...config, webhookSecret: 'wrong' }),
      ).toThrow(PolarSignatureError);
    },
  );

  it.each(productIdentityCases(WORKSPACE, config.productStarter))(
    '$name retains honest parsed identity semantics',
    ({ payload, outcome }) => {
      const signed = signPolarWebhook(payload, SECRET);
      const event = readWebhook(signed.body, signed.headers, config);
      expect(event.parsed).toBe(true);
      expect(event.workspaceId).toBe(outcome === 'ignored' ? null : WORKSPACE);
      expect(event.patch).toEqual(
        outcome === 'customer' ? { customerId: 'cus_identity' } : undefined,
      );
      expect(() =>
        readWebhook(signed.body, signed.headers, { ...config, webhookSecret: 'wrong' }),
      ).toThrow(PolarSignatureError);
    },
  );

  it('accepts a delivery Polar signed, and reads the workspace off the customer', () => {
    const signed = signPolarWebhook(
      subscriptionEvent({ workspaceId: WORKSPACE, status: 'trialing' }),
      SECRET,
    );
    const event = readWebhook(signed.body, signed.headers, config);
    expect(event.eventId).toBe(signed.eventId);
    expect(event.type).toBe('subscription.updated');
    expect(event.workspaceId).toBe(WORKSPACE);
    expect(event.patch?.status).toBe('trialing');
  });

  it('refuses a body that changed after it was signed', () => {
    const signed = signPolarWebhook(
      subscriptionEvent({ workspaceId: WORKSPACE, status: 'trialing' }),
      SECRET,
    );
    const tampered = signed.body.replace('"trialing"', '"active"');
    expect(tampered).not.toBe(signed.body);
    expect(() => readWebhook(tampered, signed.headers, config)).toThrow(PolarSignatureError);
  });

  it('refuses the wrong secret, a missing header and a stale timestamp', () => {
    const signed = signPolarWebhook(subscriptionEvent({ workspaceId: WORKSPACE }), SECRET);
    expect(() =>
      readWebhook(signed.body, signed.headers, { ...config, webhookSecret: 'another-secret' }),
    ).toThrow(PolarSignatureError);

    const { 'webhook-signature': _dropped, ...withoutSignature } = signed.headers;
    expect(() => readWebhook(signed.body, withoutSignature, config)).toThrow(PolarSignatureError);

    // Standard Webhooks bounds replay to five minutes; six is outside it.
    const old = signPolarWebhook(subscriptionEvent({ workspaceId: WORKSPACE }), SECRET, {
      at: new Date(Date.now() - 6 * 60 * 1000),
    });
    expect(() => readWebhook(old.body, old.headers, config)).toThrow(PolarSignatureError);
  });

  it('accepts an event it does not model, and says it is about nothing', () => {
    // Signed by Polar, and about a benefit grant. Refusing it would make Polar
    // retry a delivery we will never act on for a day.
    const signed = signPolarWebhook({ type: 'benefit_grant.created', data: {} }, SECRET);
    const event = readWebhook(signed.body, signed.headers, config);
    expect(event.workspaceId).toBeNull();
    expect(event.patch).toBeUndefined();
    // An unmodelled benefit grant is the benign half of `parsed: false`:
    // nothing here acts on it.
    expect(event.parsed).toBe(false);
    expect(isPlanEventType(event.type)).toBe(false);
  });

  it('tells a payload it cannot read from a type it does not model', () => {
    /*
     * Polar dropping or renaming a required field on `Subscription` makes
     * `validateEvent` throw exactly what an unmodelled event type throws.
     * Treating both as ignored would hide failed plan changes until reconcile.
     *
     * The type decides. A `subscription.updated` keeps the workspace read from
     * the raw body, because the parse failed, not the signature. It carries no
     * patch and says `parsed: false` for the ledger and the log to record.
     */
    const payload = subscriptionEvent({ workspaceId: WORKSPACE, status: 'active' }) as {
      data: Record<string, unknown>;
    };
    delete payload.data.amount;
    const signed = signPolarWebhook(payload, SECRET);
    const event = readWebhook(signed.body, signed.headers, config);
    expect(event.type).toBe('subscription.updated');
    expect(event.parsed).toBe(false);
    expect(event.workspaceId).toBe(WORKSPACE);
    expect(event.patch).toBeUndefined();
    expect(event.eventId).toBe(signed.eventId);
  });

  it('reads the workspace off an unparsable body only where Polar puts one', () => {
    // A body with no workspace of ours anywhere in it is still `parsed: false`
    // and still about nothing: the raw read is `isWorkspaceId` or nothing, so
    // a string out of an unparsed payload cannot name a tenant by accident.
    const payload = subscriptionEvent({ workspaceId: null }) as { data: Record<string, unknown> };
    delete payload.data.amount;
    const signed = signPolarWebhook(payload, SECRET);
    const event = readWebhook(signed.body, signed.headers, config);
    expect(event.parsed).toBe(false);
    expect(event.workspaceId).toBeNull();

    const junk = signPolarWebhook('not json', SECRET);
    const unreadable = readWebhook(junk.body, junk.headers, config);
    expect(unreadable.type).toBe('unknown');
    expect(unreadable.parsed).toBe(false);
    expect(unreadable.workspaceId).toBeNull();
  });

  it('marks every delivery it did read as parsed', () => {
    const signed = signPolarWebhook(subscriptionEvent({ workspaceId: WORKSPACE }), SECRET);
    expect(readWebhook(signed.body, signed.headers, config).parsed).toBe(true);
  });

  it('ignores an event whose customer names no workspace of ours', () => {
    const signed = signPolarWebhook(subscriptionEvent({ workspaceId: null }), SECRET);
    expect(readWebhook(signed.body, signed.headers, config).workspaceId).toBeNull();
  });

  it("ignores a subscription to another of the organisation's products", () => {
    // The endpoint is per organisation; the product is what makes a
    // subscription ours. Signed, verified, and about nothing here.
    const signed = signPolarWebhook(
      subscriptionEvent({ workspaceId: WORKSPACE, status: 'active', productId: 'prod_other' }),
      SECRET,
    );
    const event = readWebhook(signed.body, signed.headers, config);
    expect(event.type).toBe('subscription.updated');
    expect(event.workspaceId).toBeNull();
    expect(event.patch).toBeUndefined();
  });

  it('reads the plan off customer.state_changed when our subscription is in it', () => {
    const end = new Date(Date.now() + 12 * day);
    const signed = signPolarWebhook(
      customerStateEvent({
        workspaceId: WORKSPACE,
        customerId: 'cus_state',
        subscriptions: [
          { productId: 'prod_other', status: 'active' },
          { productId: 'prod_test', status: 'trialing', trialEnd: end, subscriptionId: 'sub_ours' },
        ],
      }),
      SECRET,
    );
    const event = readWebhook(signed.body, signed.headers, config);
    expect(event.type).toBe('customer.state_changed');
    expect(event.workspaceId).toBe(WORKSPACE);
    expect(event.patch).toMatchObject({
      status: 'trialing',
      customerId: 'cus_state',
      subscriptionId: 'sub_ours',
    });
    expect(event.patch?.endsAt?.toISOString()).toBe(end.toISOString());
  });

  it('does not read an absent subscription on customer.state_changed as a cancellation', () => {
    // The summary lists *active* subscriptions; one that ended, or one Polar
    // filtered, is simply not there. Cancellation arrives as its own event
    // with the subscription attached. Here, only the customer id is learned.
    const signed = signPolarWebhook(
      customerStateEvent({ workspaceId: WORKSPACE, customerId: 'cus_state', subscriptions: [] }),
      SECRET,
    );
    const event = readWebhook(signed.body, signed.headers, config);
    expect(event.workspaceId).toBe(WORKSPACE);
    expect(event.patch).toEqual({ customerId: 'cus_state' });
  });

  it('dates a customer.state_changed by the summary, not by the subscription in it', () => {
    /*
     * The summary is Polar's answer about *now*, so what orders it against the
     * `subscription.*` events beside it is when Polar assembled it — not when
     * the subscription inside it was last modified, which can be months
     * earlier and is `null` on a subscription nothing has touched since it was
     * created. Dating it by the subscription makes the one event that carries
     * the whole truth the one most likely to be dropped as stale.
     */
    const assembled = new Date('2026-02-01T12:00:00.000Z');
    const signed = signPolarWebhook(
      customerStateEvent({
        workspaceId: WORKSPACE,
        at: assembled,
        subscriptions: [
          {
            productId: 'prod_test',
            status: 'trialing',
            subscriptionId: 'sub_ours',
            createdAt: new Date('2026-01-10T00:00:00.000Z'),
          },
        ],
      }),
      SECRET,
    );
    const event = readWebhook(signed.body, signed.headers, config);
    expect(event.patch?.syncedAt?.toISOString()).toBe(assembled.toISOString());
  });

  it('takes the newest of two subscriptions to our product, not whichever is first', () => {
    /*
     * Nothing stops one workspace opening two checkouts (see `createCheckout`),
     * and a subscription cancelled at period end is still `active` — so a
     * re-subscribe leaves two of ours on the summary. The list has no
     * documented order, so `find` would pick by luck; the newest is the one
     * the customer is actually on.
     */
    const signed = signPolarWebhook(
      customerStateEvent({
        workspaceId: WORKSPACE,
        subscriptions: [
          {
            productId: 'prod_test',
            status: 'active',
            subscriptionId: 'sub_old',
            createdAt: new Date('2026-01-01T00:00:00.000Z'),
            endsAt: new Date('2026-02-01T00:00:00.000Z'),
          },
          {
            productId: 'prod_test',
            status: 'trialing',
            subscriptionId: 'sub_new',
            createdAt: new Date('2026-01-20T00:00:00.000Z'),
            trialEnd: new Date('2026-02-03T00:00:00.000Z'),
          },
        ],
      }),
      SECRET,
    );
    expect(readWebhook(signed.body, signed.headers, config).patch).toMatchObject({
      status: 'trialing',
      subscriptionId: 'sub_new',
    });
    // And the same answer whichever way round Polar happened to list them.
    const reversed = signPolarWebhook(
      customerStateEvent({
        workspaceId: WORKSPACE,
        subscriptions: [
          {
            productId: 'prod_test',
            status: 'trialing',
            subscriptionId: 'sub_new',
            createdAt: new Date('2026-01-20T00:00:00.000Z'),
            trialEnd: new Date('2026-02-03T00:00:00.000Z'),
          },
          {
            productId: 'prod_test',
            status: 'active',
            subscriptionId: 'sub_old',
            createdAt: new Date('2026-01-01T00:00:00.000Z'),
            endsAt: new Date('2026-02-01T00:00:00.000Z'),
          },
        ],
      }),
      SECRET,
    );
    expect(readWebhook(reversed.body, reversed.headers, config).patch).toMatchObject({
      status: 'trialing',
      subscriptionId: 'sub_new',
    });
  });

  it('records the customer off order.paid, as it does off order.created', () => {
    for (const type of ['order.created', 'order.paid'] as const) {
      const signed = signPolarWebhook(
        orderEvent({ type, workspaceId: WORKSPACE, customerId: 'cus_paid' }),
        SECRET,
      );
      const event = readWebhook(signed.body, signed.headers, config);
      expect(event.type, type).toBe(type);
      expect(event.workspaceId, type).toBe(WORKSPACE);
      expect(event.patch, type).toEqual({ customerId: 'cus_paid' });
    }
  });

  it('ignores an order for another of the organisation’s products', () => {
    /*
     * The endpoint is per organisation, so an add-on can arrive here naming
     * a real workspace through its customer. Recording it in `polar_events`
     * would make `billing status` show an unrelated invoice as "the last thing
     * Polar said" to somebody hunting a missing payment.
     *
     * Filtered by product, exactly as the subscription branch is. The customer
     * id is not a loss: the nightly reconcile reads Polar's list filtered to
     * our product and writes the customer of every subscription on it, so a
     * workspace with a plan has its id healed anyway — and a workspace with no
     * subscription to our product has no plan for a customer id to be about.
     */
    for (const type of ['order.created', 'order.paid'] as const) {
      const signed = signPolarWebhook(
        orderEvent({
          type,
          workspaceId: WORKSPACE,
          customerId: 'cus_addon',
          productId: 'prod_something_else',
        }),
        SECRET,
      );
      const event = readWebhook(signed.body, signed.headers, config);
      expect(event.type, type).toBe(type);
      expect(event.workspaceId, type).toBeNull();
      expect(event.patch, type).toBeUndefined();
    }
  });

  it('records customer.updated without touching the plan', () => {
    const signed = signPolarWebhook(customerEvent({ workspaceId: WORKSPACE }), SECRET);
    const event = readWebhook(signed.body, signed.headers, config);
    expect(event.workspaceId).toBe(WORKSPACE);
    expect(event.patch).toBeUndefined();
  });
});

describe('Polar statuses as ours', () => {
  it('maps the four we act on and collapses the four we do not', () => {
    expect(planStatusFor('trialing')).toBe('trialing');
    expect(planStatusFor('active')).toBe('active');
    expect(planStatusFor('past_due')).toBe('past_due');
    expect(planStatusFor('canceled')).toBe('canceled');
    // A checkout that never completed granted nothing.
    expect(planStatusFor('incomplete')).toBe('none');
    expect(planStatusFor('incomplete_expired')).toBe('none');
    // The end of Polar's retries, and a state this product does not offer.
    // Both fail closed rather than granting indefinite free access.
    expect(planStatusFor('unpaid')).toBe('canceled');
    expect(planStatusFor('paused')).toBe('canceled');
    expect(planStatusFor('something_polar_added_later')).toBe('none');
  });

  it('takes the end date from whichever field is set', () => {
    const trialEnd = new Date(Date.now() + 5 * day);
    const signed = signPolarWebhook(
      subscriptionEvent({ workspaceId: WORKSPACE, status: 'trialing', trialEnd }),
      SECRET,
    );
    const event = readWebhook(signed.body, signed.headers, config);
    expect(event.patch?.endsAt?.toISOString()).toBe(trialEnd.toISOString());

    const endedAt = new Date(Date.now() - day);
    const ended = signPolarWebhook(
      subscriptionEvent({ workspaceId: WORKSPACE, status: 'canceled', endedAt }),
      SECRET,
    );
    const endedEvent = readWebhook(ended.body, ended.headers, config);
    expect(endedEvent.patch?.endsAt?.toISOString()).toBe(endedAt.toISOString());
  });

  it('carries Polar’s own modified_at, so a delivery that overtook another loses', () => {
    /*
     * Webhook deliveries are not ordered and a failed one is retried with
     * backoff, so arrival order says nothing about which state is later. The
     * patch carries `modified_at`, and `createBillingWriter` drops a patch
     * older than what is stored.
     */
    const modifiedAt = new Date('2026-09-09T12:00:00.000Z');
    const signed = signPolarWebhook(
      subscriptionEvent({ workspaceId: WORKSPACE, status: 'active', modifiedAt }),
      SECRET,
    );
    expect(readWebhook(signed.body, signed.headers, config).patch?.syncedAt?.toISOString()).toBe(
      modifiedAt.toISOString(),
    );

    // A subscription nothing has modified yet still gets a clock, from the
    // moment it was created — otherwise its first event would be comparable to
    // nothing and every later one would win by default.
    const createdAt = new Date('2026-09-08T09:00:00.000Z');
    const fresh = signPolarWebhook(
      subscriptionEvent({ workspaceId: WORKSPACE, status: 'trialing', createdAt }),
      SECRET,
    );
    expect(readWebhook(fresh.body, fresh.headers, config).patch?.syncedAt?.toISOString()).toBe(
      createdAt.toISOString(),
    );
  });
});

describe('the gate policy', () => {
  const now = new Date('2026-06-01T12:00:00Z');
  const ago = (days: number) => new Date(now.getTime() - days * day);
  const hence = (days: number) => new Date(now.getTime() + days * day);

  it('lets a trial and a live subscription do everything', () => {
    for (const status of ['trialing', 'active'] as const) {
      const access = planAccess(plan({ status, endsAt: hence(10) }), now);
      expect([status, access.state, access.writes]).toEqual([status, 'open', true]);
      expect(access.message).toBeNull();
    }
  });

  it('locks a workspace that has never subscribed, and says so without a deadline', () => {
    const access = planAccess(NO_PLAN, now);
    expect([access.state, access.writes, access.writesStopAt]).toEqual(['locked', false, null]);
  });

  it('keeps a failed payment working for the grace window, then stops the writes', () => {
    const endsAt = ago(1);
    const grace = planAccess(plan({ status: 'past_due', endsAt }), now);
    expect([grace.state, grace.writes]).toEqual(['grace', true]);
    expect(grace.writesStopAt?.getTime()).toBe(endsAt.getTime() + GRACE_DAYS * day);

    const later = new Date(endsAt.getTime() + (GRACE_DAYS + 1) * day);
    const locked = planAccess(plan({ status: 'past_due', endsAt }), later);
    expect([locked.state, locked.writes]).toEqual(['locked', false]);
  });

  it('gives a cancellation the same fortnight', () => {
    const endsAt = ago(GRACE_DAYS - 1);
    expect(planAccess(plan({ status: 'canceled', endsAt }), now).writes).toBe(true);
    expect(planAccess(plan({ status: 'canceled', endsAt: ago(GRACE_DAYS + 1) }), now).writes).toBe(
      false,
    );
  });

  it('expires an `active` whose period ended a fortnight ago', () => {
    // The backstop for a lost `subscription.revoked`: a subscription whose
    // period ended long ago is not active whatever the column says.
    const stale = planAccess(plan({ status: 'active', endsAt: ago(GRACE_DAYS + 2) }), now);
    expect([stale.state, stale.writes]).toEqual(['locked', false]);
  });
});

it.each(['starter', 'pro'] as const)('maps signed %s subscriptions to the tier', (tier) => {
  const payload = subscriptionEvent({
    workspaceId: WORKSPACE,
    productId: tier === 'starter' ? config.productStarter : config.productPro,
  });
  const signed = signPolarWebhook(payload, SECRET);
  expect(readWebhook(signed.body, signed.headers, config).patch?.tier).toBe(tier);
});

describe('the Polar calls', () => {
  /** Records what would have been sent, and answers from memory. */
  function recorder() {
    const calls: { name: string; request: Record<string, unknown> }[] = [];
    return {
      calls,
      client: {
        products: { get: async ({ id }: { id: string }) => usageProduct(id) },
        checkouts: {
          create: async (request: Record<string, unknown>) => {
            calls.push({ name: 'checkouts.create', request });
            return { url: 'https://polar.test/checkout/abc' };
          },
        },
        customerSessions: {
          create: async (request: Record<string, unknown>) => {
            calls.push({ name: 'customerSessions.create', request });
            return { url: '', customerPortalUrl: 'https://polar.test/portal/abc' };
          },
        },
        subscriptions: {
          list: async (request: Record<string, unknown>) => {
            calls.push({ name: 'subscriptions.list', request });
            const page = Number(request.page ?? 1);
            return {
              result: {
                items:
                  page === 1
                    ? [subscriptionObject({ workspaceId: WORKSPACE }) as never]
                    : ([] as never[]),
              },
            };
          },
        },
      },
    };
  }

  it.each(['starter', 'pro'] as const)('checks out the requested %s product', async (tier) => {
    const r = recorder();
    await createCheckout(r.client, config, {
      workspaceId: WORKSPACE,
      tier,
      successUrl: 'https://ocmgr.test/settings',
    });
    expect(r.calls[0]?.request.products).toEqual([
      tier === 'starter' ? config.productStarter : config.productPro,
    ]);
  });

  it('makes the workspace the customer, and lets Polar own the price and the trial', async () => {
    const r = recorder();
    const { url } = await createCheckout(r.client, config, {
      workspaceId: WORKSPACE,
      tier: 'starter',
      successUrl: 'https://ocmgr.test/settings?billing=done',
      email: 'owner@example.com',
    });
    expect(url).toBe('https://polar.test/checkout/abc');
    const request = r.calls[0]?.request as Record<string, unknown>;
    expect(request.externalCustomerId).toBe(WORKSPACE);
    expect(request.products).toEqual(['prod_test']);
    expect(request.metadata).toEqual({ workspaceId: WORKSPACE });
    // Nothing about the trial, the interval or the amount is sent: those live
    // on the product, so changing the offer is a change in Polar.
    for (const key of ['allowTrial', 'trialInterval', 'trialIntervalCount', 'amount']) {
      expect(request, key).not.toHaveProperty(key);
    }
  });

  it('refuses to check out or open a portal for something that is not a workspace', async () => {
    const r = recorder();
    await expect(
      createCheckout(r.client, config, {
        tier: 'starter',
        workspaceId: 'not-a-uuid',
        successUrl: 'https://x/',
      }),
    ).rejects.toThrow(TypeError);
    await expect(portalUrl(r.client, 'not-a-uuid')).rejects.toThrow(TypeError);
    expect(r.calls).toEqual([]);
  });

  it('opens the portal by external id, so the second owner reaches the same customer', async () => {
    const r = recorder();
    const { url } = await portalUrl(r.client, WORKSPACE);
    expect(url).toBe('https://polar.test/portal/abc');
    expect(r.calls[0]?.request).toEqual({ externalCustomerId: WORKSPACE });
  });

  it('pages the subscription list until it runs out, filtered to our product', async () => {
    const r = recorder();
    const subscriptions = await listSubscriptions(r.client, config, { pageSize: 1, maxPages: 5 });
    expect(subscriptions).toHaveLength(1);
    expect(
      r.calls.every(
        (c) => JSON.stringify(c.request.productId) === JSON.stringify(['prod_test', 'prod_pro']),
      ),
    ).toBe(true);
    // One page short of the limit stops the loop; it does not read for ever.
    expect(r.calls.map((c) => c.request.page)).toEqual([1, 2]);
    expect(workspaceOfSubscription(subscriptions[0] as never)).toBe(WORKSPACE);
    expect(planFromSubscription(subscriptions[0] as never, config).status).toBe('active');
  });
});
