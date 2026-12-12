# Billing

OCMGR is Apache-2.0 and self-hosting it costs nothing but a Postgres. This page
is about the *hosted* instance: Starter and Pro, a fourteen-day trial with a card up
front, Polar as the merchant of record, and a gate that stops writes and never
stops reads.

**If you are self-hosting, none of this applies and none of it is running.**
`OCMGR_BILLING` is `off` by default: there is no `/webhooks/polar`, no
`/v1/billing/*`, no Billing section in Settings, no gate on any write and no
Polar client in the process. Settings → Usage still shows counts.

The decisions are ADR 0018 and
ADR 0034.

## Extra workspaces

An extra workspace shares the plan held by its billing parent. Creating from
another child still points to the same root: families are one level deep.
With `OCMGR_BILLING=polar`, a parent webhook updates the plan on every child
in the same transaction; nightly `billing.reconcile` also re-mirrors stored
plans to heal a child that missed an update. Polar customer and subscription
ids belong only to the parent. A Polar answer naming a child is logged and ignored.

Closed-day usage is submitted to the parent's Polar customer, with separate
idempotency keys and acknowledgements for each workspace, day and meter.
The allowance, usage cap and alert thresholds belong to the parent and apply
to the family's combined billable events. Alerts are claimed once per family
and sent to the parent's owners. Backfill remains free. `get_usage`
(`ocmgr usage`, `GET /v1/usage`) keeps its workspace-local counts; hosted
allowance, cap and alert fraction come from the parent. Each month's estimated
overage uses that month's family total and the parent's current allowance.
Its `family` field adds the current calendar month's totals and a workspace
split, parent first and then children by name. Its `state` reflects the family
cap. Workspace settings also report the effective cap and alert fraction. Change
usage limits on the parent; a child refuses these edits. `family`
is null for a standalone workspace or when billing is off.

Check the relationship with `get_workspace_settings` (`GET /v1/settings`):
`billingWorkspace` names the parent or is null for the plan holder.
`workspaceLimit` reports instance-wide `used` and `max`, or null when unlimited.
These facts are available on self-hosted instances too, where Usage continues
to show counts only. Managed cells set `OCMGR_MAX_WORKSPACES=3`; the first
workspace counts toward that limit.

`ocmgr billing status` and `GET /v1/stats` also report `billingWorkspace` when
billing is on. A child's `POST /v1/billing/checkout` or
`POST /v1/billing/portal` returns `409 CONFLICT`, names the parent, and directs
the owner to that parent's billing. These routes remain reachable when writes
are locked, so the billing explanation is available even on a lapsed plan.

## What a customer gets, and what happens when they stop paying

Starter and Pro each have a platform subscription, included events and metered
usage beyond the allowance. Both include unlimited seats, every connector,
sinks, destinations, REST, CLI, MCP and analytics. Pro has the larger allowance
and lower overage rate, as configured in Polar, plus the owner's support
channel. Enterprise RBAC is deferred. OIDC SSO is available on every plan; choosing Pro
does not enable additional access controls. There is no free hosted tier.

Prices, allowances and identifiers live in Polar and the environment. No price
or allowance is compiled into OCMGR. Checkout sends an explicit `tier` of
`starter` or `pro`. Existing subscribers change tier through the Polar portal;
the webhook and nightly reconciliation update `plan_tier`.

The subscription moves through five states, which is what `plan_status` holds:

| Status | What it means | Can the workspace write? |
|---|---|---|
| `none` | Never checked out. Every self-hosted install, and a hosted workspace before its first checkout. | No |
| `trialing` | Inside the fourteen days. Polar has the card; nothing has been charged. | Yes |
| `active` | Paying. | Yes |
| `past_due` | A charge failed and Polar is retrying. | Yes, for fourteen days from `plan_ends_at` |
| `canceled` | Cancelled, or the trial ended without a successful charge. | Yes, for fourteen days from `plan_ends_at` |

**Writes stop. Reads never do.** Past the grace window a workspace becomes
read-only: every `GET`, every search, every export and the whole web UI keep
working, for as long as the instance runs. Merges stop, review decisions stop,
tags and segments stop, pushes stop. Nothing is deleted for non-payment, ever,
and paying starts it again from where it stopped.

