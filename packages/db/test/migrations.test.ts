import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIGRATIONS_FOLDER, runMigrations } from '../src/migrate.js';
import { AUTH_TABLES } from '../src/schema/auth.js';
import {
  ACTOR_TYPES,
  BLOCKING_KEY_KINDS,
  CONNECTION_STATUSES,
  DELIVERY_STATUSES,
  INGEST_RUN_KINDS,
  INGEST_RUN_STATUSES,
  MATCH_DECISION_KINDS,
  MEMBER_STATUSES,
  OBSERVATION_FIELDS,
  REVIEW_STATUSES,
  SOURCE_KINDS,
} from '../src/schema/enums.js';
import { inboundStatus } from '../src/schema/inbound.js';
import { APP_ROLE, AUTH_ROLE, REDACTOR_ROLE } from '../src/tenant.js';
import { databaseUrl, freshDatabase, seedWorkspace, type TestDatabase } from './harness.js';

/**
 * Tables in `public` that are allowed to skip tenant RLS, and why.
 *
 * Everything else in the database belongs to exactly one workspace. These are
 * the ones that *decide* which workspace a request is in, so a policy on
 * `app.workspace_id` would either be circular (a session cannot be read to
 * discover the workspace it names if reading it needs that workspace already)
 * or wrong (a person is one person across the workspaces they belong to). The
 * boundary for them is a grant instead: `ocmgr_auth` reaches these and
 * nothing else, `ocmgr_app` reaches everything else and none of these, and
 * the two tests below check both halves. Migrations 0021 and 0026 argue it at
 * length.
 */
/**
 * The permissive policies that widen a read past one workspace, by name and by
 * the role they are granted to.
 *
 * Most exist because the read is the one that *finds* a workspace, so it
 * cannot name one. Each role's whole privilege in
 * the database is a column-scoped SELECT on the tables its policies are
 * attached to — `ocmgr_key_resolver` on `api_keys` (migration 0011), and
 * `ocmgr_sweeper` on event eligibility columns (migration 0037 and its expansions) and
 * five of `segments` (migrations 0049 and 0054), workspace IDs for vault
 * scanning (0058), and connection/workspace IDs for native webhooks (0060).
 * The member-search definer has its own non-login, column-scoped role so GIN
 * predicates can run before the explicit tenant filter under FORCE RLS.
 * Adding another policy is a design decision.
 */
const WIDE_POLICIES = new Map<string, string>([
  // Operations sweeps are limited to expired records and eligibility columns.
  ['workflow_steps.workflow_steps_old', '{ocmgr_sweeper}'],
  ['workflow_steps.workflow_steps_expired', '{ocmgr_sweeper}'],
  ['workflow_runs.workflow_runs_old', '{ocmgr_sweeper}'],
  ['workflow_runs.workflow_runs_expired', '{ocmgr_sweeper}'],
  ['workflow_dispatches.workflow_dispatches_old', '{ocmgr_sweeper}'],
  ['workflow_dispatches.workflow_dispatches_expired', '{ocmgr_sweeper}'],
  ['community_action_evidence.community_action_evidence_old', '{ocmgr_sweeper}'],
  ['community_action_evidence.community_action_evidence_expired', '{ocmgr_sweeper}'],
  ['community_action_subjects.community_action_subjects_old', '{ocmgr_sweeper}'],
  ['community_action_subjects.community_action_subjects_expired', '{ocmgr_sweeper}'],
  ['community_actions.community_actions_old', '{ocmgr_sweeper}'],
  ['community_actions.community_actions_expired', '{ocmgr_sweeper}'],
  ['gateway_policy_requests.gateway_policy_requests_old', '{ocmgr_sweeper}'],
  ['gateway_policy_requests.gateway_policy_requests_expired', '{ocmgr_sweeper}'],
  ['attention_notifications.attention_notifications_old', '{ocmgr_sweeper}'],
  ['attention_notifications.attention_notifications_expired', '{ocmgr_sweeper}'],
  ['attention_signals.attention_signals_old', '{ocmgr_sweeper}'],
  ['attention_signals.attention_signals_expired', '{ocmgr_sweeper}'],
  ['attention_items.attention_items_old', '{ocmgr_sweeper}'],
  ['attention_items.attention_items_expired', '{ocmgr_sweeper}'],
  // Bounded outbound ledger retention; restrictive policies enforce age.
  ['outbox_deliveries.outbox_deliveries_expired', '{ocmgr_sweeper}'],
  ['outbox_deliveries.outbox_deliveries_prune', '{ocmgr_sweeper}'],
  ['outbox_scans.outbox_scans_expired', '{ocmgr_sweeper}'],
  ['outbox_scans.outbox_scans_prune', '{ocmgr_sweeper}'],
  ['event_commits.ledger_retention_read', '{ocmgr_sweeper}'],
  ['routine_deliveries.ledger_retention_read', '{ocmgr_sweeper}'],
  ['deliveries.ledger_retention_read', '{ocmgr_sweeper}'],
  ['outbound_events.ledger_retention_delete', '{ocmgr_sweeper}'],
  ['outbound_publications.ledger_retention_delete', '{ocmgr_sweeper}'],
  ['event_commits.ledger_retention_delete', '{ocmgr_sweeper}'],
  ['destination_usage_receipts.ledger_retention_delete', '{ocmgr_sweeper}'],
  ['routine_destinations.routine_discovery', '{ocmgr_sweeper}'],
  ['routine_deliveries.routine_retention', '{ocmgr_sweeper}'],
  // ADR 0041: hand-sent notes, deleted seven days after the send.
  ['agent_member_sends.agent_member_sends_retention', '{ocmgr_sweeper}'],
  ['api_keys.api_key_resolution', '{ocmgr_key_resolver}'],
  // Fixed id-only search function enforces the tenant; app cannot assume this role.
  ['member_profiles.member_search_read', '{ocmgr_member_search}'],
  // Fixed id-only team-domain candidates (0345); the caller rechecks under RLS.
  ['observations.team_email_candidates_read', '{ocmgr_member_search}'],
  // ADR 0032: aggregate inputs only, never activity payloads.
  ['activity_events.activity_analytics_sweep', '{ocmgr_sweeper}'],
  ['outbound_events.outbound_event_sweep', '{ocmgr_sweeper}'],
  ['outbound_publications.outbound_publication_sweep', '{ocmgr_sweeper}'],
  ['destination_holds.destination_holds_sweep', '{ocmgr_sweeper}'],
  ['destination_holds.destination_holds_retention', '{ocmgr_sweeper}'],
  ['destination_held_deliveries.destination_held_retention_read', '{ocmgr_sweeper}'],
  ['destination_held_deliveries.destination_held_retention_delete', '{ocmgr_sweeper}'],
  ['mcp_subscriptions.mcp_subscription_sweep', '{ocmgr_sweeper}'],
  ['mcp_event_deliveries.mcp_delivery_sweep', '{ocmgr_sweeper}'],
  ['mcp_event_deliveries.mcp_delivery_retention', '{ocmgr_sweeper}'],
  ['mcp_principal_tenants.mcp_principal_sweep', '{ocmgr_sweeper}'],
  ['tool_idempotency.tool_idempotency_sweep_read', '{ocmgr_sweeper}'],
  ['tool_idempotency.tool_idempotency_sweep_delete', '{ocmgr_sweeper}'],
  // ADR 0047: id/created_at only, then DELETE of journal rows older than 30 days.
  ['ephemeral_refs.ephemeral_refs_sweep_read', '{ocmgr_sweeper}'],
  ['ephemeral_refs.ephemeral_refs_sweep_delete', '{ocmgr_sweeper}'],
  ['act_journal.act_journal_sweep_read', '{ocmgr_sweeper}'],
  ['act_journal.act_journal_sweep_delete', '{ocmgr_sweeper}'],
  ['workspace_settings.events_delivery_sweep', '{ocmgr_sweeper}'],
  ['usage_days.billing_family_read', '{ocmgr_sweeper}'],
  // ADR 0057: receipt keys/clock only; DELETE strictly after 90 days.
  ['destination_usage_receipts.usage_receipt_sweep', '{ocmgr_sweeper}'],
  ['destination_usage_receipts.usage_receipt_retention', '{ocmgr_sweeper}'],
  ['sinks.sink_recovery', '{ocmgr_sweeper}'],
  ['segments.segment_sweep', '{ocmgr_sweeper}'],
  ['organisation_sets.organisation_sets_sweep', '{ocmgr_sweeper}'],
  // ADR 0045: which workspaces have profiles waiting on a `crmClears` change.
  ['crm_clear_rebuilds.crm_clear_rebuilds_sweep', '{ocmgr_sweeper}'],
  // ADR 0036: which workspaces have a live segment routing rule (migration 0097).
  ['routing_rules.routing_segment_sweep', '{ocmgr_sweeper}'],
  ['workspaces.vault_workspace_sweep', '{ocmgr_sweeper}'],
  ['connections.native_webhook_lookup', '{ocmgr_sweeper}'],
  // ADR 0026: which connection holds an instance app's installation.
  ['instance_app_installations.instance_app_routing', '{ocmgr_sweeper}'],
  ['inbound_events.inbound_recovery', '{ocmgr_sweeper}'],
  ['enrichment_requests.enrichment_recovery', '{ocmgr_sweeper}'],
  ['piece_states.pieces_recovery', '{ocmgr_sweeper}'],
  ['presence_sources.presence_recovery', '{ocmgr_sweeper}'],
  ['migration_runs.migration_recovery', '{ocmgr_sweeper}'],
  ['migration_pages.migration_page_expiry', '{ocmgr_sweeper}'],
  ['inbound_events.inbound_retention', '{ocmgr_sweeper}'],
  // Five columns of the receipts, then DELETE of a settled,
  // undelivered receipt more than 30 days old (migration 0092).
  ['sink_event_receipts.sink_receipt_sweep', '{ocmgr_sweeper}'],
  ['sink_event_receipts.sink_receipt_retention', '{ocmgr_sweeper}'],
  ['sink_deliveries.sink_delivery_retention_read', '{ocmgr_sweeper}'],
  ['sink_deliveries.sink_delivery_retention_delete', '{ocmgr_sweeper}'],
  // ADR 0026: id/expiry only, then DELETE strictly more than 30 days after expiry.
  ['oauth_states.oauth_retention_scan', '{ocmgr_sweeper}'],
  ['oauth_states.oauth_retention', '{ocmgr_sweeper}'],
  // The operator's instance judgment totals, counters only
  // (migration 0152); no judgment, pair or payload column is granted.
  ['judgment_usage.judgment_usage_totals', '{ocmgr_sweeper}'],
  // ADR 0046: a redirect resolves (host, slug) before a workspace is known,
  // and a slug is unique across the instance. Hosts, slugs, targets and UTMs
  // only (migration 0235); never a note, a recipient, a click or attribution.
  ['link_hosts.link_resolution', '{ocmgr_sweeper}'],
  ['link_slugs.link_resolution', '{ocmgr_sweeper}'],
  ['tracked_links.link_resolution', '{ocmgr_sweeper}'],
  // ADR 0046 retention (migration 0236): anonymous clicks past 13 months only,
  // eight columns, never a referrer, token or identity; then insert-only daily
  // totals for days that closed before the cutoff.
  ['link_clicks.link_click_compaction_scan', '{ocmgr_sweeper}'],
  ['link_clicks.link_click_compaction', '{ocmgr_sweeper}'],
  ['link_click_days.link_click_days_compaction', '{ocmgr_sweeper}'],
]);

