/**
 * The third column of the parity matrix (ADR 0019), checked against a running
 * app rather than a list.
 *
 * `packages/cli/test/parity.test.ts` proves tool ↔ CLI, because it is the only
 * package that can see both. This is the other half: every tool has a REST
 * route, that route is the one the tool declares, the app really answers it,
 * and `/openapi.json` really describes it. A matrix that agrees with itself but
 * not with the server would be worse than no matrix.
 */
import {
  ALLOWLISTED_ROUTES,
  hostedToolScope,
  PARITY_MATRIX,
  REST_WITHOUT_TOOL,
  TOOLS,
} from '@ocmgr/mcp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { exemptFromGate } from '../src/hosting-gate.js';
import { exemptToolCall, scopeForTool } from '../src/mcp.js';
import { openApiDocument } from '../src/openapi.js';
import { boundRoutes, openApiPath } from '../src/v1/bindings.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

const routes = boundRoutes();
const primary = routes.filter((r) => r.alias !== true);

/**
 * A binding's `path` with real values in its parameters — the URL a client
 * would actually call.
 *
 * It alternates on the escape first, exactly as `openApiPath` does, because the
 * two forms overlap in `/review/:id\:decide`: substituting parameters first
 * turns the literal `:decide` into a second parameter, and the request then
 * goes to a route that does not exist.
 */
const concrete = (path: string, value: (name: string) => string): string =>
  path.replace(/\\:|:([a-zA-Z_]+)/g, (_match, name: string | undefined) =>
    name === undefined ? ':' : value(name),
  );

