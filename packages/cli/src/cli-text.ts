/** Translate shared guidance at the terminal boundary, without changing stored data. */
const COMMANDS: Record<string, string> = {
  tag_members: 'ocmgr tags bulk',
  list_custom_fields: 'ocmgr custom-fields list',
  list_inbound: 'ocmgr inbound list',
  list_routing_rules: 'ocmgr routing rule list',
  publish_events: 'ocmgr events publish',
  restore_organisation: 'ocmgr organisations restore',
  merge_members: 'ocmgr members merge',
  unmerge_link: 'ocmgr merge undo',
  start_migration: 'ocmgr migration start',
  list_events: 'ocmgr events list',
  list_outbox_deliveries: 'ocmgr events outbox',
  list_delivery_attempts: 'ocmgr events attempts',
  set_workspace_settings: 'ocmgr workspace settings set',
  tag_member: 'ocmgr tags add',
  list_reports: 'ocmgr reports list',
  update_report: 'ocmgr reports update <id>',
  describe_analytics: 'ocmgr analytics describe',
  list_discovered_targets: 'ocmgr connection discover <id>',
  list_agent_connections: 'ocmgr admin agent list',
  list_segment_fields: 'ocmgr segments fields',
  update_segment: 'ocmgr segments update <id>',
  list_event_subscriptions: 'ocmgr events subscriptions list',
  list_destinations: 'ocmgr events destinations',
  archive_custom_field: 'ocmgr custom-fields delete <field>',

  update_connection: 'ocmgr connection update <id>',
  create_connection: 'ocmgr connection create --kind <kind>',
  list_connections: 'ocmgr connection list',
  describe_connector: 'ocmgr connection setup <kind>',
  connect_connection: 'ocmgr connection connect <id>',
  verify_connection: 'ocmgr connection verify <id>',
  run_backfill: 'ocmgr ingest <id>',
  inspect_migration: 'ocmgr migration inspect <id>',
  propose_csv_mapping: 'ocmgr csv propose',
  untag_member: 'ocmgr tags remove <memberId> team',
  list_destination_types: 'ocmgr events destination types',
  send_member_to_agent: 'ocmgr members send-agent <memberId>',
  send_organisation_to_agent: 'ocmgr organisations send-agent <organisationId>',
  push_source_data: 'ocmgr sources push <id>',
  prepare_connection_webhook: 'ocmgr connection webhook <id>',
  update_destination: 'ocmgr events destination update <id> --file <path>',
};

export function cliText(text: string): string {
  // Destination commands take a JSON file, including its credential fields.
  if (
    /^(Invalid automation settings:|A Claude routine has no setting|Settings are config\.url)/.test(
      text,
    )
  )
    return text;
  return text
    .replace(
      /Use explore with ocmgr\.help\("[^"]+"\) for the full schema\./g,
      'Run this command with --help for the full schema.',
    )
    .replace(/run_backfill and cursor: null/g, 'ocmgr ingest <connectionId> --cursor null')
    .replace(
      /(?<!\b(?:config|credentials)\.)\b[a-z]+(?:_[a-z]+)+\b/g,
      (name) => COMMANDS[name] ?? name,
    )
    .replace(
      /credentials\.token(?! using ocmgr events destination update\b)/g,
      '--secret-file <path> (JSON containing token)',
    )
    .replace(/pinned: false/g, '--unpin')
    .replace(/cursor: null/g, '--cursor null')
    .replace(/archived: false/g, '--restore')
    .replace(/include_archived: true/g, '--include-archived')
    .replace(/(?<!\b(?:config|credentials)\.)teamDomains/g, '--team-domains')
    .replace(/name for a display label/g, '--name for a display label')
    .replace(/credentials\.apiKey/g, '--secret-file <path> (JSON containing apiKey)')
    .replace(/credentials\.apiToken/g, '--secret-file <path> (JSON containing apiToken)')
    .replace(/transport: mcp/g, '--transport mcp')
    .replace(/scopes: ["']sinks["']/g, '--for sinks')
    .replace(
      /with credentials for secrets and config for settings/g,
      'with --secret-file <path> for secrets and --config <json> for settings',
    )
    .replace(
      /docs\/events\.md(?:#delivery-egress-policy)?/g,
      'https://ocmgr.com/docs/self-hosting/profiles',
    )
    .replace(
      /\bposition is not one this endpoint issued\b/g,
      '--cursor or --after is not a position returned by `ocmgr events list`',
    );
}
