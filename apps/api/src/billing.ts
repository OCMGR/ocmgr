import { verifiedWebhook } from './rate-limit.js';
/**
 * Billing over HTTP (ADR 0018): one webhook Polar calls, and two redirects a
 * person in a browser follows.
 *
 * Mounted only when `OCMGR_BILLING=polar`. On the default — and on every
 * self-host install — none of these routes exist at all, which is a stronger
 * statement than a route that answers 404 by policy: there is no handler, no
 * Polar client and no secret in the process.
 *
 * ## The webhook
 *
 * `POST /webhooks/polar`, unauthenticated, beside `/webhooks/slack` and
 * `/webhooks/github`. Four properties,
 * in the order they matter:
 *
 * 1. **The signature is checked over the raw bytes**, before anything parses
 *    them, because a signature over a re-serialised object is a signature over
 *    a different string. A failure is 401 and nothing is written.
 * 2. **It is idempotent on Polar's own event id**, which is the `webhook-id`
 *    the signature covers and which Polar reuses across retries of one
 *    delivery. The ledger row and the plan change commit together, so a retry
 *    finds the work done and changes nothing.
 * 3. **An event it does not understand is a 200.** The signature has already
 *    proved it came from Polar; refusing it would make Polar retry a delivery
 *    about a benefit grant for a day. An event it cannot *parse* is a 200 too,
 *    and is not the same thing: a `subscription.updated` whose payload the
 *    pinned SDK chokes on is an outage in the making, so it gets its own log
 *    line, a `parsed: false` row in the ledger and `parsed: false` in the
 *    response body, where a benefit grant gets none of the three.
 * 4. **It answers 200 for a workspace it cannot find.** A webhook naming a
 *    customer whose `external_id` is not one of our workspaces is a sandbox
 *    left over from testing, or an install that was deleted. There is nothing
 *    to do and nothing to retry.
 *
 * ## The two redirects
 *
 * `POST /v1/billing/checkout` and `POST /v1/billing/portal` return a URL for
 * the browser to go to. They need `admin` **and a session**, which together
 * mean an owner in a browser.
 *
 * The session half is not ceremony. What comes back from the portal is a
 * signed link to a page carrying the workspace's invoices, its billing address
 * and a cancel button, and what comes back from the checkout is a card form
 * opened in the workspace's name. An `admin` API key is a bearer string that
 * lives in a CI variable and a laptop's shell history and never expires until
 * somebody revokes it; a key holder is not necessarily a person the workspace
 * would show its invoices to. It is the same rule `POST /v1/api-keys` already
 * applies for the same reason: some things need a person, not a credential.
 *
 * The checkout also refuses to sell a workspace a second subscription: a
 * workspace already `trialing` or `active` is a `409` naming the portal, which
 * is where every reason for clicking *Start trial* twice is actually dealt
 * with. See {@link refuseSecondSubscription}.
 *
 * Neither has an MCP tool, and `packages/mcp`'s `REST_WITHOUT_TOOL` carries the
 * reason: what they return is a link to a page with a card form on it. An agent
 * has no browser and no card, and a tool whose only honest output is "ask a
 * human to open this" is a tool that should be a sentence in the docs instead.
 * The read half — what this workspace is paying for — *is* on all three
 * surfaces, as `workspace_stats.billing`, `GET /v1/stats` and
 * `ocmgr billing status`.
 */

import { isUtf8 } from 'node:buffer';
import {
  type BillingPolar,
  createCheckout,
  isPlanEventType,
  type PolarLike,
  PolarSignatureError,
  portalUrl,
  readWebhook,
} from '@ocmgr/auth';
import { CONTROL_SSO_DOMAINS_PREFIX } from '@ocmgr/auth/sso-routing';
import { type BillingWriter, planAccess, readBillingWorkspace, readPlan } from '@ocmgr/db';
import { Hono } from 'hono';
import { z } from 'zod';
import { CONTROL_SIGN_IN_PREFIX } from './control-sign-in.js';

const CheckoutInput = z.strictObject({ tier: z.enum(['starter', 'pro']) });