describe('route ↔ tool', () => {
  it('hosted discovery withholds every REST admin capability', () => {
    for (const route of primary) {
      if (route.scope === 'admin')
        expect(hostedToolScope(route.definition), route.tool).toBe('admin');
    }
  });

  it('every tool has exactly one primary route, and it is the one the tool declares', () => {
    for (const tool of TOOLS) {
      const mine = primary.filter((r) => r.tool === tool.name);
      expect(
        mine.map((r) => r.route),
        tool.name,
      ).toEqual([tool.route]);
    }
  });

  it('every route names a tool that exists, and aliases only alias', () => {
    for (const route of routes) {
      expect(route.definition.name).toBe(route.tool);
      if (route.alias === true) {
        expect(route.route, `${route.route} is an alias`).not.toBe(route.definition.route);
        expect(primary.some((p) => p.tool === route.tool)).toBe(true);
      }
    }
  });

  it('the matrix reads as a table, all three columns filled', () => {
    const byTool = new Map(primary.map((r) => [r.tool, r]));
    const table = PARITY_MATRIX.map((r) => {
      const route = byTool.get(r.tool);
      return `${r.tool} | ${r.cli} | ${route?.route ?? 'MISSING'} | ${r.write ? 'write' : 'read'}`;
    });
    expect(table).toEqual([
      'list_gateway_actions | ocmgr gateway actions | GET /v1/gateway-servers/{id}/actions | read',
      'propose_gateway_policy | ocmgr gateway request | POST /v1/gateway-servers/{id}/requests | write',
      'get_gateway_request | ocmgr gateway request-status | GET /v1/gateway-requests/{id} | read',
      'decide_gateway_request | ocmgr gateway decision | POST /v1/gateway-requests/{id}/decision | write',
      'configure_workflow_reporting | ocmgr events reporting | PUT /v1/events/subscriptions/{id}/reporting | write',
      'start_workflow_run | ocmgr events run start | POST /v1/workflow-runs | write',
      'decide_run_link | ocmgr events run link | POST /v1/workflow-runs/{id}/link | write',
      'list_run_link_addresses | ocmgr events run addresses | GET /v1/run-link-addresses | read',
      'update_run_link_address | ocmgr events run address | PATCH /v1/run-link-addresses/{id} | write',
      'automation_callback | ocmgr automations callback | POST /v1/automations/callback | write',
      'report_workflow_progress | ocmgr events run report | POST /v1/workflow-runs/{run_id}/updates | write',
      'get_workflow_run | ocmgr events run show | GET /v1/workflow-runs/{id} | read',
      'list_member_timeline | ocmgr actions timeline | GET /v1/members/{id}/timeline | read',
      'list_outcomes | ocmgr outcomes list | GET /v1/outcomes | read',
      'preview_outcome | ocmgr outcomes preview | POST /v1/outcomes/preview | read',
      'save_outcome | ocmgr outcomes save | POST /v1/outcomes | write',
      'get_outcome_report | ocmgr outcomes report | GET /v1/outcomes/{id} | read',
      'list_signal_webhooks | ocmgr webhooks list | GET /v1/signal-webhooks | read',
      'create_signal_webhook | ocmgr webhooks create | POST /v1/signal-webhooks | write',
      'manage_signal_webhook | ocmgr webhooks manage | POST /v1/signal-webhooks/manage | write',
      'list_automations | ocmgr automations list | GET /v1/automations | read',
      'list_community_actions | ocmgr actions list | GET /v1/community-actions | read',
      'get_community_action | ocmgr actions show | GET /v1/community-actions/{id} | read',
      'report_community_action | ocmgr actions report | POST /v1/community-actions | write',
      'list_attention_items | ocmgr attention list | GET /v1/attention | read',
      'get_attention_summary | ocmgr attention summary | GET /v1/attention/summary | read',
      'get_attention_item | ocmgr attention show | GET /v1/attention/{id} | read',
      'triage_issue | ocmgr attention triage | POST /v1/attention/issues/{id} | write',
      'get_attention_preferences | ocmgr attention preferences | GET /v1/attention-notifications | read',
      'set_attention_preferences | ocmgr attention notify | PUT /v1/attention-notifications | write',
      'create_gateway_server | ocmgr gateway create | POST /v1/gateway-servers | write',
      'update_gateway_server | ocmgr gateway update | PATCH /v1/gateway-servers/{id} | write',
      'delete_gateway_server | ocmgr gateway delete | DELETE /v1/gateway-servers/{id} | write',
      'connect_gateway_server | ocmgr gateway connect | POST /v1/gateway-servers/{id}/connect | write',
      'list_gateway_servers | ocmgr gateway list | GET /v1/gateway-servers | read',
      'get_gateway_server | ocmgr gateway show | GET /v1/gateway-servers/{id} | read',
      'set_gateway_policy | ocmgr gateway policy | PUT /v1/gateway-servers/{id}/policy | write',
      'preview_resolution | ocmgr gateway preview | POST /v1/gateway-servers/{id}/preview | read',
      'list_resolutions | ocmgr gateway resolutions | GET /v1/resolutions | read',
      'get_community_network | ocmgr network graph | GET /v1/network | read',
      'list_network_evidence | ocmgr network evidence | GET /v1/network/evidence | read',
      'list_event_attendance | ocmgr attendance list | GET /v1/event-attendance | read',
      'export_event_attendance | ocmgr attendance export | GET /v1/export/event-attendance | read',
      'create_tracked_link | ocmgr links create | POST /v1/tracked-links | write',
      'update_tracked_link | ocmgr links update | PATCH /v1/tracked-links/{id} | write',
      'archive_tracked_link | ocmgr links archive | POST /v1/tracked-links/{id}/archive | write',
      'takedown_tracked_link | ocmgr links takedown | POST /v1/tracked-links/{id}/takedown | write',
      'clear_link_click_suspect | ocmgr links clear-suspect | POST /v1/tracked-links/{id}/clicks/{click_id}/clear-suspect | write',
      'list_tracked_links | ocmgr links list | GET /v1/tracked-links | read',
      'get_tracked_link | ocmgr links show | GET /v1/tracked-links/{id} | read',
      'mint_link_recipients | ocmgr links recipients | POST /v1/tracked-links/{id}/recipients | write',
      'list_link_clicks | ocmgr links clicks | GET /v1/tracked-links/{id}/clicks | read',
      'check_link_slug | ocmgr links check-slug | GET /v1/tracked-links/slug-availability | read',
      'get_tracked_link_qr | ocmgr links qr | GET /v1/tracked-links/{id}/qr | read',
      'get_attribution_report | ocmgr attribution report | GET /v1/attribution/report | read',
      'list_conversion_attributions | ocmgr attribution conversions | GET /v1/attribution/conversions | read',
      'explain_attribution | ocmgr attribution explain | GET /v1/activity/{id}/attribution | read',
      'list_member_link_clicks | ocmgr attribution clicks | GET /v1/members/{id}/link-clicks | read',
      'rebuild_attribution | ocmgr attribution rebuild | POST /v1/attribution/rebuild | write',
      'get_digest | ocmgr digest | GET /v1/digest | read',
      'explore | ocmgr explore | POST /v1/explore | read',
      'act | ocmgr act | POST /v1/act | write',
      'list_organisation_sets | ocmgr organisations sets list | GET /v1/organisation-sets | read',
      'get_organisation_set | ocmgr organisations sets show | GET /v1/organisation-sets/{id} | read',
      'preview_organisation_set | ocmgr organisations sets preview | POST /v1/organisation-sets/preview | read',
      'create_organisation_set | ocmgr organisations sets create | POST /v1/organisation-sets | write',
      'update_organisation_set | ocmgr organisations sets update | PATCH /v1/organisation-sets/{id} | write',
      'delete_organisation_set | ocmgr organisations sets delete | DELETE /v1/organisation-sets/{id} | write',
      'refresh_organisation_set | ocmgr organisations sets refresh | POST /v1/organisation-sets/{id}/refresh | write',

      'list_reports | ocmgr reports list | GET /v1/reports | read',
      'get_report | ocmgr reports show | GET /v1/reports/{id} | read',
      'create_report | ocmgr reports create | POST /v1/reports | write',
      'restore_default_reports | ocmgr reports restore-defaults | POST /v1/reports/restore-defaults | write',
      'update_report | ocmgr reports update | PATCH /v1/reports/{id} | write',
      'delete_report | ocmgr reports delete | POST /v1/reports/{id}/delete | write',
      'run_report | ocmgr reports run | POST /v1/reports/{id}/run | read',
      'run_query | ocmgr analytics query | POST /v1/analytics/query | read',
      'describe_analytics | ocmgr analytics describe | GET /v1/analytics | read',
      'get_metric | ocmgr analytics metric | POST /v1/analytics/metric | read',
      'list_crm_assertions | ocmgr crm list | GET /v1/crm | read',
      'configure_presence | ocmgr presence configure | POST /v1/presence/sources | write',
      'push_presence | ocmgr presence push | POST /v1/presence | write',
      'list_presence | ocmgr presence list | GET /v1/presence | read',
      'get_presence_summary | ocmgr presence summary | GET /v1/presence/summary | read',
      'export_presence | ocmgr presence export | GET /v1/presence/export | read',
      'sync_presence | ocmgr presence sync | POST /v1/presence/sync | write',
      'import_slack_analytics | ocmgr presence import-slack-analytics | POST /v1/presence/slack-analytics | write',
      'add_note | ocmgr notes add | POST /v1/notes | write',
      'update_note | ocmgr notes update | PATCH /v1/notes/{note_id} | write',
      'delete_note | ocmgr notes delete | DELETE /v1/notes/{note_id} | write',
      'list_notes | ocmgr notes list | GET /v1/notes | read',
      'set_segment_member_status | ocmgr segments set-status | POST /v1/segments/{segment}/members/{memberId}/status | write',
      'get_segment_member_status | ocmgr segments member-status | GET /v1/segments/{segment}/members/{memberId}/status | read',
      'inspect_migration | ocmgr migration inspect | POST /v1/migrations/inspect | read',
      'start_migration | ocmgr migration start | POST /v1/migrations | write',
      'get_migration_status | ocmgr migration status | GET /v1/migrations/{id} | read',
      'resume_migration | ocmgr migration resume | POST /v1/migrations/{id}/resume | write',
      'cancel_migration | ocmgr migration cancel | POST /v1/migrations/{id}/cancel | write',
      'get_migration_report | ocmgr migration report | GET /v1/migrations/{id}/report | read',
      'stage_migration_page | ocmgr migration stage | POST /v1/migrations/{id}/pages | write',
      'list_migration_records | ocmgr migration records | GET /v1/migrations/{id}/records | read',
      'run_migration_page | ocmgr migration run | POST /v1/migrations/{id}/run | write',
      'cutover_migration | ocmgr migration cutover | POST /v1/migrations/{id}/cutover | write',
      'list_pieces | ocmgr pieces list | GET /v1/pieces | read',
      'enrich_member | ocmgr enrich | POST /v1/members/{id}/enrich | write',
      'enrich_members | ocmgr enrich | POST /v1/enrichment/batch | write',
      'get_usage | ocmgr usage | GET /v1/usage | read',
      'get_enrichment_usage | ocmgr enrichment usage | GET /v1/enrichment/usage | read',
      'list_inbound | ocmgr inbound list | GET /v1/inbound | read',
      'get_inbound_event | ocmgr inbound show | GET /v1/inbound/{id} | read',
      'replay_inbound | ocmgr inbound replay | POST /v1/inbound/{id}/replay | write',
      'push_source_data | ocmgr sources push | POST /v1/sources/{id}/push | write',
      'import_slack_export_batch | ocmgr slack-export import | POST /v1/connections/{id}/slack-export | write',
      'import_csv_batch | ocmgr csv import | POST /v1/connections/{id}/csv-upload | write',
      'propose_csv_mapping | ocmgr csv propose | POST /v1/csv/propose | read',
      'run_backfill | ocmgr ingest | POST /v1/connections/{id}/backfill | write',
      'get_setup_status | ocmgr setup status | GET /v1/setup | read',
      'github_redeliver_failed | ocmgr connection github-redeliver | POST /v1/connections/{id}/github-redeliver | write',
      'verify_connection | ocmgr connection verify | POST /v1/connections/{id}/verify | write',
      'verify_connections | ocmgr connection verify-all | POST /v1/connections/verify | write',
      'create_api_key | ocmgr apikey create | POST /v1/api-keys | write',
      'create_workspace | ocmgr workspace create | POST /v1/workspaces | write',
      'list_api_keys | ocmgr apikey list | GET /v1/api-keys | read',
      'get_scim_connection | ocmgr sso scim status | GET /v1/sso/scim | read',
      'create_scim_connection | ocmgr sso scim create | POST /v1/sso/scim | write',
      'rotate_scim_token | ocmgr sso scim rotate | POST /v1/sso/scim/rotate | write',
      'revoke_scim_token | ocmgr sso scim revoke | POST /v1/sso/scim/revoke | write',
      'remove_scim_connection | ocmgr sso scim remove | DELETE /v1/sso/scim | write',
      'list_sso_domains | ocmgr sso domain list | GET /v1/sso/domains | read',
      'add_sso_domain | ocmgr sso domain add | POST /v1/sso/domains | write',
      'verify_sso_domain | ocmgr sso domain verify | POST /v1/sso/domains/{domain}/verify | write',
      'remove_sso_domain | ocmgr sso domain remove | DELETE /v1/sso/domains/{domain} | write',
      'get_sso_provider | ocmgr sso provider show | GET /v1/sso/provider | read',
      'set_sso_provider | ocmgr sso provider set | PUT /v1/sso/provider | write',
      'remove_sso_provider | ocmgr sso provider remove | DELETE /v1/sso/provider | write',
      'test_sso_provider | ocmgr sso provider test | POST /v1/sso/provider/test | read',
      'list_workspace_users | ocmgr admin user list | GET /v1/workspace-users | read',
      'list_my_workspaces | ocmgr workspace mine | GET /v1/workspaces/mine | read',
      'list_agent_connections | ocmgr admin agent list | GET /v1/agent-connections | read',
      'disconnect_agent | ocmgr admin agent disconnect | POST /v1/agent-connections/disconnect | write',
      'reconnect_agent | ocmgr admin agent reconnect | POST /v1/agent-connections/reconnect | read',
      'list_enterprise_clients | ocmgr idp client list | GET /v1/idp/clients | read',
      'add_enterprise_client | ocmgr idp client add | POST /v1/idp/clients | write',
      'update_enterprise_client | ocmgr idp client update | PATCH /v1/idp/clients/{id} | write',
      'rotate_enterprise_client_secret | ocmgr idp client rotate-secret | POST /v1/idp/clients/{id}/rotate-secret | write',
      'remove_enterprise_client | ocmgr idp client remove | DELETE /v1/idp/clients/{id} | write',
      'list_trusted_issuers | ocmgr idp trust list | GET /v1/idp/trust | read',
      'add_trusted_issuer | ocmgr idp trust add | POST /v1/idp/trust | write',
      'update_trusted_issuer | ocmgr idp trust update | PATCH /v1/idp/trust/{id} | write',
      'remove_trusted_issuer | ocmgr idp trust remove | DELETE /v1/idp/trust/{id} | write',
      'revoke_api_key | ocmgr apikey revoke | DELETE /v1/api-keys/{id} | write',
      'create_connection | ocmgr connection create | POST /v1/connections | write',
      'connect_connection | ocmgr connection connect | POST /v1/connections/{id}/connect | write',
      'prepare_connection_webhook | ocmgr connection webhook | POST /v1/connections/{id}/webhook | write',
      'get_connection | ocmgr connection show | GET /v1/connections/{id} | read',
      'rotate_workspace_key | ocmgr keys rotate-workspace | POST /v1/admin/keys/rotate-workspace | write',
      'search_members | ocmgr members search | GET /v1/members | read',
      'get_member | ocmgr members show | GET /v1/members/{id} | read',
      'list_member_review | ocmgr members review | GET /v1/members/{id}/review | read',
      'list_busy_threads | ocmgr activity threads | GET /v1/activity/threads | read',
      'get_activity_summary | ocmgr activity summary | GET /v1/activity/summary | read',
      'list_activity | ocmgr activity | GET /v1/activity | read',
      'get_review_queue | ocmgr review list | GET /v1/review | read',
      'explain_link | ocmgr members explain | GET /v1/members/{id}/explain | read',
      'resolve_review_item | ocmgr review decide | POST /v1/review/{id}:decide | write',
      'resolve_review_items | ocmgr review decide | POST /v1/review:decide | write',
      'merge_members | ocmgr members merge | POST /v1/members/{id}/merge | write',
      'redact_member | ocmgr members redact | POST /v1/members/{id}/erase | write',
      'add_identity_fragment | ocmgr members add-fragment | POST /v1/members/{id}/fragments | write',
      'export_activity | ocmgr activity export | GET /v1/export/activity | read',
      'export_members | ocmgr export | GET /v1/export | write',
      'list_tags | ocmgr tags list | GET /v1/tags | read',
      'create_tag | ocmgr tags create | POST /v1/tags | write',
      'update_tag | ocmgr tags update | PATCH /v1/tags/{id} | write',
      'tag_member | ocmgr tags add | POST /v1/members/{id}/tags | write',
      'untag_member | ocmgr tags remove | POST /v1/members/{id}/tags/remove | write',
      'tag_members | ocmgr tags bulk | POST /v1/tags/{id}/members | write',
      'list_segments | ocmgr segments list | GET /v1/segments | read',
      'create_segment | ocmgr segments create | POST /v1/segments | write',
      'update_segment | ocmgr segments update | PATCH /v1/segments/{id} | write',
      'add_to_segment | ocmgr segments add | POST /v1/segments/{id}/members | write',
      'archive_custom_field | ocmgr custom-fields delete | POST /v1/custom-fields/archive | write',
      'list_custom_fields | ocmgr custom-fields list | GET /v1/custom-fields | read',
      'update_custom_field | ocmgr custom-fields update | PATCH /v1/custom-fields/{field} | write',
      'set_custom_field | ocmgr custom-fields set | POST /v1/members/{id}/custom-fields | write',
      'delete_tag | ocmgr tags delete | POST /v1/tags/{id}/delete | write',
      'remove_from_segment | ocmgr segments remove | POST /v1/segments/{id}/members/remove | write',
      'segment_status | ocmgr segments status | GET /v1/segments/{id} | read',
      // The filter language reaches a client here. `preview` is the read that
      // has to be a POST; see the write/read check below.
      'list_segment_fields | ocmgr segments fields | GET /v1/segments/fields | read',
      'preview_segment | ocmgr segments preview | POST /v1/segments/preview | read',
      'segment_history | ocmgr segments history | GET /v1/segments/{id}/history | read',
      'refresh_segment | ocmgr segments refresh | POST /v1/segments/{id}/refresh | write',
      'update_connection | ocmgr connection update | PATCH /v1/connections/{id} | write',
      'list_links | ocmgr merge list | GET /v1/links | read',
      'unmerge_link | ocmgr merge undo | DELETE /v1/links/{id} | write',
      'split_identity | ocmgr merge split | POST /v1/members/{id}/split | write',
      'list_audit | ocmgr audit list | GET /v1/audit | read',
      'list_connectors | ocmgr connection kinds | GET /v1/connectors | read',
      'describe_connector | ocmgr connection setup | GET /v1/connectors/{kind} | read',
      'list_connections | ocmgr connection list | GET /v1/connections | read',
      'get_connection_stats | ocmgr connection stats | GET /v1/connections/{id}/stats | read',
      'list_connection_runs | ocmgr connection runs | GET /v1/connections/{id}/runs | read',
      'get_workspace_settings | ocmgr workspace settings show | GET /v1/settings | read',
      'set_workspace_settings | ocmgr workspace settings set | PATCH /v1/settings | write',
      'list_organisations | ocmgr organisations list | GET /v1/organisations | read',
      'get_organisation | ocmgr organisations show | GET /v1/organisations/{id} | read',
      'tag_organisation | ocmgr organisations tag | POST /v1/organisations/{id}/tags | write',
      'untag_organisation | ocmgr organisations untag | POST /v1/organisations/{id}/tags/remove | write',
      'export_organisations | ocmgr organisations export | GET /v1/export/organisations | read',
      'workspace_stats | ocmgr stats | GET /v1/stats | read',
      'evaluate_judgment | ocmgr judgment eval | GET /v1/match/judgment-eval | read',
      'list_judgments | ocmgr judgment list | GET /v1/judgments | read',
      'get_tone_summary | ocmgr tone summary | GET /v1/activity/tone-summary | read',
      'evaluate_tone | ocmgr tone eval | GET /v1/activity/tone-eval | read',
      'get_ops_status | ocmgr jobs status | GET /v1/ops | read',
      'get_db_statements | ocmgr db statements | GET /v1/ops/statements | read',
      'reset_db_statements | ocmgr db statements reset | POST /v1/ops/statements/reset | write',
      'list_routing_rules | ocmgr routing rule list | GET /v1/routing-rules | read',
      'list_routing_templates | ocmgr routing templates | GET /v1/routing-templates | read',
      'get_routing_rule | ocmgr routing rule show | GET /v1/routing-rules/{id} | read',
      'create_routing_rule | ocmgr routing rule create | POST /v1/routing-rules | write',
      'update_routing_rule | ocmgr routing rule update | PATCH /v1/routing-rules/{id} | write',
      'delete_routing_rule | ocmgr routing rule delete | POST /v1/routing-rules/{id}/delete | write',
      'list_routing_deliveries | ocmgr routing deliveries | GET /v1/routing-deliveries | read',
      'send_routing_test | ocmgr routing test | POST /v1/routing-rules/{id}/test | write',
      // Outbound events (ADR 0017). The two reads answer on every install —
      // they read our own table and our own catalogue — while the three that
      // need Outpost report `configured: false` rather than failing, except the
      // portal, which is `admin` and throws because there is nothing to open.
      'list_events | ocmgr events list | GET /v1/events | read',
      'list_event_topics | ocmgr events topics | GET /v1/events/topics | read',
      'list_event_triggers | ocmgr events subscriptions triggers | GET /v1/events/subscriptions/triggers | read',
      'get_event_context | ocmgr events show | GET /v1/events/context/{eventId} | read',
      'list_event_subscriptions | ocmgr events subscriptions list | GET /v1/events/subscriptions | read',
      'cancel_event_subscription | ocmgr events subscriptions cancel | DELETE /v1/events/subscriptions/{id} | write',
      'publish_events | ocmgr events publish | POST /v1/events/publish | write',
      'start_event_delivery | ocmgr events delivery start | POST /v1/events/delivery/start | write',
      'get_destination_volume | ocmgr events destination volume | POST /v1/destinations/volume | read',
      'send_destination_test | ocmgr events destination test | POST /v1/destinations/{id}/test | write',
      'send_member_to_agent | ocmgr members send-agent | POST /v1/members/{id}/send-agent | write',
      'send_organisation_to_agent | ocmgr organisations send-agent | POST /v1/organisations/{id}/send-agent | write',
      'list_destination_types | ocmgr events destination types | GET /v1/destinations/types | read',
      'get_destination | ocmgr events destination show | GET /v1/destinations/{id} | read',
      'create_destination | ocmgr events destination create | POST /v1/destinations | write',
      'update_destination | ocmgr events destination update | PATCH /v1/destinations/{id} | write',
      'delete_destination | ocmgr events destination delete | DELETE /v1/destinations/{id} | write',
      'enable_destination | ocmgr events destination enable | POST /v1/destinations/{id}/enable | write',
      'disable_destination | ocmgr events destination disable | POST /v1/destinations/{id}/disable | write',
      'rotate_destination_secret | ocmgr events destination rotate-secret | POST /v1/destinations/{id}/rotate-secret | write',
      'list_outbox_deliveries | ocmgr events outbox | GET /v1/events/outbox | read',
      'list_delivery_attempts | ocmgr events attempts | GET /v1/events/attempts | read',
      'get_delivery_attempt | ocmgr events attempt show | GET /v1/events/attempts/{id} | read',
      'retry_event_delivery | ocmgr events retry | POST /v1/events/{eventId}/retry | write',
      'list_destinations | ocmgr events destinations | GET /v1/destinations | read',
      'create_destinations_portal | ocmgr events portal | POST /v1/destinations/portal | write',
      'list_discovered_targets | ocmgr connection discover | GET /v1/connections/{id}/discover | read',
      // Undoing a run, and undoing that. Both `admin`, and the second is the
      // reason the first is safe to offer at all.
      // One person's card, on demand: no rule, no delivery row.
      'send_member_card | ocmgr members send-card | POST /v1/members/{id}/send-card | write',
      'send_organisation_card | ocmgr organisations send-card | POST /v1/organisations/{id}/send-card | write',
      'bulk_unmerge | ocmgr merge bulk-undo | POST /v1/merges:bulk-undo | write',
      'undo_bulk_action | ocmgr audit undo | POST /v1/audit-groups/{id}/undo | write',
      'classify_non_person_accounts | ocmgr members classify-non-persons | POST /v1/non-person-accounts/classify | write',
      'clear_non_person_account | ocmgr members clear-non-person | POST /v1/members/{id}/clear-non-person | write',
      // Sinks (ADR 0031): CRM and warehouse push, the pieces host in reverse.
      'list_sinks | ocmgr sink list | GET /v1/sinks | read',
      'get_sink | ocmgr sink show | GET /v1/sinks/{id} | read',
      'create_sink | ocmgr sink create | POST /v1/sinks | write',
      'update_sink | ocmgr sink update | PATCH /v1/sinks/{id} | write',
      'delete_sink | ocmgr sink delete | POST /v1/sinks/{id}/delete | write',
      'verify_sink | ocmgr sink verify | POST /v1/sinks/{id}/verify | write',
      'backfill_sink | ocmgr sink backfill | POST /v1/sinks/{id}/backfill | write',
      'list_sink_deliveries | ocmgr sink deliveries | GET /v1/sink-deliveries | read',
      'retry_sink_delivery | ocmgr sink retry | POST /v1/sink-deliveries/{id}/retry | write',
      'close_sink_erasure | ocmgr sink close-erasure | POST /v1/sink-deliveries/{id}/close-erasure | write',
      'resolve_hubspot_conflict | ocmgr sink resolve-hubspot-conflict | POST /v1/sink-deliveries/{id}/resolve-hubspot-conflict | write',
      'send_sink_test | ocmgr sink test | POST /v1/sinks/{id}/test | write',
      'send_to_sink | ocmgr sink send | POST /v1/sinks/{id}/send | write',
      'tag_activity | ocmgr activity tag | POST /v1/activity/{event_id}/tags | write',
      'untag_activity | ocmgr activity untag | DELETE /v1/activity/{event_id}/tags/{tag} | write',
      'alias_organisation | ocmgr organisations alias | POST /v1/organisations/aliases | write',
      'unalias_organisation | ocmgr organisations unalias | POST /v1/organisations/aliases/remove | write',
      'list_organisation_aliases | ocmgr organisations aliases | GET /v1/organisations/aliases | read',
      'tag_organisations | ocmgr organisations tag-bulk | POST /v1/organisations/tags | write',
      'exclude_organisation | ocmgr organisations exclude | POST /v1/organisations/{id}/exclude | write',
      'restore_organisation | ocmgr organisations restore | POST /v1/organisations/{id}/exclude/remove | write',
      'list_organisation_exclusions | ocmgr organisations exclusions | GET /v1/organisations/exclusions | read',
      'set_organisation_custom_field | ocmgr custom-fields set-organisation | POST /v1/organisations/{id}/custom-fields | write',
      'submit_feedback | ocmgr feedback send | POST /v1/feedback | read',
      'list_feedback | ocmgr feedback list | GET /v1/feedback | read',
    ]);
  });

  it('aliases share the canonical tool', () => {
    const aliases = routes.filter((r) => r.alias === true);
    expect(aliases.map((a) => `${a.route} → ${a.tool}`)).toEqual([
      'GET /v1/idp/clients/{id} → list_enterprise_clients',
      'GET /v1/reports/{id}.png → run_report',
      'GET /v1/reports/{id}.svg → run_report',
      // ADR 0036, decision 6: a status on a selection is the same tool as a
      // status on one member, with the members in the body.
      'POST /v1/segments/{segment}/members/status → set_segment_member_status',
      'GET /v1/members/{id}/activity → list_activity',
      // A test message to a person has no rule to put in the path, and it is
      // the same capability as testing one: one tool, two addresses.
      'POST /v1/routing-tests → send_routing_test',
      'DELETE /v1/reports/{id} → delete_report',
      'DELETE /v1/tags/{id} → delete_tag',
      'DELETE /v1/routing-rules/{id} → delete_routing_rule',
      'DELETE /v1/sinks/{id} → delete_sink',
    ]);
  });

  /**
   * The method and the tool's `write` flag say the same thing, with one
   * deliberate exception.
   *
   * `POST /v1/segments/preview` is a read: a filter is a tree of nested objects
   * and arrays, there is no honest way to put one in a query string, and the
   * alternative — making it a write so the shapes line up — would put a read
   * behind the `write` scope on all three surfaces. So the exception is named
   * here rather than the check being softened to "GET implies read", which
   * would let a genuine write acquire a GET route unnoticed.
   */
  const READS_THAT_POST = new Set([
    'POST /v1/sso/provider/test', // Explicit discovery probe; no provider or domain mutation.

    'POST /v1/csv/propose', // Header and sample-row arrays need a body; no rows are imported.
    'POST /v1/explore', // JavaScript bodies belong in a body; graph access remains read-only.
    'POST /v1/gateway-servers/{id}/preview', // Nested tool arguments; admin-only availability read.
    'POST /v1/organisation-sets/preview',
    'POST /v1/segments/preview',
    'POST /v1/outcomes/preview',
    'POST /v1/migrations/inspect',
    'POST /v1/analytics/query',
    'POST /v1/analytics/metric', // Structured period/grain inputs; aggregate read only.
    'POST /v1/reports/{id}/run',
    // A volume preview reads events; its per-topic filter objects belong in a JSON body.
    'POST /v1/destinations/volume',
    // Any access level may report a problem with Datum; it writes only its own feedback row.
    'POST /v1/feedback',
    // Any role may undo a Disconnect on its own enterprise grant; the service
    // refuses everyone but that person.
    'POST /v1/agent-connections/reconnect',
  ]);

  it('keeps tool scope aligned with each route, including member disclosure by GET', () => {
    for (const route of routes) {
      const needsWrite =
        route.route === 'GET /v1/export' ||
        (route.method !== 'GET' && !READS_THAT_POST.has(route.route));
      expect(route.definition.write, route.route).toBe(needsWrite);
    }
  });

  it('requires write scope and an unpaused instance for act on REST and hosted MCP', () => {
    const route = routes.find((route) => route.tool === 'act');
    expect(route).toMatchObject({
      method: 'POST',
      route: 'POST /v1/act',
      definition: { write: true },
    });
    expect(route?.scope ?? (route?.definition.write ? 'write' : 'read')).toBe('write');
    expect(scopeForTool('act')).toBe('write');
    expect(exemptFromGate('POST', '/v1/act')).toBe(false);
    for (const dry_run of [false, true])
      expect(
        exemptToolCall({
          method: 'tools/call',
          params: { name: 'act', arguments: { code: 'return 1', dry_run } },
        }),
      ).toBe(false);
  });

  it('every read that has to POST is one somebody decided on', () => {
    // The exception list is not a place things drift into: a route in it that
    // no longer exists, or a write that quietly joined it, both fail here.
    for (const named of READS_THAT_POST) {
      const route = routes.find((r) => r.route === named);
      expect(route, `${named} is allowlisted as a read but is not mounted`).toBeDefined();
      expect(route?.definition.write, `${named} is a write, not a read`).toBe(false);
      // Migration inspection is a read, but account access discovery is admin-only.
      expect(route?.scope ?? (route?.definition.write ? 'write' : 'read')).toBe(
        [
          'POST /v1/migrations/inspect',
          'POST /v1/outcomes/preview',
          'POST /v1/gateway-servers/{id}/preview',
          'POST /v1/sso/provider/test',
        ].includes(named)
          ? 'admin'
          : 'read',
      );
    }
  });

  /**
   * …and the hosting gate agrees with this list without being told it.
   *
   * `exemptFromGate` derives the same set off `boundRoutes()`, so a read that
   * has to POST is never answered `402` on a read-only instance (ADR 0018:
   * "reads never stop"). Deriving the exemptions avoids maintaining two lists
   * by hand; the derivation and the decision above must match in both directions.
   */
  it('the hosting gate exempts exactly the reads that have to POST', () => {
    for (const named of READS_THAT_POST) {
      const [method, path] = named.split(' ') as [string, string];
      expect(exemptFromGate(method, path.replace(/\{[a-zA-Z_]+\}/g, 'x')), named).toBe(true);
    }
    // Every other unsafe `/v1` route is gated, including the ones whose paths
    // are a prefix or a sibling of an exempt one.
    for (const route of routes) {
      if (route.method === 'GET' || READS_THAT_POST.has(route.route)) continue;
      const path = `/v1${concrete(route.path, () => 'x')}`;
      const gated = !exemptFromGate(route.method, path);
      const alwaysExempt =
        path === '/v1/sso/scim' ||
        path.startsWith('/v1/sso/scim/') ||
        path.startsWith('/v1/api-keys') ||
        (route.method === 'DELETE' && path.startsWith('/v1/events/subscriptions/')) ||
        route.route === 'POST /v1/agent-connections/disconnect' ||
        route.route === 'POST /v1/automations/callback' ||
        route.route === 'POST /v1/sink-deliveries/{id}/retry' ||
        route.route === 'POST /v1/sink-deliveries/{id}/close-erasure' ||
        route.route === 'POST /v1/members/{id}/erase';
      if (route.route === 'DELETE /v1/events/subscriptions/{id}') expect(gated).toBe(false);
      expect(gated || alwaysExempt, route.route).toBe(true);
    }
    // A path that merely looks like the exempt one is not exempt.
    expect(exemptFromGate('POST', '/v1/gateway-servers/x/preview/extra')).toBe(false);
    expect(exemptFromGate('PUT', '/v1/gateway-servers/x/preview')).toBe(false);
    expect(exemptFromGate('POST', '/v1/segments/preview/x')).toBe(false);
    expect(exemptFromGate('POST', '/v1/segments/previewx')).toBe(false);
    expect(exemptFromGate('PATCH', '/v1/segments/preview')).toBe(false);
    expect(exemptFromGate('POST', '/v1/members/x/erase')).toBe(true);
    expect(exemptFromGate('POST', '/v1/members/x/erase/extra')).toBe(false);
    expect(exemptFromGate('POST', '/v1/members/x/erasex')).toBe(false);
    expect(exemptFromGate('PATCH', '/v1/members/x/erase')).toBe(false);
  });

  it('renders Hono paths as OpenAPI paths, colon-verbs included', () => {
    expect(openApiPath('/members/:id')).toBe('/members/{id}');
    expect(openApiPath('/review/:id\\:decide')).toBe('/review/{id}:decide');
    expect(openApiPath('/export')).toBe('/export');
  });
});

