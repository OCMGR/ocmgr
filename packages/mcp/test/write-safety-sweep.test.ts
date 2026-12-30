import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as connectors from '@ocmgr/connectors';
import { createApiKey, schema, type TenantDb } from '@ocmgr/db';
import * as engine from '@ocmgr/engine';
import type { EventsClient } from '@ocmgr/events';
import { createFakeJudgment } from '@ocmgr/judgment';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { workspaceAccess } from '../../auth/src/workspace-access.js';
import { type AuthHarness, authHarness } from '../../auth/test/harness.js';
import {
  databaseUrl,
  linkPair,
  memberOf,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
} from '../../db/test/harness.js';
import { invokeTool } from '../src/agent-privacy.js';
import type { ToolContext } from '../src/context.js';
import { TOOLS, TOOLS_BY_NAME } from '../src/tools/index.js';
import { sweepTools } from './tool-sweep-fixture.js';
import {
  accessFixture,
  previewFlags,
  schemas,
  sweptTools,
  watchTables,
  writeInputs,
} from './write-safety.js';

const words = (s: string) => s.trim().split(/\s+/);
const noPreview = {
  // Immediate configuration, including the delivery and identity providers.
  configuration: `set_attention_preferences create_signal_webhook manage_signal_webhook
  create_gateway_server update_gateway_server delete_gateway_server connect_gateway_server set_gateway_policy
  create_api_key create_workspace create_scim_connection rotate_scim_token revoke_scim_token remove_scim_connection
  add_sso_domain verify_sso_domain remove_sso_domain set_sso_provider remove_sso_provider disconnect_agent revoke_api_key
  create_connection connect_connection update_connection configure_presence set_workspace_settings
  create_routing_rule update_routing_rule delete_routing_rule create_destination update_destination delete_destination
  enable_destination disable_destination rotate_destination_secret create_sink update_sink delete_sink`,
  // Decisions, saved content and explicit edits.
  edits: `propose_gateway_policy decide_gateway_request configure_workflow_reporting decide_run_link update_run_link_address
  save_outcome report_community_action triage_issue create_tracked_link update_tracked_link archive_tracked_link
  takedown_tracked_link clear_link_click_suspect create_organisation_set update_organisation_set delete_organisation_set
  create_report update_report delete_report add_note set_segment_member_status redact_member add_identity_fragment
  create_tag update_tag tag_member untag_member create_segment update_segment archive_custom_field update_custom_field
  set_custom_field remove_from_segment unmerge_link tag_organisation untag_organisation undo_bulk_action
  clear_non_person_account tag_activity untag_activity unalias_organisation tag_organisations restore_organisation
  set_organisation_custom_field`,
  // Requests for actual work. backfill_sink uses a different option, preview.
  operations: `start_workflow_run automation_callback report_workflow_progress mint_link_recipients refresh_organisation_set
  push_presence sync_presence start_migration resume_migration cancel_migration stage_migration_page run_migration_page
  cutover_migration push_source_data import_slack_export_batch verify_connection export_members refresh_segment
  reset_db_statements start_event_delivery send_destination_test retry_event_delivery create_destinations_portal
  verify_sink backfill_sink retry_sink_delivery close_sink_erasure send_sink_test`,
};

type Schema = {
  type?: string;
  properties?: Record<string, Schema>;
  items?: Schema;
  anyOf?: Schema[];
  oneOf?: Schema[];
  allOf?: Schema[];
};
const candidates = new Map<string, Set<string>>();
function discover(tool: string, node: Schema, path = '') {
  for (const branch of [...(node.anyOf ?? []), ...(node.oneOf ?? []), ...(node.allOf ?? [])])
    discover(tool, branch, path);
  if (node.items) discover(tool, node.items, `${path}[]`);
  for (const [key, child] of Object.entries(node.properties ?? {})) {
    const field = path ? `${path}.${key}` : key;
    const types = [child, ...(child.anyOf ?? []), ...(child.oneOf ?? [])].map((s) => s.type);
    if (
      types.includes('array') ||
      (tool === 'publish_events' && key === 'through_position') ||
      (['bulk_unmerge', 'backfill_sink'].includes(tool) && key === 'scope_version') ||
      /ids$|^(filters?|segment|tags?|organisations?|organisation_id|event_id|source|query|search|q|text|connection(_?id)?|member_?id|all|since|until|from|to|sink|rule)$/i.test(
        key,
      ) ||
      /(^|\.)filters?\./.test(field) ||
      (tool.startsWith('export_') && key !== 'format')
    ) {
      const name = `${tool}.${field}`;
      const found = candidates.get(name) ?? new Set<string>();
      for (const type of types) if (type) found.add(type);
      candidates.set(name, found);
    }
    discover(tool, child, field);
  }
}
for (const tool of TOOLS)
  if (tool.write || tool.name.startsWith('export_')) {
    const schema = schemas.get(tool.name);
    if (!schema) throw new Error(tool.name);
    discover(tool.name, schema as Schema);
  }

