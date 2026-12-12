import { ORGANISATION_TOPICS } from '@ocmgr/pieces-host';

/** The tag name that makes somebody a team member however they signed up. */
export const TEAM_TAG = 'team';

/**
 * How long a rule must wait between test messages.
 *
 * `send_routing_test` posts into a customer's channel *on demand* — no ingest,
 * no matching, nothing to wait for — so an agent in a retry loop could send
 * thirty messages before anybody reads the first. A minute spaces retries
 * without a long wait for somebody fixing a channel id and trying again.
 */
export const ROUTING_TEST_COOLDOWN_SECONDS = 60;

/**
 * How many merges one call may undo.
 *
 * Not a paging limit — a bulk undo that only did the first two hundred of the
 * rows it counted would be worse than one that refused — but a ceiling on a
 * single transaction. Above it the caller is asked to narrow the window, which
 * is nearly always what they meant anyway.
 */
export const MAX_BULK_UNDO = 5_000;

// ---------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------

/**
 * The topics a member sink may subscribe to.
 *
 * A member sink writes *state*, and these events name a person whose state
 * can be restated. `activity.created` can fire a hundred thousand times on a
 * backfill and says nothing a CRM record can hold; `segment.member_entered`
 * is already a `member.updated` with
 * `changed: ['segments']`, so subscribing to both would upsert twice.
 */
export const SINK_TOPICS = [
  'member.created',
  'member.updated',
  'member.merged',
  'member.split',
  'member.redacted',
] as const;

/**
 * The other family, for a sink whose subject is a derived organisation.
 *
 * Three topics and no more, for `SINK_TOPICS`' reason said the other way round:
 * these are the events whose subject is a *company* whose state can be
 * restated. There is deliberately no `organisation.redacted` and no
 * `organisation.merged` — erasure reaches a company record through the people
 * it was derived from, and an organisation nobody is left in stops being
 * derived rather than being erased (ADR 0016, ADR 0031's amendment).
 */
export const SINK_ORGANISATION_TOPICS: readonly string[] = ORGANISATION_TOPICS;

/**
 * The most people one bulk call may change (ADR 0036, decision 5).
 *
 * Five hundred is two pages of the widest page any list here returns, and one
 * transaction's worth of audit rows that a person reading History can still
 * scroll. A bigger set is walked in chunks by the caller — the web's "select
 * all" does exactly that — so the cap bounds one call, never the set.
 */
export const BULK_MEMBER_LIMIT = 500;

/**
 * The `error` on an inbound receipt held back while its connection is stopped.
 * `inbound.ts` writes it, and resuming the connection
 * (`updateConnection`) finds the receipts to release by it.
 */
export const STOPPED_DELIVERY =
  'Connection stopped; processing will resume after the connection is active.';
