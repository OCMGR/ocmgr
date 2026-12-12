/**
 * Polar billing (ADR 0018). The database-free signature boundary shared with
 * the control plane lives in `polar-webhook.ts`.
 *
 * The vendor SDK stays in this package, so changing
 * providers does not change the graph's billing boundary. `packages/db`'s
 * billing module holds the plan fields; `apps/api`'s holds the routes.
 *
 * ## Why the Better Auth plugin is not used
 *
 * `@polar-sh/better-auth` 1.8.4 scopes billing to a person. Its `checkout`
 * endpoint creates the checkout with `externalCustomerId: session.user.id`
 * and puts `referenceId` in the
 * checkout's **metadata**. So the Polar *customer* is the person, not the
 * organisation, whatever `referenceId` says — and ADR 0018 buys Polar
 * specifically for organisation-scoped billing. Two owners of one workspace
 * would become two Polar customers with two subscriptions to one product for
 * one community, and no amount of reading metadata afterwards undoes that.
 *
 * Three smaller reasons point the same way. Its endpoints mount under `/auth/*`
 * and run inside Better Auth, whose pool is `ocmgr_auth` and by design
 * cannot reach `workspace_settings` at all (migration 0021) — so its webhook
 * handler could not write the thing a webhook exists to write. Its `/checkout`
 * takes `products` and `referenceId` from the request body, so a member of one
 * workspace can start a checkout naming another. And `packages/auth`'s standing
 * contract keeps every `better-auth` import in this package; adding a
 * payments SDK to that plugin list widens the blast radius of the file that
 * decides who may sign in.
 *
 * What is left after that is three SDK calls — create a checkout, create a
 * customer-portal session, list the subscriptions on our product — and the
 * webhook verifier the SDK exports anyway. They are below, and each one names
 * the workspace as `externalCustomerId`, which is what makes the customer the
 * workspace.
 *
 * ## What the trial actually does
 *
 * - The trial is configured **on the product** (`trial_interval: day`,
 *   `trial_interval_count: 14`), not per checkout. A checkout inherits it;
 *   `allowTrial: false` would turn it off for one checkout, and
 *   `trialInterval`/`trialIntervalCount` would override the length. ocmgr
 *   sets none of the three, so the product is the single source of the number
 *   and changing the trial is a change in Polar rather than a deploy.
 * - **The card is collected up front.** Polar's own words: it collects payment
 *   information at checkout and does not charge until the trial period ends.
 *   The subscription is `trialing` from the moment checkout completes, and
 *   `subscription.created` arrives then rather than at first payment.
 * - At the end of the trial Polar charges. Success moves the subscription to
 *   `active`; failure moves it to `past_due` and Polar retries; exhausted
 *   retries end in `canceled`. All four arrive as webhooks, and the nightly
 *   reconcile re-reads the truth for the ones that do not.
 */
import { isWorkspaceId, type PlanPatch, type PlanStatus } from '@ocmgr/db';
import { HTTPClient, Polar } from '@polar-sh/sdk';
import type { CustomerState } from '@polar-sh/sdk/models/components/customerstate.js';
import type { CustomerStateSubscription } from '@polar-sh/sdk/models/components/customerstatesubscription.js';
import type { EventsIngest } from '@polar-sh/sdk/models/components/eventsingest.js';
import type { EventsIngestResponse } from '@polar-sh/sdk/models/components/eventsingestresponse.js';
import type { Meter } from '@polar-sh/sdk/models/components/meter.js';
import type { Product } from '@polar-sh/sdk/models/components/product.js';
import type { Subscription } from '@polar-sh/sdk/models/components/subscription.js';
import {
  PolarSignatureError,
  validateForwardedEvent,
  validatePolarEvent,
} from './polar-webhook.js';

/*
 * The plan's own semantics — what a status means, when a grace window runs out,
 * whether writes are allowed — live in `@ocmgr/db` beside the columns,
 * because the MCP tool set and the CLI need them and neither should have to
 * depend on Better Auth to answer "is this workspace paid up". They are
 * re-exported here so that a caller wiring billing has one import.
 */
export {
  BILLING_HINT,
  type BillingAccess,
  type BillingState,
  GRACE_DAYS,
  NO_PLAN,
  type PlanPatch,
  type PlanStatus,
  planAccess,
  type WorkspacePlan,
} from '@ocmgr/db';
export { PolarSignatureError } from './polar-webhook.js';

/**
 * `OCMGR_BILLING`. `off` is the default and what every self-host install
 * is: the self-hosted image has no billing surface at all, no Settings section, no
 * gate and no webhook route.
 */
export const BILLING_MODES = ['off', 'polar'] as const;
export type BillingMode = (typeof BILLING_MODES)[number];

export const POLAR_SERVERS = ['sandbox', 'production'] as const;
export type PolarServer = (typeof POLAR_SERVERS)[number];

export interface BillingOff {
  mode: 'off';
}

