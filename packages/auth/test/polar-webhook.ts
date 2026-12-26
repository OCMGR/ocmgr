/**
 * Sign a Polar webhook the way Polar signs one, so the whole inbound path can
 * be exercised without a Polar.
 *
 * A test helper rather than a shipped function on purpose: nothing in
 * ocmgr ever *sends* a Polar webhook, and a signing routine in the source
 * would be a key-handling function with no caller.
 *
 * The scheme is Standard Webhooks, which is what `@polar-sh/sdk`'s
 * `validateEvent` verifies: HMAC-SHA256 over `"{id}.{unix-seconds}.{body}"`,
 * base64, presented as `v1,<sig>`. The one thing worth writing down is the key:
 * the SDK base64-*encodes* the configured secret and hands that to
 * `standardwebhooks`, which base64-*decodes* it again — so the HMAC key is the
 * plain UTF-8 bytes of `POLAR_WEBHOOK_SECRET`, not a decoded `whsec_` blob. A
 * helper that got that wrong would make every signature test pass against a
 * verifier that agreed with it and nothing else.
 */
import { createHmac, randomUUID } from 'node:crypto';

export interface SignedWebhook {
  body: string;
  headers: Record<string, string>;
  /** The `webhook-id`, which is what the handler is idempotent on. */
  eventId: string;
}

export function signPolarWebhook(
  payload: unknown,
  secret: string,
  options: { eventId?: string; at?: Date } = {},
): SignedWebhook {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const eventId = options.eventId ?? `evt_${randomUUID()}`;
  const timestamp = Math.floor((options.at ?? new Date()).getTime() / 1000);
  const signature = createHmac('sha256', Buffer.from(secret, 'utf8'))
    .update(`${eventId}.${timestamp}.${body}`)
    .digest('base64');
  return {
    body,
    eventId,
    headers: {
      'content-type': 'application/json',
      'webhook-id': eventId,
      'webhook-timestamp': String(timestamp),
      'webhook-signature': `v1,${signature}`,
    },
  };
}

/**
 * A `subscription.*` payload, filled in enough for `validateEvent` to parse it.
 *
 * The SDK parses the whole `Subscription` model, so a partial object is
 * rejected before any of our code sees it — which is itself worth having, and
 * is why this is a full object rather than the three fields under test.
 */
export function subscriptionEvent(options: {
  type?: string;
  workspaceId: string | null;
  status?: string;
  subscriptionId?: string;
  customerId?: string;
  currentPeriodEnd?: Date;
  trialEnd?: Date | null;
  endsAt?: Date | null;
  endedAt?: Date | null;
  productId?: string;
  /**
   * Polar's `modified_at`, which is what decides which of two deliveries about
   * one subscription describes the later state. `null` — the default — leaves
   * `created_at` standing in for it.
   */
  modifiedAt?: Date;
  createdAt?: Date;
}): Record<string, unknown> {
  const now = new Date();
  const customerId = options.customerId ?? 'cus_test';
  const productId = options.productId ?? 'prod_test';
  return {
    type: options.type ?? 'subscription.updated',
    timestamp: now.toISOString(),
    data: {
      created_at: (options.createdAt ?? now).toISOString(),
      modified_at: options.modifiedAt?.toISOString() ?? null,
      id: options.subscriptionId ?? 'sub_test',
      amount: 20000,
      currency: 'gbp',
      recurring_interval: 'month',
      recurring_interval_count: 1,
      status: options.status ?? 'active',
      current_period_start: now.toISOString(),
      current_period_end: (options.currentPeriodEnd ?? addDays(now, 30)).toISOString(),
      current_meter_period_start: null,
      current_meter_period_end: null,
      trial_start:
        options.trialEnd === undefined || options.trialEnd === null ? null : now.toISOString(),
      trial_end: options.trialEnd === undefined ? null : (options.trialEnd?.toISOString() ?? null),
      cancel_at_period_end: false,
      canceled_at: null,
      started_at: now.toISOString(),
      ends_at: options.endsAt === undefined ? null : (options.endsAt?.toISOString() ?? null),
      ended_at: options.endedAt === undefined ? null : (options.endedAt?.toISOString() ?? null),
      past_due_at: null,
      pause_at_period_end: false,
      paused_at: null,
      resumes_at: null,
      customer_id: customerId,
      product_id: productId,
      discount_id: null,
      checkout_id: null,
      customer_cancellation_reason: null,
      customer_cancellation_comment: null,
      metadata: options.workspaceId === null ? {} : { workspaceId: options.workspaceId },
      customer: customer(customerId, options.workspaceId),
      product: product(productId),
      discount: null,
      prices: [],
      meters: [],
      pending_update: null,
    },
  };
}

export function customerEvent(options: {
  workspaceId: string | null;
  customerId?: string;
}): Record<string, unknown> {
  return {
    type: 'customer.updated',
    timestamp: new Date().toISOString(),
    data: customer(options.customerId ?? 'cus_test', options.workspaceId),
  };
}

