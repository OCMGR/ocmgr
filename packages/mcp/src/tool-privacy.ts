/** Reviewed output paths for ADR 0047. Paths are checked against every output schema. */
import type { AgentRefusal, ToolPrivacy } from './privacy-schema.js';

/** Files and rendered content: refused on agent channels outside standard, before anything is written. */
const FILE: AgentRefusal = { kind: 'file' };
/** A new or retargeted outbound endpoint; sending to existing ones stays allowed. */
const EGRESS: AgentRefusal = { kind: 'egress' };
export const TOOL_PRIVACY = {
  list_gateway_actions: {
    none: 'Operational metadata and permissions. No member values or private comments on agent channels.',
  },
  propose_gateway_policy: {
    none: 'Operational metadata and permissions. No member values or private comments on agent channels.',
  },
  get_gateway_request: {
    none: 'Operational metadata and permissions. No member values or private comments on agent channels.',
  },
  decide_gateway_request: {
    none: 'Operational metadata and permissions. No member values or private comments on agent channels.',
  },
  configure_workflow_reporting: {
    none: 'Operational metadata and permissions. No member values or private comments on agent channels.',
  },
  decide_run_link: { freeText: ['name', 'plan[].label'] },
  list_run_link_addresses: {
    none: 'Agent names, gateway addresses and decision times. No member values.',
  },
  update_run_link_address: {
    none: 'Agent names, gateway addresses and decision times. No member values.',
  },
  start_workflow_run: { freeText: ['name', 'plan[].label'] },
  automation_callback: {
    none: 'Only a bounded acknowledgement, run and hook identifiers and fixed step keys.',
  },
  report_workflow_progress: { freeText: ['name', 'plan[].label'] },
  get_workflow_run: { freeText: ['name', 'plan[].label'] },
  list_member_timeline: { members: [{ path: '', id: 'member_id' }], freeText: ['items[].title'] },
  list_outcomes: {
    freeText: [
      'plans[].name',
      'tags[].name',
      'segments[].name',
      'rules[].name',
      'workflows[].name',
      'starts[].name',
      'journeys[].name',
      'journeys[].steps[].name',
      'tests[].groups[].name',
    ],
  },
  preview_outcome: { freeText: ['examples[].name'] },
  save_outcome: { freeText: ['name'] },
  get_outcome_report: {
    freeText: ['entries[].name', 'test.groups[].name'],
    members: [{ path: 'entries[]', id: 'member' }],
  },
  list_signal_webhooks: { freeText: ['hooks[].name'] },
  create_signal_webhook: { freeText: ['hook.name'], refuse: [EGRESS] },
  manage_signal_webhook: { none: 'Aggregate counts or operational status only.' },
  list_automations: {
    freeText: ['runs[].name', 'runs[].executor', 'runs[].step', 'runs[].subject'],
  },
  list_community_actions: {
    members: [{ path: 'actions[]', id: 'member_id' }],
    freeText: ['actions[].title'],
  },
  get_community_action: {
    freeText: ['title', 'journey.name', 'journey.milestones[].name'],
    members: [{ path: '', id: 'member_id' }],
  },
  report_community_action: { members: [{ path: '', id: 'member_id' }] },
  list_attention_items: {
    none: 'Operational metadata and permissions. No member values or private comments on agent channels.',
  },
  get_attention_summary: {
    none: 'Operational metadata and permissions. No member values or private comments on agent channels.',
  },
  get_attention_item: {
    none: 'Operational metadata and permissions. No member values or private comments on agent channels.',
  },
  triage_issue: {
    none: 'Operational metadata and permissions. No member values or private comments on agent channels.',
  },
  get_attention_preferences: {
    none: 'Operational metadata and permissions. No member values or private comments on agent channels.',
  },
  set_attention_preferences: {
    none: 'Operational metadata and permissions. No member values or private comments on agent channels.',
  },
  create_workspace: {
    none: 'Workspace configuration, not community member data.',
  },
  list_enterprise_clients: {
    none: 'Owner-only client configuration and operator IDs, no community data or credentials.',
  },
  add_enterprise_client: {
    // Shown once only on authorized issuance; never a graph field or receipt.
    withhold: ['clientSecret'],
    refuse: [
      {
        kind: 'credential',
        when: { input: ['authMethod'], in: ['client_secret_basic', 'client_secret_post'] },
      },
    ],
  },
  update_enterprise_client: {
    none: 'Owner-only client configuration; no secrets or community data.',
  },
  rotate_enterprise_client_secret: {
    withhold: ['clientSecret'],
    refuse: [{ kind: 'credential' }],
  },
  remove_enterprise_client: {
    none: 'Owner-only client configuration; no secrets or community data.',
  },
  create_gateway_server: { preserve: ['display_name'], refuse: [EGRESS] },
  update_gateway_server: { preserve: ['display_name'], refuse: [EGRESS] },
  delete_gateway_server: {
    none: 'Gateway configuration and authorization steps contain no member values.',
  },
  connect_gateway_server: {
    none: 'Gateway configuration and authorization steps contain no member values.',
  },
  list_gateway_servers: { preserve: ['servers[].display_name'] },
  get_gateway_server: { preserve: ['display_name'] },
  set_gateway_policy: { preserve: ['display_name'], refuse: [{ kind: 'disclosure' }] },
  preview_resolution: { members: ['references[]'] },
  list_resolutions: { members: ['resolutions[].members[]'] },

  get_community_network: {
    members: ['nodes[]'],
    freeText: ['bridges.reason'],
  },
  list_network_evidence: {
    members: [
      {
        path: 'events[]',
        id: 'authorMemberId',
      },
      {
        path: 'events[]',
        id: 'targetMemberId',
      },
    ],
  },
  list_event_attendance: {
    members: ['records[]'],
  },
  export_event_attendance: {
    withhold: ['content', 'path'],
    refuse: [FILE],
  },
  create_tracked_link: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  update_tracked_link: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  archive_tracked_link: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  takedown_tracked_link: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  clear_link_click_suspect: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  list_tracked_links: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  get_tracked_link: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  mint_link_recipients: {
    withhold: ['csv'],
    refuse: [FILE],
  },
  list_link_clicks: {
    members: ['clicks[].member'],
  },
  check_link_slug: {
    freeText: ['reason'],
  },
  get_tracked_link_qr: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  get_attribution_report: {
    // Text off a URL somebody opened, with no member here to scrub it against.
    withhold: ['reported[].source', 'reported[].campaign'],
  },
  list_conversion_attributions: {
    members: ['conversions[]'],
  },
  explain_attribution: {
    members: ['', 'stored'],
    freeText: ['reported.utmSource'],
  },
  list_member_link_clicks: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  rebuild_attribution: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  get_digest: {
    // No member is named in a digest, so its prose has nobody to scrub against:
    // the oldest question's title and the copyable text are withheld instead.
    withhold: ['text', 'needs_you.items[].oldest.title'],
    organisations: ['needs_you.items[].top_organisation'],
  },
  act: {
    none: 'Inner reads are projected and gateway replies are redacted in the parent before entering the sandbox; output is guest data or caller-authored literals.',
  },
  explore: {
    none: 'Inner calls are projected before entering the sandbox; returned values contain only that data or caller-authored literals.',
  },
  list_organisation_sets: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  get_organisation_set: {
    organisations: ['organisations[]'],
  },
  preview_organisation_set: {
    organisations: ['organisations[]'],
  },
  create_organisation_set: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  update_organisation_set: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  delete_organisation_set: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  refresh_organisation_set: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  list_reports: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  get_report: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  create_report: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  restore_default_reports: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  update_report: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  delete_report: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  run_report: {
    none: 'Analyst SQL withholds display_name, small-organisation names and activity and thread titles before expressions or aliases (ADR 0047); remaining columns are analytics facts, and addresses are masked.',
    refuse: [{ kind: 'file', when: { input: ['format'], in: ['csv', 'svg', 'png'] } }],
  },
  run_query: {
    none: 'Analyst SQL withholds display_name, small-organisation names and activity and thread titles before expressions or aliases (ADR 0047); remaining columns are analytics facts, and addresses are masked.',
  },
  describe_analytics: {
    none: 'Analyst SQL suppresses display_name before expressions; remaining columns are analytics facts.',
  },
  get_metric: {
    none: 'Analyst SQL withholds display_name, small-organisation names and activity and thread titles before expressions or aliases (ADR 0047); remaining columns are analytics facts, and addresses are masked.',
  },
  list_crm_assertions: {
    identities: ['records[]', 'records[].data'],
    withhold: ['records[].data'],
  },
  configure_presence: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  push_presence: {
    withhold: ['unknownIds'],
  },
  list_presence: {
    members: ['people[]', 'days[]'],
  },
  get_presence_summary: {
    members: [
      'cohorts.regulars.sample[]',
      'cohorts.lurkers.sample[]',
      'cohorts.notObservedLately.sample[]',
    ],
  },
  export_presence: {
    withhold: ['path'],
    refuse: [FILE],
  },
  sync_presence: {
    withhold: ['counts.unknownIds'],
  },
  import_slack_analytics: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  add_note: {
    freeText: ['body'],
    members: [
      {
        path: '',
        id: 'targetId',
      },
    ],
    opaque: ['mentions'],
  },
  update_note: {
    freeText: ['body'],
    members: [
      {
        path: '',
        id: 'targetId',
      },
    ],
    opaque: ['mentions'],
  },
  delete_note: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  list_notes: {
    freeText: ['notes[].body'],
    members: [
      {
        path: 'notes[]',
        id: 'targetId',
      },
    ],
    opaque: ['notes[].mentions'],
  },
  submit_feedback: {
    none: 'A submission receipt: an id, a time and whether an email was sent.',
  },
  list_feedback: {
    freeText: ['feedback[].message', 'feedback[].task', 'feedback[].expected', 'feedback[].actual'],
  },
  set_segment_member_status: {
    members: [''],
  },
  get_segment_member_status: {
    members: [''],
  },
  inspect_migration: {
    freeText: ['datasets[].reason'],
  },
  start_migration: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  get_migration_status: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  resume_migration: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  cancel_migration: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  get_migration_report: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  stage_migration_page: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  list_migration_records: {
    identities: ['records[]'],
    customFields: ['records[].data.customFields'],
    withhold: ['records[].data'],
  },
  run_migration_page: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  cutover_migration: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  list_pieces: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  enrich_member: {
    members: [''],
  },
  enrich_members: {
    members: ['results[]'],
  },
  get_usage: {
    none: 'Workspace identities and names, configuration and aggregate family usage; no community member values.',
  },
  get_enrichment_usage: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  list_inbound: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  get_inbound_event: {
    withhold: ['payload', 'rawPayload', 'headers'],
  },
  replay_inbound: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  push_source_data: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  import_slack_export_batch: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  import_csv_batch: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  propose_csv_mapping: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  run_backfill: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  get_setup_status: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  github_redeliver_failed: {
    none: 'Operational counts only; no payloads, credentials or community member values.',
  },
  verify_connection: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  verify_connections: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  create_api_key: {
    none: 'Workspace users and credential issuers, not community members.',
    refuse: [{ kind: 'credential', when: { input: ['purpose'], in: ['integration'] } }],
  },
  list_api_keys: {
    none: 'Workspace users and credential issuers, not community members.',
  },
  get_scim_connection: {
    none: 'Workspace sign-in administration with masked event addresses; no community member values, names, raw addresses or tokens.',
  },
  create_scim_connection: {
    none: 'One-time workspace provisioning credential.',
    refuse: [{ kind: 'credential' }],
  },
  rotate_scim_token: {
    none: 'One-time workspace provisioning credential.',
    refuse: [{ kind: 'credential' }],
  },
  revoke_scim_token: { none: 'Workspace provisioning configuration.' },
  remove_scim_connection: { none: 'Workspace provisioning configuration.' },
  list_sso_domains: { none: 'Workspace sign-in configuration; no community member values.' },
  add_sso_domain: { none: 'Workspace sign-in configuration; no community member values.' },
  verify_sso_domain: { none: 'Workspace sign-in configuration; no community member values.' },
  remove_sso_domain: { none: 'Workspace sign-in configuration; no community member values.' },
  // The IdP's label is configuration, not a community member's display name.
  // startUrl and redirectUri are instance URLs with a provider id; no member data.
  // requireSso, sessionsEnded and agentConnectionsEnded are policy/counts, not member values.
  get_sso_provider: { preserve: ['provider.displayName', 'provider.startUrl'] },
  set_sso_provider: { preserve: ['provider.displayName', 'provider.startUrl'] },
  remove_sso_provider: { none: 'Workspace sign-in configuration; no community member values.' },
  test_sso_provider: { none: 'Workspace sign-in configuration; no community member values.' },
  list_my_workspaces: {
    none: "The caller's own workspace names, roles and MCP addresses; no community member values.",
  },
  list_workspace_users: {
    none: 'Workspace users, factor enrollment, passkey counts and last sign-in method (including passkey), not community members; no credential or device inventory.',
  },
  list_agent_connections: {
    none: 'Workspace users and credential issuers, not community members.',
  },
  list_trusted_issuers: {
    none: 'Workspace identity trust configuration and operator IDs; no community member values or secrets.',
  },
  add_trusted_issuer: {
    none: 'Workspace identity trust configuration; no community member values or secrets.',
  },
  update_trusted_issuer: {
    none: 'Workspace identity trust configuration; no community member values or secrets.',
  },
  remove_trusted_issuer: {
    none: 'Workspace identity trust configuration; no community member values or secrets.',
  },
  reconnect_agent: { none: 'Authorization state counts; no community member values.' },
  disconnect_agent: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  revoke_api_key: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  create_connection: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  connect_connection: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  prepare_connection_webhook: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  get_connection: {
    freeText: ['health.reason'],
  },
  rotate_workspace_key: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  search_members: {
    // totalCapped, estimatedTotal and estimatedAt are non-personal aggregate metadata.
    privateCursor: 'nextCursor',
    members: ['members[]'],
    freeText: ['members[].title'],
    customFields: ['members[].customFields'],
    organisations: ['members[].organisation'],
    identities: ['members[].accounts[]'],
  },
  get_member: {
    members: [''],
    customFields: ['customFields'],
    identities: ['identities[]'],
    organisations: ['organisations[]'],
    freeText: [
      'provenance[].sentence',
      'firstCameVia.reported.source',
      'firstCameVia.reported.campaign',
    ],
    // A teammate can be a member too, and a name here would undo their pseudonym.
    withhold: ['tagAssignments[].addedBy.name'],
  },
  list_member_review: {
    members: [
      '',
      {
        path: 'items[]',
        id: 'candidateMemberId',
      },
    ],
    freeText: ['items[].candidateLabel'],
  },
  list_busy_threads: {
    privateCursor: 'nextCursor',
    withhold: ['threads[].title'],
  },
  get_activity_summary: {
    members: [''],
  },
  list_activity: {
    members: ['events[]'],
    freeText: [
      'events[].title',
      'events[].sourceEventId',
      'events[].reportedSource.source',
      'events[].reportedSource.campaign',
    ],
    preserve: ['title'],
  },
  get_review_queue: {
    freeText: [
      'items[].evidence',
      'items[].signals[].evidence',
      'items[].judgment.question',
      'items[].a.title',
      'items[].b.title',
    ],
    members: ['items[].a', 'items[].b'],
    identities: ['items[].a', 'items[].b'],
  },
  explain_link: {
    members: [''],
    identities: ['identities[]'],
    freeText: ['links[].evidence', 'links[].reason', 'links[].judgment.question'],
    // As in unmerge_link: scrubbing the text would leave a numeric account id.
    withhold: ['links[].aLabel', 'links[].bLabel'],
  },
  resolve_review_item: {
    members: ['', 'a', 'b', 'preview.member'],
    identities: ['a', 'b'],
    organisations: ['preview.member.organisation'],
  },
  resolve_review_items: {
    members: [
      '',
      'decided[]',
      'decided[].a',
      'decided[].b',
      'decided[].preview.member',
      'preview[].preview.member',
    ],
    identities: ['decided[].a', 'decided[].b'],
    organisations: [
      'decided[].preview.member.organisation',
      'preview[].preview.member.organisation',
    ],
  },
  merge_members: {
    members: [''],
    freeText: ['preview.refusal.reason', 'preview.notSame[].reason'],
  },
  redact_member: {
    members: ['', 'preview'],
  },
  add_identity_fragment: {
    members: [''],
    withhold: ['previousValue'],
  },
  export_activity: {
    // JSON exports also contain sourceEventId; the whole export is withheld/refused.
    withhold: ['content', 'path'],
    refuse: [FILE],
  },
  export_members: {
    withhold: ['content', 'path'],
    refuse: [FILE],
  },
  list_tags: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  create_tag: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  update_tag: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  tag_member: {
    members: [''],
    preserve: ['name'],
  },
  untag_member: {
    members: [''],
    preserve: ['name'],
  },
  tag_members: {
    members: [''],
    preserve: ['name'],
  },
  list_segments: {
    freeText: ['segments[].sentence'],
  },
  create_segment: {
    freeText: ['sentence'],
  },
  update_segment: {
    freeText: ['sentence'],
  },
  add_to_segment: {
    members: [''],
    preserve: ['name'],
  },
  archive_custom_field: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  list_custom_fields: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  update_custom_field: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
    refuse: [{ kind: 'disclosure', when: { input: ['agent_visible'], in: [true] }, modes: 'any' }],
  },
  set_custom_field: {
    members: [''],
    customFields: [''],
    withhold: ['previousValue'],
    preserve: ['name'],
  },
  delete_tag: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  remove_from_segment: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  segment_status: {
    freeText: ['sentence'],
  },
  list_segment_fields: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  preview_segment: {
    freeText: ['sentence'],
    members: ['sample[]'],
    organisations: ['sample[].organisation'],
  },
  segment_history: {
    members: ['transitions[]'],
    freeText: ['transitions[].title', 'transitions[].reason', 'transitions[].change.summary'],

    organisations: ['transitions[].organisation'],
  },
  refresh_segment: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  update_connection: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  list_links: {
    members: ['links[]'],
    freeText: ['links[].evidence', 'links[].reason', 'links[].aLabel', 'links[].bLabel'],
  },
  unmerge_link: {
    members: [''],
    // Account labels under other names: text scrubbing leaves numeric account ids in place.
    withhold: ['a', 'b'],
  },
  split_identity: {
    members: [
      {
        path: '',
        id: 'fromMemberId',
      },
    ],
    identities: [''],
  },
  list_audit: {
    freeText: ['events[].reason'],
    members: ['events[].members[]', 'events[].accounts[]', 'events[].movedTo'],
    identities: ['events[].accounts[]'],
    opaque: ['events[].subjects'],
    withhold: ['events[].before', 'events[].after'],
  },
  list_connectors: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  describe_connector: {
    freeText: ['mappings[].title'],
  },
  list_connections: {
    freeText: ['connections[].health.reason', 'connections[].matching.reason'],
  },
  get_connection_stats: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  list_connection_runs: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  get_workspace_settings: {
    none: 'Workspace identities and names, configuration and aggregate family usage; no community member values.',
  },
  set_workspace_settings: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
    refuse: [
      {
        kind: 'disclosure',
        when: { input: ['events_include_personal_data', 'eventsIncludePersonalData'], in: [true] },
      },
    ],
  },
  list_organisations: {
    privateCursor: 'nextCursor',
    organisations: ['organisations[]'],
  },
  get_organisation: {
    organisations: [''],
    customFields: ['customFields'],
    freeText: ['exclusion.reason', 'people[].title'],
    members: ['people[]'],
    withhold: ['aliases', 'sourceAssertions'],
  },
  tag_organisation: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  untag_organisation: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  export_organisations: {
    withhold: ['content', 'path'],
    refuse: [FILE],
  },
  workspace_stats: {
    members: ['pulse.recentEvents[]'],
    freeText: ['pulse.recentEvents[].title', 'pulse.recentEvents[].sourceEventId'],
    preserve: ['title'],
  },
  evaluate_judgment: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  list_judgments: {
    identities: ['judgments[]'],
    freeText: ['judgments[].question'],
  },
  get_tone_summary: {
    withhold: ['negative_threads[].title'],
  },
  evaluate_tone: {
    freeText: ['skipReasons[].reason'],
  },
  get_db_statements: {
    // Raw operator SQL has no trustworthy graph binding; refuse disclosure entirely.
    withhold: ['statements[].query'],
    refuse: [{ kind: 'disclosure' }],
  },
  reset_db_statements: {
    none: 'Database name and reset acknowledgement; no query text or community values.',
  },
  get_ops_status: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  list_routing_rules: {
    freeText: [
      'readinessSummary.reason',
      'rules[].lastFailure.reason',
      'rules[].deliveryStats.byReason[].reason',
    ],
    members: [
      {
        path: 'rules[].member',
        id: 'id',
      },
    ],
    withhold: ['rules[].referenceLabels', 'rules[].destination.userName'],
  },
  list_routing_templates: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  get_routing_rule: {
    freeText: ['lastFailure.reason'],
    members: [
      {
        path: 'member',
        id: 'id',
      },
    ],
    withhold: ['referenceLabels', 'destination.userName'],
  },
  create_routing_rule: {
    freeText: ['lastFailure.reason'],
    members: [
      {
        path: 'member',
        id: 'id',
      },
    ],
    withhold: ['referenceLabels', 'destination.userName'],
  },
  update_routing_rule: {
    freeText: ['lastFailure.reason'],
    members: [
      {
        path: 'member',
        id: 'id',
      },
    ],
    withhold: ['referenceLabels', 'destination.userName'],
  },
  delete_routing_rule: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  list_routing_deliveries: {
    directMessages: ['deliveries[]'],
    members: ['deliveries[].segment'],
  },
  send_routing_test: {
    freeText: ['reason'],
    withhold: ['preview'],
  },
  list_events: {
    freeText: ['summary'],
    opaque: ['events[].payload'],
  },
  list_event_topics: {
    opaque: ['topics[].sample'],
  },
  list_event_triggers: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  get_event_context: {
    opaque: ['untrusted_data'],
  },
  list_event_subscriptions: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  cancel_event_subscription: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  publish_events: {
    none: 'Operational metadata including throughPosition and aggregate counts. No member values.',
  },
  start_event_delivery: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  get_destination_volume: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  send_destination_test: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  send_member_to_agent: {
    members: [''],
    freeText: ['reason'],
  },
  send_organisation_to_agent: {
    freeText: ['reason'],
  },
  list_destination_types: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  // held contains only a candidate count, recording timestamp and fixed retention hours.
  // deliveryDegraded is delivery-service availability metadata on every destination view.
  get_destination: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  create_destination: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
    refuse: [EGRESS],
  },
  update_destination: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
    refuse: [EGRESS],
  },
  delete_destination: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  enable_destination: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
    refuse: [EGRESS],
  },
  disable_destination: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  rotate_destination_secret: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  list_outbox_deliveries: { members: ['deliveries[]'], freeText: ['deliveries[].subject'] },
  list_delivery_attempts: {
    members: ['attempts[]'],
    freeText: ['attempts[].reason'],
  },
  get_delivery_attempt: {
    members: [''],
    freeText: ['reason'],
  },
  retry_event_delivery: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  list_destinations: {
    // destinations[].held and deliveryDegraded: aggregate count/timestamp and service availability only; no member values.
    freeText: ['destinations[].deliveryStats.byReason[].reason'],
  },
  create_destinations_portal: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
    refuse: [EGRESS],
  },
  list_discovered_targets: {
    privateCursor: 'details.roster.nextCursor',
    // Slack people are team only (teamSlackUserIds); a Luma roster is community guests' ids.
    withhold: ['details.roster'],
  },
  send_member_card: {
    members: [''],
    freeText: ['reason'],
    withhold: ['preview'],
  },
  send_organisation_card: {
    freeText: ['reason'],
    withhold: ['preview'],
  },
  bulk_unmerge: {
    preserve: ['until', 'scopeVersion'],
    members: ['preview[]'],
    freeText: ['preview[].evidence', 'preview[].reason', 'preview[].aLabel', 'preview[].bLabel'],
  },
  undo_bulk_action: {
    freeText: ['skipped[].reason'],
  },
  classify_non_person_accounts: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  clear_non_person_account: {
    members: [''],
  },
  list_sinks: {
    freeText: ['sinks[].deliveryStats.byReason[].reason'],
  },
  get_sink: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  create_sink: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
    refuse: [EGRESS],
  },
  update_sink: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
    refuse: [EGRESS],
  },
  delete_sink: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  verify_sink: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  backfill_sink: {
    none: 'Operational metadata including the scopeVersion digest and aggregate counts. No member values.',
  },
  list_sink_deliveries: {
    members: ['deliveries[]'],
    organisations: ['deliveries[]'],
    withhold: [
      'deliveries[].farId',
      'records[].farId',
      'deliveries[].deletion.userIds',
      'deliveries[].deletion.confirmation.userIds',
    ],
  },
  retry_sink_delivery: {
    members: [''],
    organisations: [''],
    withhold: ['farId', 'deletion.userIds', 'deletion.confirmation.userIds'],
  },
  close_sink_erasure: {
    members: ['delivery'],
    organisations: ['delivery'],
    withhold: [
      'delivery.farId',
      'delivery.deletion.userIds',
      'delivery.deletion.confirmation.userIds',
    ],
  },
  resolve_hubspot_conflict: {
    members: [''],
  },
  send_sink_test: {
    members: [''],
    freeText: ['reason'],
    withhold: ['properties', 'farId'],
  },
  send_to_sink: {
    freeText: ['skipped[].reason'],
  },
  tag_activity: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  untag_activity: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  alias_organisation: {
    organisationKeys: ['canonical', 'alias'],
    freeText: ['effects.summary'],
  },
  unalias_organisation: {
    organisationKeys: ['canonical', 'alias'],
  },
  list_organisation_aliases: {
    organisationKeys: ['aliases[].canonical', 'aliases[].alias'],
  },
  tag_organisations: {
    none: 'Configuration, operational metadata or aggregate counts; no community member values.',
  },
  exclude_organisation: {
    freeText: ['reason', 'effects.summary'],
    organisations: [''],
  },
  restore_organisation: {
    organisations: [''],
  },
  list_organisation_exclusions: {
    privateCursor: 'nextCursor',
    freeText: ['exclusions[].reason'],
    organisations: ['exclusions[]'],
  },
  set_organisation_custom_field: {
    customFields: [''],
    withhold: ['previousValue'],
    preserve: ['name'],
  },
} as const satisfies Record<string, ToolPrivacy>;