export interface BillingPolar {
  mode: 'polar';
  accessToken: string;
  webhookSecret: string;
  forwardSecret?: string;
  productStarter: string;
  productPro: string;
  meterIn?: string;
  meterOut?: string;
  server: PolarServer;
}

export type BillingConfig = BillingOff | BillingPolar;

export const BILLING_OFF: BillingOff = { mode: 'off' };

/** What is missing, as a sentence, or `null`. */
export function billingConfigProblem(env: NodeJS.ProcessEnv): string | null {
  const mode = (env.OCMGR_BILLING ?? 'off').trim();
  if (mode === 'off' || mode === '') return null;
  if (mode !== 'polar') {
    return `OCMGR_BILLING must be one of ${BILLING_MODES.join(', ')}, got ${mode}`;
  }
  const missing = (
    [
      'POLAR_ACCESS_TOKEN',
      'POLAR_WEBHOOK_SECRET',
      'POLAR_PRODUCT_STARTER',
      'POLAR_PRODUCT_PRO',
    ] as const
  )
    .filter(
      (k) =>
        (env[k] ?? '') === '' && !(k === 'POLAR_WEBHOOK_SECRET' && env.OCMGR_POLAR_FORWARD_SECRET),
    )
    .join(', ');
  if (missing !== '') {
    /*
     * `POLAR_PRODUCT_ID` cannot configure the two plans. Name it explicitly
     * when present so an operator who can see a product id in the environment
     * knows to set `POLAR_PRODUCT_STARTER` and `POLAR_PRODUCT_PRO` instead.
     */
    const superseded =
      (env.POLAR_PRODUCT_ID ?? '').trim() === ''
        ? ''
        : ' POLAR_PRODUCT_ID is no longer read; its value moves to POLAR_PRODUCT_STARTER and POLAR_PRODUCT_PRO, which name two different products.';
    return `OCMGR_BILLING=polar needs ${missing}; see https://ocmgr.com/docs/self-hosting/billing.${superseded}`;
  }
  if (
    env.OCMGR_POLAR_FORWARD_SECRET !== undefined &&
    !/^[a-f0-9]{64}$/.test(env.OCMGR_POLAR_FORWARD_SECRET)
  )
    return 'OCMGR_POLAR_FORWARD_SECRET must be 32 random bytes encoded as lowercase hex';
  if (env.POLAR_PRODUCT_STARTER === env.POLAR_PRODUCT_PRO)
    return 'Starter and Pro must name different Polar products';
  const server = (env.POLAR_SERVER ?? 'production').trim();
  if (!(POLAR_SERVERS as readonly string[]).includes(server)) {
    return `POLAR_SERVER must be one of ${POLAR_SERVERS.join(', ')}, got ${server}`;
  }
  return null;
}

/**
 * The billing configuration this process runs with.
 *
 * A misconfigured `polar` mode is `off` plus a problem the caller reports,
 * rather than a thrown error: an instance that cannot reach Polar should still
 * serve the graph it already has, and `doctor` is where a broken environment is
 * meant to be discovered. `serve` logs the sentence at boot.
 */
export function billingFromEnv(env: NodeJS.ProcessEnv = process.env): BillingConfig {
  if (billingConfigProblem(env) !== null) return BILLING_OFF;
  const mode = (env.OCMGR_BILLING ?? 'off').trim();
  if (mode !== 'polar') return BILLING_OFF;
  return {
    mode: 'polar',
    accessToken: env.POLAR_ACCESS_TOKEN as string,
    webhookSecret: env.POLAR_WEBHOOK_SECRET ?? '',
    ...(env.OCMGR_POLAR_FORWARD_SECRET ? { forwardSecret: env.OCMGR_POLAR_FORWARD_SECRET } : {}),
    productStarter: env.POLAR_PRODUCT_STARTER as string,
    productPro: env.POLAR_PRODUCT_PRO as string,
    ...(env.POLAR_METER_EVENTS_IN ? { meterIn: env.POLAR_METER_EVENTS_IN } : {}),
    ...(env.POLAR_METER_EVENTS_OUT ? { meterOut: env.POLAR_METER_EVENTS_OUT } : {}),
    server: ((env.POLAR_SERVER ?? 'production').trim() as PolarServer) ?? 'production',
  };
}

/**
 * The Polar API version every request is pinned to.
 *
 * Polar versions its API by date (<https://polar.sh/docs/api-reference/versioning>)
 * so that endpoints, fields and webhook payloads can change without changing
 * the contract a pinned integration sees. Unpinned, a request gets whatever
 * the organisation's default version is — which Polar may move — and the
 * three calls this module makes, the webhook shapes `validateEvent` parses
 * and the meter ingestion `usage.sync` relies on would drift underneath the
 * SDK models the tests are written against. Moving this date is a deliberate
 * change made with the SDK bump that understands the new shapes.
 */
export const POLAR_VERSION = '2026-04';

/**
 * The Polar client. `server` decides the host, and nothing else does: an access
 * token minted in the sandbox is refused by production and the reverse, so the
 * two cannot be crossed silently. Every request carries `Polar-Version`.
 */