function fields(tools: string, keys: string) {
  return words(tools).flatMap((t) => words(keys).map((k) => `${t}.${k}`));
}

const selectors = [
  // The population to change or disclose.
  ...fields(
    'export_members tag_members add_to_segment',
    `filter filter.company filter.connection filter.contributed_since
    filter.filter filter.has_notes filter.organisation filter.query filter.seen_since filter.segment filter.segment_status
    filter.show_snoozed filter.source filter.tags filter.team`,
  ),
  'export_members.filter.member_ids',
  ...fields('tag_members add_to_segment', 'all member_ids'),
  ...fields(
    'export_activity',
    `filters filters.actor_tags filters.exclude_activity_tags filters.first_contribution
    filters.initiated_by_member filters.is_contribution filters.needs_reply filters.organisation filters.segment
    filters.source filters.tags filters.team filters.title filters.tone filters.type member_id since until`,
  ),
  ...fields(
    'export_organisations',
    `filter filter.filter filter.filters filter.filters.corporate_only filter.filters.min_members
    filter.filters.tags filter.filters.team filter.organisation_ids filter.query`,
  ),
  ...fields('export_event_attendance', 'connection event_id member_id'),
  ...fields('export_presence', 'connectionId from includeTeam to'),
  ...fields(
    'bulk_unmerge',
    `filter filter.connectionId filter.connection_id filter.created_by filter.max_confidence
    filter.memberId filter.member_id filter.method filter.since filter.until`,
  ),
  ...fields('rebuild_attribution', 'member_id since'),
  ...fields('publish_events github_redeliver_failed', 'since'),
  ...fields('send_to_sink', 'member_ids organisation_ids'),
  ...fields('tag_activity untag_activity', 'event_id'),
  'publish_events.event_id',
  'publish_events.through_position',
  ...fields('bulk_unmerge backfill_sink', 'scope_version'),
  'tag_organisations.organisations',
  'resolve_review_items.ids',
  'disconnect_agent.only.gateways',
  // The specific record(s), destination or source the operation addresses.
  ...fields(
    'update_tag tag_member untag_member tag_members delete_tag tag_organisation untag_organisation tag_activity untag_activity tag_organisations',
    'tag',
  ),
  ...fields(
    'mint_link_recipients update_segment add_to_segment remove_from_segment refresh_segment',
    'segment',
  ),
  ...fields('set_segment_member_status', 'memberId memberIds member_id member_ids segment'),
  'remove_from_segment.member_ids',
  'add_to_segment.connection_id',
  'set_organisation_custom_field.organisation',
  'send_sink_test.organisation_id',
  ...fields(
    'report_community_action merge_members redact_member add_identity_fragment tag_member untag_member set_custom_field split_identity send_member_to_agent send_member_card clear_non_person_account send_sink_test',
    'member_id',
  ),
  ...fields('merge_members tag_member', 'memberId'),
  ...fields(
    'configure_presence push_presence sync_presence import_slack_analytics start_migration',
    'connectionId',
  ),
  ...fields('import_slack_analytics', 'from to'),
  ...fields('update_routing_rule delete_routing_rule send_routing_test', 'rule'),
  ...fields('send_routing_test send_member_card send_organisation_card', 'connection_id'),
  ...fields(
    'update_sink delete_sink verify_sink backfill_sink send_sink_test send_to_sink',
    'sink',
  ),
];
const values = [
  // Extra events beside the required event_id.
  ...fields('tag_activity untag_activity', 'also'),
  // Saved policies, workflow definitions, reports and targeting rules for future events.
  'propose_gateway_policy.rules',
  'start_workflow_run.update.steps',
  'report_workflow_progress.steps',
  ...fields('configure_workflow_reporting', 'plan.executor.steps plan.steps'),
  ...fields(
    'save_outcome',
    'definition.audience definition.groups definition.rule definition.source',
  ),
  ...fields(
    'create_signal_webhook',
    'filters filters.activity filters.segment filters.service filters.source filters.workflow topics',
  ),
  ...fields('set_attention_preferences', 'connection daily events'),
  ...fields(
    'create_gateway_server update_gateway_server set_gateway_policy',
    'policy.fields policy.rules policy.tools',
  ),
  ...fields('create_gateway_server update_gateway_server create_sink', 'connection_id'),
  ...fields('create_tracked_link update_tracked_link', 'source'),
  ...fields('create_organisation_set update_organisation_set', 'filter'),
  ...fields('create_report update_report', 'tags'),
  ...fields('update_report', 'add_tags remove_tags'),
  ...fields(
    'create_segment update_segment',
    'definition.filter definition.query definition.source definition.tags filter statuses statuses[].filter',
  ),
  'update_segment.append_status.filter',
  ...fields(
    'create_routing_rule update_routing_rule',
    `event_types filter filter.activity_tags filter.category_ids filter.channel_ids
    filter.first_time_contributor filter.member filter.needs_reply filter.needs_reply.after_hours filter.not_team
    filter.organisation_tags filter.repo_names filter.segment filter.tags filter.tone`,
  ),
  'create_routing_rule.source',
  ...fields('create_destination update_destination', 'filters topics'),
  ...fields(
    'create_sink update_sink',
    'fields filter filter.filter filter.segmentId filter.segment_id topics',
  ),
  // Permissions, taxonomy, note contents and export ordering.
  'create_api_key.scopes',
  'create_tag.entity_types',
  'add_note.mentions',
  'export_organisations.filter.sort',
  ...fields('set_workspace_settings', 'teamDomains team_domains'),
  ...fields('add_enterprise_client update_enterprise_client', 'allowedGrants'),
  ...fields('add_trusted_issuer update_trusted_issuer', 'acceptedAudiences allowedGrants'),
  // Event provenance or retry keys, not the subject being sent.
  ...fields(
    'add_note create_tracked_link update_tracked_link send_member_card send_member_to_agent send_organisation_card send_organisation_to_agent send_routing_test send_sink_test send_to_sink',
    'event_id',
  ),
  // Imported data, provenance and migration plans.
  'add_identity_fragment.fragment.source',
  'push_presence.records',
  'import_slack_export_batch.records',
  ...fields('import_csv_batch', 'headers rows'),
  ...fields(
    'start_migration',
    'datasets manifest.coverage manifest.files manifest.files[].customColumns manifest.files[].segment',
  ),
  ...fields(
    'stage_migration_page',
    `page.records page.records[].accounts page.records[].aliases page.records[].definition.entityTypes
    page.records[].emails page.records[].segmentIds page.records[].segments page.records[].subSources page.records[].tagIds
    page.records[].tags page.records[].warnings page.warnings`,
  ),
  ...fields(
    'cutover_migration',
    'acceptedGaps plan.sources plan.sources[].connectionId plan.workflows',
  ),
];