That holds on all four surfaces a customer can write through, and each is
tested: `/v1`, Common Room's `/community/v1`, their `/api/v2`, and
`/mcp/{workspace}` — the hosted MCP endpoint, with an API key or an OAuth
token. The first three are a middleware in front of the router; MCP asks the
same gate from inside its own handler, because whether a POST there writes at
all is the tool name in its body. `workspace_stats.billing.writes` is what an
agent should read before it reports a failure, and it means the same thing on
every one of them.

That is a deliberate product position rather than a technical accident. A
community identity graph is worth having because it accumulates years of
history; a graph that deletes itself over an unpaid invoice is one nobody can
afford to trust with those years. "You can always read and export what is
yours" is a promise this product can afford to make.

Two things it does not cover, and neither is reachable by a customer today.
`ocmgr ingest` is a terminal command with a `DATABASE_URL` — there is no
ingest route and no ingest tool yet (`run_backfill` is Phase 2) — so a hosted
workspace has no way to start one; when that tool lands it is a `/v1` write like
any other and the gate is already in front of it. And the routing jobs in the
queue are not gated, which matters only for activity ingested while the plan was
live: nothing new arrives for a locked workspace, so there is nothing for a rule
to route.

Four things work whatever the plan says, and each for a reason:

- **`POST /v1/api-keys` and `DELETE /v1/api-keys/{id}`.** A credential is how
  somebody leaves with their data. A gate that stopped them would be holding a
  community hostage. The same tools at `/mcp/{workspace}` (`revoke_api_key`)
  are exempt too: the endpoint asks the same question of the tool's route.
- **`POST /v1/billing/checkout` and `POST /v1/billing/portal`.** A lock whose
  key is behind the lock is not a lock. Both need `admin` **and a session** —
  an owner in a browser. An API key cannot reach either: what the portal returns
  is a link to the workspace's invoices, its billing address and a cancel
  button, and what the checkout returns is a card form opened in the workspace's
  name. That is the same line `POST /v1/api-keys` draws, and it costs nothing,
  because there is no headless way to type a card number either.
- **`DELETE /v1/events/subscriptions/{id}`.** Cancelling an agent's delivery
  stops a copy leaving the workspace, so it must stay possible after a lapse.
- **`POST /v1/members/{id}/erase` and `DELETE /community/v1/user/{email}`.**
  Erasure is owed to a third party (ADR 0016), not
  to us. It does not become optional because an invoice went unpaid.

A refused write is `402` with the usual envelope:

```json
{
  "error": {
    "code": "PAYMENT_REQUIRED",
    "message": "The subscription ended and the grace period has run out. Writing is paused; reading, search and export are not.",
    "hint": "Settings → Billing has the checkout and the customer portal. Reads, search and export keep working, and nothing is deleted.",
    "details": { "planStatus": "canceled", "planEndedAt": "2026-08-01" }
  }
}
```

## The trial, as Polar actually implements it

Verified at implementation, which is what ADR 0018 asked for:

- The trial is configured **on the product** — `trial_interval: day`,
  `trial_interval_count: 14` — not per checkout. OCMGR sends none of
  `allow_trial`, `trial_interval` or `trial_interval_count`, so changing what a
  customer is offered is a change in Polar rather than a deploy.
- **The card is collected up front.** Polar's words: it collects payment
  information at checkout and does not charge until the trial period ends. The
  subscription is `trialing` from the moment checkout completes, and
  `subscription.created` arrives then rather than at first payment.
- At the end of the trial Polar charges. Success → `active`. Failure →
  `past_due`, and Polar retries. Exhausted retries → `canceled`.
- **A product with no trial configured charges immediately.** OCMGR sends
  nothing about trials, so there is no code path that adds one: a product saved
  without a free trial takes the first payment at checkout, and the first thing
  the customer sees is a receipt rather than fourteen days. Nothing here can
  detect it — `subscription.created` arrives `active` instead of `trialing`,
  which is a legitimate state — so step 3 below is the check, and the sandbox
  walkthrough is where you see which one you configured.