export function createPolarClient(config: BillingPolar): Polar {
  const httpClient = new HTTPClient();
  httpClient.addHook('beforeRequest', (request) => {
    const pinned = new Request(request, { headers: new Headers(request.headers) });
    pinned.headers.set('Polar-Version', POLAR_VERSION);
    return pinned;
  });
  return new Polar({ accessToken: config.accessToken, server: config.server, httpClient });
}

/**
 * The subset of the client this module uses, so a test can supply three
 * functions instead of an HTTP transport. `Polar` satisfies it structurally.
 */
export interface PolarLike {
  products: { get(request: { id: string }): Promise<Product> };
  checkouts: { create(request: Record<string, unknown>): Promise<{ url: string }> };
  customerSessions: {
    create(request: Record<string, unknown>): Promise<{ customerPortalUrl: string }>;
  };
  subscriptions: {
    list(request: Record<string, unknown>): Promise<{ result: { items: Subscription[] } }>;
  };
}

/**
 * Start a checkout for one workspace.
 *
 * `externalCustomerId` is the workspace id, which is the whole of the
 * organisation-scoped billing ADR 0018 requires: the second owner to reach this
 * lands on the same Polar *customer* as the first rather than creating a second
 * one. `metadata.workspaceId` is belt to that brace — it is what the webhook
 * reads when a `checkout` event arrives before the customer exists.
 *
 * What stops a workspace buying **two** subscriptions is not here: one Polar
 * customer may hold two of them for one product, and two owners clicking *Start
 * trial* a minute apart would bill one community twice. The refusal is in
 * `apps/api/src/billing.ts` (`refuseSecondSubscription`), because the answer —
 * what this workspace's `plan_status` already is — is in our database, and this
 * module deliberately never reads one. A caller wiring a checkout up some other
 * way has to make the same check; there is no second place this function could
 * ask.
 *
 * That leaves the window between two checkouts *completing*, which nothing in
 * this repository can close: `checkouts.create` is not a lock, and listing open
 * checkouts first (which needs `checkouts:read` on the token) narrows the race
 * rather than removing it. `applyPatch` in `@ocmgr/db`'s billing module uses
 * `syncedAt` to compare states of the same subscription. For different
 * subscriptions, a live plan wins over a terminal one; when both are live or
 * both terminal, `syncedAt` decides whether the incoming patch is older.
 * Equal timestamps do not reject a patch. The nightly reconcile uses the same
 * writer.
 *
 * Nothing about the price, the interval or the trial is passed. The product
 * carries all three, so what a customer is offered is changed in Polar and not
 * by a deploy.
 */
export function tierForProduct(config: BillingPolar, id: string): 'starter' | 'pro' | 'none' {
  return id === config.productStarter ? 'starter' : id === config.productPro ? 'pro' : 'none';
}
export async function createCheckout(
  client: PolarLike,
  config: BillingPolar,
  input: {
    workspaceId: string;
    tier: 'starter' | 'pro';
    workspaceName?: string | undefined;
    /** Where Polar returns the browser afterwards. Absolute. */
    successUrl: string;
    /** Prefills the form; the customer can change it. */
    email?: string | undefined;
    /** A founding-partner code, when one has been agreed. */
    discountId?: string | undefined;
  },
): Promise<{ url: string }> {
  requireWorkspaceId(input.workspaceId);
  const checkout = await client.checkouts.create({
    products: [input.tier === 'starter' ? config.productStarter : config.productPro],
    externalCustomerId: input.workspaceId,
    successUrl: input.successUrl,
    metadata: { workspaceId: input.workspaceId },
    allowDiscountCodes: true,
    ...(input.workspaceName !== undefined ? { customerName: input.workspaceName } : {}),
    ...(input.email !== undefined ? { customerEmail: input.email } : {}),
    ...(input.discountId !== undefined ? { discountId: input.discountId } : {}),
  });
  return { url: checkout.url };
}

/**
 * A one-time link into Polar's customer portal for this workspace: card,
 * invoices, cancellation, all of it Polar's UI rather than ours.
 *
 * There is no ocmgr screen for changing a card, and there should not be:
 * the moment one exists this repository is handling card details, and the
 * reason for choosing a Merchant of Record is to avoid that.
 */
export async function portalUrl(client: PolarLike, workspaceId: string): Promise<{ url: string }> {
  requireWorkspaceId(workspaceId);
  const session = await client.customerSessions.create({ externalCustomerId: workspaceId });
  return { url: session.customerPortalUrl };
}

/**
 * Every subscription Polar holds for our product, newest state first.
 *
 * The reconcile job's input, and the reason it needs no list of its own: Polar
 * is the source of truth about who is paying, so re-reading its list and
 * writing each answer heals a lost webhook *and* a workspace whose first
 * webhook was the one that was lost — a case a "re-pull what we already know
 * about" job cannot reach by construction.
 *
 * Paged to the end, with a cap so that a bug at Polar's end cannot turn a
 * nightly job into an unbounded loop.
 */