it('accounts for every write and every candidate selector exactly once', () => {
  expect(
    sweptTools
      .filter((t) => !previewFlags(t.name).length)
      .map((t) => t.name)
      .sort(),
  ).toEqual(Object.values(noPreview).flatMap(words).sort());
  // A precondition can only narrow a write. Its nested selectors must
  // correspond to an already classified input, never a new selection surface.
  const comparisons = [...candidates.keys()].filter((name) => name.includes('.expected.'));
  for (const name of comparisons)
    expect([...selectors, ...values]).toContain(name.replace('.expected.', '.'));
  expect([...selectors, ...values, ...comparisons].sort()).toEqual([...candidates.keys()].sort());
});

function* blanks(inputs: ReturnType<typeof writeInputs>, organisationSink: string) {
  for (const field of selectors) {
    const [name, ...path] = field.split('.');
    const tool = TOOLS_BY_NAME.get(name ?? '');
    if (!tool) throw new Error(field);
    const input = { ...inputs[tool.name] };
    // Replace the whole selection. A second selector or alias would mask the blank.
    if (
      ['tag_members', 'add_to_segment'].includes(tool.name) &&
      ['filter', 'connection_id', 'all'].includes(path[0] ?? '')
    )
      delete input.member_ids;
    if (field === 'send_to_sink.organisation_ids' || field === 'send_sink_test.organisation_id') {
      delete input.member_ids;
      delete input.member_id;
      input.sink = organisationSink;
    }
    if (tool.name === 'send_routing_test' && path[0] === 'connection_id') {
      delete input.rule;
      input.user_id = 'U123';
    }
    if (tool.name === 'export_event_attendance' && path[0] === 'event_id')
      input.connection = inputs.run_backfill?.id;
    if (path[0]?.startsWith('member')) {
      delete input.memberId;
      delete input.member_id;
    }
    const types = candidates.get(field);
    if (!types) throw new Error(field);
    const values: unknown[] = types.has('array')
      ? [[], [''], ['   ']]
      : types.has('object')
        ? [{}]
        : ['', '   '];
    for (const blank of values) {
      const nested = path.reduceRight<Record<string, unknown>>(
        (obj, key, index) => ({ [key]: index === path.length - 1 ? blank : obj }),
        {},
      );
      yield { tool, label: `${field} ${JSON.stringify(blank)}`, args: { ...input, ...nested } };
    }
  }
}

