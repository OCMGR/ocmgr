/**
 * Shadow judgments (ADR 0035): what the instance judgment provider said
 * about a pair the matcher was looking at, and nothing that acts on it.
 *
 * Append-only like observations, and for the same reason: the row is a record
 * that somebody's model was asked a question on a particular day and gave a
 * particular number, and a calibration table computed from history somebody
 * edited is not a calibration table. The two writable columns are the erasure
 * pair (`state_hash`, `redacted_at`) — see `redactMember`, which clears the
 * hash of the evidence when the member it was about is erased, exactly as it
 * empties a review item's breakdown.
 *
 * `confidence` is nullable because a Noul answer does not carry one: TypeSafe
 * derives confidence from a probability distribution, and a yes/no question has
 * only the one number. A Score or a Choice asked here later would fill it.
 */
import { sql } from 'drizzle-orm';
import {
  check,
  doublePrecision,
  foreignKey,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { identities, workspaces } from './tables.js';
import { tenantPolicy, timestamptz, uuidPrimaryKey, workspaceIdColumn } from './tenant.js';

export const JUDGMENT_PROVIDERS = ['jev', 'fake'] as const;

export const judgments = pgTable(
  'judgments',
  {
    id: uuidPrimaryKey(),
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    /** The pair, ordered, so one pair is one row per question and run. */
    aIdentityId: uuid('a_identity_id').notNull(),
    bIdentityId: uuid('b_identity_id').notNull(),
    provider: text('provider').notNull(),
    /** The versioned model that answered, as the provider reported it. */
    model: text('model').notNull(),
    /**
     * The model the request named — a pinned version or an alias such as
     * `jev-latest` — as this instance spelled it. Beside `model` because the two
     * need not match even when pinned: the vendor reports its own spelling of
     * the version, and reuse under a pin is a question about what was *asked
     * for*. Null on legacy rows with no recorded request spelling.
     */
    requestedModel: text('requested_model'),
    /** Which question was asked, e.g. `same_person`. */
    question: text('question').notNull(),
    probability: doublePrecision('probability').notNull(),
    /** Null for a Noul; the provider does not derive one for a yes/no answer. */
    confidence: doublePrecision('confidence'),
    /** Hash of the state the answer was about; null once the member is erased. */
    stateHash: text('state_hash'),
    createdAt: timestamptz('created_at').notNull().defaultNow(),
    redactedAt: timestamptz('redacted_at'),
  },
  (t) => [
    tenantPolicy(),
    unique('judgments_workspace_id_id_key').on(t.workspaceId, t.id),
    foreignKey({
      name: 'judgments_a_identity_fk',
      columns: [t.workspaceId, t.aIdentityId],
      foreignColumns: [identities.workspaceId, identities.id],
    }),
    foreignKey({
      name: 'judgments_b_identity_fk',
      columns: [t.workspaceId, t.bIdentityId],
      foreignColumns: [identities.workspaceId, identities.id],
    }),
    index('judgments_pair_idx').on(t.workspaceId, t.aIdentityId, t.bIdentityId, t.createdAt.desc()),
    index('judgments_b_identity_idx').on(t.workspaceId, t.bIdentityId),
    /**
     * The newest answer from one provider to one question, asked under one
     * request spelling: what an alias meant the last time anybody asked
     * (`currentJudgmentModel`).
     *
     * `requested_model` is in the key so the lookup can seek to the newest
     * row for *this* alias without filtering a workspace's whole pinned
     * history. Each half is one seek: this index for `= alias`, the partial
     * one below for legacy rows with no recorded request spelling.
     */
    index('judgments_requested_newest_idx')
      .on(t.workspaceId, t.provider, t.question, t.requestedModel, t.createdAt.desc())
      .where(sql`requested_model is not null`),
    /**
     * The other half: legacy rows with no `requested_model`. Partial,
     * so it holds only those — a set nothing adds to — and a seek into it
     * needs no statistics to be the plan the planner prefers.
     */
    index('judgments_unrequested_newest_idx')
      .on(t.workspaceId, t.provider, t.question, t.createdAt.desc())
      .where(sql`requested_model is null`),
    check('judgments_pair_ordered', sql`a_identity_id < b_identity_id`),
    check('judgments_probability_range', sql`probability >= 0 and probability <= 1`),
    check(
      'judgments_confidence_range',
      sql`confidence is null or (confidence >= 0 and confidence <= 1)`,
    ),
    check('judgments_provider', sql`provider in ('jev','fake')`),
  ],
);

/**
 * Calls per workspace per UTC month, against the instance per-purpose allowance.
 *
 * Calls, not pairs: a batch of fifteen candidates is one call and one unit,
 * which is also how the provider prices it. `cap` is the snapshot the counter
 * was compared against, so an ops report can say what the limit was at the time
 * without reading the setting back.
 *
 * `refunded` counts the units handed back this month: a call the
 * provider never answered, or answered with a 5xx, gives its unit back under the
 * same row lock, and `calls` is already net of it. The counter is what lets an
 * operator reconcile `calls` against an invoice that bills attempts.
 */
export const judgmentUsage = pgTable(
  'judgment_usage',
  {
    workspaceId: workspaceIdColumn().references(() => workspaces.id),
    provider: text('provider').notNull(),
    purpose: text('purpose').notNull().default('match'),
    month: text('month').notNull(),
    calls: integer('calls').notNull().default(0),
    refunded: integer('refunded').notNull().default(0),
    cap: integer('cap').notNull().default(0),
    lastCallAt: timestamptz('last_call_at'),
  },
  (t) => [
    tenantPolicy(),
    primaryKey({ columns: [t.workspaceId, t.provider, t.month, t.purpose] }),
    check('judgment_usage_purpose', sql`purpose in ('match','tone')`),
    check('judgment_usage_positive', sql`calls >= 0 and cap >= 0`),
    check('judgment_usage_provider', sql`provider in ('jev','fake')`),
    check('judgment_usage_month', sql`month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'`),
  ],
);