export async function listSubscriptions(
  client: PolarLike,
  config: BillingPolar,
  options: { pageSize?: number; maxPages?: number } = {},
): Promise<Subscription[]> {
  const limit = options.pageSize ?? 100;
  const maxPages = options.maxPages ?? 50;
  const out: Subscription[] = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const response = await client.subscriptions.list({
      productId: [config.productStarter, config.productPro],
      page,
      limit,
    });
    const items = response.result.items;
    out.push(...items.filter((s) => tierForProduct(config, String(s.productId)) !== 'none'));
    if (items.length < limit) break;
  }
  return out;
}

/**
 * Polar's eight subscription statuses as the five ocmgr stores.
 *
 * `incomplete` and `incomplete_expired` are a checkout that never finished:
 * nothing was ever granted, so they are `none`. `unpaid` is the end of Polar's
 * retries — the customer is not paying, which is `canceled` here rather than a
 * sixth word nobody could act on differently. `paused` is not something this
 * product offers; if one ever appears it is treated as cancelled, which fails
 * closed rather than granting a workspace indefinite free access on a status
 * the product does not understand.
 */
export function planStatusFor(status: string): PlanStatus {
  switch (status) {
    case 'trialing':
      return 'trialing';
    case 'active':
      return 'active';
    case 'past_due':
      return 'past_due';
    case 'canceled':
    case 'unpaid':
    case 'paused':
      return 'canceled';
    default:
      return 'none';
  }
}

/**
 * A Polar subscription as the stored plan fields.
 *
 * `endsAt` is the moment access stops being paid for, and Polar spells it four
 * ways depending on how the subscription is ending: `endedAt` once it has,
 * `endsAt` when it is scheduled to, `trialEnd` while trialing, and
 * `currentPeriodEnd` otherwise. Taking the first that is set is what makes the
 * grace window measure from the right instant in all four cases.
 */
export function planFromSubscription(subscription: Subscription, config: BillingPolar): PlanPatch {
  const status = planStatusFor(String(subscription.status));
  const endsAt =
    subscription.endedAt ??
    subscription.endsAt ??
    (status === 'trialing' ? subscription.trialEnd : null) ??
    subscription.currentPeriodEnd ??
    null;
  return {
    tier: tierForProduct(config, String(subscription.productId)),
    status,
    endsAt,
    customerId: subscription.customerId,
    subscriptionId: subscription.id,
    /*
     * Which of two answers about the same subscription is the newer one.
     *
     * Polar does not order webhook deliveries and retries failed ones with
     * backoff, so arrival order is not evidence. `modified_at` is what the
     * writer compares; `created_at` stands in for a subscription nothing has
     * modified yet, so that the first event about one still carries a clock.
     */
    syncedAt: subscription.modifiedAt ?? subscription.createdAt ?? null,
  };
}

/**
 * The same plan fields from the subscription inside a `customer.state_changed`
 * summary, which is the subscription with the customer folded out of it: the
 * customer id is the summary's own id, and there is no `endedAt`, because a
 * subscription that has ended is not in `activeSubscriptions` at all.
 */
export function planFromCustomerState(
  state: CustomerState,
  subscription: CustomerStateSubscription,
  /**
   * When Polar assembled the summary — the envelope's `timestamp`.
   *
   * This, and *not* the subscription's `modified_at`, is what dates the patch.
   * A summary is an answer about the customer **now**: it is re-sent when a
   * benefit is granted, when a name changes, when any subscription moves. The
   * subscription inside it may not have been touched for months, and its
   * `modified_at` is `null` outright on one nothing has modified since it was
   * created — so dating the patch by the subscription makes the one event that
   * carries the whole truth the one most likely to lose the `plan_synced_at`
   * comparison to an older `subscription.*` delivery and be dropped. That is
   * the wrong way round: the summary is the thing that should be able to
   * correct the record. A *retry* of an old summary still carries its original
   * timestamp, so it is still dropped, which is the property the comparison is
   * for.
   */
  assembledAt: Date | null,
  config: BillingPolar,
): PlanPatch {
  const status = planStatusFor(String(subscription.status));
  const endsAt =
    subscription.endsAt ??
    (status === 'trialing' ? subscription.trialEnd : null) ??
    subscription.currentPeriodEnd ??
    null;
  return {
    tier: tierForProduct(config, String(subscription.productId)),
    status,
    endsAt,
    customerId: state.id,
    subscriptionId: subscription.id,
    syncedAt: assembledAt ?? subscription.modifiedAt ?? subscription.createdAt ?? null,
  };
}

/**
 * Our product's subscription on a customer summary, newest first.
 *
 * There can be two. Nothing stops one workspace opening a second checkout (see
 * {@link createCheckout}), and a subscription cancelled at the end of its
 * period is `active` until that period ends — so a customer who re-subscribes
 * has both on the summary at once. Polar documents no order for the list, so
 * `find` would answer by luck and could answer differently on two consecutive
 * deliveries. The newest by `created_at` is the one the customer is actually
 * on; `id` breaks a tie so that the answer is at least stable.
 */