const exportReason =
  'Exports every row, like leaving it out; whether to refuse it is an open product decision.';
const emptyExportFilters = new Map([
  ['export_activity.filters {}', exportReason],
  ['export_members.filter {}', exportReason],
  ['export_organisations.filter {}', exportReason],
  ['export_organisations.filter.filters {}', exportReason],
]);

const unavailable = new Map([
  [
    'resolve_hubspot_conflict',
    'Needs a retired contact and a reviewed provider version. Omitting dry_run still previews.',
  ],
]);

// Resolve the target before testing its selection. A missing sink or link would mask a blank.
async function targets(
  tools: ReturnType<typeof sweepTools>,
  ctx: ToolContext,
  inputs: ReturnType<typeof writeInputs>,
) {
  const ws = ctx.workspaceId;
  const create = async (kind: string, config: Record<string, unknown>, name = kind) =>
    (
      (await tools.call(ws, 'create_connection', { kind, name, config }, false)) as {
        id: string;
      }
    ).id;
  const makeSink = async (mapping: string) => {
    const s3 = await create('piece:s3', { bucket: 'sweep-test' }, mapping);
    return ctx.run(async (tx) => {
      const sink = await engine.createSink(tx, {
        name: mapping,
        mapping,
        connectionId: s3,
      });
      await tx
        .update(schema.sinks)
        .set({ enabled: true, verifiedAt: new Date() })
        .where(eq(schema.sinks.id, sink.id));
      return sink.id;
    });
  };
  const sink = await makeSink('s3');
  inputs.send_to_sink = { ...inputs.send_to_sink, sink };
  inputs.send_sink_test = { ...inputs.send_sink_test, sink };
  const link = (await tools.call(ws, 'create_tracked_link', inputs.create_tracked_link, false)) as {
    id: string;
    finalUrl: string;
  };
  inputs.mint_link_recipients = { ...inputs.mint_link_recipients, id: link.id };
  return { link, create, makeSink };
}