import { DEFAULT_MAX_BODY_BYTES, readJson, readWebhookBody } from './body.js';
import { ApiError, badRequest, forbidden } from './errors.js';
import type { ApiEnv, Principal, SessionPrincipalContext } from './principal.js';
import { requireScope } from './principal.js';
import type { ServerDeps } from './types.js';
import { rejectUnknownQuery, rejectUnreadBody } from './v1/query.js';

/**
 * Everything the routes need from the process. Absent from `ServerDeps` unless
 * `OCMGR_BILLING=polar`, which is what decides whether they are mounted.
 */
export interface BillingDeps {
  config: BillingPolar;
  /**
   * The owner-role handle on the four columns. Built by `packages/db`, because
   * the app role has no UPDATE privilege on them — see that package's
   * `billing.ts` for why the thing the gate protects must not be
   * writable by the code the gate guards.
   */
  writer: BillingWriter;
  /**
   * Polar. Injected rather than constructed here so the suite can drive the
   * whole surface — checkout, portal, webhook, reconcile — with three functions
   * and no network, which is what keeps CI from ever holding a Polar token.
   */
  client: PolarLike;
  /**
   * How long the gate reuses one workspace's answer, in milliseconds. Defaults
   * to `PLAN_CACHE_MS`; the suite sets it to 0 so that a plan written between
   * two requests is seen by the second one.
   */
  planCacheMs?: number;
}

/**
 * The webhook, mounted at the root beside the other inbound ones.
 *
 * Separate from the `/v1` router because it authenticates differently (a
 * signature, not a principal), is rate-limited differently (it is Polar, not a
 * customer's script) and must not be behind the billing gate it feeds.
 */
export function polarWebhookRouter(deps: ServerDeps & { billing: BillingDeps }): Hono<ApiEnv> {
  const app = new Hono<ApiEnv>();
  const maxBody = deps.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

  app.post('/webhooks/polar', async (c) => {
    const raw = await readWebhookBody(c, maxBody);
    // The provider verifier signs UTF-8 text. Only pass bytes it can decode losslessly.
    if (!isUtf8(raw)) throw badRequest('Webhook JSON must be valid UTF-8.');
    const headers: Record<string, string> = {};
    for (const [name, value] of c.req.raw.headers) headers[name.toLowerCase()] = value;

    // Directory requests share this signature scheme but cannot be billing deliveries.
    if (
      [CONTROL_SIGN_IN_PREFIX, CONTROL_SSO_DOMAINS_PREFIX, 'app-tenants:', 'app:'].some((prefix) =>
        (headers['webhook-id'] ?? '').startsWith(prefix),
      )
    )
      throw new ApiError('UNAUTHENTICATED', 'the webhook signature did not verify');
    let event: ReturnType<typeof readWebhook>;
    try {
      event = readWebhook(raw, headers, deps.billing.config);
    } catch (err) {
      if (err instanceof PolarSignatureError) {
        /*
         * The reason goes to the log, not to the body. This endpoint is
         * reachable by anyone who can reach the port, and a verification
         * message names how the signature was wrong — which is a hint to
         * whoever was guessing.
         */
        deps.requestLog?.('polar webhook rejected', {
          req_id: c.get('requestId'),
          error: err.message,
        });
        throw new ApiError(
          'UNAUTHENTICATED',
          'the webhook signature did not verify',
          deps.billing.config.forwardSecret !== undefined
            ? 'Check OCMGR_POLAR_FORWARD_SECRET against the control plane cell secret.'
            : 'Check POLAR_WEBHOOK_SECRET against the secret shown when the endpoint was created in Polar.',
        );
      }
      throw err;
    }

    /*
     * A delivery of a type we act on that the SDK cannot read.
     *
     * Its own message, not a field on the quiet one, because a request logger
     * has no levels and a distinct string is what an alert can match. Without
     * it, Polar renaming a field on `Subscription` could stop every plan change
     * while logging `polar webhook ignored`, just like a harmless benefit grant.
     */
    verifiedWebhook(c);
    if (!event.parsed && isPlanEventType(event.type)) {
      deps.requestLog?.('polar webhook unparsed', {
        req_id: c.get('requestId'),
        ws_id: event.workspaceId,
        polar_event: event.type,
        hint: 'the signature verified and @polar-sh/sdk could not read the payload; check the SDK version against Polar’s current schema',
      });
    }

    if (event.workspaceId === null || event.eventId === '') {
      // Signed, and about nothing here. See the header: not an error.
      deps.requestLog?.('polar webhook ignored', {
        req_id: c.get('requestId'),
        polar_event: event.type,
        parsed: event.parsed,
      });
      return c.json({ received: true, applied: false, ...(event.parsed ? {} : { parsed: false }) });
    }

    const { applied, ignoredChild } = await deps.billing.writer.applyPolarEvent({
      workspaceId: event.workspaceId,
      eventId: event.eventId,
      type: event.type,
      patch: event.patch,
      parsed: event.parsed,
    });
    deps.requestLog?.(
      ignoredChild ? 'polar webhook naming a child workspace ignored' : 'polar webhook',
      {
        req_id: c.get('requestId'),
        ws_id: event.workspaceId,
        polar_event: event.type,
        applied,
        parsed: event.parsed,
      },
    );
    /*
     * `parsed` is on the body only when it is `false`, which is Polar's own
     * delivery log saying what happened — the one place somebody debugging a
     * missing plan change looks before they have ours.
     */
    return c.json({ received: true, applied, ...(event.parsed ? {} : { parsed: false }) });
  });

  return app;
}