export function currentStateSubscription(
  state: CustomerState,
  productIds: string[],
): CustomerStateSubscription | undefined {
  const ours = state.activeSubscriptions.filter((s) => productIds.includes(String(s.productId)));
  return ours.sort((a, b) => {
    const byAge = (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0);
    return byAge !== 0 ? byAge : a.id.localeCompare(b.id);
  })[0];
}

/** The workspace a subscription belongs to, or `null` if it names none of ours. */
export function workspaceOfSubscription(subscription: Subscription): string | null {
  const external = subscription.customer?.externalId ?? null;
  if (typeof external === 'string' && isWorkspaceId(external)) return external;
  const meta = subscription.metadata?.workspaceId;
  return typeof meta === 'string' && isWorkspaceId(meta) ? meta : null;
}

/** A verified webhook, reduced to the things the handler acts on. */
export interface PolarWebhook {
  /** Polar's event id, from the Standard Webhooks envelope. Unique per delivery. */
  eventId: string;
  type: string;
  /** `null` when the event names no workspace of ours; the handler ignores it. */
  workspaceId: string | null;
  /** `undefined` for non-plan events and unidentified/conflicting product diagnostics. */
  patch: PlanPatch | undefined;
  /**
   * Whether the SDK could read the body at all.
   *
   * `false` is two very different things wearing one face, which is why it is
   * on the wire rather than swallowed. A `benefit_grant.created` this SDK
   * version does not model is benign: the signature proved it came from Polar,
   * we were never going to act on it, and 200-and-forget is right. A
   * `subscription.updated` the SDK cannot parse is an outage — Polar renaming
   * or dropping a required field would stop every plan change until the nightly
   * reconcile. This flag keeps the two cases distinguishable in diagnostics.
   *
   * An unparsable delivery of a type this build *acts on* keeps its workspace
   * unless its subscription/order product identity is unambiguously elsewhere.
   * The workspace is read straight out of the raw body, since the SDK's parse is
   * what failed, not the signature — and is recorded in the ledger with the
   * marker on it and applied to nothing. Never a non-2xx: a signed delivery we
   * cannot read is our bug, and making Polar retry it for a day fixes nothing.
   */
  parsed: boolean;
}

/**
 * The event families this build acts on: `subscription.*`, `order.*`,
 * `customer.*`.
 *
 * The prefix rather than the eleven names, deliberately. What it is used for is
 * deciding how loud an *unparsable* delivery is, and a `subscription.trialing`
 * Polar adds next year is exactly the delivery that most needs to be loud —
 * a list of names we already know would call the one thing we have never seen
 * benign.
 */
export function isPlanEventType(type: string): boolean {
  return /^(subscription|order|customer)\./.test(type);
}

/**
 * Verify a delivery and say what it means.
 *
 * Verification is Standard Webhooks, which is what Polar sends and what the SDK
 * implements: an id, a timestamp and an HMAC over the raw body, with the
 * timestamp bounding replay to a five-minute window. It is done on the **raw
 * bytes**, before anything parses them, because a signature over a re-serialised
 * object is a signature over a different string.
 *
 * `eventId` comes from the `webhook-id` header rather than from the body: it is
 * the identifier the signature covers and the one Polar reuses across retries of
 * the same delivery, which is exactly the property idempotency needs.
 *
 * An event type this build does not know is *not* an error. The signature has
 * already proved it came from Polar, and refusing it would make Polar retry a
 * delivery about, say, a benefit grant for a day. It comes back with
 * `workspaceId: null`, the handler records nothing and answers 200.
 *
 * A delivery the SDK cannot parse is not an error either, and is not the same
 * thing. It comes back `parsed: false` — with the workspace read out of the raw
 * body when the type is one this build acts on, so that the
 * failure lands in the ledger where somebody will find it. See
 * {@link PolarWebhook.parsed}.
 */