async function setup(h: AuthHarness, dir: string) {
  const { t, auth } = h;
  const tools = sweepTools(t, dir);
  const { ws, ids } = await tools.fixture('standard');
  const ctx = tools.context(ws, false);
  const inputs = writeInputs(ids);
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const { link, create } = await targets(tools, ctx, inputs);
  const csv = await create('csv', { browserUpload: true });
  const params = new URL(link.finalUrl).searchParams;
  const file = join(dir, 'analytics.csv');
  await writeFile(file, 'User ID,Days active,Last active (UTC)\nU0ADA,1,2026-11-01\n');
  const memberSub = `sub_${'b'.repeat(64)}`;
  const orgSub = `sub_${'c'.repeat(64)}`;
  const key = await ctx.run(async (tx) => {
    const key = await createApiKey(tx, {
      name: 'sweep',
      scopes: ['read'],
      createdBy: { type: 'system' },
    });
    for (const [id, eventName] of [
      [memberSub, 'member.sent'],
      [orgSub, 'organisation.sent'],
      [inputs.cancel_event_subscription?.id as string, 'member.sent'],
    ] as const)
      await tx.insert(schema.mcpSubscriptions).values({
        id,
        eventName,
        principal: `api:${key.id}`,
        arguments: {},
        callbackHash: id,
        expiresAt: new Date('2099-01-01'),
      });
    return key;
  });
  await ctx.run(async (tx) => {
    await tx
      .update(schema.gatewayServers)
      .set({ policy: { fields: ['email'], tools: ['send'] } })
      .where(eq(schema.gatewayServers.id, ids.gateway));
    inputs.act = {
      code: `return await ocmgr.gateway('sweep-vendor','send',{email:'{{datum:${ids.member}.email}}'})`,
    };
    const [conversion] = await tx
      .insert(schema.activityEvents)
      .values({
        identityId: ids.identity,
        connectionId: ids.connection,
        externalId: 'conversion',
        type: 'form_submitted',
        occurredAt: new Date(),
      })
      .returning();
    if (!conversion) throw new Error('missing conversion');
    await tx.insert(schema.activityAttributions).values({
      activityEventId: conversion.id,
      utmSource: params.get('utm_source'),
      utmMedium: params.get('utm_medium'),
      utmCampaign: params.get('utm_campaign'),
      utmContent: params.get('utm_content'),
      utmTerm: params.get('utm_term'),
    });
    await tx
      .update(schema.connections)
      .set({ config: { connector: 'github', org: 'sweep' } })
      .where(eq(schema.connections.id, ids.connection));
    const app = await seedConnection(tx);
    await tx
      .update(schema.connections)
      .set({ config: { org: 'sweep', installation_id: 10 } })
      .where(eq(schema.connections.id, app));
    await engine.setCredentials(tx, app, {
      app_id: '1',
      pem: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    });
    inputs.github_redeliver_failed = {
      id: app,
      since: new Date(Date.now() - 3600000).toISOString(),
    };
    const slack = await seedConnection(tx, 'slack');
    await tx
      .update(schema.connections)
      .set({ config: { connector: 'slack' } })
      .where(eq(schema.connections.id, slack));
    await seedIdentity(tx, slack, { externalId: 'U0ADA' });
    await seedIdentity(tx, slack, { externalId: 'UBOT' });
    await engine.recordNonPersonEvidence(tx, slack, {
      bots: ['UBOT'],
      people: ['U0ADA'],
      observedAt: new Date().toISOString(),
    });
    await engine.configurePresence(tx, { connectionId: slack, enabled: true });
    const [rule] = await tx
      .insert(schema.routingRules)
      .values({
        name: 'Sweep channel',
        sourceKind: 'github',
        destinationKind: 'channel',
        destinationConnectionId: slack,
        destinationChannelId: 'C0123',
      })
      .returning();
    const inbound = await engine.recordInbound(tx, {
      connectionId: ids.connection,
      providerEventId: 'sweep',
      raw: Buffer.from('{}'),
      verified: true,
    });
    Object.assign(inputs, {
      import_slack_analytics: { connectionId: slack, file, from: '2026-11-01', to: '2026-11-01' },
      send_routing_test: { rule: rule?.id },
      send_member_card: { ...inputs.send_member_card, connection_id: slack },
      send_organisation_card: { ...inputs.send_organisation_card, connection_id: slack },
      send_member_to_agent: { ...inputs.send_member_to_agent, destination_id: memberSub },
      send_organisation_to_agent: { ...inputs.send_organisation_to_agent, destination_id: orgSub },
      publish_events: { since: '2020-01-01T00:00:00Z', event_id: ids.event },
      replay_inbound: { id: inbound.inbound_event_id },
      prepare_connection_webhook: { id: await seedConnection(tx, 'circle') },
      import_csv_batch: {
        ...inputs.import_csv_batch,
        id: csv,
        headers: ['Email or Identifier (Required)', 'First Name', 'Last Name', 'Company Name'],
        rows: [['sweep@example.test', 'Sweep', 'Person', 'Example']],
      },
      alias_organisation: { ...inputs.alias_organisation, canonical: 'domain:quillcorp-solo.test' },
    });
  });
  await ctx.run(async (tx) => {
    // A real second company for the alias and a verified lookup key for the batch.
    const other = await seedIdentity(tx, ids.connection);
    await tx.insert(schema.observations).values({
      identityId: other.id,
      ingestRunId: await seedIngestRun(tx, ids.connection),
      field: 'email',
      value: 'ada@alias-sweep.test',
      valueNorm: 'ada@alias-sweep.test',
      verified: true,
      observedAt: new Date(),
    });
    await engine.recomputeProfiles(tx, [other.memberId]);
    const [provider] = await tx
      .insert(schema.connections)
      .values({
        kind: 'enrichment',
        name: 'PDL',
        config: { connector: 'enrichment', provider: 'pdl' },
      })
      .returning();
    if (!provider) throw new Error('missing provider');
    await engine.setCredentials(tx, provider.id, { apiKey: 'fake-key' });
    await engine.setWorkspaceSettings(tx, { enrichmentCaps: { pdl: 10, apollo: 0 } });
  });
  // Independent pairs: a successful control must not consume the next preview's target.
  for (const name of ['bulk_unmerge', 'split_identity', 'merge_members', 'resolve_review_items']) {
    await ctx.run(async (tx) => {
      const a = await seedIdentity(tx, ids.connection);
      const b = await seedIdentity(tx, ids.connection);
      if (name === 'merge_members')
        inputs[name] = { member_id: a.memberId, other_member_id: b.memberId };
      else if (name === 'resolve_review_items') {
        const [row] = await tx
          .insert(schema.reviewItems)
          .values({
            aIdentityId: a.id < b.id ? a.id : b.id,
            bIdentityId: a.id < b.id ? b.id : a.id,
            score: 0.7,
            logit: 1,
            breakdown: { tier: 'probabilistic', signals: [], anchors: [] },
            evidence: [],
          })
          .returning();
        inputs[name] = { ...inputs[name], ids: [row?.id] };
      } else {
        await linkPair(tx, a.id, b.id);
        const member = await memberOf(tx, a.id);
        inputs[name] =
          name === 'bulk_unmerge'
            ? { filter: { member_id: member }, reason: 'sweep' }
            : { member_id: member, identity_id: a.id, reason: 'sweep' };
      }
    });
  }
  const { access, client, issuer, userId, grant } = await accessFixture(h);
  const authWs = access.workspaceId;
  inputs.reconnect_agent = grant;
  const owner = tools.context(authWs, false);
  owner.actor = { type: 'user', id: userId };
  owner.workspaceAccess = workspaceAccess(
    auth,
    {
      workspaceId: authWs,
      viewerId: userId,
      sessionUserId: userId,
      admin: true,
    },
    t.db,
  );
  for (const name of [
    'update_enterprise_client',
    'remove_enterprise_client',
    'rotate_enterprise_client_secret',
  ])
    inputs[name] = { ...inputs[name], id: client.id };
  for (const name of ['update_trusted_issuer', 'remove_trusted_issuer'])
    inputs[name] = { ...inputs[name], id: issuer.id };
  const empty = tools.context(await seedWorkspace(t.system), false);
  await tools.call(
    empty.workspaceId,
    'create_connection',
    { kind: 'csv', config: { browserUpload: true } },
    false,
  );
  function context(name: string) {
    if (name === 'reconnect_agent') return owner;
    if (/enterprise_client|trusted_issuer/.test(name)) return access;
    if (name === 'restore_default_reports' || name === 'verify_connections') return empty;
    if (name.endsWith('_to_agent')) return { ...ctx, actor: { type: 'api' as const, id: key.id } };
    return ctx;
  }
  return { inputs, context };
}