const RLS_ALLOWLIST = new Map<string, string>([
  [
    'auth_scim_managed_connection',
    'SCIM bearer resolution precedes tenant selection; auth-role only (ADR 0050)',
  ],
  [
    'auth_scim_managed_credential',
    'SCIM bearer resolution precedes tenant selection; auth-role only (ADR 0050)',
  ],
  [
    'auth_scim_managed_connection_event',
    'SCIM bearer resolution precedes tenant selection; auth-role only (ADR 0050)',
  ],
  [
    'auth_scim_connection_binding',
    'SCIM bearer resolution precedes tenant selection; auth-role only (ADR 0050)',
  ],
  [
    'auth_scim_identity_tombstone',
    'SCIM bearer resolution precedes tenant selection; auth-role only (ADR 0050)',
  ],
  [
    'auth_scim_subject',
    'SCIM bearer resolution precedes tenant selection; auth-role only (ADR 0050)',
  ],
  ['auth_scim_user', 'SCIM bearer resolution precedes tenant selection; auth-role only (ADR 0050)'],
  [
    'auth_scim_projection_grant',
    'SCIM bearer resolution precedes tenant selection; auth-role only (ADR 0050)',
  ],
  [
    'auth_scim_group',
    'SCIM bearer resolution precedes tenant selection; auth-role only (ADR 0050)',
  ],
  [
    'auth_scim_group_member',
    'SCIM bearer resolution precedes tenant selection; auth-role only (ADR 0050)',
  ],

  ['auth_user', 'one row per person across every workspace they belong to'],
  ['auth_session', 'read before the workspace is known; it is what names one'],
  ['auth_account', 'a linked credential belongs to the user, not to a workspace'],
  ['auth_verification', 'a magic-link token, redeemed before sign-in'],
  ['auth_organization', 'it is the workspace list; `id` is a `workspaces.id`'],
  ['auth_member', 'the join table the workspace picker reads'],
  ['auth_invitation', 'addressed to somebody who is not a member yet'],
  ['auth_passkey', 'WebAuthn credentials precede tenant resolution (ADR 0051)'],
  ['auth_user_image', 'a person has one photo across every workspace they belong to'],
  ['auth_two_factor', 'Factors belong to a person before tenant resolution (ADR 0051)'],
  ['auth_sso_provider', 'OIDC provider routing precedes tenant resolution (ADR 0050)'],
  [
    'auth_enterprise_client',
    'workspace confidential client registration before tenant resolution (ADR 0056)',
  ],
  ['auth_enterprise_grant', 'durable pre-tenant enterprise grant state (ADR 0056)'],
  ['auth_trusted_issuer', 'workspace IdP trust resolved before token issuance (ADR 0056)'],
  ['auth_trusted_issuer_jti', 'single-use assertion receipts before tenant resolution (ADR 0056)'],
  ['auth_sso_domain', 'verified domain routing precedes tenant resolution (ADR 0050)'],
  ['auth_jwks', 'the signing keys behind /auth/jwks; no workspace signs a token'],
  ['auth_oauth_client', 'Claude.ai is one client for every workspace it reaches'],
  ['auth_oauth_resource', 'one row per workspace, but read before a token exists'],
  ['auth_oauth_client_resource', 'which client may ask for which workspace'],
  ['auth_oauth_refresh_token', 'the token is what names the workspace, in `aud`'],
  ['auth_oauth_access_token', 'the token is what names the workspace, in `aud`'],
  ['auth_oauth_consent', 'a grant spans the person, not the tenant'],
  ['auth_oauth_client_assertion', 'a spent client assertion id and its expiry'],
]);

/** Tables that carry no `workspace_id` and are not reachable by the app role. */
const NON_TENANT = new Set(RLS_ALLOWLIST.keys());

/**
 * The schema names them, the allowlist excuses them, and `isolation.test.ts`
 * skips them. Three lists, one fact — so the schema is the one that decides.
 */
if ([...NON_TENANT].sort().join(',') !== [...AUTH_TABLES].sort().join(',')) {
  throw new Error(
    `RLS_ALLOWLIST and schema.AUTH_TABLES disagree: [${[...NON_TENANT]}] vs [${[...AUTH_TABLES]}]`,
  );
}