export function readWebhook(
  body: string | Buffer,
  headers: Record<string, string>,
  config: BillingPolar,
): PolarWebhook {
  let event: ReturnType<typeof validatePolarEvent>;
  try {
    event =
      config.forwardSecret !== undefined
        ? validateForwardedEvent(body, headers, config.forwardSecret)
        : validatePolarEvent(body, headers, config.webhookSecret);
  } catch (err) {
    if (err instanceof PolarSignatureError) {
      throw new PolarSignatureError(err.message);
    }
    /*
     * Anything else from `validateEvent` is the signature having passed and the
     * *parse* having failed. Two cases, and they are not alike: a type this SDK
     * version does not model (benign, ignore it) and a type we act on whose
     * payload has moved under us (an outage in the making). The type string is
     * what tells them apart, and it is read off the raw body because there is
     * no parsed object to read it off.
     */
    const type = typeOf(body);
    // The signature passed, but no payload field may become a plan patch.
    // Only an unambiguous other-product identity suppresses the diagnostic;
    // missing/conflicting evidence must not hide an SDK compatibility failure.
    const offProduct =
      /^(subscription|order)\./.test(type) &&
      productIdentityInRawBody(body, type, [config.productStarter, config.productPro]) ===
        'off-product';
    return {
      eventId: headers['webhook-id'] ?? '',
      type,
      workspaceId: isPlanEventType(type) && !offProduct ? workspaceInRawBody(body) : null,
      patch: undefined,
      parsed: false,
    };
  }
  const eventId = headers['webhook-id'] ?? '';
  // Check the signed wire identity too: the SDK strips extra nested product
  // evidence. A successful SDK parse says nothing about whether IDs agree.
  if (/^(subscription|order)\./.test(event.type)) {
    const identity = productIdentityInRawBody(body, event.type, [
      config.productStarter,
      config.productPro,
    ]);
    if (identity !== 'matching') {
      return {
        eventId,
        type: event.type,
        parsed: true,
        workspaceId: identity === 'off-product' ? null : workspaceInRawBody(body),
        patch: undefined,
      };
    }
  }
  return { eventId, type: event.type, parsed: true, ...interpret(event, config) };
}

/** What one verified event says about a workspace's plan. */
function interpret(
  event: ReturnType<typeof validatePolarEvent>,
  config: BillingPolar,
): {
  workspaceId: string | null;
  patch: PlanPatch | undefined;
} {
  switch (event.type) {
    /*
     * The five that change what is paid for. `subscription.active`,
     * `.canceled`, `.revoked`, `.past_due` and `.uncanceled` all carry the whole
     * subscription, so there is one mapping rather than five: the status on the
     * object is the answer, and reading it beats inferring one from the event's
     * name. That also means a status Polar adds later arrives correctly without
     * a new branch here.
     */
    case 'subscription.created':
    case 'subscription.updated':
    case 'subscription.active':
    case 'subscription.canceled':
    case 'subscription.uncanceled':
    case 'subscription.past_due':
    case 'subscription.revoked': {
      const subscription = event.data;
      /*
       * Our product, or none of our business.
       *
       * A Polar webhook endpoint is per *organisation*, not per product, so
       * every subscription the organisation sells arrives here — an add-on, a
       * second plan, whatever is sold next. Without this, one of those would
       * write `plan_status` for the workspace its customer names: a customer
       * subscribed to a five-pound anything would be `active` for ocmgr,
       * and a cancellation of it would lock a workspace that is paying. The
       * subscription list the nightly reconcile reads is already filtered to
       * `productId`; this is the same filter on the fast path, and it is
       * ignored rather than refused because Polar has nothing to retry.
       */
      if (tierForProduct(config, String(subscription.productId)) === 'none') {
        return { workspaceId: null, patch: undefined };
      }
      return {
        workspaceId: workspaceOfSubscription(subscription),
        patch: planFromSubscription(subscription, config),
      };
    }
    /*
     * An order is a payment that happened. It does not carry a status this
     * product stores — the subscription event beside it does — but it is worth
     * recording, because "the last thing Polar told us" is what `billing
     * status` shows somebody who thinks a payment went missing, and because the
     * customer id on it is how a workspace whose `subscription.created` was
     * lost first acquires one.
     *
     * **Our product, or none of our business**, the same filter
     * the subscription branch applies and for a version of the same reason. The
     * endpoint is per organisation, so an `order.paid` for an add-on sold later
     * arrives here naming a real workspace through its customer. It moves no
     * status — an order has none — but without this filter it would record a
     * ledger row and a customer id. That row is what `billing status` shows as
     * "the last thing Polar said": a payment for something else, presented to
     * somebody hunting a payment for this.
     *
     * The customer id is not a loss, which is the half worth checking against
     * the reconcile. The nightly job reads Polar's list *filtered to our
     * product* and writes the customer of every subscription on it, so any
     * workspace that has a plan at all has its id healed by 03:17 whatever the
     * webhooks did. A workspace with no subscription to our product has no plan
     * for a customer id to be about — and it is exactly the workspace whose
     * "last event" would otherwise be somebody else's invoice.
     */
    case 'order.created':
    case 'order.paid': {
      const order = event.data;
      // readWebhook already checked agreeing product evidence, including the
      // nullable productId's embedded-subscription fallback. Orders never
      // borrow a subscription's plan fields; only its product identity.
      const external = order.customer?.externalId ?? null;
      const workspaceId = typeof external === 'string' && isWorkspaceId(external) ? external : null;
      return {
        workspaceId,
        patch: workspaceId === null ? undefined : { customerId: order.customerId },
      };
    }
    /*
     * Polar's own summary of a customer: every active subscription and every
     * granted benefit, sent whenever any of it changes. It is the one event
     * that carries the *whole* answer rather than a delta, so it is read the
     * way the nightly reconcile reads `subscriptions.list`: our product's
     * subscription, if it is in there, is the plan. Absence is deliberately
     * *not* read as cancellation — `subscription.canceled`/`.revoked` say that
     * with the subscription attached, and a summary that omits a subscription
     * because Polar filtered it (ended, paused, another organisation) must
     * not lock a workspace on its own. Absent, the customer id is recorded
     * and nothing else moves.
     */
    case 'customer.state_changed': {
      const state = event.data;
      const external = state.externalId ?? null;
      const workspaceId = typeof external === 'string' && isWorkspaceId(external) ? external : null;
      if (workspaceId === null) return { workspaceId: null, patch: undefined };
      const ours = currentStateSubscription(state, [config.productStarter, config.productPro]);
      return {
        workspaceId,
        patch:
          ours === undefined
            ? { customerId: state.id }
            : planFromCustomerState(state, ours, event.timestamp, config),
      };
    }
    /*
     * A name or an address changed at Polar. It implies nothing about what is
     * paid for, so it is recorded and applies no patch — which is what the
     * `patch: undefined` case in `applyPolarEvent` exists for.
     */
    case 'customer.updated': {
      const external = event.data.externalId ?? null;
      return {
        workspaceId: typeof external === 'string' && isWorkspaceId(external) ? external : null,
        patch: undefined,
      };
    }
    default:
      return { workspaceId: null, patch: undefined };
  }
}

