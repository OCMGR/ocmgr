/**
 * ADR 0047's canary sweep: one community member carries unique values in every
 * identity field (name, a second display name, handle, address, external id,
 * profile URL, a private custom value, a one-person organisation), and every
 * tool in the catalogue is called on an agent channel. In pseudonymous mode no
 * canary may appear in any result or error; in masked mode the address may
 * not. Nothing may be written to the export directory.
 *
 * Every tool needs an entry in SWEEP, either an input or a reason it cannot be
 * called generically; a tool added without one fails this file. Inputs are
 * parsed with the tool's own schema, and a parse failure fails the sweep, so
 * an entry cannot silently stop exercising its tool.
 */
import { appendFileSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schema } from '@ocmgr/db';
import {
  type AgentPrivacyMode,
  operationsAccess,
  recomputeProfiles,
  reportAction,
  setAgentPrivacyMode,
  tagMember,
  valueNorm,
} from '@ocmgr/engine';
import type { DestinationView, EventsClient } from '@ocmgr/events';
import { Ajv } from 'ajv';
import addFormats from 'ajv-formats';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedChildWorkspace,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { invokeTool } from '../src/agent-privacy.js';
import { directContext } from '../src/context.js';
import { toolList } from '../src/tool-list.js';
import { TOOLS, TOOLS_BY_NAME } from '../src/tools/index.js';

const NAME = 'Quillon Varnstrand';
const SECOND_NAME = 'Quillon V';
const HANDLE = 'quill_varn77';
const EMAIL = 'quillon.v@quillcorp-solo.test';
const EXTERNAL = 'QVEXT-90210';
const URL = 'https://varnstrand-profile.test/quill';
const CUSTOM = 'VARNCUSTOM-SECRET';
const ORG_NAME = 'Solo Quillcorp';
const ORG_DOMAIN = 'quillcorp-solo.test';
const PSEUDONYMOUS_CANARIES = [
  NAME,
  SECOND_NAME,
  HANDLE,
  valueNorm('handle', HANDLE),
  EMAIL,
  'quillon.v@',
  EXTERNAL,
  'varnstrand-profile.test/quill',
  CUSTOM,
  ORG_NAME,
  ORG_DOMAIN,
];
const MASKED_CANARIES = [EMAIL, 'quillon.v@'];
const Z = '00000000-0000-4000-8000-000000000000';

interface Ids {
  gateway: string;
  member: string;
  other: string;
  identity: string;
  connection: string;
  organisation: string;
  segment: string;
  review: string;
  report: string;
  activity: string;
  event: string;
}
type Entry = Record<string, unknown> | { skip: string };
const day = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

