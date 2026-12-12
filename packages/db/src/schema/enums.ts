/**
 * Postgres enums for the database schema.
 *
 * The value lists are copied from `@ocmgr/core`'s Zod enums rather than
 * imported so that `drizzle-kit generate` can load this file without core being
 * built. `test/enums.test.ts` asserts they stay identical; extend both together.
 */
import { pgEnum } from 'drizzle-orm/pg-core';

export const SOURCE_KINDS = [
  'self',
  'github',
  'slack',
  'discourse',
  'vanilla',
  'bevy',
  'gainsight-cc',
  'gradual',
  'bettermode',
  'circle',
  'flarum',
  'verint',
  'dev',
  'stackoverflow',
  'meetup',
  'luma',
  'discord',
  'generic',
  'csv',
  'enrichment',
] as const;

export const OBSERVATION_FIELDS = [
  'name',
  'handle',
  'email',
  'commit_email',
  'profile_url',
  'url',
  'xref',
  'xref_mention',
  'avatar_url',
  'avatar_hash',
  'avatar_kind',
  'bio',
  'company',
  'title',
  'location_city',
  'location_country',
  'joined_at',
  'employees',
  'github_org',
] as const;

export const ACTOR_TYPES = ['system', 'user', 'import', 'api', 'operator', 'scim'] as const;

export const BLOCKING_KEY_KINDS = [
  'email',
  'email_local',
  'handle_stem',
  'name_key',
  'name_phon',
  'avatar_band',
  'domain_name',
  'url',
] as const;

export const REVIEW_STATUSES = [
  'open',
  'skipped',
  'accepted',
  'rejected',
  'linked',
  'stale',
] as const;

export const MEMBER_STATUSES = ['active', 'tombstone'] as const;

/** Not in core (operational, not domain). */
export const CONNECTION_STATUSES = [
  'active',
  'paused',
  'error',
  'disconnected',
  'needs_reauth',
] as const;
/**
 * How a run reached the source. `webhook` and `poll` are the live paths: a
 * signed delivery, a push that said it was live, manual activity, and a
 * scheduled poll that began its own walk after the initial one completed (or a
 * piece trigger's poll). `backfill` is a walk somebody started, `import` a file
 * or migration, and `push` a generic or Common Room compatibility push that did
 * not say it was live: history. Tag-filtered routing reads the difference;
 * usage counts `poll` like `backfill`, and `push` like `webhook`, because a
 * push is movement whatever it carries (ADR 0034).
 */
export const INGEST_RUN_KINDS = ['backfill', 'webhook', 'import', 'poll', 'push'] as const;
export const INGEST_RUN_STATUSES = ['running', 'succeeded', 'failed', 'deferred'] as const;
export const MATCH_DECISION_KINDS = ['accept', 'reject', 'skip', 'bulk_accept', 'undo'] as const;
/**
 * A routing delivery's life. `skipped` is not a failure: it is a delivery the
 * rule matched and the connection could not carry — the bot is not in the
 * channel, or the token lost `chat:write` — recorded so the rule can say why
 * rather than silently posting nothing.
 */
export const DELIVERY_STATUSES = ['pending', 'sent', 'failed', 'skipped'] as const;

export const sourceKind = pgEnum('source_kind', SOURCE_KINDS);
export const observationField = pgEnum('observation_field', OBSERVATION_FIELDS);
export const actorType = pgEnum('actor_type', ACTOR_TYPES);
export const blockingKeyKind = pgEnum('blocking_key_kind', BLOCKING_KEY_KINDS);
export const reviewStatus = pgEnum('review_status', REVIEW_STATUSES);
export const memberStatus = pgEnum('member_status', MEMBER_STATUSES);
export const connectionStatus = pgEnum('connection_status', CONNECTION_STATUSES);
export const ingestRunKind = pgEnum('ingest_run_kind', INGEST_RUN_KINDS);
export const ingestRunStatus = pgEnum('ingest_run_status', INGEST_RUN_STATUSES);
export const matchDecisionKind = pgEnum('match_decision_kind', MATCH_DECISION_KINDS);
export const deliveryStatus = pgEnum('delivery_status', DELIVERY_STATUSES);