/**
 * Product scope, never plan data. Call only after signature verification.
 *
 * All explicit product IDs must agree (even two different off-product IDs
 * are a conflict). Product objects corroborate, but cannot authorize a patch:
 * only the top-level ID, or an order's subscription.product_id when product_id
 * is explicitly null, can do that. Missing/conflicting identity is ledger-only.
 * Customer-wide events deliberately do not use this filter.
 */
function productIdentityInRawBody(
  body: string | Buffer,
  type: string,
  productIds: string[],
): 'matching' | 'off-product' | 'diagnostic' {
  let data: Record<string, unknown>;
  try {
    data = record(JSON.parse(typeof body === 'string' ? body : body.toString('utf8'))?.data);
  } catch {
    return 'diagnostic';
  }
  const subscription = type.startsWith('order.') ? record(data.subscription) : {};
  const evidence = [
    data.product_id,
    record(data.product).id,
    subscription.product_id,
    record(subscription.product).id,
  ];
  const ids = evidence.filter((id): id is string => typeof id === 'string' && id.length > 0);
  if (new Set(ids).size > 1) return 'diagnostic';
  // Invalid identity values are unknown, not evidence of a different product.
  if (evidence.some((id) => id != null && (typeof id !== 'string' || id.length === 0))) {
    return 'diagnostic';
  }
  if (ids.length > 0 && !productIds.includes(ids[0] as string)) return 'off-product';
  const authoritative = data.product_id === null ? subscription.product_id : data.product_id;
  return typeof authoritative === 'string' && productIds.includes(authoritative)
    ? 'matching'
    : 'diagnostic';
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * The workspace for a verified diagnostic delivery, read from the raw body.
 *
 * Used for SDK parse failures and valid but unidentified/conflicting product
 * identities. It only chooses where to retain the diagnostic: a workspace ID
 * is not product evidence, and no patch is ever built from this raw read.
 *
 * The three places Polar puts it, in the order the parsed path reads them. Each
 * is checked with `isWorkspaceId`, so what comes back is a uuid Polar was given
 * by us or nothing at all — a string out of an unparsed body is not evidence of
 * anything until it matches a workspace, and the writer's own existence check
 * is the second half of that.
 */
function workspaceInRawBody(body: string | Buffer): string | null {
  let data: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(typeof body === 'string' ? body : body.toString('utf8'));
    const inner = (parsed as { data?: unknown })?.data;
    if (typeof inner !== 'object' || inner === null) return null;
    data = inner as Record<string, unknown>;
  } catch {
    return null;
  }
  const customer = data.customer as { external_id?: unknown } | undefined;
  const metadata = data.metadata as { workspaceId?: unknown } | undefined;
  const candidates = [customer?.external_id, data.external_id, metadata?.workspaceId];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && isWorkspaceId(candidate)) return candidate;
  }
  return null;
}

/** The `type` off an unparsed body, for the log line. Never trusted further. */
function typeOf(body: string | Buffer): string {
  try {
    const parsed: unknown = JSON.parse(typeof body === 'string' ? body : body.toString('utf8'));
    const type = (parsed as { type?: unknown })?.type;
    return typeof type === 'string' ? type.slice(0, 64) : 'unknown';
  } catch {
    return 'unknown';
  }
}

function requireWorkspaceId(workspaceId: string): void {
  if (!isWorkspaceId(workspaceId)) {
    throw new TypeError(`workspaceId must be a uuid, got ${workspaceId}`);
  }
}