/** `order.created` / `order.paid`: a payment, with the customer on it. */
export function orderEvent(options: {
  type?: 'order.created' | 'order.paid';
  workspaceId: string | null;
  customerId?: string;
  productId?: string;
}): Record<string, unknown> {
  const now = new Date().toISOString();
  const customerId = options.customerId ?? 'cus_test';
  const productId = options.productId ?? 'prod_test';
  return {
    type: options.type ?? 'order.paid',
    timestamp: now,
    data: {
      id: 'ord_test',
      created_at: now,
      modified_at: null,
      status: 'paid',
      paid: true,
      subtotal_amount: 20000,
      discount_amount: 0,
      net_amount: 20000,
      amount: 20000,
      tax_amount: 0,
      total_amount: 20000,
      refunded_amount: 0,
      refunded_tax_amount: 0,
      refundable_amount: 20000,
      refundable_tax_amount: 0,
      applied_balance_amount: 0,
      due_amount: 0,
      platform_fee_amount: 0,
      platform_fee_currency: 'gbp',
      invoice_number: 'INV-0001',
      receipt_number: 'RCPT-0001',
      description: 'Hosted — monthly',
      currency: 'gbp',
      billing_reason: 'subscription_cycle',
      billing_name: null,
      billing_address: null,
      is_invoice_generated: false,
      customer_id: customerId,
      product_id: productId,
      discount_id: null,
      subscription_id: 'sub_test',
      checkout_id: null,
      metadata: {},
      custom_field_data: {},
      customer: customer(customerId, options.workspaceId),
      user_id: customerId,
      product: product(productId),
      discount: null,
      subscription: null,
      items: [],
    },
  };
}

/** `customer.state_changed`: Polar's summary of one customer, subscriptions folded in. */
export function customerStateEvent(options: {
  workspaceId: string | null;
  customerId?: string;
  /**
   * The envelope's own `timestamp`: when Polar assembled this summary. It is
   * what the handler uses to order a summary against the `subscription.*`
   * events beside it, so a test about ordering has to be able to set it.
   */
  at?: Date;
  /** Active subscriptions on the summary; none by default. */
  subscriptions?: Array<{
    status?: string;
    productId?: string;
    subscriptionId?: string;
    currentPeriodEnd?: Date;
    trialEnd?: Date | null;
    endsAt?: Date | null;
    modifiedAt?: Date;
    createdAt?: Date;
  }>;
}): Record<string, unknown> {
  const now = new Date();
  const customerId = options.customerId ?? 'cus_test';
  return {
    type: 'customer.state_changed',
    timestamp: (options.at ?? now).toISOString(),
    data: {
      ...customer(customerId, options.workspaceId),
      active_subscriptions: (options.subscriptions ?? []).map((sub) => ({
        id: sub.subscriptionId ?? 'sub_test',
        created_at: (sub.createdAt ?? now).toISOString(),
        modified_at: sub.modifiedAt?.toISOString() ?? null,
        metadata: {},
        status: sub.status ?? 'active',
        amount: 20000,
        currency: 'gbp',
        recurring_interval: 'month',
        recurring_interval_count: 1,
        current_period_start: now.toISOString(),
        current_period_end: (sub.currentPeriodEnd ?? addDays(now, 30)).toISOString(),
        trial_start: sub.trialEnd ? now.toISOString() : null,
        trial_end: sub.trialEnd === undefined ? null : (sub.trialEnd?.toISOString() ?? null),
        cancel_at_period_end: false,
        canceled_at: null,
        started_at: now.toISOString(),
        ends_at: sub.endsAt === undefined ? null : (sub.endsAt?.toISOString() ?? null),
        product_id: sub.productId ?? 'prod_test',
        discount_id: null,
        meters: [],
      })),
      granted_benefits: [],
      active_meters: [],
    },
  };
}

function customer(id: string, workspaceId: string | null): Record<string, unknown> {
  const now = new Date().toISOString();
  return {
    id,
    created_at: now,
    modified_at: null,
    metadata: {},
    external_id: workspaceId,
    email: 'owner@example.com',
    email_verified: true,
    type: 'individual',
    name: 'Acme Community',
    billing_name: null,
    billing_address: null,
    tax_id: null,
    locale: null,
    organization_id: 'org_test',
    default_payment_method_id: null,
    deleted_at: null,
    avatar_url: 'https://example.com/a.png',
  };
}

function product(id: string): Record<string, unknown> {
  const now = new Date().toISOString();
  return {
    id,
    created_at: now,
    modified_at: null,
    name: 'ocmgr',
    description: null,
    visibility: 'public',
    recurring_interval: 'month',
    recurring_interval_count: 1,
    meter_interval: null,
    meter_interval_count: null,
    is_recurring: true,
    is_archived: false,
    organization_id: 'org_test',
    // The 14-day trial ADR 0018 asks for, as Polar carries it: on the product,
    // not on the checkout.
    trial_interval: 'day',
    trial_interval_count: 14,
    prices: [],
    benefits: [],
    medias: [],
    metadata: {},
    attached_custom_fields: [],
  };
}

function addDays(from: Date, days: number): Date {
  return new Date(from.getTime() + days * 24 * 60 * 60 * 1000);
}