/**
 * `/v1/billing/checkout` and `/v1/billing/portal`.
 *
 * Mounted on the same `/v1` prefix as the tool-bound routes and after the same
 * `authenticate`, so a key and a session reach them the same way everything
 * else is reached — and deliberately *not* behind the billing gate, because
 * these are how a locked workspace stops being locked.
 */
export function billingRouter(deps: ServerDeps & { billing: BillingDeps }): Hono<ApiEnv> {
  const app = new Hono<ApiEnv>();

  app.post('/billing/checkout', requireScope('admin'), async (c) => {
    rejectUnknownQuery(c, []);
    const principal = requirePerson(c.get('principal'), 'start a checkout');
    const input = CheckoutInput.safeParse(
      await readJson(c, deps.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES),
    );
    if (!input.success)
      throw new ApiError(
        'USAGE',
        'Choose starter or pro for checkout',
        'Send {tier: "starter"} or {tier: "pro"}.',
      );
    await refuseChildBilling(deps, principal.workspaceId);
    await refuseSecondSubscription(deps, principal.workspaceId);
    const { url } = await createCheckout(deps.billing.client, deps.billing.config, {
      tier: input.data.tier,
      workspaceId: principal.workspaceId,
      // Back to the Billing screen. Polar appends its own parameters; the
      // screen re-reads `workspace_stats` rather than believing them, because
      // a success URL is a string in a browser's address bar and the
      // subscription is whatever the webhook said.
      //
      // Built from this instance's *configured* address and never from the
      // request, for the reason ADR 0009 gives about resource identifiers: a
      // URL assembled out of the `Host` a caller sent is a URL the caller
      // chose, and this one is handed to a third party to redirect a browser
      // to after a payment.
      successUrl: `${successBase(deps).replace(/\/$/, '')}/settings?billing=done`,
      // Prefills the checkout form. A session always supplies the email.
      email: principal.email,
    });
    return c.json({ url });
  });

  app.post('/billing/portal', requireScope('admin'), async (c) => {
    rejectUnknownQuery(c, []);
    const principal = requirePerson(c.get('principal'), 'open the billing portal');
    await refuseChildBilling(deps, principal.workspaceId);
    rejectUnreadBody(
      await readJson(c, deps.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES, { emptyIsAbsent: true }),
      [],
    );
    const { url } = await portalUrl(deps.billing.client, principal.workspaceId);
    return c.json({ url });
  });

  return app;
}