/** Reconcile reads current product pricing and credits; no locally invented allowance. */
export async function readProductAllowance(
  client: PolarLike,
  productId: string,
  config?: BillingPolar,
): Promise<number | null> {
  const product = await client.products.get({ id: productId });
  if (product.id !== productId || product.isArchived || !product.isRecurring) return null;
  const meters = new Set(
    product.prices
      .filter((p) => !p.isArchived && p.amountType === 'metered_unit')
      .map((p) => ('meterId' in p ? p.meterId : '')),
  );
  if (
    config?.meterIn &&
    config.meterOut &&
    (!meters.has(config.meterIn) || !meters.has(config.meterOut))
  )
    return null;
  const credits = product.benefits.filter(
    (b) =>
      b.type === 'meter_credit' &&
      !b.isDeleted &&
      !b.properties.rollover &&
      meters.has(b.properties.meterId) &&
      (!config?.meterIn ||
        !config.meterOut ||
        [config.meterIn, config.meterOut].includes(b.properties.meterId)),
  );
  if (!meters.size || !credits.length) return null;
  if (
    config?.meterIn &&
    config.meterOut &&
    [config.meterIn, config.meterOut].some(
      (id) =>
        credits.filter((b) => b.type === 'meter_credit' && b.properties.meterId === id).length !==
        1,
    )
  )
    return null;
  const total = credits.reduce(
    (sum, b) => sum + (b.type === 'meter_credit' ? b.properties.units : 0),
    0,
  );
  return Number.isSafeInteger(total) && total >= 0 && total <= 2147483647 ? total : null;
}

/** SDK 0.49.0 usage reporting boundary (ADR 0034). */
export interface PolarUsageLike {
  products: PolarLike['products'];
  meters: { get(request: { id: string }): Promise<Meter> };
  events: { ingest(request: EventsIngest): Promise<EventsIngestResponse> };
}
export function usageMeterConfigProblem(config: BillingPolar): string | null {
  if (!config.meterIn || !config.meterOut)
    return 'Set POLAR_METER_EVENTS_IN and POLAR_METER_EVENTS_OUT before enabling usage sync.';
  if (config.meterIn === config.meterOut)
    return 'Incoming and outgoing usage must use distinct Polar meters.';
  return null;
}
/** Fail closed on the exact intended meter, rather than submitting into guessed pricing. */
export async function validateUsageMeters(
  client: PolarUsageLike,
  config: BillingPolar,
): Promise<void> {
  const problem = usageMeterConfigProblem(config);
  if (problem) throw new Error(problem);
  const meters = await Promise.all(
    [
      ['events_in', config.meterIn],
      ['events_out', config.meterOut],
    ].map(async ([name, id]) => {
      const meter = await client.meters.get({ id: id as string });
      const clause = meter.filter.clauses[0];
      if (
        meter.id !== id ||
        meter.archivedAt ||
        meter.aggregation.func !== 'sum' ||
        meter.aggregation.property !== 'count' ||
        meter.filter.clauses.length !== 1 ||
        !clause ||
        !('property' in clause) ||
        clause.property !== 'name' ||
        clause.operator !== 'eq' ||
        clause.value !== name
      )
        throw new Error(
          'Polar usage meter must filter one exact event name and sum count. No usage submitted.',
        );
      return meter;
    }),
  );
  for (const id of [config.productStarter, config.productPro]) {
    const product = await client.products.get({ id });
    if (product.id !== id || product.isArchived || !product.isRecurring)
      throw new Error('Polar usage products must be live subscriptions.');
    for (const meter of meters) {
      const prices = product.prices.filter(
        (p) => !p.isArchived && p.amountType === 'metered_unit' && p.meterId === meter.id,
      );
      const credits = product.benefits.filter(
        (b) =>
          b.type === 'meter_credit' &&
          !b.isDeleted &&
          b.properties.meterId === meter.id &&
          !b.properties.rollover &&
          b.properties.units >= 0,
      );
      if (
        meter.organizationId !== product.organizationId ||
        prices.length !== 1 ||
        credits.length !== 1
      )
        throw new Error(
          'Each Polar product needs one metered price and one non-rollover credit benefit on each configured meter. No usage submitted.',
        );
    }
  }
}
export async function ingestUsageEvent(
  client: PolarUsageLike,
  input: {
    workspaceId: string;
    billingWorkspaceId?: string;
    day: string;
    metric: 'events_in' | 'events_out';
    count: number;
  },
) {
  requireWorkspaceId(input.workspaceId);
  if (input.billingWorkspaceId !== undefined) requireWorkspaceId(input.billingWorkspaceId);
  if (!Number.isSafeInteger(input.count) || input.count < 0)
    throw new Error('Unsafe usage quantity');
  const response = await client.events.ingest({
    events: [
      {
        name: input.metric,
        externalId: `${input.workspaceId}:${input.day}:${input.metric}`,
        externalCustomerId: input.billingWorkspaceId ?? input.workspaceId,
        timestamp: new Date(`${input.day}T00:00:00.000Z`),
        metadata: { count: input.count },
      },
    ],
  });
  if (response.inserted + response.duplicates !== 1)
    throw new Error('Polar did not acknowledge the usage event');
}