/**
 * The half of the parity rule a matrix cannot state: a route that is *not* in
 * the matrix.
 *
 * Everything under `/v1` is mounted from a tool, except the routes that manage
 * the credentials the tools are reached with — and those are a decision, with a
 * reason, in `REST_WITHOUT_TOOL`. Without this check the way to add a web-only
 * capability would be to add a route and change no list at all, which is the
 * failure mode ground rule 1 exists to prevent.
 */
describe('every mounted route is bound from a tool or allowlisted', () => {
  /*
   * Both spellings of every bound route. `POST /v1/review/{id}:decide` is the
   * address, but Hono's router cannot parse a colon-verb, so the app mounts
   * `honoPath` (`/review/:item`) instead — and it is the mounted form that
   * `app.routes` reports.
   */
  const bound = new Set(
    routes.flatMap((r) =>
      [r.path, r.honoPath]
        .filter((p): p is string => p !== undefined)
        .map((p) => `${r.method} /v1${openApiPath(p)}`),
    ),
  );

  it('the app accounts for every native API, authentication, connect and webhook route', async () => {
    const app = createApp({
      db: {} as never,
      auth: { methods: {}, scim: { setTransport() {}, setAudit() {} } } as never,
      controlSecret: 'test-only-control-secret',
    });
    const unexplained = app.routes
      .filter((r) =>
        ['/v1', '/auth', '/connect', '/oauth/clients/', '/webhooks', '/l/'].some((prefix) =>
          r.path.startsWith(prefix),
        ),
      )
      // Middleware matches with a wildcard and is not a capability.
      .filter((r) => !r.path.endsWith('/*') || r.path === '/auth/*')
      .map((r) => `${r.method} ${openApiPath(r.path)}`)
      .filter((r) => !bound.has(r) && !ALLOWLISTED_ROUTES.has(r));
    expect([...new Set(unexplained)]).toEqual([]);
  });

  it('every allowlist entry gives a reason, and none is stale', () => {
    for (const entry of REST_WITHOUT_TOOL) {
      expect(entry.reason.length, entry.route).toBeGreaterThan(40);
      // Entries must describe mounted routes that no tool covers.
      expect(bound.has(entry.route), `${entry.route} is bound from a tool now`).toBe(false);
    }
  });
});