/**
 * One workspace, one subscription.
 *
 * `externalCustomerId` makes the second owner to reach the checkout the same
 * Polar *customer* as the first, which is what ADR 0018 bought Polar for — but
 * one customer may hold two subscriptions to one product, and two owners
 * clicking *Start trial* a minute apart would buy the community two of them.
 * Both name this workspace, both arrive as webhooks, and the customer is billed
 * twice for one thing while the columns describe whichever Polar touched last.
 *
 * So a workspace that is already `trialing` or `active` is refused here, with a
 * `409` naming the portal — the page where the card, the plan and cancellation
 * actually live, and the honest answer to every reason somebody has for opening
 * a second checkout. It is checked in the API rather than in `createCheckout`
 * because the answer is in this instance's database and `packages/auth`'s
 * billing module deliberately never reads one.
 *
 * The other three statuses are let through, and each for a reason. `none` has
 * never checked out. `canceled` is somebody re-subscribing, which is the point
 * of not deleting anything. `past_due` is a failed charge: Polar is retrying it
 * on the *existing* subscription, so a second one would be a second bill for
 * the same month — but the portal is where a card is fixed, and refusing the
 * checkout would leave a customer whose subscription Polar eventually gives up
 * on with no way back until it does. It is a checkout for a plan they are
 * already paying for; the portal is one click further on in the same screen.
 *
 * This is deliberately *not* the cached {@link PlanGate}. A ten-second-old
 * answer is right for a gate that runs on every write and wrong for a decision
 * made once per click, where the stale side of the window is a duplicate
 * subscription.
 */
async function refuseSecondSubscription(deps: ServerDeps, workspaceId: string): Promise<void> {
  const plan = await deps.db.tenant(workspaceId, (tx) => readPlan(tx));
  if (plan.status !== 'trialing' && plan.status !== 'active') return;
  /*
   * Except when the status has outlived the subscription it describes.
   * `plan_status` is what a *delivery* last said, and a delivery can be lost —
   * retries exhausted, a restart mid-backoff — so a trial that
   * ended a fortnight ago can still read `trialing` here until the nightly
   * reconcile notices. `planAccess` is the reading that knows: past
   * `plan_ends_at` + `GRACE_DAYS` it is `locked`. Refusing checkout then would
   * leave the workspace unable to write or renew until reconciliation runs,
   * while the portal has no subscription to repair.
   */
  if (planAccess(plan).state === 'locked') return;
  throw new ApiError(
    'CONFLICT',
    `this workspace already has a subscription (${plan.status})`,
    'Settings → Billing opens Polar’s customer portal, which is where the card, the plan and cancellation are; POST /v1/billing/portal returns the same link. Start a checkout again once the subscription has actually ended.',
  );
}

/**
 * The session behind an owner, or a 403 that names the fix.
 *
 * `requireScope('admin')` has already run, so the caller holds the rights; what
 * is left is whether they are a person. See this file's header for why that is
 * a separate question here.
 */
function requirePerson(principal: Principal, what: string): SessionPrincipalContext {
  if (principal.kind !== 'session') {
    throw forbidden(
      `an API key cannot ${what}`,
      'Sign in as an owner and use Settings → Billing; the checkout and the customer portal are pages somebody has to stand in front of.',
    );
  }
  return principal;
}

/**
 * Where Polar sends the browser back to.
 *
 * `publicUrl` when the deployment said what it is reachable at, and
 * `http://localhost` when it did not — the same fallback every OAuth identifier
 * takes in `app.ts`, and for the same reason. Never the request's own origin.
 */
function successBase(deps: ServerDeps): string {
  return deps.publicUrl ?? 'http://localhost';
}

async function refuseChildBilling(deps: ServerDeps, workspaceId: string) {
  const parent = await deps.db.tenant(workspaceId, readBillingWorkspace);
  if (parent)
    throw new ApiError(
      'CONFLICT',
      `this workspace is billed with ${parent.name}`,
      `Open ${parent.name}'s billing in Settings → Billing.`,
    );
}