function monitor(db: TenantDb) {
  const calls: string[] = [];
  const send = (name: string) =>
    vi.fn(async () => {
      calls.push(name);
    });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    calls.push('fetch');
    throw new Error('unexpected network request');
  });
  // Redelivery previews read the list and payload. Only POST requests a retry.
  const delivery = {
    id: 1,
    guid: 'sweep-failed',
    installation_id: 10,
    delivered_at: new Date().toISOString(),
    status_code: 503,
  };
  const redeliver = engine.githubRedeliverFailed;
  vi.spyOn(engine, 'githubRedeliverFailed').mockImplementation((run, input, actor) =>
    redeliver(run, input, actor, {
      fetch: async (url, init) => {
        if (init?.method !== 'GET') {
          calls.push(`GitHub ${init?.method}`);
          return new Response(null, { status: 202 });
        }
        return Response.json(
          String(url).endsWith('/1')
            ? { ...delivery, request: { payload: { action: 'created' } } }
            : [delivery],
        );
      },
    }),
  );
  vi.spyOn(connectors, 'posterFor').mockReturnValue({
    poster: {
      post: async () => {
        calls.push('post');
        return { ts: '1.0', channelId: 'C0123' };
      },
      update: send('update'),
    },
  });
  vi.spyOn(engine, 'gatewayCallTool').mockImplementation(async () => {
    calls.push('gatewayCallTool');
    return { content: [] };
  });
  const fake = createFakeJudgment({ env: { OCMGR_JUDGMENT_FAKE: '1' } });
  const ask = vi.fn<typeof fake.ask>((...args) => {
    calls.push('tone provider');
    return fake.ask(...args);
  });
  const client = new Proxy(
    {
      health: vi.fn(async () => ({ ok: false })),
      publishCurrent: undefined,
      publish: vi.fn(async ({ destinationId }: { destinationId?: string }) => {
        calls.push('publish');
        return { duplicate: false, destinationIds: destinationId ? [destinationId] : [] };
      }),
      deleteMcpDestination: send('deleteMcpDestination'),
    },
    { get: (target, key) => (key in target ? Reflect.get(target, key) : send(String(key))) },
  );
  const eventsClient = vi.fn(() => client as unknown as EventsClient);
  const queues = {
    enqueueBackfill: vi.fn(async () => {
      calls.push('enqueueBackfill');
      return { status: 'no_worker' as const, hint: 'test' };
    }),
    enqueueInbound: send('enqueueInbound'),
    enqueueLinkIcons: send('enqueueLinkIcons'),
    enqueueSegmentRefresh: send('enqueueSegmentRefresh'),
    enqueueSinkBackfill: async () => {
      calls.push('enqueueSinkBackfill');
      return { queued: true };
    },
  } satisfies Required<Pick<ToolContext, Extract<keyof ToolContext, `enqueue${string}`>>>;
  function watch(ctx: ToolContext): ToolContext {
    const { webhook, sinkResolveHubspotConflict } = ctx;
    if (!webhook || !sinkResolveHubspotConflict) throw new Error('missing direct runtime');
    return {
      ...ctx,
      eventsClient,
      relabel: send('relabel'),
      activityTagged: send('activityTagged'),
      noteMentions: { validate: async () => true, notify: send('noteMentions.notify') },
      ...queues,
      // A preview may plan a backfill, never dispatch it to the worker.
      previewBackfill: async (input) => ({
        status: 'dry_run',
        connection_id: input.id,
        report: {},
      }),
      migration: new Proxy({} as NonNullable<ToolContext['migration']>, {
        get: (_, key) => send(String(key)),
      }),
      ...Object.fromEntries(
        [
          'presenceSync',
          'sinkVerify',
          'sinkTest',
          'memberRedact',
          'feedbackNotify',
          'judgmentEval',
          'createWorkspace',
        ].map((name) => [name, send(name)]),
      ),
      // Exercise the real evaluator. A preview must stop before either external call.
      toneEval: (input) =>
        engine.evaluateTone(db, ctx.workspaceId, input, {
          connectorFor(row) {
            const connector = connectors.connectorForConnection(row);
            if (!connector) return undefined;
            return {
              ...connector,
              readActivityBodies: async (_ctx, selected) => {
                calls.push('tone source');
                return new Map(selected.map((e) => [e.externalId, 'This did not work for me.']));
              },
            };
          },
          provider: { id: 'fake', capCalls: 1, provider: { ...fake, ask } },
        }),
      webhook: vi.fn((id, dry, ...rest) => {
        if (!dry) calls.push('webhook');
        return webhook(id, dry, ...rest);
      }),
      sinkResolveHubspotConflict: vi.fn((input) => {
        if (!input.dry_run) calls.push('sinkResolveHubspotConflict');
        return sinkResolveHubspotConflict(input);
      }),
    };
  }
  return { watch, calls, health: client.health };
}