describe('/openapi.json describes every route', () => {
  const doc = openApiDocument() as {
    paths: Record<string, Record<string, { operationId?: string; security?: unknown[] }>>;
    components: { securitySchemes?: Record<string, unknown> };
  };

  it('has a path and an operation for each binding', () => {
    for (const route of routes) {
      const path = `/v1${openApiPath(route.path)}`;
      const operation = doc.paths[path]?.[route.method.toLowerCase()];
      expect(operation, `${route.method} ${path}`).toBeDefined();
      expect(operation?.security).toEqual(
        // These routes need a person’s session. Identity provider administration also checks ownership.
        route.tool === 'create_api_key' ||
          route.tool === 'list_run_link_addresses' ||
          route.tool === 'update_run_link_address' ||
          route.tool === 'reconnect_agent' ||
          path.startsWith('/v1/idp/')
          ? [{ Session: [] }]
          : [{ ApiKey: [] }, { Session: [] }],
      );
    }
  });

  it('names the operations after the tools, so the two surfaces are matchable', () => {
    const ids = Object.values(doc.paths).flatMap((methods) =>
      Object.values(methods).map((op) => op.operationId),
    );
    for (const tool of TOOLS) expect(ids).toContain(tool.name);
  });

  it('declares the API-key scheme', () => {
    expect(doc.components.securitySchemes?.ApiKey).toMatchObject({
      type: 'http',
      scheme: 'bearer',
    });
  });

  it('describes the query parameters it actually reads, flattened out of `filters`', () => {
    const members = doc.paths['/v1/members']?.get as unknown as {
      parameters: { name: string; in: string }[];
    };
    const names = members.parameters.filter((p) => p.in === 'query').map((p) => p.name);
    expect(names.sort()).toEqual([
      'company',
      // One connection, where `source` is a kind.
      'connection',
      'contributed_since',
      'cursor',
      // ADR 0036: a filter tree (JSON or base64url JSON) and a segment.
      'filter',
      'has_notes',
      'include',
      'limit',
      'organisation',
      'query',
      'seen_since',
      'segment',
      // ADR 0036, decision 6: their status in that segment.
      'segment_status',
      'show_snoozed',
      'sort',
      'source',
      'tags',
      'team',
    ]);
  });

  it('flattens an export’s `filter.filters` the way the binding reads it', () => {
    // `export_organisations` nests the list's whole input under `filter`, and
    // that input has its own `filters`; a query string cannot carry these as
    // one object-valued parameter.
    const exported = doc.paths['/v1/export/organisations']?.get as unknown as {
      parameters: { name: string; in: string; schema: { type?: unknown } }[];
    };
    const query = exported.parameters.filter((p) => p.in === 'query');
    expect(query.map((p) => p.name).sort()).toEqual([
      'corporate_only',
      'download',
      'expected_user',
      'expected_workspace',
      'filter',
      'format',
      'min_members',
      'organisation_ids',
      'query',
      'sort',
      'tags',
      'team',
    ]);
    expect(query.find((p) => p.name === 'download')?.schema).toMatchObject({
      type: 'string',
      enum: expect.arrayContaining(['0', '1', 'false', 'true']),
    });
    for (const p of query) expect(p.schema.type, p.name).not.toBe('object');
  });
});