- Polar's organisation settings have a **Prevent trial abuse** switch, which
  tracks trial redemptions by email address and payment-method fingerprint.
  Turn it on.

## Setting the product up in Polar

Once, in the sandbox first. Everything below is a human at a browser; there is
no API call that creates a Polar organisation, and there should not be.

1. Create an organisation at <https://sandbox.polar.sh>. The sandbox is a
   separate account from production, with separate tokens.
2. **Products → New product.** Create Starter and Pro, recurring monthly,
   in the currency you invoice in. Set each platform fee, metered prices and
   meter-credit benefits in Polar (see Usage below).
3. On the same form, set the **free trial** to 14 days. Do not skip this: a
   product with no trial charges at checkout, and OCMGR sends no trial
   settings of its own to override it.
4. Save both products; copy their IDs to `POLAR_PRODUCT_STARTER` and
   `POLAR_PRODUCT_PRO`. These must identify distinct products.
5. **Settings → Developers → New token.** An organisation access token with
   `products:read`, `checkouts:write`, `customer_sessions:write`,
   `subscriptions:read`, `customers:read`, `meters:read` and `events:write`. Copy it → `POLAR_ACCESS_TOKEN`.
   It is shown once. All seven: the scopes that make a checkout page open are
   not the ones the nightly reconcile and the webhook path need, and a token
   without `subscriptions:read` fails only at 03:17 in a log. `ocmgr doctor`'s
   `billing_polar` check asks Polar which of them the token actually has.
6. **Settings → Webhooks → Add endpoint.** URL
   `https://<your host>/webhooks/polar`, format **Raw**. Subscribe to
   `subscription.created`, `subscription.updated`, `subscription.active`,
   `subscription.canceled`, `subscription.uncanceled`, `subscription.past_due`,
   `subscription.revoked`, `order.created`, `order.paid`,
   `customer.state_changed` and `customer.updated`. Copy the signing secret →
   `POLAR_WEBHOOK_SECRET`. Also shown once. `customer.state_changed` is Polar's
   whole answer about one customer — every active subscription — and is read
   the way the nightly reconcile reads the list: our product's subscription in
   it is the plan; its *absence* is not read as a cancellation, because the
   cancellation event says that itself with the subscription attached.
7. **Settings → Subscriptions →** turn on *Prevent trial abuse*.

Subscribing to more topics than that list is harmless: a delivery OCMGR
does not model is verified, ignored and answered `200`, because refusing it
would make Polar retry it for a day.

## Configuring the instance

The following variables, all documented in `deploy/.env.example`:

```sh
OCMGR_BILLING=polar
POLAR_ACCESS_TOKEN=polar_oat_…
POLAR_WEBHOOK_SECRET=…
POLAR_PRODUCT_STARTER=…
POLAR_PRODUCT_PRO=…
POLAR_METER_EVENTS_IN=…
POLAR_METER_EVENTS_OUT=…
POLAR_SERVER=sandbox        # or production
```

Then check it, from the same shell the process will run in:

```sh
ocmgr doctor --json | jq '.checks[] | select(.name == "env")'
ocmgr billing status --json
```

`billing status` is the one to read. It reports the columns *and* whether
anything is enforcing them, which are two different facts:

```json
{
  "workspaceId": "…",
  "mode": "polar",
  "plan": { "status": "trialing", "endsAt": "2026-09-23T09:00:00.000Z", "customerId": "cus_…", "subscriptionId": "sub_…" },
  "gate": { "enforced": true, "writes": true, "state": "open", "writesStopAt": "2026-10-07T09:00:00.000Z" },
  "lastPolarEvent": { "type": "subscription.created", "receivedAt": "2026-09-09T09:00:12.000Z" }
}
```

A `polar` mode missing any of the four it cannot work without —
`POLAR_ACCESS_TOKEN`, `POLAR_WEBHOOK_SECRET`, `POLAR_PRODUCT_STARTER`, `POLAR_PRODUCT_PRO` — starts with
billing **off** and
says so on stderr rather than starting with a gate whose state it cannot
determine. An instance that cannot reach Polar should still serve the graph it
already has.