describe.skipIf(databaseUrl() === null)('MCP write safety', () => {
  let h: AuthHarness;
  let dir: string;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `test:${Buffer.alloc(32, 7).toString('base64')}`);
    vi.stubEnv('OCMGR_LINKS', 'on');
    vi.stubEnv('OCMGR_EXPLORE', 'on');
    vi.stubEnv('OCMGR_LINK_POOL_HOSTS', 'go.example.test');
    vi.stubEnv('OCMGR_PUBLIC_URL', 'https://ocmgr.example');
    vi.stubEnv('OCMGR_HOOKDECK_API_KEY', undefined);
    dir = await mkdtemp(join(tmpdir(), 'ocmgr-writes-'));
    h = await authHarness();
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await h?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });
  it('refuses blank selectors but accepts an omitted export filter', async () => {
    const tools = sweepTools(h.t, dir);
    const { ws, ids } = await tools.fixture('standard');
    const inputs = writeInputs(ids);
    const ctx = tools.context(ws, false);
    // A live grant: a missing one would refuse the call before its blank selection counted.
    const { access, userId, grant } = await accessFixture(h);
    await h.auth.db
      .update(schema.authEnterpriseGrant)
      .set({ disconnectedAt: null, disconnectedBy: null })
      .where(eq(schema.authEnterpriseGrant.id, grant.grant_id));
    access.workspaceAccess = workspaceAccess(
      h.auth,
      { workspaceId: access.workspaceId, admin: true, operator: true },
      h.t.db,
    );
    inputs.disconnect_agent = { client_id: grant.client_id, user_id: userId };
    const { makeSink } = await targets(tools, ctx, inputs);
    const organisationSink = await makeSink('s3-organisations');
    expect(await tools.call(ws, 'export_members', {}, false)).toMatchObject({ members: 2 });
    const changed = await watchTables(h.t);
    const pending = new Map(emptyExportFilters);
    for (const { tool, label, args } of blanks(inputs, organisationSink)) {
      if (pending.delete(label)) {
        const omitted = await tools.call(ws, tool.name, inputs[tool.name], false);
        const receipts = await changed();
        // Compare the complete inline export and any disclosure audit, even for nested filters.
        await expect(tools.call(ws, tool.name, args, false), label).resolves.toEqual(omitted);
        expect(await changed(), label).toEqual(receipts);
        continue;
      }
      const parsed = tool.input.safeParse(args);
      if (!parsed.success) continue;
      const target = tool.name === 'disconnect_agent' ? access : ctx;
      const refusal = await invokeTool(tool, target, parsed.data).then(
        () => undefined,
        (err) => engine.classifyError(err).code,
      );
      expect.soft(await changed(), label).toEqual([]);
      expect.soft(['USAGE', 'NOT_FOUND'], `${label} returned ${refusal}`).toContain(refusal);
    }
    expect([...pending.keys()], 'stale empty export filters').toEqual([]);
    expect(await changed()).toEqual([]);
    const disconnect = TOOLS_BY_NAME.get('disconnect_agent');
    if (!disconnect) throw new Error('disconnect_agent');
    await invokeTool(disconnect, access, disconnect.input.parse(inputs.disconnect_agent));
    expect(await changed()).toContain('public.auth_enterprise_grant');
  });
  it('previews first, then proves the same request would have an effect', async () => {
    const { inputs, context } = await setup(h, dir);
    const { calls, watch, health } = monitor(h.t.db);
    const changed = await watchTables(h.t);
    for (const name of unavailable.keys()) expect(previewFlags(name), name).not.toHaveLength(0);
    for (const tool of sweptTools) {
      const name = tool.name;
      for (const flag of previewFlags(name)) {
        const input = inputs[name];
        const ctx = watch(context(name));
        const preview = tool.input.parse({ ...input, [flag]: true });
        expect(preview, name).toMatchObject({ [flag]: true });
        calls.length = 0;
        health.mockClear();
        const run = (data: unknown) =>
          invokeTool(tool, ctx, data).then(
            (output) => (name === 'act' ? ((output as { error?: unknown }).error ?? null) : null),
            String,
          );
        const failure = await run(preview);
        expect.soft(health, name).not.toHaveBeenCalled();
        expect.soft(await changed(), `${name} preview`).toEqual([]);
        expect.soft(calls.slice(), `${name} preview`).toEqual([]);
        calls.length = 0;
        if (unavailable.has(name)) {
          expect.soft(failure, name).not.toBeNull();
          continue;
        }
        expect.soft(failure, `${name} preview`).toBeNull();
        const control = await run(tool.input.parse(input));
        if (name === 'evaluate_tone') expect.soft(calls, name).toContain('tone provider');
        expect.soft(control, `${name} control`).toBeNull();
        expect
          .soft([...(await changed()), ...calls], `${name} control had no effect`)
          .not.toHaveLength(0);
      }
    }
  });
});