/** One entry per tool. Unknown ids are deliberate: the error path is swept too. */
function sweep(ids: Ids): Record<string, Entry> {
  const { member: M, other: O, identity: I, connection: C, organisation: ORG } = ids;
  const explore = `return [
    await ocmgr.call('get_member', { id: '${M}', fields: ['custom'] }),
    await ocmgr.call('search_members', {}),
    await ocmgr.call('get_review_queue', {}),
    await ocmgr.call('list_activity', {}),
    await ocmgr.call('list_busy_threads', {}),
    await ocmgr.call('get_tone_summary', { organisation: '${ORG}' }),
    await ocmgr.call('list_organisations', { filters: { min_members: 1 } }),
    await ocmgr.call('run_query', { sql: 'select member_id, display_name from analytics.members' }),
  ];`;
  return {
    list_gateway_actions: { id: Z },
    propose_gateway_policy: { id: Z, revision: 1, rules: [], reason: 'setup' },
    get_gateway_request: { id: Z },
    decide_gateway_request: { id: Z, decision: 'declined', digest: '0'.repeat(64) },
    configure_workflow_reporting: {
      id: Z,
      enabled: false,
      plan: { name: 'Example', steps: [{ key: 'review', label: 'Review' }] },
    },
    decide_run_link: { id: Z, address: 'https://gateway.example.com', allowed: false },
    list_run_link_addresses: {},
    update_run_link_address: { id: Z, allowed: false },
    start_workflow_run: { delivery: Z, subscription: Z },
    automation_callback: { subscription: 'cr_example', action: 'verify' },
    report_workflow_progress: {
      run_id: Z,
      update_id: 'start',
      sequence: 1,
      state: 'running',
      steps: [],
    },
    get_workflow_run: { id: Z },
    list_member_timeline: { id: M },
    list_outcomes: {},
    preview_outcome: { definition: { start: 'first', goal: 'contribution', hours: 24 } },
    save_outcome: {
      name: 'Follow up',
      state: 'draft',
      request_key: 'privacy_check',
      definition: { start: 'first', goal: 'contribution', hours: 24 },
    },
    get_outcome_report: { id: Z },
    list_signal_webhooks: {},
    create_signal_webhook: {
      name: 'Example',
      url: 'https://example.test/hook',
      topics: ['attention.opened'],
    },
    manage_signal_webhook: { id: Z, action: 'disable' },
    list_automations: {},
    list_community_actions: { member_id: M },
    get_community_action: { id: Z },
    report_community_action: {
      member_id: M,
      kind: 'welcome',
      state: 'attempted',
      operation_key: 'welcome',
      update_id: 'try',
    },
    list_attention_items: {},
    get_attention_summary: {},
    get_attention_item: { id: Z },
    triage_issue: { id: Z, action: 'claim', version: 1, key: 'claim' },
    get_attention_preferences: { target: 'personal' },
    set_attention_preferences: {
      target: 'personal',
      enabled: false,
      connection: Z,
      destination: 'test',
      events: [],
    },
    // Gateway reads exercise a live policy/member; mutations exercise the pre-handler refusals.
    create_gateway_server: {
      slug: 'new-vendor',
      display_name: 'Vendor',
      url: 'https://vendor.example/mcp',
    },
    update_gateway_server: { id: ids.gateway, url: 'https://other-vendor.example/mcp' },
    delete_gateway_server: { id: Z },
    connect_gateway_server: { id: ids.gateway },
    list_gateway_servers: {},
    get_gateway_server: { id: ids.gateway },
    set_gateway_policy: { id: ids.gateway, policy: { fields: ['email', 'name'] } },
    preview_resolution: {
      server: ids.gateway,
      tool: 'send',
      arguments: { email: `{{datum:${M}.email}}` },
    },
    list_resolutions: { member: M },
    // Reads
    check_link_slug: { host: 'localhost', slug: 'sweep' },
    describe_analytics: {},
    describe_connector: { kind: 'github' },
    explain_attribution: { id: ids.activity },
    explain_link: { member_id: M },
    explore: { code: explore },
    act: { code: explore, dry_run: true },
    export_members: {},
    export_organisations: {},
    get_activity_summary: { member_id: M },
    get_attribution_report: {},
    get_community_network: {},
    get_connection_stats: { id: C },
    get_delivery_attempt: { id: 'missing' },
    get_destination: { id: 'missing' },
    get_destination_volume: { topics: ['member.created'] },
    get_digest: { format: 'text' },
    get_enrichment_usage: {},
    get_event_context: { eventId: ids.event },
    get_inbound_event: { id: Z },
    get_member: { id: M, fields: ['custom'] },
    get_metric: { name: 'organisation_coverage', period: { start: day(-30), end: day(1) } },
    get_organisation: { id: ORG },
    get_organisation_set: { id: Z },
    get_presence_summary: {},
    get_report: { id: ids.report },
    get_review_queue: {},
    get_routing_rule: { rule: 'missing' },
    get_segment_member_status: { segment: ids.segment, memberId: M },
    get_setup_status: {},
    get_sink: { sink: 'missing' },
    get_tone_summary: { organisation: ORG },
    get_tracked_link: { id: Z },
    get_tracked_link_qr: { id: Z },
    get_usage: {},
    get_workspace_settings: {},
    list_activity: { include: ['actor', 'status'] },
    list_agent_connections: {},
    list_audit: {},
    list_busy_threads: {},
    list_connection_runs: { id: C },
    list_connections: {},
    list_connectors: {},
    list_conversion_attributions: {},
    list_crm_assertions: {},
    list_custom_fields: {},
    list_outbox_deliveries: {},
    list_delivery_attempts: {},
    list_destination_types: {},
    list_destinations: {},
    list_discovered_targets: { connection_id: C },
    list_event_attendance: { member_id: M },
    list_event_subscriptions: {},
    list_event_topics: {},
    list_event_triggers: {},
    list_events: {},
    list_inbound: {},
    list_judgments: {},
    list_link_clicks: { id: Z },
    list_links: { member_id: M },
    list_member_link_clicks: { id: M },
    list_member_review: { member_id: M },
    list_network_evidence: { memberId: M },
    list_notes: { targetType: 'member', targetId: M },
    list_organisation_aliases: {},
    list_organisation_exclusions: {},
    list_organisation_sets: {},
    list_organisations: { filters: { min_members: 1 } },
    list_presence: {},
    list_reports: {},
    list_routing_deliveries: {},
    list_routing_rules: {},
    list_routing_templates: {},
    list_segment_fields: {},
    list_segments: {},
    list_sink_deliveries: { member_id: M },
    list_sinks: {},
    list_tags: {},
    list_tracked_links: {},
    get_scim_connection: {},
    create_scim_connection: {},
    rotate_scim_token: {},
    revoke_scim_token: { credentialId: 'ba_scim_credential_test' },
    remove_scim_connection: {},
    list_sso_domains: {},
    add_sso_domain: { domain: 'example.com' },
    verify_sso_domain: { domain: 'example.com' },
    remove_sso_domain: { domain: 'example.com' },
    get_sso_provider: {},
    set_sso_provider: {
      issuer: 'https://idp.example.com',
      clientId: 'test',
      enabled: true,
      requireSso: true,
    },
    remove_sso_provider: {},
    test_sso_provider: {},
    list_workspace_users: {},
    list_my_workspaces: {},
    preview_organisation_set: {
      filter: { field: 'organisation.corporate', op: 'is', value: true },
    },
    preview_segment: {
      filter: { all: [{ field: 'contact.tags', op: 'any_of', value: ['sweep-tag'] }] },
    },
    propose_csv_mapping: { file: 'members.csv', headers: ['name', 'email'] },
    run_query: {
      sql: 'select o.organisation_id, o.name, m.display_name from analytics.organisations o join analytics.members m on m.organisation_id = o.organisation_id',
    },
    run_report: { id: ids.report },
    search_members: { include: ['custom', 'accounts'] },
    segment_history: { segment: ids.segment },
    segment_status: { segment: ids.segment },
    workspace_stats: { pulse: true },
    // Admin reads
    evaluate_judgment: {
      skip: 'Sends a batch of accounts to the instance judgment provider; none is configured in tests, and its calibration rows hold no community values.',
    },
    evaluate_tone: { connection: C, labels: [{ event_id: ids.activity, label: 'negative' }] },
    export_activity: { format: 'json' },
    export_event_attendance: { member_id: M },
    export_presence: {},
    get_connection: { id: C },
    get_migration_report: { id: Z },
    get_migration_status: { id: Z },
    get_ops_status: {},
    get_db_statements: {},
    reset_db_statements: { confirm: true },
    inspect_migration: { connectionId: Z, transport: 'bundle' },
    list_api_keys: {},
    list_migration_records: { id: Z },
    list_pieces: {},
    // Writes, last, so they cannot change what the reads above see.
    add_identity_fragment: {
      member_id: M,
      fragment: { source: 'manual', field: 'title', value: 'Sweep title' },
    },
    add_note: { targetType: 'member', targetId: M, body: 'sweep note', requestId: 'sweep-note' },
    add_to_segment: { segment: ids.segment, member_ids: [O] },
    archive_custom_field: { field: 'never-defined' },
    archive_tracked_link: { id: Z },
    create_organisation_set: {
      name: 'Sweep set',
      filter: { field: 'organisation.corporate', op: 'is', value: true },
    },
    create_report: { name: 'Sweep report', sql: 'select 1 as n' },
    create_segment: { name: 'Sweep second segment' },
    create_tag: { name: 'sweep-created' },
    create_tracked_link: { target_url: 'https://example.com', channel: 'email' },
    delete_note: { note_id: Z },
    submit_feedback: { message: 'Sweep feedback', type: 'friction', impact: 'minor' },
    list_feedback: {},
    delete_organisation_set: { id: Z },
    delete_report: { id: Z },
    delete_tag: { tag: 'never-made' },
    enrich_member: { id: M },
    enrich_members: { limit: 1 },
    import_slack_analytics: { connectionId: Z, file: 'missing.csv', from: day(-7), to: day(0) },
    merge_members: { member_id: M, other_member_id: O, dry_run: true },
    mint_link_recipients: { id: Z, segment: ids.segment },
    push_presence: { connectionId: Z, records: [] },
    push_source_data: { id: Z, payload: {} },
    refresh_organisation_set: { id: Z },
    refresh_segment: { segment: ids.segment },
    remove_from_segment: { segment: ids.segment, member_ids: [O] },
    replay_inbound: { id: Z },
    resolve_review_item: { id: ids.review, decision: 'skip' },
    resolve_review_items: { decision: 'skip', ids: [ids.review] },
    restore_default_reports: { dry_run: true },
    run_backfill: { id: Z },
    set_custom_field: { member_id: M, field: 'sweep_field', value: 'sweep' },
    set_organisation_custom_field: { field: 'sweep_org_field', value: 'sweep', organisation: ORG },
    set_segment_member_status: { segment: ids.segment, memberId: M, status: 'contacted' },
    split_identity: { member_id: M, identity_id: I, dry_run: true },
    tag_activity: { event_id: ids.activity, tag: 'sweep-activity' },
    tag_member: { member_id: M, tag: 'sweep-member' },
    tag_members: { tag: 'sweep-many', member_ids: [M], dry_run: true },
    tag_organisation: { id: ORG, tag: 'sweep-organisation' },
    tag_organisations: { organisations: [ORG], tag: 'sweep-organisations' },
    unmerge_link: { link_id: Z, reason: 'sweep' },
    untag_activity: { event_id: ids.activity, tag: 'sweep-activity' },
    untag_member: { member_id: M, tag: 'sweep-member' },
    untag_organisation: { id: ORG, tag: 'sweep-organisation' },
    update_note: { note_id: Z, body: 'sweep' },
    update_organisation_set: { id: Z, name: 'renamed' },
    update_report: { id: Z, name: 'renamed' },
    update_segment: { segment: ids.segment, description: 'sweep' },
    update_tag: { tag: 'sweep-tag', description: 'sweep' },
    update_tracked_link: { id: Z, note: 'renamed' },
    github_redeliver_failed: { id: Z, since: new Date().toISOString(), dryRun: true },
    verify_connection: { id: Z },
    verify_connections: { dryRun: true },
    // Admin writes
    alias_organisation: {
      canonical: 'domain:other-sweep.test',
      alias: 'domain:alias-sweep.test',
      dry_run: true,
    },
    backfill_sink: { sink: 'missing' },
    bulk_unmerge: { filter: { member_id: M }, reason: 'sweep', dry_run: true },
    cancel_event_subscription: {
      id: 'sub_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    },
    cancel_migration: { id: Z },
    classify_non_person_accounts: { dry_run: true },
    clear_link_click_suspect: { id: Z, click_id: Z, reason: 'sweep' },
    clear_non_person_account: { member_id: M },
    close_sink_erasure: { delivery_id: Z },
    configure_presence: { connectionId: Z, enabled: false },
    connect_connection: { id: Z },
    create_api_key: { name: 'sweep', scopes: ['read'] },
    create_workspace: { name: 'Sweep workspace' },
    create_connection: { kind: 'github', name: 'Sweep connection', config: { org: 'sweep' } },
    create_destination: {
      type: 'webhook',
      topics: ['member.created'],
      config: { url: 'https://example.com/hook' },
    },
    create_destinations_portal: {},
    create_routing_rule: {
      name: 'sweep',
      destination_connection_id: Z,
      destination_channel_id: 'C0123',
    },
    create_sink: { name: 'sweep', mapping: 'hubspot', connection_id: Z },
    cutover_migration: { id: Z, action: 'verify' },
    delete_destination: { id: 'missing' },
    delete_routing_rule: { rule: 'missing' },
    delete_sink: { sink: 'missing' },
    disable_destination: { id: 'missing' },
    list_enterprise_clients: {},
    add_enterprise_client: {
      name: 'Gateway',
      authMethod: 'private_key_jwt',
      jwksUri: 'https://keys.example.com/jwks',
      allowedGrants: ['jwt_bearer'],
      dry_run: true,
    },
    update_enterprise_client: { id: 'missing', enabled: false, dry_run: true },
    rotate_enterprise_client_secret: { id: 'missing', dry_run: true },
    remove_enterprise_client: { id: 'missing', dry_run: true },
    list_trusted_issuers: {},
    add_trusted_issuer: {
      issuer: 'https://idp.example.com',
      allowedGrants: ['jwt_bearer'],
      dry_run: true,
    },
    update_trusted_issuer: { id: 'missing', enabled: false, dry_run: true },
    remove_trusted_issuer: { id: 'missing', dry_run: true },
    reconnect_agent: { client_id: 'missing', grant_id: 'missing', dry_run: true },
    disconnect_agent: { client_id: 'missing', user_id: 'missing' },
    enable_destination: { id: 'missing', held: 'skip' }, // held is an operational choice, never personal data
    exclude_organisation: { id: ORG, reason: 'sweep', dry_run: true },
    import_csv_batch: {
      id: Z,
      batchId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      observedAt: new Date().toISOString(),
      file: 'members.csv',
      headers: ['name'],
      rows: [['x']],
    },
    import_slack_export_batch: {
      id: Z,
      batchId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      observedAt: new Date().toISOString(),
      kind: 'users',
      records: [],
    },
    prepare_connection_webhook: { id: Z },
    publish_events: { dry_run: true },
    rebuild_attribution: { dry_run: true },
    redact_member: { member_id: M },
    resolve_hubspot_conflict: { delivery_id: Z, retired_member_id: O, retired_contact_id: '12345' },
    restore_organisation: { id: ORG },
    resume_migration: { id: Z },
    retry_event_delivery: { eventId: 'missing', destinationId: 'missing' },
    retry_sink_delivery: { delivery_id: Z },
    revoke_api_key: { id: Z },
    rotate_destination_secret: { id: 'missing' },
    rotate_workspace_key: { dry_run: true },
    run_migration_page: { id: Z },
    send_destination_test: { id: 'missing' },
    send_member_card: { member_id: M, connection_id: C, channel_id: 'C0123' },
    send_member_to_agent: { member_id: M, destination_id: 'missing' },
    send_organisation_card: { id: ORG, connection_id: C, channel_id: 'C0123' },
    send_organisation_to_agent: { id: ORG, destination_id: 'missing' },
    send_routing_test: { rule: 'missing', dryRun: true },
    send_sink_test: { sink: 'missing', member_id: M },
    send_to_sink: { sink: 'missing', member_ids: [M] },
    set_workspace_settings: { events_include_personal_data: true },
    stage_migration_page: {
      id: Z,
      dataset: 'contacts',
      cursor: null,
      page: { records: [], nextCursor: null, total: 0 },
    },
    start_event_delivery: {},
    start_migration: {
      connectionId: Z,
      sourceWorkspace: 'missing',
      datasets: [{ dataset: 'contacts', transport: 'bundle' }],
    },
    sync_presence: { connectionId: Z },
    takedown_tracked_link: { id: Z, reason: 'sweep' },
    unalias_organisation: {
      canonical: 'domain:other-sweep.test',
      alias: 'domain:alias-sweep.test',
    },
    undo_bulk_action: { group_id: Z },
    update_connection: { id: Z, config: { org: 'renamed' } },
    update_custom_field: { field: 'canary_secret', agent_visible: true },
    update_destination: { id: 'missing' },
    update_routing_rule: { rule: 'missing', name: 'renamed' },
    update_sink: { sink: 'missing', name: 'renamed' },
    verify_sink: { sink: 'missing' },
  };
}

describe.skipIf(databaseUrl() === null)('agent privacy canary sweep', { timeout: 300_000 }, () => {
  let t: TestDatabase;
  let exportDir: string;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${Buffer.alloc(32, 7).toString('base64')}`);
    t = await freshDatabase();
    exportDir = await mkdtemp(join(tmpdir(), 'ocmgr-sweep-export-'));
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await t?.close();
    await rm(exportDir, { recursive: true, force: true });
  });

  const context = (ws: string, agentChannel: boolean) =>
    directContext({
      db: t.db,
      workspaceId: ws,
      writeEnabled: true,
      adminEnabled: true,
      agentChannel,
      exportDir,
      dbStatements: {
        get: async () => ({
          database: 'ocmgr',
          trackIoTiming: false,
          statsSince: null,
          dealloc: 0,
          statements: [
            {
              queryId: '1',
              query: `select '${EMAIL}' as address, '${NAME}' as person`,
              truncated: false,
              calls: 1,
              totalMs: 1,
              meanMs: 1,
              maxMs: 1,
              stddevMs: 0,
              rows: 1,
              sharedBlksHit: 0,
              sharedBlksRead: 0,
              hitRatio: null,
              sharedBlkReadMs: null,
              sharedBlkWriteMs: null,
              tempBlksWritten: 0,
              walBytes: null,
            },
          ],
        }),
        reset: async () => ({
          database: 'ocmgr',
          message:
            'Cleared query statistics for this database only; no community data was changed.',
        }),
      },
      actor: { type: 'user', id: 'sweep-test' },
      createWorkspace: async ({ name }) => ({
        id: Z,
        name,
        slug: 'sweep-workspace',
        billingWorkspaceId: ws,
      }),
      // Operator sign-in metadata is intentionally visible in every privacy mode.
      // Exercise a real result here, rather than only the missing-auth refusal.
      workspaceAccess: {
        users: async () => ({
          callerId: 'sweep-test',
          users: [
            {
              userId: 'sweep-test',
              name: 'Workspace operator',
              email: 'operator@example.test',
              role: 'owner',
              joinedAt: '2026-11-01T00:00:00Z',
              isCaller: true,
              provisioned: false,
              twoFactorEnabled: true,
              passkeys: 2,
              lastSignInMethod: 'passkey',
            },
          ],
          invitations: [],
        }),
        agents: async () => [],
        disconnect: async () => ({ revoked: 0 }),
      },
    });
  async function call(ws: string, name: string, args: unknown, agent = true) {
    const tool = TOOLS_BY_NAME.get(name);
    if (!tool) throw new Error(name);
    return invokeTool(
      tool,
      { ...context(ws, agent), ...(name === 'get_usage' ? { managed: true } : {}) },
      tool.input.parse(args),
    );
  }

  async function fixture(mode: AgentPrivacyMode): Promise<{ ws: string; ids: Ids }> {
    const ws = await seedWorkspace(t.system);
    const sibling = await seedChildWorkspace(t, ws, 'Sweep sibling');
    await t.db.tenant(sibling, async (tx) => {
      const connection = await seedConnection(tx);
      await seedIdentity(tx, connection, { externalId: EXTERNAL });
    });
    await t.superuser.query(
      "insert into usage_days(workspace_id,day,metric,count) values ($1,$2,'events_in',17)",
      [sibling, day(0)],
    );
    const seeded = await t.db.tenant(ws, async (tx) => {
      await tx.execute(sql`insert into workspace_settings (privacy)
        values ('{"events_include_personal_data": true}'::jsonb)
        on conflict (workspace_id) do update set privacy = excluded.privacy`);
      const connection = await seedConnection(tx);
      const canary = await seedIdentity(tx, connection, { externalId: EXTERNAL });
      const other = await seedIdentity(tx, connection, { activity: 1 });
      const run = await seedIngestRun(tx, connection);
      const observed = (field: 'name' | 'handle' | 'email' | 'profile_url', value: string) => ({
        identityId: canary.id,
        ingestRunId: run,
        field,
        value,
        valueNorm: valueNorm(field, value),
        observedAt: new Date(),
      });
      await tx
        .insert(schema.observations)
        .values([
          observed('name', NAME),
          observed('name', SECOND_NAME),
          observed('handle', HANDLE),
          observed('email', EMAIL),
          observed('profile_url', URL),
        ]);
      const [review] = await tx
        .insert(schema.reviewItems)
        .values({
          aIdentityId: canary.id < other.id ? canary.id : other.id,
          bIdentityId: canary.id < other.id ? other.id : canary.id,
          score: 0.7,
          logit: 1,
          breakdown: { tier: 'probabilistic', signals: [], anchors: [] },
          evidence: [
            `handles ${HANDLE} ~ quill-varn77`,
            `name "${SECOND_NAME}" ~ "${NAME}"`,
            'shared non-self url varnstrand-profile.test/quill',
            `verified email ${EMAIL}`,
          ],
        })
        .returning({ id: schema.reviewItems.id });
      // The vanity-domain case: the canary's address derives a one-person
      // organisation, which then carries a name of its own.
      await recomputeProfiles(tx, [canary.memberId, other.memberId]);
      const [organisation] = await tx
        .update(schema.organisations)
        .set({ name: ORG_NAME })
        .where(sql`${schema.organisations.key} = ${`domain:${ORG_DOMAIN}`}`)
        .returning({ id: schema.organisations.id });
      if (!review || !organisation) throw new Error('fixture');
      const [event] = await tx
        .insert(schema.outboundEvents)
        .values({
          topic: 'member.updated',
          payload: {
            member_id: canary.memberId,
            profile: { name: NAME, email: EMAIL, handle: HANDLE },
          },
        })
        .returning({ id: schema.outboundEvents.id });
      const [sink] = await tx
        .insert(schema.sinks)
        .values({
          name: 'Privacy sweep analytics',
          kind: 'analytics',
          subject: 'activity',
          mapping: 'amplitude',
          connectionId: connection,
        })
        .returning();
      if (!sink || !event) throw new Error('sink fixture');
      await tx.insert(schema.sinkDeliveries).values({
        sinkId: sink.id,
        eventId: event.id,
        memberId: canary.memberId,
        action: 'redact',
        farId: EMAIL,
        deletion: {
          state: 'awaiting_admin_confirmation',
          userIds: [EMAIL, CUSTOM],
          vendorStatus: 'unknown',
          confirmation: { userIds: [EMAIL, CUSTOM] },
        },
      });
      await tx.insert(schema.activityEvents).values({
        connectionId: connection,
        identityId: canary.id,
        externalId: `signup:${NAME}:123`,
        type: 'message',
        occurredAt: new Date(),
        threadRef: 'sweep-thread',
        payload: { title: `Discussion with ${NAME}` },
      });
      const [activity] = await tx
        .select({ id: schema.activityEvents.id })
        .from(schema.activityEvents)
        .where(sql`${schema.activityEvents.identityId} = ${canary.id}`);
      const destination = await seedConnection(tx, 'slack');
      const [rule] = await tx
        .insert(schema.routingRules)
        .values({
          name: 'Private delivery',
          sourceKind: 'github',
          destinationKind: 'user',
          destinationConnectionId: destination,
          destinationUserId: 'U_PRIVATE_RECIPIENT',
          destinationUserName: NAME,
        })
        .returning();
      if (!rule || !activity) throw new Error('delivery fixture');
      await tx.insert(schema.deliveries).values({
        ruleId: rule.id,
        activityId: activity.id,
        destinationConnectionId: destination,
        destinationUserId: 'U_PRIVATE_RECIPIENT',
      });
      const [gateway] = await tx
        .insert(schema.gatewayServers)
        .values({
          slug: 'sweep-vendor',
          displayName: 'Sweep vendor',
          url: 'https://vendor.example/mcp',
          authMode: 'none',
          status: 'connected',
          policy: { fields: ['email'] },
          createdByType: 'system',
        })
        .returning();
      if (!event || !activity || !gateway) throw new Error('fixture');
      await tx.execute(sql`insert into activity_tone
        (activity_event_id,label,probability,confidence,provider,model,requested_model,text_hash)
        values (${activity.id},'negative',0.9,0.9,'fake','fixture','fixture','fixture')`);
      await tx.insert(schema.auditEvents).values({
        action: 'member.fields_resolved',
        actorType: 'system',
        subjects: { serverId: gateway.id, memberIds: [canary.memberId] },
        after: {
          members: [{ memberId: canary.memberId, fields: ['email'] }],
          tool: 'send',
          surface: 'mcp_gateway',
        },
      });
      const reporter = operationsAccess(
        { type: 'user', id: 'private-reporter', clientId: 'private-client' },
        false,
        false,
      );
      await reportAction(tx, reporter, {
        member_id: canary.memberId,
        kind: 'contact',
        state: 'succeeded',
        operation_key: 'contact',
        update_id: 'sent',
      });
      return {
        gateway: gateway.id,
        member: canary.memberId,
        other: other.memberId,
        identity: canary.id,
        connection,
        organisation: organisation.id,
        review: review.id,
        activity: activity.id,
        event: event.id,
      };
    });
    // Ordinary (non-agent) setup through the tools themselves.
    await call(
      ws,
      'set_custom_field',
      { member_id: seeded.member, field: 'canary_secret', value: CUSTOM },
      false,
    );
    await call(
      ws,
      'add_note',
      {
        targetType: 'member',
        targetId: seeded.member,
        body: `${NAME} (${HANDLE}) asked for swag`,
        requestId: 'canary-note',
      },
      false,
    );
    await call(ws, 'tag_member', { member_id: seeded.member, tag: 'sweep-tag' }, false);
    const segment = (await call(ws, 'create_segment', { name: 'Sweep segment' }, false)) as {
      id: string;
    };
    await call(ws, 'add_to_segment', { segment: segment.id, member_ids: [seeded.member] }, false);
    await call(ws, 'restore_default_reports', {}, false);
    const reports = (await call(ws, 'list_reports', {}, false)) as { reports: { id: string }[] };
    const report = reports.reports[0]?.id;
    if (!report) throw new Error('no default report');
    await t.db.tenant(ws, (tx) => setAgentPrivacyMode(tx, mode));
    return { ws, ids: { ...seeded, segment: segment.id, report } };
  }

  it.each(['standard', 'masked', 'pseudonymous'] as const)(
    '%s keeps outreach visible without identifying the reporter',
    async (mode) => {
      const { ws, ids } = await fixture(mode);
      for (const [name, args, key] of [
        ['list_member_timeline', { id: ids.member }, 'items'],
        ['list_community_actions', { member_id: ids.member }, 'actions'],
      ] as const) {
        const result = await call(ws, name, args);
        expect(result).toMatchObject({
          [key]: expect.arrayContaining([
            expect.objectContaining({
              kind: 'contact',
              limited: true,
              // Pseudonymous mode withholds every actor on a row about a member.
              ...(mode === 'pseudonymous' && key === 'actions'
                ? {}
                : { actor: 'another_reporter' }),
              parent_id: null,
              run_id: null,
            }),
          ]),
        });
        expect(JSON.stringify(result)).not.toMatch(/private-reporter|private-client/);
        const explored = await call(ws, 'explore', {
          code: `return await ocmgr.call('${name}', ${JSON.stringify(args)})`,
        });
        expect(explored).toMatchObject({ value: result });
      }
    },
  );

  it('returns source names with the pick example advertised by Explore', async () => {
    const { ws } = await fixture('standard');
    const example = TOOLS_BY_NAME.get('explore')?.description.match(
      /await ocmgr\.call\("search_members".*?\)/,
    )?.[0];
    expect(example).toBeTruthy();
    const result = (await call(ws, 'explore', {
      code: `return ${example}`,
    })) as { value: { members: { sources: string[] }[] } };
    expect(result.value.members.flatMap((m) => m.sources)).toContain('github');
  });

  it.each(['workspace_stats', 'list_activity'] as const)(
    '%s scrubs personal source event IDs in pseudonymous mode',
    async (name) => {
      const { ws } = await fixture('pseudonymous');
      const args = name === 'workspace_stats' ? { pulse: true } : {};
      const plain = JSON.stringify(await call(ws, name, args, false));
      expect(plain).toContain(`signup:${NAME}:123`);
      const scrubbed = JSON.stringify(await call(ws, name, args, true));
      expect(scrubbed).not.toContain(NAME);
      expect(scrubbed).not.toContain(`signup:${NAME}:123`);
    },
  );

  it('has exactly one entry per tool', () => {
    const entries = sweep({} as Ids);
    expect(Object.keys(entries).sort()).toEqual(TOOLS.map((tool) => tool.name).sort());
  });
  it('has an input every tool schema accepts', () => {
    const ids = Object.fromEntries(
      [
        'member',
        'other',
        'identity',
        'connection',
        'organisation',
        'segment',
        'review',
        'report',
        'activity',
        'event',
        'gateway',
      ].map((k) => [k, Z]),
    ) as unknown as Ids;
    const invalid = Object.entries(sweep(ids)).flatMap(([name, entry]) => {
      if ('skip' in entry) return [];
      try {
        TOOLS_BY_NAME.get(name)?.input.parse(entry);
        return [];
      } catch (error) {
        return [
          `${name}: ${String((error as Error).message)
            .replace(/\s+/g, ' ')
            .slice(0, 300)}`,
        ];
      }
    });
    expect(invalid).toEqual([]);
  });

  it.each([
    ['pseudonymous', PSEUDONYMOUS_CANARIES],
    ['masked', MASKED_CANARIES],
  ] as const)('%s: no canary reaches an agent from any tool', async (mode, canaries) => {
    const { ws, ids } = await fixture(mode);
    // Operational degradation survives projection without adding personal values.
    const degraded: DestinationView = {
      id: 'degraded',
      type: 'webhook',
      topics: ['member.created'],
      config: {},
      target: null,
      createdAt: null,
      disabledAt: null,
      recentFailures: null,
      lastAttemptStatus: null,
      deliveryDegraded: true,
    };
    const eventsClient = () =>
      ({
        destination: async () => degraded,
        destinations: async () => [degraded],
        attemptMetrics: async () => {
          throw new Error('unavailable');
        },
        lastDeliveredAt: async () => {
          throw new Error('unavailable');
        },
      }) as unknown as EventsClient;
    for (const name of ['get_destination', 'list_destinations'] as const) {
      const tool = TOOLS_BY_NAME.get(name);
      if (!tool) throw new Error(name);
      const result = await invokeTool(
        tool,
        { ...context(ws, true), eventsClient },
        tool.input.parse(name === 'get_destination' ? { id: degraded.id } : {}),
      );
      expect(JSON.stringify(result)).toContain('"deliveryDegraded":true');
      for (const canary of canaries) expect(JSON.stringify(result)).not.toContain(canary);
    }
    expect(JSON.stringify(await call(ws, 'list_routing_deliveries', {}, false))).toContain(NAME);
    // The fixture really holds the canaries for a non-agent caller.
    const plain = JSON.stringify(
      await call(ws, 'get_member', { id: ids.member, fields: ['emails', 'custom'] }, false),
    );
    expect(plain).toContain(NAME);
    expect(plain).toContain(EMAIL);
    // A teammate who is this member too: naming who added a tag would undo the pseudonym.
    await t.db.tenant(ws, (tx) =>
      tagMember(tx, {
        memberId: ids.member,
        tag: 'sweep-tagged-by-self',
        actor: { type: 'user', id: 'teammate' },
      }),
    );
    const tool = TOOLS_BY_NAME.get('get_member');
    if (!tool) throw new Error('get_member');
    const tagged = JSON.stringify(
      await invokeTool(
        tool,
        { ...context(ws, true), auditActorNames: async () => new Map([['teammate', 'Quillon']]) },
        tool.input.parse({ id: ids.member }),
      ),
    );
    expect(tagged).toContain('sweep-tagged-by-self');
    if (mode === 'pseudonymous') expect(tagged).not.toContain('Quillon');
    else expect(tagged).toContain('"addedBy":{"type":"user","name":"Quillon"}');
    const sinkPage = await call(ws, 'list_sink_deliveries', { member_id: ids.member }, false);
    expect(sinkPage).toMatchObject({
      deliveries: [{ farId: EMAIL, deletion: { userIds: [EMAIL, CUSTOM] } }],
      records: [{ farId: EMAIL }],
    });
    // Both direct tools and the explore allowlist must exercise populated titles.
    for (const [name, args] of [
      ['list_busy_threads', {}],
      ['get_tone_summary', { organisation: ids.organisation }],
    ] as const) {
      expect(JSON.stringify(await call(ws, name, args, false))).toContain(NAME);
      const projected = JSON.stringify(await call(ws, name, args));
      if (mode === 'pseudonymous') expect(projected).not.toContain(NAME);
      else expect(projected).toContain(NAME);
    }
    const explored = JSON.stringify(
      await call(ws, 'explore', {
        code: `return [await ocmgr.call('list_busy_threads', {}), await ocmgr.call('get_tone_summary', {organisation: '${ids.organisation}'})];`,
      }),
    );
    if (mode === 'pseudonymous') expect(explored).not.toContain(NAME);
    else expect(explored).toContain(NAME);
    expect(await call(ws, 'list_workspace_users', {})).toMatchObject({
      users: [{ twoFactorEnabled: true, passkeys: 2, lastSignInMethod: 'passkey' }],
    });
    await expect(call(ws, 'get_db_statements', {}, false)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(call(ws, 'get_db_statements', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await call(ws, 'get_usage', {})).toMatchObject({
      family: {
        eventsIn: 17,
        workspaces: expect.arrayContaining([
          expect.objectContaining({ name: 'Sweep sibling', eventsIn: 17 }),
        ]),
      },
    });
    const entries = sweep(ids);
    expect(await call(ws, 'preview_segment', entries.preview_segment)).toMatchObject({
      count: 1,
      sample: [{ memberId: ids.member }],
    });
    const leaks: string[] = [];
    const mismatches: string[] = [];
    const ajv = new Ajv({ strict: false });
    addFormats.default(ajv);
    const published = new Map(
      toolList(undefined, 'full').tools.flatMap(({ name, outputSchema }) =>
        outputSchema ? [[name, ajv.compile(outputSchema)] as const] : [],
      ),
    );
    const answered = new Set<string>();
    // Reads first, so no write changes what they see.
    for (const tool of [...TOOLS.filter((t) => !t.write), ...TOOLS.filter((t) => t.write)]) {
      const entry = entries[tool.name];
      if (!entry || 'skip' in entry) continue;
      // Parsed outside the catch: an entry that stops matching its schema fails loudly.
      const args = tool.input.parse(entry);
      let text: string;
      try {
        const result = await invokeTool(
          tool,
          {
            ...context(ws, true),
            ...(tool.name === 'get_usage' ? { managed: true } : {}),
          },
          args,
        );
        text = JSON.stringify(result);
        answered.add(tool.name);
        // An MCP client checks the answer against the listed schema and throws
        // away one with a key the schema does not name.
        const matches = published.get(tool.name);
        if (matches && !matches(JSON.parse(text)))
          mismatches.push(`${tool.name}: ${JSON.stringify(matches.errors?.slice(0, 3))}`);
      } catch (error) {
        const e = error as { message?: unknown; hint?: unknown; code?: unknown };
        text = JSON.stringify([e.code, e.message, e.hint]);
      }
      if (process.env.SWEEP_DEBUG)
        appendFileSync(process.env.SWEEP_DEBUG, `${mode} ${tool.name} ${text.slice(0, 200)}\n`);
      const lower = text.toLowerCase();
      for (const canary of canaries)
        if (lower.includes(canary.toLowerCase())) leaks.push(`${tool.name}: ${canary}`);
    }
    expect(leaks).toEqual([]);
    expect(mismatches).toEqual([]);
    // Most of the catalogue answers rather than refusing, or the sweep proves little.
    expect(answered.size).toBeGreaterThan(90);
    for (const name of [
      'resolve_review_item',
      'resolve_review_items',
      'add_identity_fragment',
      'list_event_subscriptions',
    ])
      expect(answered.has(name), name).toBe(true);
    expect(await readdir(exportDir)).toEqual([]);
  });
});