## The sandbox walkthrough

The one path worth walking end to end before a customer does. It needs a Polar
sandbox account, so it is not run in CI — the suites that *are* run drive the
same code with a Polar that answers from memory (`apps/api/test/billing.test.ts`).

Webhooks need a public HTTPS URL. For a local instance, `cloudflared tunnel
--url http://localhost:3000` gives you one; put that host in
`OCMGR_PUBLIC_URL` and in the Polar endpoint.

```sh
# 1. Where does this workspace stand?
ocmgr billing status --json          # → mode polar, plan none, gate locked

# 2. A write is refused, and says why.
curl -s -o /dev/null -w '%{http_code}\n' \
  -H "Authorization: Bearer ocmgr_live_…" -X POST \
  -H 'content-type: application/json' -d '{"name":"champion"}' \
  https://<host>/v1/tags                  # → 402

# 3. A read is not.
curl -s -o /dev/null -w '%{http_code}\n' \
  -H "Authorization: Bearer ocmgr_live_…" https://<host>/v1/members   # → 200
```

Then, in a browser, sign in as an owner and open **Settings → Billing → Start
the 14-day trial**. Polar's checkout asks for a card; use a
[test card](https://polar.sh/docs/integrate/sandbox) — `4242 4242 4242 4242`,
any future expiry, any CVC. Complete it, and:

```sh
ocmgr billing status --json          # → plan trialing, gate open
# The write from step 2 now returns 201.
```

To see the other end of it, cancel from **Manage subscription** (the Polar
customer portal), and watch `plan_status` become `canceled` with `plan_ends_at`
at the end of the paid period. Writes keep working for fourteen days from
there.

Polar's sandbox has no clock control, so the *end* of a trial is not something
you can watch. What you can test is the state it produces, by writing it
directly on a scratch instance:

```sh
psql "$DATABASE_URL" -c "update workspace_settings set plan_ends_at = now() - interval '20 days'"
ocmgr billing status --json          # → gate locked, writes false
```

### Two owners, two clicks

One Polar customer may hold two subscriptions to one product, so
`externalCustomerId` alone does not stop a community being billed twice: two
owners clicking *Start trial* a minute apart would buy two.

`POST /v1/billing/checkout` therefore refuses one. A workspace whose
`plan_status` is `trialing` or `active` gets `409 CONFLICT` and a hint naming
the customer portal, which is where the card, the plan and cancellation
actually live — the honest answer to every reason somebody has for opening a
second checkout. The other three statuses go through: `none` has never checked
out, `canceled` is somebody re-subscribing, and `past_due` is a failed charge
Polar is still retrying on the existing subscription, where refusing would
leave a customer with no way back until Polar gives up.

What is left is the window between two checkouts *completing*, which no code
here can close — `checkouts.create` is not a lock, and listing open checkouts
first (which needs `checkouts:read` on the token) narrows the race rather than
removing it. A duplicate that gets through is deterministic rather than a coin
toss: the writer orders two subscriptions by when Polar created them, so the
newer one wins and stays won, and the nightly reconcile converges on the same
answer.

## The founding-partner price

The build plan's Phase 2c onboards three to five workspaces at a founding
price. That is a **Polar discount**, not a second product and not a column
here: **Discounts → New discount**, percentage or fixed, `forever` duration,
with a code. Hand the code to the customer; Polar's checkout has a field for
it, and `allow_discount_codes` is on.

Doing it that way rather than with a cheaper product keeps one product id in
the environment, keeps every customer on one subscription shape, and means the
founding price is visible on the invoice rather than implied by which product
somebody happened to be sold.

`createCheckout` also takes a `discountId`, which `@polar-sh/sdk` 0.49 carries
on `CheckoutCreate` as `discount_id` — a discount applied without the customer
typing anything. Nothing sends one today: the route takes no body, deliberately,
so that a discount is a code somebody was given rather than a parameter anybody
with an owner's session can name.

## How it stays right when a webhook is lost

Two paths, and the second is why the first is allowed to be imperfect.

**The webhook** is the fast path. `POST /webhooks/polar` verifies a Standard
Webhooks signature over the raw bytes, resolves the workspace from the
customer's `external_id` (which *is* the workspace id — see below), and writes
the plan and a `polar_events` row in one transaction. It is idempotent on
Polar's own delivery id, so a retry finds the work done and changes nothing. A
bad signature is `401`; an event about a workspace that is not here, or of a
type OCMGR does not model, is `200` and ignored.

A delivery it cannot **parse** is a 200 as well, and is not the same thing. A
`subscription.updated` whose payload the pinned `@polar-sh/sdk` chokes on —
Polar renaming or dropping a required field — would otherwise stop every plan
change on the instance until the nightly reconcile, leaving one log line
identical to the one a benefit-grant event leaves. So an unreadable delivery of
a type OCMGR *acts on* (`subscription.*`, `order.*`, `customer.*`) keeps
its workspace, read straight out of the raw body, and is recorded in
`polar_events` with `parsed = false`, applied to nothing, logged as `polar
webhook unparsed` and answered `{"received": true, "parsed": false}`. The
column is on the ledger row and on what `lastPolarEvent()` returns, so the
answer to "did Polar tell us and we could not read it?" is one query rather
than a search through logs. It is never a non-2xx: a
signed delivery we cannot read is our bug, and making Polar retry it for a day
fixes none of it.

Two more things it checks, both because a webhook endpoint is a promise about
somebody else's system:

- **The product.** A Polar endpoint belongs to the *organisation*, not to a
  product, so every subscription the organisation ever sells arrives here. Only
  `POLAR_PRODUCT_STARTER` or `POLAR_PRODUCT_PRO` decides an OCMGR plan; a subscription to anything else
  the organisation sells is verified, ignored and answered `200`. Without that,
  an add-on sold later would grant OCMGR, and cancelling it would lock a
  workspace that is paying. **Orders are filtered the same way.** An order
  carries no status, so a foreign one moved nothing — but it left a
  `polar_events` row and a customer id, and that row is what `billing status`
  reports as "the last thing Polar said", which showed somebody hunting a
  missing payment an invoice for something else. The customer id is no loss:
  the nightly reconcile reads Polar's list filtered to our product and writes
  the customer of every subscription on it, so a workspace with a plan is
  healed anyway, and a workspace without one has no plan for a customer id to
  be about.
- **The order.** Deliveries are not ordered and a failed one is retried with
  backoff, so an event from twenty minutes ago can arrive after the one that
  superseded it. `plan_synced_at` holds Polar's own `modified_at` for the object
  each write came from, and a delivery describing an older state than the stored
  one is recorded and applied to nothing. The last write is the latest write,
  not the last one to arrive.
- **Which subscription the order is about.** `plan_synced_at` is one column for
  the workspace, and a customer can have two subscriptions: the one they left,
  modified *late* when it was revoked, and the one they moved to, created
  *early* and never modified since. Compared as a single clock the cancellation
  always wins, whichever way round the two arrive — `canceled` written over a
  live plan, a paying workspace locked out, and the nightly reconcile agreeing
  with it because it writes each subscription in turn through the same
  comparison. So the comparison is per subscription: `polar_subscription_id`
  says which subscription `plan_synced_at` is about, and a patch about a
  *different* one is judged by a different rule — the end of a subscription
  this workspace is not on is not news about this workspace's plan. A terminal
  status is dropped while the stored subscription is live; a live one is
  applied, because somebody is on it. `customer.state_changed` lands under the
  same rule: the subscription it carries is the one the customer is actually
  on.

**The nightly reconcile** is the slow one. `billing.reconcile` runs at 03:17,
asks Polar for every subscription on our product, and writes each answer to the
workspace its customer names. It reads *Polar's* list rather than our own rows,
which is what lets it heal the case a "refresh what we know about" job cannot
reach: a workspace whose very first webhook was the one that was lost has no
customer id here at all and would never be asked about.

So the failure mode of a lost delivery is "the banner is a few hours late",
not "a paying customer is locked out and nobody knows why".

It runs in whichever process has the worker — `ocmgr worker`, or
`ocmgr serve --embedded-worker`. On an instance with billing off the queue
is not created at all.

## The shape of it, for whoever changes it next

- **The customer is the workspace.** Every Polar call names the workspace id as
  `external_id`, so the second owner to reach the checkout lands on the same
  Polar customer as the first. This is *not* what `@polar-sh/better-auth` does
  — its checkout makes the signed-in **user** the customer and puts
  `referenceId` in the checkout metadata — which is why that plugin is not used
  here. `packages/auth/src/billing.ts` carries the full argument.
- **Five columns, and no more.** `plan_status`, `plan_ends_at`,
  `polar_customer_id`, `polar_subscription_id` and `plan_synced_at`, on
  `workspace_settings`. The fifth is not about the plan: it is Polar's
  `modified_at` for the object the other four were last written from, and it is
  what makes two deliveries that raced resolve rather than interleave. It is a
  clock *per subscription* rather than per workspace, and the subscription it
  is about is the fourth column — which is why ordering two subscriptions
  against each other needed a rule rather than a sixth column.
  Nothing about prices, intervals, seats or invoices is mirrored: those are
  Polar's and are read from Polar. That is what makes the vendor swappable, and
  what keeps a stale copy of somebody's billing out of our backups.
- **The app role cannot write them.** Migration 0036 revokes
  `ocmgr_app`'s table-wide UPDATE on `workspace_settings` and re-grants it
  column by column, leaving the billing ones out — including any column added
  afterwards, which is how `plan_synced_at` (migration 0038) is covered without
  a second grant. Nothing running inside `db.tenant()`
  can set `plan_status = 'active'`, whatever a bug above it does — otherwise
  the gate would be a check the thing it gates could switch off. The two
  writers hold the owner-role handle deliberately.
- **No card ever reaches this repository.** There is no card form, no card
  field and no card in any log. The checkout and the customer portal are
  Polar-hosted pages, and that is the whole reason a merchant of record was
  chosen.

| Where | What |
|---|---|
| `packages/auth/src/billing.ts` | Config, client, checkout, portal and subscription list; `polar-webhook.ts` shares the signature boundary with the control plane. |
| `packages/db/src/billing.ts` | The five columns, the ledger, the grace-window policy. |
| `apps/api/src/billing.ts` | `/webhooks/polar`, `/v1/billing/checkout`, `/v1/billing/portal`. |
| `apps/api/src/billing-gate.ts` | The 402, the three exemptions, and the one cached plan every surface asks. |
| `apps/api/src/mcp.ts` | The same gate on `/mcp/{workspace}`, asked from inside the handler. |
| `packages/cli/src/billing.ts` | Process wiring and the nightly reconcile. |
| `apps/web/src/screens/Billing.tsx` | Settings → Billing, and the banner. |

## What an agent can and cannot do

`workspace_stats.billing` reports the plan, whether anything is enforcing it,
and whether this workspace may currently write — on all three surfaces, as
`GET /v1/stats` and `ocmgr billing status`. Read it before reporting that
a write "failed": a 402 is a subscription that lapsed, not a bug, and the fix
is a person at Settings → Billing rather than a retry.

There is no tool for the checkout or the portal, and
`packages/mcp/src/parity.ts` carries the reason: what they return is a link to
a page with a card form on it. An agent has no browser and no card.

## Usage: data moved, not people counted

`ocmgr usage --json`, `GET /v1/usage`, the `get_usage` MCP tool and
Settings → Billing → Usage show this UTC calendar month and the previous one.
Self-host installations show the same counts under Settings → Usage with
`billing: off`; they have no usage limit or billing sync.

History comes in free through paged backfill, CSV and migration; webhooks and
pushes count from the first event. Bulk-load history with CSV, not the push
endpoint.

- `events_in`: newly inserted activity and observation rows. Everything a
  webhook or a push delivers counts from the first event, whether or not that
  source has ever finished a paged ingest. Everything a paged backfill or an
  import moves counts once that source's first complete ingest has finished.
  Duplicate inserts count nothing. The insertion day,
  rather than the source's historical activity time, determines the bucket.
- `events_out`: successful routing deliveries, successful direct cards,
  successful live sink deliveries and the first successful Outpost delivery of
  an outbound event to each destination. Failed and skipped attempts are free.
- `events_in_backfill`: a connection's first complete ingest, when what carried
  it was a paged backfill, a CSV or Slack-export import, or the Common Room
  migration. A historical source without a proven complete ingest stays free
  until one completes. A webhook or push source has no such window.
- `events_out_backfill`: sink backfill deliveries. Both backfill metrics are
  shown separately and are never submitted for billing.

Presence, polls that move no activity, reads (including SQL and MCP), matching,
profile and organisation recomputation, analytics refresh and BYO enrichment
are free. The transport copy in `inbound_events` is not a second incoming event.
Direct cards are counted from their successful-send audit record: `card_sends`
is a cooldown claim made before sending, so counting it would charge failures.
Destination successes are deduplicated from Outpost's delivery receipts.

Counts refresh at 00:40 and 12:40 UTC, recomputing three days. The Usage screen
shows freshness. `run_query` can query the tenant-filtered
`analytics.usage_days` view for older periods (25 months are retained).
`get_ops_status` exposes the latest rollup and billing submission timestamps.
Calendar-month estimates are informational: Polar owns invoice arithmetic and
subscription billing cycles. Its separate meter credits may produce a different
invoice from a combined calendar-month allowance estimate.

Upgrading the hosted environment replaces `POLAR_PRODUCT_ID` with the two
product variables. Set both before restarting, then run `ocmgr doctor --json`
and inspect `ocmgr billing status --json`. Existing subscribers retain access;
the owner must associate their product with the appropriate tier. A webhook
that changes tier clears cached credits until reconciliation reads that product.

## Set a usage cap

An owner can set the monthly **overage event** cap in Settings → Billing → Usage,
or through `set_workspace_settings`, `PATCH /v1/settings`, or:

```sh
ocmgr workspace settings set --usage-cap-events 10000 --usage-alert-fraction 0.8 --json
ocmgr usage --json
ocmgr workspace settings set --usage-cap-events null --json
```

The example is a customer's limit, not an included plan allowance or a price.
Zero allows only included usage; clearing the cap removes the limit.
Only owners/admin operators can change it. The default alert fraction is 0.8.

A cap counts events *beyond* your plan's included allowance, so it can only be
applied once that allowance has been read back from Polar. If it has not been —
our reconciliation has not run yet, or it failed — nothing is paused, and
`ocmgr usage` says `allowance: unknown` with a sentence explaining that the cap
will apply as soon as the plan is read. The cause of an unknown allowance is
ours and never anything you spent, so you are not stopped for it.

At the cap, activity ingest, routing sends, sink sends and new destination
publishes wait in the queue. They retry the cap check after 60 seconds without
spending their failure budget, and the wait doubles on each further deferral to
a fifteen-minute ceiling — a cap is lifted by a person or by the month turning
over, not by another minute passing. Scheduled polls do not wait in the queue:
a capped source is skipped and polled at its next scheduled time after the cap
lifts. Presence continues. Signed webhooks and generic
pushes still store a durable receipt and return `202` with
`usage_state: capped`. After the cap lifts, pending intake resumes; retained
receipts can also be recovered with `ocmgr inbound replay <id> --json`.
The normal 14-day transport retention still applies; a cap does not create a
new deletion path or extend that retention.

A plan that ended more than 30 days ago pauses the same work in the same way,
whatever the cap says: `plan_ends_at` plus 30 days, for any status except
`none`. Extra workspaces follow their root's plan. Unlike a usage cap, this
also pauses presence collection, queued migrations and enrichment, Slack card
edits and the independent MCP event fan-out. Webhooks still store their receipts,
and paying again resumes the held intake. A lapse alone sends no cap email.

Reads, SQL, exports, matching, tags, segments and the web UI remain available.
The usage cap never uses `402 PAYMENT_REQUIRED`. Raising or clearing it is
visible on the next job tick. Erasure deliveries bypass the pause; publishes
already accepted by Outpost may finish independently.

A sink test writes a billable record to the CRM or warehouse. At the cap,
`ocmgr sink test` and its REST and MCP equivalents return `CONFLICT`. Retry
the same request after the cap lifts. A fresh refusal leaves the test cooldown
available.

For a Claude routine destination, the minute sweep keeps ordinary event
deliveries pending while capped and picks them up after the cap lifts. A
delivery already queued checks the cap again before claiming a send. Erasure
notices and connection tests can still run. The worker sends every routine
delivery directly to Claude. These sends produce no Outpost receipt and add
nothing to `events_out`.

Each warning threshold and cap produces one audit entry and one email attempt
to each current owner per calendar month. Without SMTP the mailer logs it.
Claims commit before sending, so a crash in that gap may lose an email; the
audit and Usage screen still show the threshold. The meter refreshes twice a
day, so a cap can be exceeded between rollups; it is not a real-time money lock.


## Configure daily usage submission

Create two meters in Polar's sandbox, filtering the event **name** to exactly
`events_in` and `events_out` respectively, with **Sum** of the numeric metadata
property `count`. Copy their IDs into `POLAR_METER_EVENTS_IN` and
`POLAR_METER_EVENTS_OUT`. On **each** Starter and Pro product add one metered
price and one non-rollover meter-credit benefit for **each** meter. The owner
sets the prices and included quantities in Polar; the application creates none.
Use an organisation token with `meters:read` and `events:write` as well as the
billing scopes above. Meter IDs are configuration, not credentials that grant access.

`usage.sync` runs at 00:50 UTC after the 00:40 rollup, only with hosted billing.
It verifies both meters and both products before sending. Missing meter IDs,
wrong filters/aggregation, missing metered prices or credits stop submission;
reads, counts and existing tier billing continue. `doctor` reports missing IDs;
the sync job verifies the remote configuration. It also requires a successful
rollup in the current UTC day before submitting retained unbilled rows. If one
workspace fails, the job records its ID and the failed step, then continues with
the other workspaces. The job reports failure so its retry can submit the
remaining unacknowledged rows.

```sh
ocmgr doctor --json
ocmgr jobs ls --queue usage.sync --json
ocmgr jobs status --json
ocmgr usage --json
```

Check completed sync jobs and `usage.lastSyncAt` in job status. `billed_at` in
`analytics.usage_days` means Polar acknowledged the event, including an
idempotent duplicate; it does not mean an invoice was paid. `submitted_count`
is frozen before sending, so a retry after a lost acknowledgement uses the same
external ID and quantity even if the rollup changed. Daily counts remain the
current evidence; a difference from the submitted count requires operator
reconciliation in Polar, never an automatic second charge. Zero rows are
submitted too. Today and both backfill metrics are never submitted.

## Billing through the hosted control plane

For dedicated customer cells, the hosted control plane (private) receives
Polar at `https://login.ocmgr.com/webhooks/polar`. Map each Polar customer
`external_id` (workspace UUID) to its cell before enabling billing. The control
plane authenticates Polar and durably forwards the unchanged body with a per-cell
HMAC. Set `OCMGR_POLAR_FORWARD_SECRET` on the cell to the 64-character lowercase
hex secret printed once by `cells add` or `cells rotate-secret`.

With that variable set, the cell accepts only forwarded signatures and refuses
direct Polar signatures, even if `POLAR_WEBHOOK_SECRET` is also set. The cell
does not need `POLAR_WEBHOOK_SECRET`; unset the forward variable to retain the
existing direct-Polar mode. Product filtering, plan ordering, SDK parsing and
the cell ledger remain unchanged. The signature covers timestamp, delivery ID
and raw body, with a five-minute past/future tolerance. Retries retain the Polar
delivery ID and receive a fresh forward timestamp.

Checkout, customer portal, usage submission and reconciliation still run in each
cell and require their existing Polar access token and product configuration.
The control plane holds no subscription mirror and never decides a plan.