const journal = JSON.parse(
  readFileSync(join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8'),
) as { entries: { idx: number; when: number; tag: string }[] };

/**
 * The list itself, before anything is asked of the database.
 *
 * Naming each wide policy here makes additions explicit: each entry must
 * identify which policy, on which table, for which role. A prose count alone
 * cannot enforce that boundary.
 */
it('widens the tenant boundary only in the explicitly named places', () => {
  expect(WIDE_POLICIES).toEqual(
    new Map([
      // Operations sweeps are limited to expired records and eligibility columns.
      ['workflow_steps.workflow_steps_old', '{ocmgr_sweeper}'],
      ['workflow_steps.workflow_steps_expired', '{ocmgr_sweeper}'],
      ['workflow_runs.workflow_runs_old', '{ocmgr_sweeper}'],
      ['workflow_runs.workflow_runs_expired', '{ocmgr_sweeper}'],
      ['workflow_dispatches.workflow_dispatches_old', '{ocmgr_sweeper}'],
      ['workflow_dispatches.workflow_dispatches_expired', '{ocmgr_sweeper}'],
      ['community_action_evidence.community_action_evidence_old', '{ocmgr_sweeper}'],
      ['community_action_evidence.community_action_evidence_expired', '{ocmgr_sweeper}'],
      ['community_action_subjects.community_action_subjects_old', '{ocmgr_sweeper}'],
      ['community_action_subjects.community_action_subjects_expired', '{ocmgr_sweeper}'],
      ['community_actions.community_actions_old', '{ocmgr_sweeper}'],
      ['community_actions.community_actions_expired', '{ocmgr_sweeper}'],
      ['gateway_policy_requests.gateway_policy_requests_old', '{ocmgr_sweeper}'],
      ['gateway_policy_requests.gateway_policy_requests_expired', '{ocmgr_sweeper}'],
      ['attention_notifications.attention_notifications_old', '{ocmgr_sweeper}'],
      ['attention_notifications.attention_notifications_expired', '{ocmgr_sweeper}'],
      ['attention_signals.attention_signals_old', '{ocmgr_sweeper}'],
      ['attention_signals.attention_signals_expired', '{ocmgr_sweeper}'],
      ['attention_items.attention_items_old', '{ocmgr_sweeper}'],
      ['attention_items.attention_items_expired', '{ocmgr_sweeper}'],
      ['outbox_deliveries.outbox_deliveries_expired', '{ocmgr_sweeper}'],
      ['outbox_deliveries.outbox_deliveries_prune', '{ocmgr_sweeper}'],
      ['outbox_scans.outbox_scans_expired', '{ocmgr_sweeper}'],
      ['outbox_scans.outbox_scans_prune', '{ocmgr_sweeper}'],
      ['event_commits.ledger_retention_read', '{ocmgr_sweeper}'],
      ['routine_deliveries.ledger_retention_read', '{ocmgr_sweeper}'],
      ['deliveries.ledger_retention_read', '{ocmgr_sweeper}'],
      ['outbound_events.ledger_retention_delete', '{ocmgr_sweeper}'],
      ['outbound_publications.ledger_retention_delete', '{ocmgr_sweeper}'],
      ['event_commits.ledger_retention_delete', '{ocmgr_sweeper}'],
      ['destination_usage_receipts.ledger_retention_delete', '{ocmgr_sweeper}'],
      ['routine_destinations.routine_discovery', '{ocmgr_sweeper}'],
      ['routine_deliveries.routine_retention', '{ocmgr_sweeper}'],
      ['agent_member_sends.agent_member_sends_retention', '{ocmgr_sweeper}'],
      ['api_keys.api_key_resolution', '{ocmgr_key_resolver}'],
      // Fixed id-only search function enforces the tenant; app cannot assume this role.
      ['member_profiles.member_search_read', '{ocmgr_member_search}'],
      // Fixed id-only team-domain candidates (0345); the caller rechecks under RLS.
      ['observations.team_email_candidates_read', '{ocmgr_member_search}'],
      // ADR 0032: aggregate inputs only, never activity payloads.
      ['activity_events.activity_analytics_sweep', '{ocmgr_sweeper}'],
      ['outbound_events.outbound_event_sweep', '{ocmgr_sweeper}'],
      ['outbound_publications.outbound_publication_sweep', '{ocmgr_sweeper}'],
      ['destination_holds.destination_holds_sweep', '{ocmgr_sweeper}'],
      ['destination_holds.destination_holds_retention', '{ocmgr_sweeper}'],
      ['destination_held_deliveries.destination_held_retention_read', '{ocmgr_sweeper}'],
      ['destination_held_deliveries.destination_held_retention_delete', '{ocmgr_sweeper}'],
      ['mcp_subscriptions.mcp_subscription_sweep', '{ocmgr_sweeper}'],
      ['mcp_event_deliveries.mcp_delivery_sweep', '{ocmgr_sweeper}'],
      ['mcp_event_deliveries.mcp_delivery_retention', '{ocmgr_sweeper}'],
      ['mcp_principal_tenants.mcp_principal_sweep', '{ocmgr_sweeper}'],
      ['tool_idempotency.tool_idempotency_sweep_read', '{ocmgr_sweeper}'],
      ['tool_idempotency.tool_idempotency_sweep_delete', '{ocmgr_sweeper}'],
      // ADR 0047: only the restricted sweeper can prune expired journal rows.
      ['ephemeral_refs.ephemeral_refs_sweep_read', '{ocmgr_sweeper}'],
      ['ephemeral_refs.ephemeral_refs_sweep_delete', '{ocmgr_sweeper}'],
      ['act_journal.act_journal_sweep_read', '{ocmgr_sweeper}'],
      ['act_journal.act_journal_sweep_delete', '{ocmgr_sweeper}'],
      ['workspace_settings.events_delivery_sweep', '{ocmgr_sweeper}'],
      ['usage_days.billing_family_read', '{ocmgr_sweeper}'],
      // ADR 0057: receipt keys/clock only; DELETE strictly after 90 days.
      ['destination_usage_receipts.usage_receipt_sweep', '{ocmgr_sweeper}'],
      ['destination_usage_receipts.usage_receipt_retention', '{ocmgr_sweeper}'],
      ['sinks.sink_recovery', '{ocmgr_sweeper}'],
      ['segments.segment_sweep', '{ocmgr_sweeper}'],
      ['organisation_sets.organisation_sets_sweep', '{ocmgr_sweeper}'],
      ['crm_clear_rebuilds.crm_clear_rebuilds_sweep', '{ocmgr_sweeper}'],
      ['routing_rules.routing_segment_sweep', '{ocmgr_sweeper}'],
      ['workspaces.vault_workspace_sweep', '{ocmgr_sweeper}'],
      ['connections.native_webhook_lookup', '{ocmgr_sweeper}'],
      // ADR 0026: which connection holds an instance app's installation.
      ['instance_app_installations.instance_app_routing', '{ocmgr_sweeper}'],
      ['inbound_events.inbound_recovery', '{ocmgr_sweeper}'],
      ['enrichment_requests.enrichment_recovery', '{ocmgr_sweeper}'],
      ['piece_states.pieces_recovery', '{ocmgr_sweeper}'],
      ['presence_sources.presence_recovery', '{ocmgr_sweeper}'],
      ['migration_runs.migration_recovery', '{ocmgr_sweeper}'],
      ['migration_pages.migration_page_expiry', '{ocmgr_sweeper}'],
      ['inbound_events.inbound_retention', '{ocmgr_sweeper}'],
      // Five columns of the receipts, then DELETE of a settled,
      // undelivered receipt more than 30 days old (migration 0092).
      ['sink_event_receipts.sink_receipt_sweep', '{ocmgr_sweeper}'],
      ['sink_event_receipts.sink_receipt_retention', '{ocmgr_sweeper}'],
      ['sink_deliveries.sink_delivery_retention_read', '{ocmgr_sweeper}'],
      ['sink_deliveries.sink_delivery_retention_delete', '{ocmgr_sweeper}'],
      ['oauth_states.oauth_retention_scan', '{ocmgr_sweeper}'],
      ['oauth_states.oauth_retention', '{ocmgr_sweeper}'],
      ['judgment_usage.judgment_usage_totals', '{ocmgr_sweeper}'],
      ['link_hosts.link_resolution', '{ocmgr_sweeper}'],
      ['link_slugs.link_resolution', '{ocmgr_sweeper}'],
      ['tracked_links.link_resolution', '{ocmgr_sweeper}'],
      ['link_clicks.link_click_compaction_scan', '{ocmgr_sweeper}'],
      ['link_clicks.link_click_compaction', '{ocmgr_sweeper}'],
      ['link_click_days.link_click_days_compaction', '{ocmgr_sweeper}'],
    ]),
  );
});

describe.skipIf(databaseUrl() === null)('migrations', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase({ migrationsFolder: MIGRATIONS_FOLDER });
  });
  afterAll(async () => {
    await t?.close();
  });

  it('apply from scratch as a non-superuser owner and are idempotent', async () => {
    // Already applied once by the harness; a second run must add nothing.
    await runMigrations(t.pool);
    const { rows } = await t.superuser.query<{ n: number }>(
      'select count(*)::int as n from drizzle.__drizzle_migrations',
    );
    expect(rows[0]?.n).toBe(journal.entries.length);
    const owner = await t.superuser.query<{ tableowner: string }>(
      "select distinct tableowner from pg_tables where schemaname = 'public'",
    );
    expect(owner.rows.map((r) => r.tableowner)).toEqual(['ocmgr_migrator']);
  });

  /**
   * The migrator applies everything whose journal `when` is newer than the last
   * applied one, so a journal that is out of step with the folder — or that
   * ever goes backwards — silently skips migrations rather than failing.
   */
  it('the journal lists every migration file, in strictly increasing order', () => {
    const files = readdirSync(MIGRATIONS_FOLDER)
      .filter((f) => f.endsWith('.sql'))
      .map((f) => f.replace(/\.sql$/, ''))
      .sort();
    expect(journal.entries.map((e) => e.tag).sort()).toEqual(files);
    expect(journal.entries.map((e) => e.idx)).toEqual(journal.entries.map((_, i) => i));
    const whens = journal.entries.map((e) => e.when);
    expect(whens).toEqual([...whens].sort((a, b) => a - b));
    expect(new Set(whens).size).toBe(whens.length);
  });

  /**
   * `test/enums.test.ts` checks the two *TypeScript* lists against each other;
   * this checks the live type. A later value is added by an `ALTER TYPE …
   * ADD VALUE` that drizzle-kit writes with a `BEFORE`/`AFTER` clause, and
   * dropping that clause appends instead — an order drift no snapshot diff can
   * see, because `drizzle-kit generate` compares the schema to its own snapshot
   * and never to a database. Enum order is what `order by` on an enum column
   * means, so pin it here where a real Postgres is available.
   */
  const DECLARED_ENUMS: Record<string, readonly string[]> = {
    source_kind: SOURCE_KINDS,
    observation_field: OBSERVATION_FIELDS,
    blocking_key_kind: BLOCKING_KEY_KINDS,
    review_status: REVIEW_STATUSES,
    actor_type: ACTOR_TYPES,
    member_status: MEMBER_STATUSES,
    connection_status: CONNECTION_STATUSES,
    ingest_run_kind: INGEST_RUN_KINDS,
    ingest_run_status: INGEST_RUN_STATUSES,
    match_decision_kind: MATCH_DECISION_KINDS,
    delivery_status: DELIVERY_STATUSES,
    inbound_status: inboundStatus.enumValues,
  };

  it.each(Object.keys(DECLARED_ENUMS))(
    'the live %s enum is in the order the schema declares',
    async (name) => {
      const declared = DECLARED_ENUMS;
      const { rows } = await t.superuser.query<{ enumlabel: string }>(
        'select enumlabel from pg_enum where enumtypid = $1::regtype order by enumsortorder',
        [name],
      );
      expect(rows.map((r) => r.enumlabel)).toEqual([...(declared[name] as readonly string[])]);
    },
  );

  /** …and no enum escapes that check by simply not being listed above. */
  it('every enum in the database is one the schema declares', async () => {
    const { rows } = await t.superuser.query<{ typname: string }>(
      "select typname from pg_type where typtype = 'e' and typnamespace = 'public'::regnamespace order by 1",
    );
    expect(rows.map((r) => r.typname)).toEqual(Object.keys(DECLARED_ENUMS).sort());
  });

  it('installs pg_trgm, unaccent and pgcrypto', async () => {
    const { rows } = await t.superuser.query<{ extname: string }>(
      "select extname from pg_extension where extname in ('pg_trgm','unaccent','pgcrypto') order by 1",
    );
    expect(rows.map((r) => r.extname)).toEqual(['pg_trgm', 'pgcrypto', 'unaccent']);
  });

  it('every public table has forced RLS and a tenant_isolation policy on the GUC', async () => {
    const { rows } = await t.superuser.query<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
      has_ws: boolean;
      policies: {
        policyname: string;
        roles: string;
        permissive: string;
        qual: string | null;
        check: string | null;
      }[];
    }>(`
      select c.relname, c.relrowsecurity, c.relforcerowsecurity,
        exists (select 1 from pg_attribute a
                where a.attrelid = c.oid and a.attname = 'workspace_id' and not a.attisdropped) as has_ws,
        coalesce((select json_agg(json_build_object(
                    'policyname', p.policyname, 'roles', p.roles::text,
                    'permissive', p.permissive,
                    'qual', p.qual, 'check', p.with_check))
                  from pg_policies p
                  where p.schemaname = n.nspname and p.tablename = c.relname), '[]') as policies
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('r', 'p')
      order by c.relname`);
    expect(rows.length).toBeGreaterThanOrEqual(18);
    // An allowlist entry for a table that no longer exists is a reason nobody
    // will ever read again, and it would silently excuse a future table that
    // happens to be given the same name.
    const present = new Set(rows.map((r) => r.relname));
    expect([...RLS_ALLOWLIST.keys()].filter((t) => !present.has(t))).toEqual([]);
    for (const r of rows) {
      if (RLS_ALLOWLIST.has(r.relname)) continue;
      expect(r.relrowsecurity, `${r.relname} ENABLE RLS`).toBe(true);
      expect(r.relforcerowsecurity, `${r.relname} FORCE RLS`).toBe(true);
      expect(r.policies.length, `${r.relname} policies`).toBeGreaterThanOrEqual(1);
      const column = r.relname === 'workspaces' ? 'id' : 'workspace_id';
      if (r.relname !== 'workspaces') expect(r.has_ws, `${r.relname} workspace_id`).toBe(true);
      const isolation = r.policies.filter((p) => p.policyname === 'tenant_isolation');
      expect(isolation.length, `${r.relname} tenant_isolation`).toBe(1);
      for (const p of isolation) {
        // The isolation policy is for everyone, and it is the GUC or nothing.
        expect(p.roles, `${r.relname} tenant_isolation roles`).toBe('{public}');
        for (const q of [p.qual, p.check]) {
          expect(q, `${r.relname} policy`).toMatch(`current_setting('app.workspace_id'`);
          expect(q, `${r.relname} policy column`).toMatch(new RegExp(`^\\(${column} = `));
        }
      }
      /**
       * Any *other* permissive policy widens what somebody can see beyond their
       * own workspace, because permissive policies are OR'd. The exceptions are
       * named in `WIDE_POLICIES` above, and each is granted to a role with
       * column-scoped SELECT on its table. Every additional entry is a design
       * decision: most discover a workspace; the fixed member-search definer
       * instead applies the tenant filter after indexed candidate discovery.
       *
       * A RESTRICTIVE policy is the opposite operation — ANDed with the rest,
       * so it can only ever narrow — and is skipped here rather than listed.
       * This includes the bound on what `ocmgr_app` may INSERT into
       * `workspace_settings` and the retention bounds that stop `ocmgr_sweeper`
       * reaching a row that is not old enough. A policy which can only narrow
       * is not a hole in a lint looking for wide ones.
       */
      for (const p of r.policies) {
        if (p.policyname === 'tenant_isolation') continue;
        if (p.permissive === 'RESTRICTIVE') continue;
        expect(
          WIDE_POLICIES.get(`${r.relname}.${p.policyname}`),
          `${r.relname}.${p.policyname}`,
        ).toBeDefined();
        expect([`${r.relname}.${p.policyname}`, p.roles]).toEqual([
          `${r.relname}.${p.policyname}`,
          WIDE_POLICIES.get(`${r.relname}.${p.policyname}`),
        ]);
      }
    }
  });

  /**
   * The sweeper, checked the same way: it may read six columns of
   * `outbound_events`, five of `segments` and five of `sink_event_receipts` —
   * never `payload`, never `definition`. Of these tables, it may delete only
   * from `sink_event_receipts`, and the owner must not inherit it.
   */
  it('the sweeper role reads three tables’ ids only, and is not inherited', async () => {
    const col = async (table: string, column: string) =>
      (
        await t.superuser.query<{ ok: boolean }>(
          'select has_column_privilege($1, $2, $3, $4) as ok',
          ['ocmgr_sweeper', table, column, 'SELECT'],
        )
      ).rows[0]?.ok;
    for (const c of [
      'workspace_id',
      'id',
      'created_at',
      'published_at',
      'attempts',
      'publish_stopped_at',
      'publish_job_id',
      'publish_claimed_at',
      'unpublished_at',
      'status',
    ]) {
      expect(await col('outbound_events', c), `outbound_events.${c}`).toBe(true);
      expect(await col('outbound_publications', c), `outbound_publications.${c}`).toBe(true);
    }
    for (const c of ['workspace_id', 'id']) expect(await col('sinks', c)).toBe(true);
    for (const c of ['workspace_id', 'id', 'evaluated_at', 'deleted_at'])
      expect(await col('organisation_sets', c)).toBe(true);
    for (const c of ['filter', 'name', 'description'])
      expect(await col('organisation_sets', c)).toBe(false);
    // Instance judgment totals (migration 0152): counters and the opt-out flag.
    for (const c of ['provider', 'purpose', 'month', 'calls', 'refunded'])
      expect(await col('judgment_usage', c), `judgment_usage.${c}`).toBe(true);
    expect(await col('judgment_usage', 'cap'), 'judgment_usage.cap').toBe(false);
    // Not which workspace made the calls: the totals never select it, and a
    // policy's qualifier needs no column privilege (0154).
    expect(await col('judgment_usage', 'workspace_id'), 'judgment_usage.workspace_id').toBe(false);
    expect(await col('workspace_settings', 'judgment_enabled')).toBe(true);
    // Fixed family functions read only names, plan policy and daily counters.
    for (const c of [
      'workspace_id',
      'billing_workspace_id',
      'plan_included_events',
      'usage_cap_events',
      'usage_alert_fraction',
      'plan_tier',
    ])
      expect(await col('workspace_settings', c)).toBe(true);
    for (const c of ['workspace_id', 'day', 'metric', 'count'])
      expect(await col('usage_days', c)).toBe(true);
    for (const c of ['billed_at', 'submitted_count'])
      expect(await col('usage_days', c)).toBe(false);
    expect(await col('workspaces', 'name')).toBe(true);
    expect(await col('workspaces', 'slug')).toBe(false);

    for (const c of ['team_domains', 'polar_customer_id'])
      expect(await col('workspace_settings', c), `workspace_settings.${c}`).toBe(false);
    for (const c of ['filter', 'connection_id', 'name', 'last_error'])
      expect(await col('sinks', c)).toBe(false);
    // The one that matters: an event body is where a person would be.
    expect(await col('outbound_events', 'topic')).toBe(true); // Retention distinguishes erasure topics.
    for (const c of ['payload', 'last_error']) {
      expect(await col('outbound_events', c), `outbound_events.${c}`).toBe(false);
    }
    for (const c of ['topic', 'occurred_at', 'last_error', 'delivery_body_changed'])
      expect(await col('outbound_publications', c)).toBe(false);
    // `announce_left_at` is the fifth (migration 0054): a clearing stamps
    // `evaluated_at`, so the mark is the only thing that says the workspace
    // still owes its departures an announcement.
    for (const c of ['workspace_id', 'id', 'evaluated_at', 'deleted_at', 'announce_left_at']) {
      expect(await col('segments', c), `segments.${c}`).toBe(true);
    }
    /*
     * And the one that matters here: a saved filter names a customer's tags,
     * their custom fields and sometimes an email domain. The sweep needs to
     * know *that* a workspace has a segment nobody has walked this hour, and
     * has no business knowing what the segment asks for (migration 0049).
     */
    for (const c of ['definition', 'name', 'description']) {
      expect(await col('segments', c), `segments.${c}`).toBe(false);
    }
    for (const p of ['INSERT', 'UPDATE', 'DELETE']) {
      expect(
        (
          await t.superuser.query<{ ok: boolean }>('select has_table_privilege($1, $2, $3) as ok', [
            'ocmgr_sweeper',
            'segments',
            p,
          ])
        ).rows[0]?.ok,
        `segments ${p}`,
      ).toBe(false);
    }
    const priv = async (table: string, privilege: string) =>
      (
        await t.superuser.query<{ ok: boolean }>('select has_table_privilege($1, $2, $3) as ok', [
          'ocmgr_sweeper',
          table,
          privilege,
        ])
      ).rows[0]?.ok;
    expect(await priv('outbound_events', 'DELETE')).toBe(true);
    expect(await priv('outbound_publications', 'DELETE')).toBe(true);
    for (const p of ['INSERT', 'UPDATE']) {
      expect(await priv('outbound_events', p), `outbound_events ${p}`).toBe(false);
      expect(await priv('outbound_publications', p), `outbound_publications ${p}`).toBe(false);
    }
    /*
     * Receipt retention (migration 0092, ADR 0031). The grants are the shape of the
     * rule: column-scoped SELECT rather than a table-wide read, DELETE bounded
     * by a RESTRICTIVE thirty-day policy, and no INSERT or UPDATE — a receipt
     * is written by the app role and edited by nobody.
     */
    for (const c of ['id', 'workspace_id', 'sink_id', 'event_id', 'created_at']) {
      expect(await col('sink_event_receipts', c), `sink_event_receipts.${c}`).toBe(true);
    }
    expect(
      await priv('sink_event_receipts', 'SELECT'),
      'column-scoped, so there is no table-wide SELECT',
    ).toBe(false);
    expect(await priv('sink_event_receipts', 'DELETE'), 'the retention path').toBe(true);
    // Superseded delivery pruning reads only its revalidation columns.
    for (const c of [
      'id',
      'workspace_id',
      'sink_id',
      'subject_kind',
      'member_id',
      'organisation_id',
      'activity_id',
      'sequence',
      'far_id',
      'action',
      'status',
      'deletion',
      'idempotency_key',
      'leased_until',
      'updated_at',
    ])
      expect(await col('sink_deliveries', c), `sink_deliveries.${c}`).toBe(true);
    for (const c of ['sent_fields', 'last_error', 'analytics_event', 'event_id'])
      expect(await col('sink_deliveries', c), `sink_deliveries.${c}`).toBe(false);
    expect(await priv('sink_deliveries', 'SELECT')).toBe(false);
    expect(await priv('sink_deliveries', 'DELETE')).toBe(true);
    for (const p of ['INSERT', 'UPDATE']) expect(await priv('sink_deliveries', p)).toBe(false);

    for (const p of ['INSERT', 'UPDATE']) {
      expect(await priv('sink_event_receipts', p), `sink_event_receipts ${p}`).toBe(false);
    }
    // And the other half of that rule: no tenant transaction can delete a
    // receipt at all, whatever it sets `app.workspace_id` to.
    expect(
      (
        await t.superuser.query<{ ok: boolean }>('select has_table_privilege($1, $2, $3) as ok', [
          APP_ROLE,
          'sink_event_receipts',
          'DELETE',
        ])
      ).rows[0]?.ok,
      'the app role deletes no receipt',
    ).toBe(false);
    for (const table of ['members', 'identities', 'observations', 'api_keys']) {
      expect(await priv(table, 'SELECT'), `${table} SELECT`).toBe(false);
    }
    const { rows } = await t.superuser.query<{ inherited: boolean; settable: boolean }>(
      `select pg_has_role(m.rolname, 'ocmgr_sweeper', 'USAGE') as inherited,
              pg_has_role(m.rolname, 'ocmgr_sweeper', 'SET') as settable
       from pg_roles m where m.rolname in ('ocmgr_migrator', 'ocmgr_app')`,
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(r.inherited).toBe(false);
    expect(rows.some((r) => r.settable)).toBe(true);
  });

  /**
   * The escape hatch, checked from the other side: the role that can read every
   * workspace's keys can do nothing else, and the table owner must not
   * *inherit* it, or FORCE RLS quietly stops applying to the one table that must
   * never be read without a tenant.
   */
  it('the key-resolver role reads api_keys only, and is not inherited', async () => {
    const priv = async (table: string, privilege: string) =>
      (
        await t.superuser.query<{ ok: boolean }>('select has_table_privilege($1, $2, $3) as ok', [
          'ocmgr_key_resolver',
          table,
          privilege,
        ])
      ).rows[0]?.ok;
    expect(await priv('api_keys', 'SELECT')).toBe(true);
    for (const p of ['INSERT', 'UPDATE', 'DELETE']) {
      expect(await priv('api_keys', p), `api_keys ${p}`).toBe(false);
    }
    for (const table of ['members', 'identities', 'observations', 'links', 'activity_events']) {
      expect(await priv(table, 'SELECT'), `${table} SELECT`).toBe(false);
    }
    const { rows } = await t.superuser.query<{ inherited: boolean; settable: boolean }>(
      `select pg_has_role(m.rolname, 'ocmgr_key_resolver', 'USAGE') as inherited,
              pg_has_role(m.rolname, 'ocmgr_key_resolver', 'SET') as settable
       from pg_roles m where m.rolname in ('ocmgr_migrator', 'ocmgr_app')`,
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(r.inherited).toBe(false);
    expect(rows.some((r) => r.settable)).toBe(true);
  });

  /**
   * The instance-wide table, and the grant that stands in for the policy it
   * cannot have (ADR 0014, migration 0041).
   *
   * A backup covers every workspace at once, so `ops.backup_runs` has no
   * `workspace_id`. Being in a schema of its own is what keeps the three
   * `public` checkers above honest — but a different schema is not a boundary,
   * so the boundary is this: the app role reads, and only reads.
   */
  it('ops journals are app-readable, while delivery registration is private to the sweeper', async () => {
    const { rows } = await t.superuser.query<{ nspname: string; relname: string }>(
      `select n.nspname, c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'ops' and c.relkind = 'r' order by 2`,
    );
    expect(rows.map((r) => r.relname)).toEqual([
      'backup_runs',
      'events_delivery_state',
      'link_day_salts',
      'outbound_publications_backfill',
      'pieces_installed',
    ]);

    const priv = async (table: string, privilege: string) =>
      (
        await t.superuser.query<{ ok: boolean }>('select has_table_privilege($1, $2, $3) as ok', [
          APP_ROLE,
          `ops.${table}`,
          privilege,
        ])
      ).rows[0]?.ok;
    for (const table of ['backup_runs', 'pieces_installed', 'outbound_publications_backfill']) {
      expect(await priv(table, 'SELECT'), `${table} SELECT`).toBe(true);
      for (const p of ['INSERT', 'UPDATE', 'DELETE']) {
        expect(await priv(table, p), `${table} ${p}`).toBe(false);
      }
    }
    for (const p of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
      expect(await priv('events_delivery_state', p), `events_delivery_state ${p}`).toBe(false);
      expect(await priv('link_day_salts', p), `link_day_salts ${p}`).toBe(false);
    }
    const schemaUsage = await t.superuser.query<{ ok: boolean }>(
      'select has_schema_privilege($1, $2, $3) as ok',
      [APP_ROLE, 'ops', 'USAGE'],
    );
    expect(schemaUsage.rows[0]?.ok).toBe(true);
    // …and the reason it lives out here: it is not a tenant table that forgot
    // its policy, and the lint above must not have had to make an exception.
    expect(RLS_ALLOWLIST.has('backup_runs')).toBe(false);
  });

  it('every foreign key into a tenant table carries workspace_id', async () => {
    const { rows } = await t.superuser.query<{
      conname: string;
      src: string;
      dst: string;
      cols: string[];
      fcols: string[];
    }>(`
      select c.conname, r.relname as src, f.relname as dst,
        (select array_agg(a.attname::text order by k.ord)
           from unnest(c.conkey) with ordinality k(attnum, ord)
           join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum) as cols,
        (select array_agg(a.attname::text order by k.ord)
           from unnest(c.confkey) with ordinality k(attnum, ord)
           join pg_attribute a on a.attrelid = c.confrelid and a.attnum = k.attnum) as fcols
      from pg_constraint c
      join pg_class r on r.oid = c.conrelid
      join pg_class f on f.oid = c.confrelid
      join pg_namespace n on n.oid = r.relnamespace
      where c.contype = 'f' and n.nspname = 'public'`);
    expect(rows.length).toBeGreaterThan(20);
    for (const fk of rows) {
      const label = `${fk.src}.${fk.conname} -> ${fk.dst}`;
      /**
       * The auth tables are outside the tenant model on both sides (see
       * `RLS_ALLOWLIST`), so the composite rule cannot apply to them — there is
       * no `workspace_id` to carry. `auth_organization.id -> workspaces.id` is
       * the one crossing, and it is the mapping this whole design rests on: an
       * organisation *is* a workspace, so the reference is to the identity
       * column rather than through one.
       */
      if (NON_TENANT.has(fk.src)) {
        if (fk.dst === 'workspaces') {
          expect([fk.src, fk.cols, fk.fcols], label).toEqual(['auth_organization', ['id'], ['id']]);
        } else {
          expect(NON_TENANT.has(fk.dst), `${label}: auth tables reference only auth tables`).toBe(
            true,
          );
        }
        continue;
      }
      // A tenant table may reference an auth table by its id alone, because an
      // auth row has no workspace to agree with. `api_keys.created_by_user_id`
      // is the only one, and it is a name for a person rather than a tenant
      // relationship.
      if (NON_TENANT.has(fk.dst)) {
        expect([`${fk.src}.${fk.cols.join(',')}`, fk.fcols], label).toEqual([
          'api_keys.created_by_user_id',
          ['id'],
        ]);
        continue;
      }
      // The one tenant-to-tenant pointer by design: an extra workspace names the
      // workspace that holds its plan (its billing family root). It crosses
      // tenants on purpose, is written only by the owner role, and is read
      // across tenants only through the narrow family functions.
      if (fk.src === 'workspace_settings' && fk.cols.join(',') === 'billing_workspace_id') {
        expect(fk.fcols, label).toEqual(['id']);
        expect(fk.dst, label).toBe('workspaces');
        continue;
      }
      if (fk.dst === 'workspaces') {
        expect(fk.cols, label).toEqual(['workspace_id']);
      } else {
        expect(fk.cols, label).toContain('workspace_id');
        expect(fk.fcols, label).toContain('workspace_id');
      }
    }
  });

  /**
   * The other half of the argument in migration 0021: the two roles cannot
   * reach each other's tables. Without this the allowlist above would be an
   * exemption from tenant isolation with nothing standing in its place.
   */
  it('the auth role reaches the auth tables only, and the app role reaches none of them', async () => {
    const priv = async (role: string, table: string, privilege: string) =>
      (
        await t.superuser.query<{ ok: boolean }>('select has_table_privilege($1, $2, $3) as ok', [
          role,
          table,
          privilege,
        ])
      ).rows[0]?.ok;
    for (const table of NON_TENANT) {
      for (const p of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
        expect(await priv(AUTH_ROLE, table, p), `${AUTH_ROLE} ${table} ${p}`).toBe(true);
        expect(await priv(APP_ROLE, table, p), `${APP_ROLE} ${table} ${p}`).toBe(false);
      }
    }
    for (const table of ['members', 'identities', 'observations', 'links', 'api_keys']) {
      expect(await priv(AUTH_ROLE, table, 'SELECT'), `${AUTH_ROLE} ${table} SELECT`).toBe(false);
    }
    const { rows } = await t.superuser.query<{ inherited: boolean; settable: boolean }>(
      `select pg_has_role(m.rolname, $1, 'USAGE') as inherited,
              pg_has_role(m.rolname, $1, 'SET') as settable
       from pg_roles m where m.rolname in ('ocmgr_migrator', 'ocmgr_app')`,
      [AUTH_ROLE],
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(r.inherited).toBe(false);
    expect(rows.some((r) => r.settable)).toBe(true);
  });

  it('roles: NOLOGIN, no BYPASSRLS, not superuser, 30s timeout on the app role', async () => {
    const { rows } = await t.superuser.query<{
      rolname: string;
      rolcanlogin: boolean;
      rolbypassrls: boolean;
      rolsuper: boolean;
      rolconfig: string[] | null;
    }>(
      'select rolname, rolcanlogin, rolbypassrls, rolsuper, rolconfig from pg_roles where rolname = any($1) order by 1',
      [[APP_ROLE, AUTH_ROLE, REDACTOR_ROLE]],
    );
    expect(rows.map((r) => r.rolname)).toEqual([APP_ROLE, AUTH_ROLE, REDACTOR_ROLE]);
    for (const r of rows) {
      expect(r.rolcanlogin, r.rolname).toBe(false);
      expect(r.rolbypassrls, r.rolname).toBe(false);
      expect(r.rolsuper, r.rolname).toBe(false);
    }
    expect(rows[0]?.rolconfig).toContain('statement_timeout=30s');
  });

  it('app role has DML only: no DDL ownership, INSERT-only on observations, no DELETE on history', async () => {
    const owned = await t.superuser.query<{ n: number }>(
      'select count(*)::int as n from pg_tables where tableowner = $1',
      [APP_ROLE],
    );
    expect(owned.rows[0]?.n).toBe(0);
    const priv = async (table: string, p: string) =>
      (
        await t.superuser.query<{ ok: boolean }>('select has_table_privilege($1, $2, $3) as ok', [
          APP_ROLE,
          table,
          p,
        ])
      ).rows[0]?.ok;
    expect(await priv('observations', 'INSERT')).toBe(true);
    expect(await priv('observations', 'SELECT')).toBe(true);
    expect(await priv('observations', 'UPDATE')).toBe(false);
    expect(await priv('observations', 'DELETE')).toBe(false);
    for (const table of ['links', 'negative_assertions', 'audit_events', 'members', 'identities']) {
      expect(await priv(table, 'DELETE'), table).toBe(false);
      expect(await priv(table, 'TRUNCATE'), table).toBe(false);
    }
    expect(await priv('identity_keys', 'DELETE')).toBe(true);
    expect(await priv('observations', 'TRUNCATE')).toBe(false);
    for (const table of ['audit_events', 'match_decisions']) {
      expect(await priv(table, 'UPDATE'), table).toBe(false);
      expect(await priv(table, 'INSERT'), table).toBe(true);
    }
  });

  /**
   * Table-wide UPDATE would let the app role restate history: move a link's
   * endpoints, re-file an identity onto another connection, rewrite an
   * assertion's group. Only the lifecycle columns are writable.
   */
  it('app role UPDATE is column-scoped on every table that carries history', async () => {
    const col = async (table: string, column: string) =>
      (
        await t.superuser.query<{ ok: boolean }>(
          'select has_column_privilege($1, $2, $3, $4) as ok',
          [APP_ROLE, table, column, 'UPDATE'],
        )
      ).rows[0]?.ok;
    const writable: Record<string, string[]> = {
      links: ['removed_at', 'removed_by_type', 'removed_by_id', 'reason', 'pinned'],
      negative_assertions: ['revoked_at'],
      members: ['status', 'merged_into'],
      identities: ['member_id', 'first_seen', 'last_seen'],
      profile_overrides: ['removed_at'],
    };
    const frozen: Record<string, string[]> = {
      links: ['a_identity_id', 'b_identity_id', 'confidence', 'method', 'created_by_type'],
      negative_assertions: ['a_identity_id', 'b_identity_id', 'group_id', 'author_type'],
      members: ['id', 'created_at'],
      identities: ['connection_id', 'external_id', 'source_kind'],
      profile_overrides: ['member_id', 'field', 'value', 'actor_type'],
    };
    for (const [table, columns] of Object.entries(writable)) {
      for (const c of columns) expect(await col(table, c), `${table}.${c}`).toBe(true);
    }
    for (const [table, columns] of Object.entries(frozen)) {
      for (const c of columns) expect(await col(table, c), `${table}.${c}`).toBe(false);
    }
  });

  /**
   * The billing columns, from both verbs (ADR 0018; migrations 0036 and 0043).
   *
   * The gate reads `plan_status`, and the role every request, job and tool runs
   * as must not be able to write it — otherwise the check is one the thing it
   * gates can switch off. Column grants restrict UPDATE; a RESTRICTIVE policy
   * restricts INSERT, because a column grant cannot do it here: drizzle names
   * every column in an insert and writes `default` for the ones the caller
   * leaves out. Postgres checks the privilege on every column a statement names.
   */
  const BILLING_COLUMNS = [
    'billing_workspace_id',
    'plan_tier',
    'plan_included_events',
    'plan_status',
    'plan_ends_at',
    'polar_customer_id',
    'polar_subscription_id',
    // `plan_synced_at` decides which answer about a subscription wins. A tenant
    // transaction that could set it to the far future would freeze the plan.
    'plan_synced_at',
  ];

  it('agent privacy columns have safe defaults and the intended app grants', async () => {
    for (const [table, column, defaultValue, updatable] of [
      ['workspace_settings', 'agent_privacy', "'standard'::text", true],
      // A key's purpose is fixed when it is minted: no app-role UPDATE.
      ['api_keys', 'purpose', "'integration'::text", false],
      ['custom_fields', 'agent_visible', 'false', true],
    ] as const) {
      const result = await t.superuser.query(
        `select is_nullable, column_default from information_schema.columns
         where table_schema = 'public' and table_name = $1 and column_name = $2`,
        [table, column],
      );
      expect(result.rows).toEqual([{ is_nullable: 'NO', column_default: defaultValue }]);
      const grant = await t.superuser.query('select has_column_privilege($1, $2, $3, $4) as ok', [
        APP_ROLE,
        table,
        column,
        'UPDATE',
      ]);
      expect(grant.rows[0]?.ok, `${table}.${column}`).toBe(updatable);
    }
  });

  it('the app role can update no billing column of workspace_settings', async () => {
    const col = async (column: string) =>
      (
        await t.superuser.query<{ ok: boolean }>(
          'select has_column_privilege($1, $2, $3, $4) as ok',
          [APP_ROLE, 'workspace_settings', column, 'UPDATE'],
        )
      ).rows[0]?.ok;
    for (const c of BILLING_COLUMNS) expect(await col(c), `${c} UPDATE`).toBe(false);
    // Everything else still writes, or the settings screen stops working.
    for (const c of [
      'privacy',
      'agent_privacy',
      'team_domains',
      'reply_sla_hours',
      'outpost_tenant_id',
      'setup',
    ]) {
      expect(await col(c), `${c} UPDATE`).toBe(true);
    }
    // And the ledger is the app role's to read and nobody's to write.
    const priv = async (privilege: string) =>
      (
        await t.superuser.query<{ ok: boolean }>('select has_table_privilege($1, $2, $3) as ok', [
          APP_ROLE,
          'polar_events',
          privilege,
        ])
      ).rows[0]?.ok;
    expect(await priv('SELECT')).toBe(true);
    for (const p of ['INSERT', 'UPDATE', 'DELETE']) {
      expect(await priv(p), `polar_events ${p}`).toBe(false);
    }
  });

  /**
   * And the insert, which is the statement the column grants do not reach.
   *
   * Driven rather than inspected: `has_column_privilege` would say `true` here
   * and be telling the truth — the boundary is a row check, not a grant, so the
   * only honest test is to try it. The settings row is created with the
   * workspace, so it is removed as the superuser first to reach the one case
   * that matters: a plain INSERT rather than an upsert's update.
   */
  it('the app role cannot insert a plan, and can still insert a settings row', async () => {
    const ws = await seedWorkspace(t.system);
    await t.superuser.query('delete from workspace_settings where workspace_id = $1', [ws]);
    // Drizzle wraps the driver's error, and the sentence that says *why* is on
    // the cause. Asserting on the wrapper would pass for a typo in the SQL.
    const refusal = async (statement: ReturnType<typeof sql>): Promise<string> => {
      try {
        await t.db.tenant(ws, (tx) => tx.execute(statement));
      } catch (err) {
        const cause = (err as { cause?: { message?: string } }).cause;
        return cause?.message ?? (err as Error).message;
      }
      return 'it was allowed';
    };

    expect(
      await refusal(
        sql`insert into workspace_settings (plan_status, plan_ends_at) values ('active', now() + interval '1 year')`,
      ),
      'a tenant transaction must not be able to pay its own invoice',
    ).toMatch(/row-level security policy/i);

    // The same statement without a plan on it is the one the product makes.
    await t.db.tenant(ws, (tx) =>
      tx.execute(sql`insert into workspace_settings (reply_sla_hours) values (9)`),
    );
    const { rows } = await t.superuser.query<{ reply_sla_hours: number; plan_status: string }>(
      'select reply_sla_hours, plan_status from workspace_settings where workspace_id = $1',
      [ws],
    );
    expect(rows[0]).toEqual({ reply_sla_hours: 9, plan_status: 'none' });

    // `plan_synced_at` on its own is the subtler one: it would not grant
    // anything, it would make every later webhook look stale. Cleared first, so
    // the refusal can only be the policy and not the primary key.
    await t.superuser.query('delete from workspace_settings where workspace_id = $1', [ws]);
    expect(
      await refusal(
        sql`insert into workspace_settings (plan_synced_at) values (now() + interval '10 years')`,
      ),
    ).toMatch(/row-level security policy/i);
  });

  /** ADR 0016: redaction nulls values; it does not re-file or backdate them. */
  it('redactor UPDATE is column-scoped and DELETE is limited to derived data and ephemeral references', async () => {
    const col = async (table: string, column: string) =>
      (
        await t.superuser.query<{ ok: boolean }>(
          'select has_column_privilege($1, $2, $3, $4) as ok',
          [REDACTOR_ROLE, table, column, 'UPDATE'],
        )
      ).rows[0]?.ok;
    expect(await col('organisation_members', 'erasure_pending')).toBe(true);
    expect(await col('organisation_members', 'member_id')).toBe(false);
    expect(await col('organisation_members', 'organisation_id')).toBe(false);
    const {
      rows: [access],
    } = await t.superuser.query(`
      select has_table_privilege('ocmgr_analyst', 'analytics_private.organisations_pending_erasure', 'SELECT') as analyst,
        has_table_privilege('ocmgr_app', 'analytics_private.organisations_pending_erasure', 'SELECT') as app,
        has_column_privilege('ocmgr_analyst', 'organisation_members', 'erasure_pending', 'SELECT') as marker
    `);
    expect(access).toEqual({ analyst: false, app: true, marker: false });
    expect(await col('observations', 'value')).toBe(true);
    expect(await col('observations', 'value_norm')).toBe(true);
    expect(await col('observations', 'redacted_at')).toBe(true);
    for (const c of ['identity_id', 'field', 'observed_at', 'ingest_run_id', 'verified']) {
      expect(await col('observations', c), `observations.${c}`).toBe(false);
    }
    expect(await col('activity_events', 'payload')).toBe(true);
    expect(await col('activity_events', 'identity_id')).toBe(false);
    // The ref becomes a surrogate; the thread key and dedupe key stay.
    expect(await col('activity_events', 'ref')).toBe(true);
    expect(await col('activity_events', 'type')).toBe(true);
    for (const c of ['thread_ref', 'external_id', 'occurred_at'])
      expect(await col('activity_events', c), `activity_events.${c}`).toBe(false);
    // A thread fact's title and link go with its root author.
    for (const c of ['title', 'url', 'redacted_at'])
      expect(await col('thread_facts', c), `thread_facts.${c}`).toBe(true);
    for (const c of ['thread_ref', 'origin', 'posted_at', 'root_identity_id', 'answered_at'])
      expect(await col('thread_facts', c), `thread_facts.${c}`).toBe(false);
    // The scorer's lines, and nothing else of a link or a decision.
    expect(await col('links', 'evidence')).toBe(true);
    for (const c of ['a_identity_id', 'b_identity_id', 'method', 'confidence', 'created_by_id'])
      expect(await col('links', c), `links.${c}`).toBe(false);
    expect(await col('match_decisions', 'breakdown')).toBe(true);
    // An operator's reason, on a link and on a "not the same".
    expect(await col('links', 'reason')).toBe(true);
    expect(await col('negative_assertions', 'reason')).toBe(true);
    for (const c of ['a_identity_id', 'b_identity_id', 'group_id', 'author_id', 'revoked_at'])
      expect(await col('negative_assertions', c), `negative_assertions.${c}`).toBe(false);
    for (const c of ['review_item_id', 'decision', 'score', 'actor_id'])
      expect(await col('match_decisions', c), `match_decisions.${c}`).toBe(false);
    for (const c of ['payload', 'redacted_at', 'organisation_subject_member_id'])
      expect(await col('outbound_events', c)).toBe(true);
    for (const c of [
      'id',
      'workspace_id',
      'topic',
      'occurred_at',
      'published_at',
      'attempts',
      'last_error',
      'delivery_body_changed',
    ])
      expect(await col('outbound_events', c)).toBe(false);
    for (const c of ['last_error', 'delivery_body_changed'])
      expect(await col('outbound_publications', c)).toBe(true);
    for (const c of ['id', 'workspace_id', 'topic', 'occurred_at', 'published_at', 'attempts'])
      expect(await col('outbound_publications', c)).toBe(false);
    // The 30-day transport copy (ADR 0021): the payload goes on an erasure
    // request, the receipt stays, and the role that erases the bytes
    // may read parsed JSON for failed-push attribution, never raw bytes.
    for (const c of ['payload', 'raw_payload', 'redacted_at']) {
      expect(await col('inbound_events', c), `inbound_events.${c}`).toBe(true);
    }
    for (const c of ['headers', 'status', 'effects', 'ingest_run_id', 'provider_event_id']) {
      expect(await col('inbound_events', c), `inbound_events.${c}`).toBe(false);
    }
    const readable = async (column: string) =>
      (
        await t.superuser.query<{ ok: boolean }>(
          'select has_column_privilege($1, $2, $3, $4) as ok',
          [REDACTOR_ROLE, 'inbound_events', column, 'SELECT'],
        )
      ).rows[0]?.ok;
    expect(await readable('ingest_run_id')).toBe(true);
    expect(await readable('effects')).toBe(true);
    // The replay family, to erase a failed original with its replay.
    expect(await readable('replayed_from')).toBe(true);
    // …and its base id, for a family whose original was swept.
    expect(await readable('provider_event_id')).toBe(true);
    for (const column of ['payload', 'status', 'adapter'])
      expect(await readable(column), column).toBe(true);
    expect(await readable('raw_payload')).toBe(false);
    expect(await readable('headers')).toBe(false);
    // INSERT would be a way to write a payload back; the redactor has none, on
    // this table or any other but `audit_events`.
    const { rows: writable } = await t.superuser.query<{ relname: string }>(
      `select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind = 'r'
         and has_table_privilege($1, c.oid, 'INSERT')`,
      [REDACTOR_ROLE],
    );
    expect(writable.map((r) => r.relname).sort()).toEqual(['audit_events']);
    expect(await col('audit_events', 'before')).toBe(true);
    expect(await col('audit_events', 'action')).toBe(false);
    expect(await col('member_profiles', 'attrs')).toBe(true);

    const { rows } = await t.superuser.query<{ relname: string }>(
      `select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind = 'r'
         and has_table_privilege($1, c.oid, 'DELETE')`,
      [REDACTOR_ROLE],
    );
    expect(rows.map((r) => r.relname).sort()).toEqual([
      // A note a teammate sent an agent about the erased person (member.sent).
      'agent_member_sends',
      'attention_items',
      // A derived, replaceable credit of an erased member's conversion to a link (ADR 0046).
      'conversion_attributions',
      'enrichment_cache',
      'enrichment_requests',
      'entity_images',
      'ephemeral_refs',
      'issue_occurrences',
      'mcp_subscription_members',
      'member_activity_ranks',
      'workflow_dispatches',
      'workflow_runs',
      'workflow_steps',
    ]);
  });

  /**
   * TRUNCATE takes no row triggers, so without these the owner could empty any
   * history table in one statement and every append-only guard would be silent.
   */
  it('every history table refuses DELETE and TRUNCATE by trigger, not only by grant', async () => {
    const { rows } = await t.superuser.query<{ relname: string; events: string[] }>(`
      select c.relname, array_agg(distinct
        case when (g.tgtype & 8) > 0 then 'delete'
             when (g.tgtype & 32) > 0 then 'truncate' else 'other' end) as events
      from pg_trigger g
      join pg_class c on c.oid = g.tgrelid
      join pg_namespace n on n.oid = c.relnamespace
      join pg_proc p on p.oid = g.tgfoid
      where not g.tgisinternal and n.nspname = 'public' and p.proname = 'history_immutable'
      group by c.relname order by 1`);
    const byTable = new Map(rows.map((r) => [r.relname, r.events.sort()]));
    for (const table of [
      'observations',
      'links',
      'negative_assertions',
      'audit_events',
      'match_decisions',
      'members',
      'identities',
      'activity_events',
    ]) {
      expect(byTable.get(table), table).toEqual(['delete', 'truncate']);
    }
  });

  /**
   * The advisory lock namespace lives in one function so nothing else in the
   * database — pg-boss's own locks included — can collide with a workspace.
   */
  it('lock_workspace exists, is executable by the app role and not by PUBLIC', async () => {
    const { rows } = await t.superuser.query<{ app: boolean; acl: string[] | null }>(
      `select has_function_privilege($1, p.oid, 'EXECUTE') as app, p.proacl::text[] as acl
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and p.proname = 'lock_workspace'`,
      [APP_ROLE],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.app).toBe(true);
    // A grant to PUBLIC renders with an empty grantee, i.e. an entry like "=X/owner".
    expect((rows[0]?.acl ?? []).filter((e) => e.startsWith('='))).toEqual([]);
  });

  /**
   * The erasure fence has an index the planner can actually use.
   *
   * `redact_member()` changes nothing on the member row, so the audit row is
   * the only durable record that an erasure happened — and two hot paths ask
   * it before writing somebody into another company's database: every sink
   * upsert delivery, and every backfill page (ADR 0031, ADR 0016).
   *
   * Asserting the index *exists* would pass for an index on the wrong
   * expression, which is the whole failure mode of a partial expression index:
   * `subjects ->> 'memberId'` and `subjects->>'memberId'` are the same thing to
   * Postgres, but `subjects -> 'memberId'` is not, and neither is an index
   * without the `action` predicate. So this runs the fence's own query with
   * sequential scans forbidden and reads the plan: if the index does not match
   * the query, the planner cannot use it and says so.
   */
  it('thread tag lookups and segment status history have usable tenant indexes', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`set local enable_seqscan = off`);
      for (const [query, index] of [
        [
          sql`explain select activity_event_id from activity_tags where tag_id = '018f0000-0000-7000-8000-000000000001'::uuid and removed_at is null`,
          'activity_tags_workspace_tag_idx',
        ],
        [
          sql`explain select id from audit_events where action = 'segment.member_status_changed' and subjects->>'segmentId' = '018f0000-0000-7000-8000-000000000001' order by created_at desc`,
          'audit_events_segment_status_idx',
        ],
      ] as const) {
        const result = await tx.execute<{ 'QUERY PLAN': string }>(query);
        expect(result.rows.map((r) => r['QUERY PLAN']).join('\n')).toContain(index);
      }
    });
  });

  /**
   * The erasure's label-snapshot lookup runs while the workspace and graph
   * locks are held, so it must not read the whole audit log. This is
   * the shape `eraseLabelSnapshots` in packages/engine/src/redact.ts sends; the
   * `subjects` tests are filters (they are not leakproof, so row security keeps
   * them out of any index condition), and the partial index is what bounds it.
   */
  it('the erasure label-snapshot lookup reads only label-snapshot rows', async () => {
    const ws = await seedWorkspace(t.system);
    const id = '018f0000-0000-7000-8000-000000000001';
    const probes = JSON.stringify([
      { memberId: id },
      { from: id },
      { moves: [{ from: id }] },
      { moves: [{ to: id }] },
    ]);
    // Everything else a workspace audits — merges, tags, decisions — outnumbers
    // the label snapshots, which is what makes the workspace-wide index wrong.
    await t.db.tenant(ws, (tx) =>
      tx.execute(sql`
        insert into audit_events (action, actor_type, subjects)
        select 'member.merged', 'system', jsonb_build_object('memberId', gen_random_uuid())
        from generate_series(1, 5000)
      `),
    );
    await t.system.execute(sql`analyze audit_events`);
    const plan = await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`set local enable_seqscan = off`);
      const rows = await tx.execute<{ 'QUERY PLAN': string }>(sql`
        explain select id from audit_events
        where action in ('segment.member_status_changed', 'member.labels_adopted', 'member.labels_not_carried')
          and subjects @> any(array(select jsonb_array_elements(${probes}::jsonb)))
          and (before is not null or after is not null or reason is not null)
      `);
      return rows.rows.map((r) => r['QUERY PLAN']).join('\n');
    });
    expect(plan).toContain('audit_events_label_snapshot_idx');
    expect(plan).not.toContain('Seq Scan on audit_events');
  });

  /**
   * The erasure's merge-history lookup (`erasureSubjects` in
   * packages/db/src/erasure-subjects.ts) also runs under the workspace and
   * graph locks. Which tombstones held the person's accounts is in
   * `subjects.moved`, which row security keeps out of any index condition; the
   * partial index bounds the read to the workspace's merge rows.
   */
  it('the erasure merge-history lookup reads only merge rows', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, (tx) =>
      tx.execute(sql`
        insert into audit_events (action, actor_type, subjects)
        select 'link.added', 'system', jsonb_build_object('linkId', gen_random_uuid())
        from generate_series(1, 5000)
      `),
    );
    await t.system.execute(sql`analyze audit_events`);
    const plan = await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`set local enable_seqscan = off`);
      const rows = await tx.execute<{ 'QUERY PLAN': string }>(sql`
        explain select subjects ->> 'loser', subjects -> 'moved' from audit_events
        where action = 'member.merged' and jsonb_typeof(subjects -> 'moved') = 'array'
      `);
      return rows.rows.map((r) => r['QUERY PLAN']).join('\n');
    });
    expect(plan).toContain('audit_events_member_merged_idx');
    expect(plan).not.toContain('Seq Scan on audit_events');
  });

  /**
   * The rest of the membership history: every split and cache rebuild, read
   * whole by the same erasure under the same locks. Rare rows
   * in a member-scale log, so the partial index bounds the read to them.
   *
   * Without `enable_seqscan = off`: forcing it proves only that
   * the index *can* serve the query. What matters under the erasure's locks is
   * that the planner *chooses* it, so the log here is shaped like a real one —
   * tens of thousands of rows of the actions a workspace writes most, a
   * handful of splits and rebuilds among them, a second workspace beside it —
   * analysed, and planned as the app role under row security, which is how
   * `erasureSubjects` sends it.
   */
  it('the erasure membership-history lookup reads only split and rebuild rows', async () => {
    const ws = await seedWorkspace(t.system);
    const neighbour = await seedWorkspace(t.system);
    for (const workspace of [ws, neighbour])
      await t.db.tenant(workspace, (tx) =>
        tx.execute(sql`
          insert into audit_events (action, actor_type, subjects)
          select log.action, 'system', log.subjects from (
            select (array['link.added', 'member.merged', 'review.decided', 'member.tagged'])[1 + g % 4] as action,
              jsonb_build_object('linkId', gen_random_uuid()) as subjects
            from generate_series(1, 20000) g
            union all
            select (array['member.split', 'identity.split', 'cache.rebuilt'])[1 + g % 3],
              jsonb_build_object('from', gen_random_uuid())
            from generate_series(1, 12) g
          ) log
        `),
      );
    await t.system.execute(sql`analyze audit_events`);
    const plan = await t.db.tenant(ws, async (tx) => {
      const rows = await tx.execute<{ 'QUERY PLAN': string }>(sql`
        explain select id, action, subjects, created_at from audit_events
        where action in ('member.split', 'identity.split', 'cache.rebuilt')
      `);
      return rows.rows.map((r) => r['QUERY PLAN']).join('\n');
    });
    expect(plan).toContain('audit_events_membership_change_idx');
    expect(plan).not.toContain('Seq Scan on audit_events');
  });

  it('the erasure fence can be answered from an index', async () => {
    const ws = await seedWorkspace(t.system);
    const plan = await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`set local enable_seqscan = off`);
      const rows = await tx.execute<{ 'QUERY PLAN': string }>(sql`
        explain select 1 from audit_events
        where action = 'member.redacted'
          and subjects->>'memberId' = '018f0000-0000-7000-8000-000000000001'
        limit 1
      `);
      return rows.rows.map((r) => r['QUERY PLAN']).join('\n');
    });
    expect(plan).toContain('audit_events_redacted_member_idx');
    expect(plan, 'the fence must not be a sequential scan of the audit log').not.toContain(
      'Seq Scan on audit_events',
    );
  });

  /**
   * Grants are per-object: a future table or sequence is unreachable until it
   * is granted, which is the safe default but an easy thing to forget.
   */
  it('every sequence the app role could need is granted, or there are none', async () => {
    const { rows } = await t.superuser.query<{ relname: string; ok: boolean }>(
      `select c.relname, has_sequence_privilege($1, c.oid, 'USAGE') as ok
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind = 'S'`,
      [APP_ROLE],
    );
    expect(rows.filter((r) => !r.ok).map((r) => r.relname)).toEqual([]);
  });
});