describe.skipIf(databaseUrl() === null)('the app answers every route', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
  });

  /**
   * The point is "the route is mounted", not "the handler is happy": a bad body
   * or a missing member is a 400 or a 404 *from the handler*, which is proof the
   * route exists. A 404 with our not-found envelope naming the *route* is the
   * failure this is looking for.
   */
  it('never falls through to the router’s 404', async () => {
    const sample: Record<string, string> = {
      id: '00000000-0000-4000-8000-000000000000',
    };
    for (const route of routes) {
      const path = `/v1${concrete(route.path, (n) => sample[n] ?? 'x')}`;
      const res = await h.request(path, {
        method: route.method,
        ...(route.method === 'GET' ? {} : { body: JSON.stringify({}) }),
      });
      const body = (await res.json()) as { error?: { message?: string } };
      expect(body.error?.message ?? '', `${route.method} ${path}`).not.toMatch(/^no route /);
    }
  });

  it('refuses every route without a key, and every write with a read-only key', async () => {
    for (const route of routes) {
      const path = `/v1${concrete(route.path, () => '00000000-0000-4000-8000-000000000000')}`;
      const anonymous = await h.request(path, { method: route.method, token: null });
      expect(anonymous.status, `${route.method} ${path} anonymous`).toBe(401);
      if (route.definition.write) {
        const readOnly = await h.request(path, {
          method: route.method,
          token: h.readToken,
          ...(route.method !== 'GET' ? { body: JSON.stringify({}) } : {}),
        });
        expect(readOnly.status, `${route.method} ${path} read-only`).toBe(403);
      }
    }
  });
});
