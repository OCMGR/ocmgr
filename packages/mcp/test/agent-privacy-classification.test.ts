import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { pathOf, pathParts } from '../src/privacy-schema.js';
import { TOOLS } from '../src/tools/index.js';

type JsonSchema = {
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
  anyOf?: JsonSchema[];
  allOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  $ref?: string;
  [key: string]: unknown;
};
const identifying = new Set([
  'memberId',
  'member_id',
  'memberIds',
  'member_ids',
  'handle',
  'displayName',
  'display_name',
  'actorName',
  'emails',
  'emailsMasked',
  'externalId',
  'external_id',
]);
/**
 * Keys that are personal or carry content the projection cannot read. A tool
 * classified `none` may hold one only with a reviewed reason below; the canary
 * sweep (agent-privacy-sweep.test.ts) is the main guard, this is the cheap one.
 */
const NONE_SUSPECT = ['name', 'email', 'content', 'path', 'csv'] as const;
const NONE_SUSPECT_REVIEWED: Record<string, string> = {
  list_gateway_actions:
    'Schema paths are JSON pointers into tool inputs. No argument values or member records are included.',
  create_workspace: 'Workspace name is configuration, not a community member name.',
  get_usage: 'Billing workspace names and family aggregate counts, not community member names.',
  get_workspace_settings: 'Billing parent workspace name, not a community member name.',
  list_enterprise_clients:
    'Owner-chosen gateway configuration name, not a community member name. Secret issuance is separately credential-gated.',
  add_enterprise_client:
    'Owner-chosen gateway configuration name, not a community member name. Secret issuance is separately credential-gated.',
  update_enterprise_client:
    'Owner-chosen gateway configuration name, not a community member name. Secret issuance is separately credential-gated.',
  rotate_enterprise_client_secret:
    'Owner-chosen gateway configuration name, not a community member name. Secret issuance is separately credential-gated.',
  remove_enterprise_client:
    'Owner-chosen gateway configuration name, not a community member name. Secret issuance is separately credential-gated.',

  get_scim_connection:
    'Workspace sign-in administration, not community data; event addresses are masked at write and projected again at read. No names or raw emails.',
  act: 'Plan paths are JSON Pointers into caller arguments; positions and reference labels contain no resolved values.',
  create_tracked_link: 'A tracked link’s utm_content campaign label, not exported content.',
  update_tracked_link: 'A tracked link’s utm_content campaign label, not exported content.',
  archive_tracked_link: 'A tracked link’s utm_content campaign label, not exported content.',
  takedown_tracked_link: 'A tracked link’s utm_content campaign label, not exported content.',
  list_tracked_links: 'A tracked link’s utm_content campaign label, not exported content.',
  get_tracked_link: 'A tracked link’s utm_content campaign label, not exported content.',
  list_member_link_clicks: 'A tracked link’s utm_content campaign label, not exported content.',
  list_organisation_sets:
    'Names of definitions somebody made (tags, segments, sets, reports, fields, sinks, rules, keys, connections), not people.',
  create_organisation_set:
    'Names of definitions somebody made (tags, segments, sets, reports, fields, sinks, rules, keys, connections), not people.',
  update_organisation_set:
    'Names of definitions somebody made (tags, segments, sets, reports, fields, sinks, rules, keys, connections), not people.',
  refresh_organisation_set:
    'Names of definitions somebody made (tags, segments, sets, reports, fields, sinks, rules, keys, connections), not people.',
  list_reports:
    'Names of definitions somebody made (tags, segments, sets, reports, fields, sinks, rules, keys, connections), not people.',
  get_report:
    'Names of definitions somebody made (tags, segments, sets, reports, fields, sinks, rules, keys, connections), not people.',
  create_report:
    'Names of definitions somebody made (tags, segments, sets, reports, fields, sinks, rules, keys, connections), not people.',
  update_report:
    'Names of definitions somebody made (tags, segments, sets, reports, fields, sinks, rules, keys, connections), not people.',
  create_api_key:
    'Names of definitions somebody made (tags, segments, sets, reports, fields, sinks, rules, keys, connections), not people.',
  list_api_keys:
    'Names of definitions somebody made (tags, segments, sets, reports, fields, sinks, rules, keys, connections), not people.',
  create_connection:
    'Names of definitions somebody made (tags, segments, sets, reports, fields, sinks, rules, keys, connections), not people.',
  update_connection:
    'Names of definitions somebody made (tags, segments, sets, reports, fields, sinks, rules, keys, connections), not people.',
  get_setup_status:
    'Names of definitions somebody made (tags, segments, sets, reports, fields, sinks, rules, keys, connections), not people.',
  get_ops_status:
    'Names of definitions somebody made (tags, segments, sets, reports, fields, sinks, rules, keys, connections), not people.',
  list_tags:
    'Names of definitions somebody made (tags, segments, sets, reports, fields, sinks, rules, keys, connections), not people.',
  create_tag:
    'Names of definitions somebody made (tags, segments, sets, reports, fields, sinks, rules, keys, connections), not people.',
  update_tag:
    'Names of definitions somebody made (tags, segments, sets, reports, fields, sinks, rules, keys, connections), not people.',
  delete_tag:
    'Names of definitions somebody made (tags, segments, sets, reports, fields, sinks, rules, keys, connections), not people.',
  list_custom_fields:
    'Names of definitions somebody made (tags, segments, sets, reports, fields, sinks, rules, keys, connections), not people.',
  update_custom_field:
    'Names of definitions somebody made (tags, segments, sets, reports, fields, sinks, rules, keys, connections), not people.',
  remove_from_segment:
    'Names of definitions somebody made (tags, segments, sets, reports, fields, sinks, rules, keys, connections), not people.',
  tag_organisation:
    'Names of definitions somebody made (tags, segments, sets, reports, fields, sinks, rules, keys, connections), not people.',
  untag_organisation:
    'Names of definitions somebody made (tags, segments, sets, reports, fields, sinks, rules, keys, connections), not people.',
  tag_activity:
    'Names of definitions somebody made (tags, segments, sets, reports, fields, sinks, rules, keys, connections), not people.',
  untag_activity:
    'Names of definitions somebody made (tags, segments, sets, reports, fields, sinks, rules, keys, connections), not people.',
  delete_routing_rule:
    'Names of definitions somebody made (tags, segments, sets, reports, fields, sinks, rules, keys, connections), not people.',
  get_sink:
    'Names of definitions somebody made (tags, segments, sets, reports, fields, sinks, rules, keys, connections), not people.',
  create_sink:
    'Names of definitions somebody made (tags, segments, sets, reports, fields, sinks, rules, keys, connections), not people.',
  update_sink:
    'Names of definitions somebody made (tags, segments, sets, reports, fields, sinks, rules, keys, connections), not people.',
  run_report:
    'Column, view, metric and report names; analyst SQL withholds person and small-organisation text (ADR 0047).',
  run_query:
    'Column, view, metric and report names; analyst SQL withholds person and small-organisation text (ADR 0047).',
  describe_analytics:
    'Column, view, metric and report names; analyst SQL withholds person and small-organisation text (ADR 0047).',
  get_metric:
    'Column, view, metric and report names; analyst SQL withholds person and small-organisation text (ADR 0047).',
  list_connectors:
    'Catalogue entries: connectors, pieces, triggers, templates and migration workflows.',
  list_pieces:
    'Catalogue entries: connectors, pieces, triggers, templates and migration workflows.',
  list_event_triggers:
    'Catalogue entries: connectors, pieces, triggers, templates and migration workflows.',
  list_routing_templates:
    'Catalogue entries: connectors, pieces, triggers, templates and migration workflows.',
  get_migration_report:
    'Catalogue entries: connectors, pieces, triggers, templates and migration workflows.',
  cutover_migration:
    'Catalogue entries: connectors, pieces, triggers, templates and migration workflows.',
  get_destination: 'A destination’s target host or safe label.',
  create_destination: 'A destination’s target host or safe label.',
  update_destination: 'A destination’s target host or safe label.',
  enable_destination: 'A destination’s target host or safe label.',
  disable_destination: 'A destination’s target host or safe label.',
  list_sso_domains:
    'DNS TXT record names and identity-provider configuration, not community members.',
  add_sso_domain:
    'DNS TXT record names and identity-provider configuration, not community members.',
  verify_sso_domain:
    'DNS TXT record names and identity-provider configuration, not community members.',
  remove_sso_domain:
    'DNS TXT record names and identity-provider configuration, not community members.',
  get_sso_provider:
    'DNS TXT record names and identity-provider configuration, not community members.',
  set_sso_provider:
    'DNS TXT record names and identity-provider configuration, not community members.',
  remove_sso_provider:
    'DNS TXT record names and identity-provider configuration, not community members.',
  test_sso_provider:
    'DNS TXT record names and identity-provider configuration, not community members.',
  list_my_workspaces: 'Workspace names the caller belongs to, not community members.',
  list_workspace_users:
    'Workspace operators, factor enrollment and last sign-in method; no factor secrets or community identities.',
  list_agent_connections:
    'Workspace users and the people who connected agents: staff, not community members.',
};
function suspectKeys(s: JsonSchema, out = new Set<string>()): Set<string> {
  for (const b of branches(s)) {
    for (const [k, v] of Object.entries(b.properties ?? {})) {
      if ((NONE_SUSPECT as readonly string[]).includes(k)) out.add(k);
      suspectKeys(v, out);
    }
    if (b.items) suspectKeys(b.items, out);
  }
  return out;
}
function branches(s: JsonSchema): JsonSchema[] {
  return [
    s,
    ...(s.anyOf ?? []).flatMap(branches),
    ...(s.allOf ?? []).flatMap(branches),
    ...(s.oneOf ?? []).flatMap(branches),
  ];
}
function memberKeys(s: JsonSchema): boolean {
  return branches(s).some(
    (b) =>
      Object.entries(b.properties ?? {}).some(([k, v]) => identifying.has(k) || memberKeys(v)) ||
      (!!b.items && memberKeys(b.items)),
  );
}
function resolves(s: JsonSchema, parts: string[]): boolean {
  if (!parts.length) return true;
  const [head, ...tail] = parts;
  return branches(s).some((b) => {
    const next = head === '[]' ? b.items : head ? b.properties?.[head] : undefined;
    return !!next && resolves(next, tail);
  });
}
describe('every tool owns a checked privacy classification', () => {
  for (const tool of TOOLS)
    it(tool.name, () => {
      expect(tool.privacy).toBeDefined();
      const schema = z.toJSONSchema(tool.output) as JsonSchema;
      if ('none' in tool.privacy) {
        expect(tool.privacy.none.trim()).not.toBe('');
        expect(
          memberKeys(schema),
          `${tool.name} cannot call member-bearing output non-personal`,
        ).toBe(false);
        const suspect = [...suspectKeys(schema)].sort();
        if (suspect.length)
          expect(
            NONE_SUSPECT_REVIEWED[tool.name],
            `${tool.name} is classified none but its output has ${suspect.join(', ')}: classify it, or review it here`,
          ).toBeDefined();
      } else {
        for (const group of [
          'members',
          'identities',
          'organisations',
          'organisationKeys',
          'freeText',
          'customFields',
          'opaque',
          'withhold',
          'directMessages',
        ] as const) {
          for (const path of tool.privacy[group] ?? [])
            expect(
              resolves(schema, pathParts(pathOf(path))),
              `${tool.name}: ${group} ${pathOf(path)}`,
            ).toBe(true);
        }
        for (const path of [...(tool.privacy.members ?? []), ...(tool.privacy.identities ?? [])]) {
          if (typeof path !== 'string')
            expect(
              resolves(schema, [...pathParts(path.path), path.id]),
              `${tool.name}: id ${path.id}`,
            ).toBe(true);
          // References must be documented even for accounts nested beneath a member.
          expect(
            resolves(schema, [...pathParts(pathOf(path)), 'memberRef']),
            `${tool.name}: reference ${pathOf(path)}`,
          ).toBe(true);
        }
      }
    });
});
