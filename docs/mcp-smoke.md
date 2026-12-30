# MCP smoke: what to check, and how

Two levels, over two transports.

The automated one runs in CI on every change. `packages/mcp/test/stdio.test.ts`
drives the real binary over a real stdio pipe with the SDK client against a
seeded Postgres, and proves the tool list and its annotations, the compact
projections and the masking, the write refusal when writes are off, and — with
writes on — that `resolve_review_item` leaves a link, a `match_decisions` row and
an audit row behind. `apps/api/test/oauth.test.ts` does the hosted half over a
real socket: a scripted OAuth client that discovers the endpoint from a 401 and
gets all the way to a tool call, for a CIMD client and a registered one.

The manual ones below are for the things a test cannot see: whether a client
actually renders the tools, whether the descriptions make a model reach for the
right one, whether the consent page reads as something a person can decide on,
and whether anything shows up in a log that should not.

## Before either

```sh
pnpm -r --filter '@ocmgr/cli...' build
export DATABASE_URL=postgres://…            # a migrated database with some data in it
export OCMGR_WORKSPACE=<workspace id>
```

## Inspector CLI: one line per tool

`@modelcontextprotocol/inspector` in `--cli` mode exercises the server without a
client. Nothing in this repository pins a version of it — `npx` fetches the
current one — so if a flag below stops being recognised, that is the reason. Every command below should print JSON and exit 0.

The inspector does **not** pass your shell environment to the server it spawns;
`-e` flags do that, and leaving them out produces a `CONFIG` error and
`{"error": {"code": "error", "message": "Connection closed"}}`.

```sh
INSPECT="npx @modelcontextprotocol/inspector --cli node packages/cli/dist/bin.js mcp \
  -e DATABASE_URL=$DATABASE_URL -e OCMGR_WORKSPACE=$OCMGR_WORKSPACE"
WRITE="$INSPECT -e OCMGR_MCP_WRITE=1"

# Community network (verified public activity only)
$INSPECT --method tools/call --tool-name get_community_network
$INSPECT --method tools/call --tool-name list_network_evidence --tool-arg memberId=<memberId>

# Observed Circle attendance (receipt time, not occurrence time)
$INSPECT --method tools/call --tool-name list_event_attendance --tool-arg connection=<connectionId> --tool-arg event_id=<eventId>
# Admin-only: stdio refuses; use admin-scoped hosted MCP or ocmgr attendance export.
$INSPECT --method tools/call --tool-name export_event_attendance --tool-arg member_id=<memberId> --tool-arg format=csv

# Tracked links (ADR 0046): every call refuses with CONFIG unless the server runs with
# -e OCMGR_LINKS=on; the writes also need -e OCMGR_MCP_WRITE=1.
$INSPECT --method tools/call --tool-name check_link_slug --tool-arg host=goto.community --tool-arg slug=spring-meetup
$INSPECT --method tools/call --tool-name create_tracked_link --tool-arg target_url=https://example.com/events/spring --tool-arg channel=email --tool-arg campaign=spring
$INSPECT --method tools/call --tool-name list_tracked_links
$INSPECT --method tools/call --tool-name get_tracked_link --tool-arg id=<linkId>
$INSPECT --method tools/call --tool-name update_tracked_link --tool-arg id=<linkId> --tool-arg note="Printed on the spring flyer"
$INSPECT --method tools/call --tool-name get_tracked_link_qr --tool-arg id=<linkId>
$INSPECT --method tools/call --tool-name list_link_clicks --tool-arg id=<linkId>
$INSPECT --method tools/call --tool-name mint_link_recipients --tool-arg id=<linkId> --tool-arg segment=<segmentId>
$INSPECT --method tools/call --tool-name archive_tracked_link --tool-arg id=<linkId>
# Stdio is the operator: a hosted caller needs the admin scope, and cannot restore.
$INSPECT --method tools/call --tool-name takedown_tracked_link --tool-arg id=<linkId> --tool-arg reason="smoke test"
$INSPECT --method tools/call --tool-name clear_link_click_suspect --tool-arg id=<linkId> --tool-arg click_id=<clickId> --tool-arg reason="one person"

# Conversion attribution (ADR 0046, hand-off 30): the same OCMGR_LINKS switch.
$INSPECT --method tools/call --tool-name get_attribution_report --tool-arg by=campaign
$INSPECT --method tools/call --tool-name list_conversion_attributions --tool-arg basis=utm_link
$INSPECT --method tools/call --tool-name explain_attribution --tool-arg id=<activityId>
$INSPECT --method tools/call --tool-name list_member_link_clicks --tool-arg id=<memberId>
# Admin-only: stdio refuses; use admin-scoped hosted MCP or ocmgr attribution rebuild.
$INSPECT --method tools/call --tool-name rebuild_attribution --tool-arg dry_run=true

# Surface
$INSPECT --method tools/list
$INSPECT --method resources/list
$INSPECT --method resources/read --uri ocmgr://docs/setup
$INSPECT --method prompts/list
$INSPECT --method prompts/get --prompt-name setup_ocmgr --prompt-args community="My community"

# These sample IDs are for checking the stdio admin refusal.
# Use a hosted admin session or the CLI for an actual migration.
CONNECTION_ID=018f0000-0000-7000-8000-000000000010
MIGRATION_ID=018f0000-0000-7000-8000-000000000011
$INSPECT --method tools/call --tool-name inspect_migration --tool-arg connectionId="$CONNECTION_ID" --tool-arg transport=rest
$INSPECT --method tools/call --tool-name start_migration --tool-arg connectionId="$CONNECTION_ID" --tool-arg sourceWorkspace=smoke --tool-arg datasets='[{"dataset":"contacts","transport":"rest"}]'
$INSPECT --method tools/call --tool-name get_migration_status --tool-arg id="$MIGRATION_ID"
$INSPECT --method tools/call --tool-name resume_migration --tool-arg id="$MIGRATION_ID"
$INSPECT --method tools/call --tool-name cancel_migration --tool-arg id="$MIGRATION_ID"
$INSPECT --method tools/call --tool-name get_migration_report --tool-arg id="$MIGRATION_ID"
$INSPECT --method tools/call --tool-name stage_migration_page --tool-arg id="$MIGRATION_ID" --tool-arg dataset=contacts --tool-arg cursor=null --tool-arg page='{"records":[],"nextCursor":null,"total":0}'
$INSPECT --method tools/call --tool-name list_migration_records --tool-arg id="$MIGRATION_ID"
$INSPECT --method tools/call --tool-name run_migration_page --tool-arg id="$MIGRATION_ID"
$INSPECT --method tools/call --tool-name cutover_migration --tool-arg id="$MIGRATION_ID" --tool-arg action=verify

# Gateway configuration is admin-only; preview returns availability, never values.
$INSPECT --method tools/call --tool-name create_gateway_server --tool-arg slug=vendor --tool-arg display_name=Vendor --tool-arg url=https://vendor.example/mcp
$INSPECT --method tools/call --tool-name update_gateway_server --tool-arg id=<serverId> --tool-arg display_name=Vendor
$INSPECT --method tools/call --tool-name delete_gateway_server --tool-arg id=<serverId>
$INSPECT --method tools/call --tool-name connect_gateway_server --tool-arg id=<serverId>
$INSPECT --method tools/call --tool-name list_gateway_actions --tool-arg id=<serverId>
$INSPECT --method tools/call --tool-name propose_gateway_policy --tool-arg id=<serverId> --tool-arg revision=1 --tool-arg rules=<reviewedRulesJSON> --tool-arg reason=setup
$INSPECT --method tools/call --tool-name get_gateway_request --tool-arg id=<requestId>
$INSPECT --method tools/call --tool-name decide_gateway_request --tool-arg id=<requestId> --tool-arg decision=declined --tool-arg digest=<requestDigest>
$INSPECT --method tools/call --tool-name configure_workflow_reporting --tool-arg id=<subscriptionId> --tool-arg enabled=true --tool-arg plan=<workflowPlanJSON>
$INSPECT --method tools/call --tool-name start_workflow_run --tool-arg delivery=<deliveryRef> --tool-arg subscription=<subscriptionId>
# Expect FORBIDDEN over both stdio and hosted MCP, even with admin access.
$INSPECT --method tools/call --tool-name decide_run_link --tool-arg id=<runId> --tool-arg address=https://gateway.example.com --tool-arg allowed=true
$INSPECT --method tools/call --tool-name list_run_link_addresses
$INSPECT --method tools/call --tool-name update_run_link_address --tool-arg id=<addressId> --tool-arg allowed=false
$INSPECT --method tools/call --tool-name automation_callback --tool-arg action=verify --tool-arg subscription=<automationDestinationId>
$INSPECT --method tools/call --tool-name report_workflow_progress --tool-arg run_id=<runId> --tool-arg update_id=progress_1 --tool-arg sequence=1 --tool-arg state=running --tool-arg steps=<stepsJSON>
$INSPECT --method tools/call --tool-name get_workflow_run --tool-arg id=<runId>
$INSPECT --method tools/call --tool-name list_member_timeline --tool-arg id=<memberId>
$INSPECT --method tools/call --tool-name list_outcomes
$INSPECT --method tools/call --tool-name preview_outcome --tool-arg 'definition={"start":"first","goal":"contribution","hours":336}'
$INSPECT --method tools/call --tool-name save_outcome --tool-arg name=Return --tool-arg request_key=smoke-return --tool-arg state=draft --tool-arg 'definition={"start":"first","goal":"contribution","hours":336}'
$INSPECT --method tools/call --tool-name get_outcome_report --tool-arg id=<outcomeId>
$INSPECT --method tools/call --tool-name list_signal_webhooks
$INSPECT --method tools/call --tool-name create_signal_webhook --tool-arg name=Smoke --tool-arg url=<testReceiverHttpsUrl> --tool-arg 'topics=["member.merged","member.split"]'
$INSPECT --method tools/call --tool-name manage_signal_webhook --tool-arg id=<webhookId> --tool-arg action=test
$INSPECT --method tools/call --tool-name list_automations --tool-arg origin=datum
$INSPECT --method tools/call --tool-name list_community_actions --tool-arg kind=team_card --tool-arg evidence=confirmed
$INSPECT --method tools/call --tool-name get_community_action --tool-arg id=<actionId>
$INSPECT --method tools/call --tool-name report_community_action --tool-arg member_id=<memberId> --tool-arg kind=team_card --tool-arg state=attempted --tool-arg operation_key=card_1 --tool-arg update_id=start --tool-arg run_id=<runId>
$INSPECT --method tools/call --tool-name list_attention_items --tool-arg kind=issue
$INSPECT --method tools/call --tool-name get_attention_summary
$INSPECT --method tools/call --tool-name get_attention_item --tool-arg id=<issueId>
$INSPECT --method tools/call --tool-name triage_issue --tool-arg id=<issueId> --tool-arg version=1 --tool-arg key=claim_1 --tool-arg action=claim
$INSPECT --method tools/call --tool-name get_attention_preferences --tool-arg target=personal
$INSPECT --method tools/call --tool-name set_attention_preferences --tool-arg target=personal --tool-arg enabled=false --tool-arg connection=<connectionId> --tool-arg destination=<teammateId> --tool-arg events=[]
$INSPECT --method tools/call --tool-name list_gateway_servers
$INSPECT --method tools/call --tool-name get_gateway_server --tool-arg id=<serverId>
$INSPECT --method tools/call --tool-name set_gateway_policy --tool-arg id=<serverId> --tool-arg policy='{"fields":["email"]}'
$INSPECT --method tools/call --tool-name preview_resolution --tool-arg server=<serverId> --tool-arg tool=send --tool-arg arguments='{"email":"{{datum:<memberId>.email}}"}'
$INSPECT --method tools/call --tool-name list_resolutions

# Source/vault admin capabilities: stdio refuses; the terminal commands are privileged.
$INSPECT --method tools/call --tool-name get_connection --tool-arg id=<connectionId>
$INSPECT --method tools/call --tool-name create_connection --tool-arg kind=meetup --tool-arg config='{}'
$INSPECT --method tools/call --tool-name configure_presence --tool-arg connectionId=<connectionId> --tool-arg enabled=true
$INSPECT --method tools/call --tool-name sync_presence --tool-arg connectionId=<connectionId>
$INSPECT --method tools/call --tool-name list_crm_assertions
$INSPECT --method tools/call --tool-name list_presence --tool-arg by=person --tool-arg sort=days
$INSPECT --method tools/call --tool-name get_presence_summary
$INSPECT --method tools/call --tool-name export_presence
$INSPECT --method tools/call --tool-name push_presence --tool-arg connectionId=<connectionId> --tool-arg records='[]'
$INSPECT --method tools/call --tool-name import_slack_analytics --tool-arg connectionId=<slackConnectionId> --tool-arg file=<path/in/import/dir.csv> --tool-arg from=2026-09-21 --tool-arg to=2026-09-27 --tool-arg dry_run=true
$INSPECT --method tools/call --tool-name add_note --tool-arg targetType=member --tool-arg targetId=<memberId> --tool-arg body=Welcome --tool-arg requestId=note-1
# update_note and delete_note are author-only, and stdio has no signed-in author:
# over stdio both always answer isError "FORBIDDEN: …" by design. Exercise them
# over the hosted endpoint (/mcp/{workspace}) as the person who wrote the note.
$INSPECT --method tools/call --tool-name update_note --tool-arg note_id=<noteId> --tool-arg body=Updated
$INSPECT --method tools/call --tool-name delete_note --tool-arg note_id=<noteId>
$INSPECT --method tools/call --tool-name list_notes --tool-arg targetType=member --tool-arg targetId=<memberId>
$INSPECT --method tools/call --tool-name set_segment_member_status --tool-arg segment=<segmentId> --tool-arg memberId=<memberId> --tool-arg status=Welcomed
$INSPECT --method tools/call --tool-name get_segment_member_status --tool-arg segment=<segmentId> --tool-arg memberId=<memberId>
$INSPECT --method tools/call --tool-name connect_connection --tool-arg id=<connectionId>
$INSPECT --method tools/call --tool-name prepare_connection_webhook --tool-arg id=<connectionId> --tool-arg dryRun=true
$INSPECT --method tools/call --tool-name rotate_workspace_key

# Inbound transport
$INSPECT --method tools/call --tool-name enrich_member --tool-arg id=<memberId>
$INSPECT --method tools/call --tool-name list_pieces
$INSPECT --method tools/call --tool-name get_enrichment_usage
$INSPECT --method tools/call --tool-name list_inbound
$INSPECT --method tools/call --tool-name get_inbound_event --tool-arg id=<deliveryId>
$INSPECT --method tools/call --tool-name replay_inbound --tool-arg id=<deliveryId>
$INSPECT --method tools/call --tool-name import_slack_export_batch --tool-arg id=<connectionId> --tool-arg batchId=<sha256> --tool-arg observedAt=<isoTimestamp> --tool-arg kind=users --tool-arg records='[{"id":"U_TEST","name":"Test person"}]'
$INSPECT --method tools/call --tool-name import_csv_batch --tool-arg id=<connectionId> --tool-arg batchId=<sha256> --tool-arg observedAt=<isoTimestamp> --tool-arg file=members.csv --tool-arg headers='["Email","Name"]' --tool-arg rows='[["ada@example.com","Ada"]]'
$INSPECT --method tools/call --tool-name push_source_data --tool-arg id=<connectionId> --tool-arg payload='{"users":[{"id":"example"}]}'

# Reads
$INSPECT --method tools/call --tool-name get_setup_status
$INSPECT --method tools/call --tool-name search_members --tool-arg query=alice
# Also check tagAssignments: same order as tags, assignment dates and actor types, no actor ids or addresses. Workspace users' names appear on the hosted endpoint only.
$INSPECT --method tools/call --tool-name get_member --tool-arg id=<memberId>
$INSPECT --method tools/call --tool-name get_member --tool-arg id=<memberId> --tool-arg fields='["emails_masked"]'
$INSPECT --method tools/call --tool-name get_member --tool-arg id=<memberId> --tool-arg fields='["emails"]'
$INSPECT --method tools/call --tool-name list_audit --tool-arg action=member.emails_revealed
$INSPECT --method tools/call --tool-name get_activity_summary --tool-arg member_id=<memberId> --tool-arg days=90
$INSPECT --method tools/call --tool-name list_activity --tool-arg member_id=<memberId>
$INSPECT --method tools/call --tool-name list_busy_threads --tool-arg filters='{"team":false}'
$INSPECT --method tools/call --tool-name get_review_queue --tool-arg min_score=0.6
$INSPECT --method tools/call --tool-name explain_link --tool-arg member_id=<memberId>
$INSPECT --method tools/call --tool-name export_members --tool-arg format=csv
# Admin-only: stdio refuses; use admin-scoped hosted MCP or ocmgr activity export.
$INSPECT --method tools/call --tool-name export_activity --tool-arg format=csv

# Reads: tags, segments and custom fields (ADR 0023). Labels are not
# observations — a shared tag can never pull two people together — so these are
# the community's own opinions about people, separate from the evidence.
$INSPECT --method tools/call --tool-name list_tags
$INSPECT --method tools/call --tool-name list_tags --tool-arg query=champ --tool-arg include_deleted=true
# Rows include sizeHistory, teamExcluded, usedBy, sentence and refresh progress.
# Segment rows and segment_status include owner: {kind,id,name}, or null for an unknown creator.
# Names never contain email addresses; create_segment captures the authenticated actor.
$INSPECT --method tools/call --tool-name list_segments
$INSPECT --method tools/call --tool-name list_routing_rules --tool-arg segment=Advocates
$INSPECT --method tools/call --tool-name list_sinks --tool-arg segment=Advocates
$INSPECT --method tools/call --tool-name list_reports --tool-arg segment=Advocates
$INSPECT --method tools/call --tool-name segment_status --tool-arg segment=Advocates
$INSPECT --method tools/call --tool-name list_segment_fields
$INSPECT --method tools/call --tool-name list_segment_fields --tool-arg group=activity
$INSPECT --method tools/call --tool-name preview_segment \
  --tool-arg team=false --tool-arg filter='{"all":[{"field":"contact.tags","op":"any_of","value":["champion"]}]}'
$INSPECT --method tools/call --tool-name segment_history --tool-arg segment=Advocates
$INSPECT --method tools/call --tool-name segment_history --tool-arg segment=Advocates --tool-arg limit=10 --tool-arg direction=entered --tool-arg 'include=["title","organisation"]'
$INSPECT --method tools/call --tool-name list_custom_fields
$INSPECT --method tools/call --tool-name update_custom_field --tool-arg field=example --tool-arg agent_visible=false
$INSPECT --method tools/call --tool-name list_custom_fields --tool-arg entity_type=contact

# Reads: the four screens' surface (CF-leawowak). The `include` lists are the
# point — the default projection is compact, and each extra column is computed
# in the page's own grouped query rather than one call per row.
$INSPECT --method tools/call --tool-name search_members \
  --tool-arg sort=most_active --tool-arg include='["activity","accounts","organisation","tags","review"]'
$INSPECT --method tools/call --tool-name search_members --tool-arg filters='{"team":false}'
$INSPECT --method tools/call --tool-name list_member_review --tool-arg member_id=<memberId>
$INSPECT --method tools/call --tool-name get_member \
  --tool-arg id=<memberId> --tool-arg fields='["provenance"]'
$INSPECT --method tools/call --tool-name list_activity \
  --tool-arg include='["actor","status","totals"]' --tool-arg filters='{"team":false,"initiated_by_member":true}'
$INSPECT --method tools/call --tool-name get_workspace_settings
$INSPECT --method tools/call --tool-name list_organisations --tool-arg sort=warming
$INSPECT --method tools/call --tool-name get_organisation --tool-arg id=domain:acme.io --tool-arg team=false
$INSPECT --method tools/call --tool-name export_organisations --tool-arg format=csv

$INSPECT --method tools/call --tool-name propose_csv_mapping --tool-arg file=members.csv --tool-arg 'headers=["email","name"]'
# Writes — first without the switch (expect isError and the switch named), then with it
$INSPECT --method tools/call --tool-name run_backfill --tool-arg id=<connectionId> --tool-arg pages=1
$INSPECT --method tools/call --tool-name verify_connection --tool-arg id=<connectionId>
# Admin scope; use a timestamp within the last 24 hours. Dry-run performs GETs only.
$WRITE --method tools/call --tool-name github_redeliver_failed --tool-arg id=<connectionId> --tool-arg since=<ISO-timestamp> --tool-arg dryRun=true
# Workspace creation requires a person: this stdio call must return FORBIDDEN with the terminal hint.
$INSPECT -e OCMGR_MCP_WRITE=1 --method tools/call --tool-name create_workspace --tool-arg name=smoke
# Key administration: add -e OCMGR_MCP_WRITE=1 to INSPECT for these local operator calls.
$INSPECT --method tools/call --tool-name create_api_key --tool-arg name=smoke --tool-arg scopes='["read"]'
$INSPECT --method tools/call --tool-name list_api_keys
$INSPECT --method tools/call --tool-name revoke_api_key --tool-arg id=<keyId>
$INSPECT --method tools/call --tool-name resolve_review_item \
  --tool-arg id=<reviewItemId> --tool-arg decision=skip --tool-arg reason="smoke"
$INSPECT --method tools/call --tool-name resolve_review_items --tool-arg 'ids=["<reviewItemId>"]' --tool-arg decision=merge --tool-arg dry_run=true
$INSPECT -e OCMGR_MCP_WRITE=1 --method tools/call --tool-name resolve_review_item \
  --tool-arg id=<reviewItemId> --tool-arg decision=skip --tool-arg reason="smoke"
# A pinned manual merge (ADR 0036): the reason is optional; undoing it needs admin and a reason.
$INSPECT -e OCMGR_MCP_WRITE=1 --method tools/call --tool-name merge_members \
  --tool-arg member_id=<memberId> --tool-arg other_member_id=<otherMemberId> \
  --tool-arg reason="smoke: same person"
# Preview only; stdio lacks admin scope and must refuse this call.
# A hosted owner with read+write+admin can use the same confirm=false input.
$INSPECT -e OCMGR_MCP_WRITE=1 --method tools/call --tool-name redact_member \
  --tool-arg 'member_id=<memberId>' --tool-arg confirm=false
$INSPECT -e OCMGR_MCP_WRITE=1 --method tools/call --tool-name add_identity_fragment \
  --tool-arg member_id=<memberId> --tool-arg fragment='{"source":"manual","field":"title","value":"Community lead"}'

# Writes: labels. All of these need OCMGR_MCP_WRITE=1 too; run one of them
# without it first to see the refusal name the switch.
$WRITE --method tools/call --tool-name create_tag \
  --tool-arg name=smoke-champion --tool-arg description="smoke test"
$WRITE --method tools/call --tool-name tag_member \
  --tool-arg member_id=<memberId> --tool-arg tag=smoke-champion
$WRITE --method tools/call --tool-name untag_member \
  --tool-arg member_id=<memberId> --tool-arg tag=smoke-champion
$WRITE --method tools/call --tool-name tag_members \
  --tool-arg tag=smoke-champion --tool-arg member_ids='["<memberId>"]'
$WRITE --method tools/call --tool-name update_tag \
  --tool-arg tag=smoke-champion --tool-arg description="smoke test, renamed"
$WRITE --method tools/call --tool-name delete_tag --tool-arg tag=smoke-champion

# Writes: the workspace settings and organisation tags. `set_workspace_settings`
# needs `admin`, which stdio MCP does not have, so this one is expected to come
# back isError with the admin scope named — the same shape as undoing a pinned
# merge. Set it from a terminal instead; it *replaces* the domain list, so read
# it back before and after, because sending one domain when two were set removes
# the other and that is the intended semantics.
$WRITE --method tools/call --tool-name set_workspace_settings \
  --tool-arg team_domains='["acme.io"]' --tool-arg reply_sla_hours=4
ocmgr workspace settings set --team-domains acme.io --reply-sla-hours 4 --json
$WRITE --method tools/call --tool-name tag_organisation \
  --tool-arg id=domain:acme.io --tool-arg tag=smoke-customer
$WRITE --method tools/call --tool-name untag_organisation \
  --tool-arg id=domain:acme.io --tool-arg tag=smoke-customer

$WRITE --method tools/call --tool-name create_segment \
  --tool-arg name="Smoke segment" --tool-arg definition='{"company":"Acme"}'
$WRITE --method tools/call --tool-name update_segment \
  --tool-arg segment="Smoke segment" \
  --tool-arg definition='{"filter":{"field":"contact.has_email","op":"is","value":true}}'
$WRITE --method tools/call --tool-name refresh_segment --tool-arg segment="Smoke segment"
$WRITE --method tools/call --tool-name add_to_segment \
  --tool-arg segment="Smoke segment" --tool-arg member_ids='["<memberId>"]'
$WRITE --method tools/call --tool-name remove_from_segment \
  --tool-arg segment="Smoke segment" --tool-arg member_ids='["<memberId>"]'

$WRITE --method tools/call --tool-name set_custom_field \
  --tool-arg member_id=<memberId> --tool-arg field=renewal_quarter --tool-arg value=Q3
$WRITE --method tools/call --tool-name set_custom_field \
  --tool-arg member_id=<memberId> --tool-arg field=renewal_quarter --tool-arg value=null

# Writes: a connection's own settings. The config is merged into what is stored,
# so this sets teamId and leaves the rest alone; `connection verify` prints this
# exact call when a Slack connection has no teamId pinned yet.
$WRITE --method tools/call --tool-name update_connection \
  --tool-arg id=<connectionId> --tool-arg config='{"teamId":"T0123456"}'

# The unmerge surface (ADR 0016). `list_links` is a read; the two writes need
# $WRITE. Take a linkId from the list and give it back to unmerge_link. The
# member_id on split_identity is not decoration: the account has to be one of
# that member's own, or the call is refused.
$INSPECT --method tools/call --tool-name list_links \
  --tool-arg created_by=system --tool-arg order=weakest --tool-arg limit=5
$WRITE --method tools/call --tool-name unmerge_link \
  --tool-arg link_id=<linkId> --tool-arg reason='smoke test'
$WRITE --method tools/call --tool-name split_identity \
  --tool-arg member_id=<memberId> --tool-arg identity_id=<identityId>

# Undoing a whole run, and undoing that. Both need admin, so over stdio they
# refuse and name the scope. With hosted admin access, review the dry run,
# then copy its inclusive until and scopeVersion exactly.
$WRITE --method tools/call --tool-name bulk_unmerge \
  --tool-arg filter='{"created_by":"system","since":"2026-09-01T00:00:00Z"}' \
  --tool-arg reason='smoke test' --tool-arg dry_run=true
$WRITE --method tools/call --tool-name bulk_unmerge \
  --tool-arg filter='{"created_by":"system","since":"2026-09-01T00:00:00Z","until":"<until>"}' \
  --tool-arg reason='smoke test' --tool-arg scope_version=<scopeVersion>
$WRITE --method tools/call --tool-name undo_bulk_action \
  --tool-arg group_id=<groupId> --tool-arg reason='smoke test'

# Leaving Slack bots out of community counts, and putting one back. Both need
# admin, so over stdio they refuse and name the scope. Dry run first: its counts
# are what the real call applies.
$WRITE --method tools/call --tool-name classify_non_person_accounts \
  --tool-arg dry_run=true
$WRITE --method tools/call --tool-name clear_non_person_account \
  --tool-arg member_id=<memberId> --tool-arg reason='smoke test'

# One person's card, on demand — admin, so over stdio this refuses and names
# the scope. Give exactly one of channel_id, user_id and user_email; a user must be one
# of your own team, which `list_discovered_targets` has already narrowed to.
$WRITE --method tools/call --tool-name send_member_card \
  --tool-arg member_id=<memberId> --tool-arg connection_id=<connectionId> \
  --tool-arg channel_id=C0123456 --tool-arg activity_id=<activityId>
# Team email convenience; activity belongs to the member after merges.
# Unknown and non-team addresses must give the same refusal. Activity selects
# the card content; event_id and idempotency_key retain their retry semantics.
$WRITE --method tools/call --tool-name send_member_card \
  --tool-arg member_id=<memberId> --tool-arg connection_id=<connectionId> \
  --tool-arg user_email=colleague@example.com --tool-arg activity_id=<activityId> \
  --tool-arg event_id=<outboundEventId> --tool-arg idempotency_key=route-contribution
# One organisation's card: the same destinations, team gate and minute. Staff
# are left out of the count and the names; a staff-only, excluded or dissolved
# organisation is refused.
$WRITE --method tools/call --tool-name send_organisation_card \
  --tool-arg id=domain:acme.io --tool-arg connection_id=<connectionId> \
  --tool-arg channel_id=C0123456 --tool-arg 'note=renewal next month'

# What the workspace holds and whether anything is still coming in.
$INSPECT --method tools/call --tool-name get_digest --tool-arg period=week
$INSPECT --method tools/call --tool-name workspace_stats
# The installation rather than the community: the queue, each connection's last
# run, what routing has posted. Needs admin, so over stdio it refuses and names
# the scope — which is itself the thing to check.
$INSPECT --method tools/call --tool-name get_ops_status
$INSPECT --method tools/call --tool-name get_db_statements --tool-arg top=20
$INSPECT --method tools/call --tool-name reset_db_statements --tool-arg confirm=true
$INSPECT --method tools/call --tool-name list_connections
$INSPECT --method tools/call --tool-name get_connection_stats --tool-arg id=<connectionId>
$INSPECT --method tools/call --tool-name list_connection_runs --tool-arg id=<connectionId> --tool-arg limit=4
$INSPECT --method tools/call --tool-name list_audit --tool-arg action=link.removed

# Judgments (ADR 0035). `evaluate_judgment` is admin and is expected to refuse over
# stdio; it also spends the instance judgment-provider allowance when it does run.
$INSPECT --method tools/call --tool-name evaluate_judgment --tool-arg source=decisions
$INSPECT --method tools/call --tool-name list_judgments --tool-arg limit=5

# Thread tone: choose a real segment; only judged conversations count.
$INSPECT --method tools/call --tool-name get_tone_summary --tool-arg segment='<segmentId>' --tool-arg days=30
# Evaluation is admin and must refuse over stdio, including dry-run. Replace
# the source and event UUIDs to run this through an admin hosted transport.
$INSPECT --method tools/call --tool-name evaluate_tone \
  --tool-arg connection=00000000-0000-4000-8000-000000000001 \
  --tool-arg labels='[{"event_id":"00000000-0000-4000-8000-000000000002","label":"negative"}]' --tool-arg dryRun=true

# Feedback about Datum. Read scope is enough, so stdio sends it without
# OCMGR_MCP_WRITE. Check the receipt has a submissionId, then read it back.
$INSPECT --method tools/call --tool-name submit_feedback \
  --tool-arg message='Smoke check: list_activity paging was unclear' \
  --tool-arg type=friction --tool-arg impact=worked_around
$INSPECT --method tools/call --tool-name list_feedback --tool-arg limit=5

# Routing to Slack or Teams. For Teams, substitute its connection ID and
# the channel and user IDs returned by list_discovered_targets below.
# The four writes need `admin`. Check that stdio MCP refuses them and names the scope.
$INSPECT --method tools/call --tool-name list_discovered_targets \
  --tool-arg connection_id=<slackConnectionId>
$INSPECT --method tools/call --tool-name list_routing_rules --tool-arg window_days=7
$INSPECT --method tools/call --tool-name list_routing_deliveries --tool-arg status=skipped
$WRITE --method tools/call --tool-name create_routing_rule \
  --tool-arg name="New issues" --tool-arg source=github \
  --tool-arg destination_connection_id=<slackConnectionId> \
  --tool-arg destination_channel_id=C0123456
$WRITE --method tools/call --tool-name update_routing_rule \
  --tool-arg rule="New issues" --tool-arg enabled=false
$WRITE --method tools/call --tool-name send_routing_test --tool-arg rule="New issues"
# The same tool with no rule: a sample card to one person, which is how somebody
# answers "can this instance reach me in Slack?" before writing a rule at all.
$WRITE --method tools/call --tool-name send_routing_test \
  --tool-arg connection_id=<slackConnectionId> --tool-arg user_id=U0123456
$WRITE --method tools/call --tool-name delete_routing_rule --tool-arg rule="New issues"
```

## Sinks (ADR 0031)

The three reads answer on any install. The six writes need `admin`, which stdio
MCP does not grant, so every one of them is **expected to refuse here**, naming
the scope and the `ocmgr sink …` command — and that refusal is the thing to
check, because three of them would otherwise reach into somebody else's CRM:
`verify_sink` creates a custom property, `send_sink_test` upserts a real record,
and `backfill_sink` walks a whole filtered community into one.

```sh
$INSPECT --method tools/call --tool-name list_sinks --tool-arg window_days=7
$INSPECT --method tools/call --tool-name list_sinks --tool-arg enabled=false
$INSPECT --method tools/call --tool-name get_sink --tool-arg sink=<sinkId>
$INSPECT --method tools/call --tool-name list_sink_deliveries --tool-arg status=skipped
$WRITE --method tools/call --tool-name create_sink \
  --tool-arg name="Champions → HubSpot" --tool-arg mapping=hubspot \
  --tool-arg connection_id=<hubspotConnectionId>
$WRITE --method tools/call --tool-name update_sink \
  --tool-arg sink=<sinkId> --tool-arg enabled=false
$WRITE --method tools/call --tool-name verify_sink --tool-arg sink=<sinkId>
# With admin access and a verified, enabled test sink, review the counts first.
$WRITE --method tools/call --tool-name backfill_sink --tool-arg sink=<sinkId> --tool-arg preview=true
# Use the returned scopeVersion. Pages read the live audience after start.
$WRITE --method tools/call --tool-name backfill_sink --tool-arg sink=<sinkId> --tool-arg scope_version=<scopeVersion>
# On CONFLICT for backfill or bulk undo, preview and review again.
$WRITE --method tools/call --tool-name send_to_sink \
  --tool-arg sink=<sinkId> --tool-arg 'member_ids=["<memberId>"]' --tool-arg dry_run=true
$WRITE --method tools/call --tool-name send_sink_test \
  --tool-arg sink=<sinkId> --tool-arg member_id=<memberId>
$WRITE --method tools/call --tool-name retry_sink_delivery --tool-arg delivery_id=<failedDeliveryId>
$WRITE --method tools/call --tool-name close_sink_erasure --tool-arg delivery_id=<heldErasureDeliveryId>
# A non-admin MCP caller must be refused for either action, even with writes on.
$WRITE --method tools/call --tool-name close_sink_erasure \
  --tool-arg delivery_id=<heldAnalyticsErasureId> --tool-arg action=confirm_vendor_deletion \
  --tool-arg confirm=true --tool-arg reason=TICKET-123
$WRITE --method tools/call --tool-name resolve_hubspot_conflict \
  --tool-arg delivery_id=<skipped409DeliveryId> --tool-arg retired_member_id=<retiredMemberId> \
  --tool-arg retired_contact_id=<numericHubspotContactId> --tool-arg dry_run=true
$WRITE --method tools/call --tool-name delete_sink --tool-arg sink=<sinkId>
```

For an admin caller, preview `close_sink_erasure` with
`action: confirm_vendor_deletion` and inspect the warning and
`delivery.deletion.confirmation.userIds`. Only after approval, repeat with
`confirm: true` and a non-personal `reason`: expect `confirmed`, then
`already_confirmed` on a repeat. Prove the result with `list_sink_deliveries`:
`deletion.state` is `confirmed`, then `requested` after the worker sends it.
Email/custom-field keys (every non-member-ID key) hold until this decision;
member-ID keys request deletion automatically. `action: close` sends no vendor
deletion. Neither action adds a tool or changes the tool count.

## Outbound events (ADR 0017)

The first two answer on **every** install, including one with no `events`
compose profile: they read our own table and our own catalogue, which is the
whole point of the polling alternative. `list_destinations` needs the delivery
service, and on an instance without it reports `configured: false` rather than
an empty list. The last two are admin and are refused over stdio whatever
`OCMGR_MCP_WRITE` says: `publish_events` sends to every subscribed destination,
including history held back when delivery was switched on, so its message names
`ocmgr events publish`; `create_destinations_portal` names `ocmgr events portal`.

```sh
$INSPECT --method tools/call --tool-name list_event_topics
$INSPECT --method tools/call --tool-name list_events --tool-arg limit=5
$INSPECT --method tools/call --tool-name list_events --tool-arg topic=member.merged
$INSPECT --method tools/call --tool-name list_destinations --tool-arg window_days=7
# Refused over stdio: both need the admin scope, and an agent at a stdio
# server does not hold it. Expect messages naming `ocmgr events publish` and
# `ocmgr events portal`.
$WRITE --method tools/call --tool-name publish_events --tool-arg limit=5 --tool-arg dry_run=true
# With admin access, review matchedTotal and use the same non-null throughPosition for each batch.
$WRITE --method tools/call --tool-name publish_events --tool-arg limit=5 --tool-arg through_position=<throughPosition>
$WRITE --method tools/call --tool-name create_destinations_portal
```

What to look at, not just that it exits 0:

- [ ] The full catalogue contains **283** tools. Set `OCMGR_MCP_TOOLS=full`
      and verify `tools/list`, including the analytics, saved-report
      and native-destination tools below. Each has a description, an input
      **and** an output schema. Check `destructiveHint: true` on `redact_member`,
      `close_sink_erasure` and `resolve_hubspot_conflict`. Each can remove
      personal data locally or at a provider after confirmation.
      (`packages/mcp/src/tools.ts`'s `TOOLS` is the list;
      `packages/cli/test/parity.test.ts` is what keeps it matching the CLI.)
- [ ] `search_members` output contains no `@` at all. It always includes `totalCapped`; `total` is exact up to 10,000, then 10,000 with `totalCapped: true`. Only unfiltered capped views may include the hourly `estimatedTotal` and ISO `estimatedAt`. Follow `nextCursor`, not `total`, to finish paging.
- [ ] `get_member` without `fields` contains no addresses; with
      `fields:["emails_masked"]` it returns masked `emailsMasked`; with
      `fields:["emails"]` and write access it returns whole addresses and
      records `member.emails_revealed`. The receipt contains member ids, actor
      and surface, never addresses. Repeats coalesce for 15 minutes per
      actor/member/surface; `get_review_queue` with `unmask:"emails"` follows
      the same rule.
- [ ] `get_review_queue` shows `j***@domain` and no full address anywhere.
- [ ] `list_activity` has no message text. It may carry a `title` — that is the
      name of a thread, which the source publishes as metadata, and it is the
      one thing on this screen that is not a count or a timestamp. If anything
      that reads like a *sentence somebody wrote* appears, a connector has
      started storing message text and that is the bug.
- [ ] `search_members` with `include` still contains no `@`. The extra columns
      are counts, source names and tags; `title` is the only personal field and
      it is only there when asked for by name.
- [ ] `create_sink`'s input schema lists the catalogue's mapping ids as an
      **enum**, not a free string — that is how an agent that has never seen this
      instance knows what it may ask for.
- [ ] Every one of the six sink writes refuses over stdio with a message naming
      the `admin` scope and `ocmgr sink …`. None of them reports a success, and
      nothing appears in the CRM.
- [ ] `list_sink_deliveries` carries a `farId` and a `lastError` but no member
      name and no address: it is a delivery log, not a member read.
- [ ] `list_organisations` shows no `employees` at all on a workspace with no
      enrichment provider — an absent key, not a zero and not a number worked
      back from `members`.
- [ ] An organisation's `growthPercent` is absent when nobody joined in the
      prior twelve weeks. A percentage over a denominator of zero is a claim,
      not a measurement.
- [ ] `get_workspace_settings` on a fresh workspace returns an empty
      `teamDomains`, and `workspace_stats` then has `members.community` equal to
      `members.active`. Set a domain and the two diverge by the size of the
      team — which is what every "people" count on every screen means.
- [ ] `list_activity` with `include:["status"]` returns `needsReply: false`
      (never absent) for every event whose connector recorded no thread. "We
      cannot tell" must not read as "nobody answered".
- [ ] The refused write says `OCMGR_MCP_WRITE=1` and "Nothing was written".
- [ ] The four routing writes refuse **even with** `OCMGR_MCP_WRITE=1`, and
      say `admin`. Over stdio an agent reads the rules and a person creates them.
- [ ] `list_discovered_targets` on the Slack connection lists the public
      channels with their `C…` ids, and marks a channel the bot is not in with
      a `note` rather than hiding it — inviting the bot is five seconds' work
      and hiding the channel is how somebody concludes it does not exist.
      Check that it and `list_gateway_actions` advertise both `readOnlyHint: true`
      and `openWorldHint: true` because they can query external services.
- [ ] The same call lists `kind: "user"` targets — the workspace's people, with
      their `U…` ids — and no bots and no deactivated accounts among them,
      because neither can be sent a direct message at all.
- [ ] `send_routing_test` with `connection_id` and `user_id` instead of `rule`
      refuses for the same `admin` reason, not for a schema one: the two forms
      are one capability, and giving both (or neither) is what the schema
      rejects.
- [ ] `list_event_topics` returns twelve topics, each with a `sample` that is a
      complete payload — the same objects the Destinations screen renders, and
      the ones a subscriber should be written against.
- [ ] `list_events` payloads contain no `@` at all on a workspace that has not
      turned `events_include_personal_data` on, and no message text on any.
- [ ] `ocmgr events publish --id <eventId> --json` (the terminal path for
      `publish_events`) run twice reports the second time as
      `alreadyPublished`, not `published`: the event id is the delivery
      service's idempotency key.
- [ ] `list_routing_deliveries --tool-arg status=skipped` is empty on an
      instance with no rules, and is the *first* thing to look at when somebody
      says routing is not working: a wall of `missing_scope` is a different
      problem from an empty list.
- [ ] `set_workspace_settings` is refused *even with* the write switch, naming
      the `admin` scope. Reading them is not.
- [ ] `delete_tag team` is refused, and so is renaming a tag to or from `team`:
      it is what marks somebody as staff, and moving it would move every count
      in the workspace with nothing on screen to say why.
- [ ] Repeating an accepted decision returns `alreadyDecided: true` rather than
      writing a second link.
- [ ] `tag_member` twice returns `created: false` the second time, and
      `add_to_segment` returns `alreadyPresent`. Applying a label twice is not
      an error.
- [ ] `delete_tag` returns a `deletedAt` and the count of assignments it
      removed — the tag *definition* keeps its row (ADR 0023), which is why
      this is not destructive in the ADR 0016 sense.
- [ ] `segment_status` splits `memberCount` into the saved filter's matches and
      the people somebody added by hand, and carries `enteredLast7d` /
      `leftLast7d` beside it. A missing `evaluatedAt` means nobody has walked
      the segment yet, which is not the same fact as a count of zero — that is
      what `refresh_segment` is for.
- [ ] `preview_segment` with a misspelled operator comes back as a `USAGE`
      error naming the path in the tree, e.g. `all[1].op`, rather than a count
      of zero. A filter that quietly matches nobody is the failure the whole
      language exists to prevent.
- [ ] `list_segment_fields` includes this workspace's own custom fields, typed
      by their `value_type`, beside the closed vocabulary.
- [ ] `segment_history` is newest first and returns `entered` and `left` as
      separate transitions — one membership becomes two once it has closed.
- [ ] None of the seventeen label tools returns an email address anywhere.
- [ ] `list_links --created_by system --order weakest` puts the least confident
      auto-merge first. That ordering is the wrong-merge report; newest-first
      would scatter the suspicious ones through the run.
- [ ] `unmerge_link` on a link that was already removed returns
      `removed: false` and writes nothing, rather than failing.
- [ ] `unmerge_link` on a member held together by more than one link returns a
      single id in `members` — still one person. Two ids means it really split.
- [ ] `split_identity` without `never_again` writes no negative assertions:
      `negativeGroupId` is absent.
- [ ] `list_connections` returns `health`, `runs7d: {total, failed, days}` and
      `matching: {verifiedEmailAccounts, share, reason?}`, with no `config`,
      credential or email address. The seven entries in `days` are 24 hours
      apart in ascending order. Their totals and failures add up to the
      corresponding weekly figures. `get_connection` agrees on `health`.
      Paused is not attention; missing Slack email scope is attention. A
      non-OAuth reconnect fix is `replace_token`. Empty, sink and enrichment
      matching shares are null; source account counts include staff.
- [ ] `unmerge_link` that really separates two accounts returns a
      `negativeGroupId`: the undo also recorded that they are not the same
      person, which is what stops the next `match --all` re-creating it.
      Passing `allow_relink=true` returns no group id. One that leaves them in
      one member returns none either — an assertion between two identities of
      the *same* member would read to the database as "this member is not
      itself".
- [ ] `unmerge_link` on a **pinned** merge is refused (`CONFLICT`), and stays
      refused over stdio MCP however the call is phrased: a pin is a person's
      decision, and a stdio server never holds the `admin` scope that, with a
      `reason`, removes one. Same for a `split_identity` that would sweep one
      up.
- [ ] `split_identity` with a `member_id` that does not hold the named
      `identity_id` is a `NOT_FOUND`, not a split of somebody else's account.

## Hosted transport: the same tools over HTTP

Hosted compact discovery checks: read lists 15 tools, read+write lists 75, and
read+write+admin lists 186. Check `explore`, `submit_feedback` and the thirteen essential reads named
in [API discovery](https://ocmgr.com/docs/agents/mcp#discovery-over-mcp). Other reads are named in instructions
without schemas; direct `list_activity` still succeeds. Scope-withheld admin
calls retain FORBIDDEN, and writes without write scope retain the HTTP 403
challenge. Demote the person or reduce consent and list again.

Repeat with `?tools=full`: the scope-allowed lists have 105/165/278 tools. Empty,
misspelled and repeated `tools` parameters fail with a clear connection error.
For stdio the default has 191 tools; `OCMGR_MCP_TOOLS=full` lists the full 283.
Use `?tools=act` or `OCMGR_MCP_TOOLS=act` for the lean profile: 15 tools for read,
16 with write access, including admin. Verify that only explore, `submit_feedback`, the thirteen essential reads and
(write-enabled) act are listed. Compact and act listings omit output schemas;
full and explore help retain them. Call a listed tool and verify structuredContent
and its matching JSON text block. Unlisted permitted calls still work.
Other explicit environment values fail before connection. Stdio write/admin
refusals are unchanged. Verify ChatGPT's events capability, get_event_context,
list_event_subscriptions and permitted send_member_card/add_note/tag tools.

Run `node --import tsx scripts/mcp-tool-list-size.ts` after building to measure all
three modes for all callers. The compact hosted read budget is 25,160 bytes
(25,054 measured without output schemas).

In a client that supports MCP Apps (Claude, ChatGPT, VS Code), call `run_report` on a
report with a chart. The chart appears under the call as Datum renders it, in the
client's light or dark theme. `resources/read` on `ui://datum/chart.html` returns
`text/html;profile=mcp-app`. A report without a chart shows its first 20 rows.

`/mcp/{workspace}` serves the same catalogue with scope-filtered discovery over streamable HTTP behind
OAuth (ADR 0009). The automated half is `apps/api/test/oauth.test.ts`, which
drives the whole flow — 401, protected-resource metadata, authorization-server
metadata, PKCE, consent, code, token, tool call — with a client that discovers
everything from the URL. What it cannot check is a real client's behaviour, so:

```sh
export MCP_URL=https://ocmgr.example.com/mcp/<workspace-id>

# The three documents, in the order a client reads them. Each must answer 200.
curl -si -X POST "$MCP_URL" -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' | head -20
curl -s "https://ocmgr.example.com/.well-known/oauth-protected-resource/mcp/<workspace-id>" | jq
curl -s https://ocmgr.example.com/.well-known/oauth-authorization-server | jq
curl -s https://ocmgr.example.com/auth/jwks | jq '.keys | length'

# The endpoint with an API key, which needs no browser at all.
export CF_KEY=ocmgr_live_…
npx @modelcontextprotocol/inspector --cli "$MCP_URL" \
  --transport http --header "Authorization: Bearer $CF_KEY" --method tools/list
npx @modelcontextprotocol/inspector --cli "$MCP_URL" \
  --transport http --header "Authorization: Bearer $CF_KEY" \
  --method tools/call --tool-name workspace_stats
```

- [ ] The unauthenticated POST is **401** with a `WWW-Authenticate` header
      carrying `resource_metadata="…/.well-known/oauth-protected-resource/mcp/<id>"`
      and `scope="read write"`.
- [ ] That document's `resource` is exactly the MCP URL, and
      `authorization_servers[0]` is the instance's public URL with no path.
- [ ] The authorization-server document's `issuer` is the URL it was fetched
      from (RFC 8414 §3.3), `code_challenge_methods_supported` is `["S256"]`,
      `authorization_response_iss_parameter_supported` is `true`, and
      `client_id_metadata_document_supported` is `true`.
- [ ] `jwks` has at least one key. If it has none, nothing has signed a token on
      this instance yet — connect one agent and look again.
- [ ] `GET` and `DELETE` on the MCP URL are **405** with `Allow: POST`. This
      server keeps no sessions and opens no stream.
- [ ] A read-scoped credential calling a write tool is **403** with
      `error="insufficient_scope"` and `scope="write"` in the header — not a
      tool error, because a client should be able to step up in one round trip.
- [ ] A token minted for one workspace is **401** at another workspace's URL.
- [ ] The protected-resource document's `scopes_supported` is `["read","write"]`
      and does **not** list `admin`. The spec makes this the minimum a client
      should ask for by default, and `admin` is asked for by name.
- [ ] A POST body over 1 MiB is **413**, with no credential attached. This route
      answers unauthenticated callers by design, so it must not read an
      unbounded body from one.

## Claude.ai as a custom connector

The one that matters most, because it is the path a community manager takes.

1. **Settings → Connectors → Add custom connector**, paste the workspace's MCP
   URL from OCMGR's Settings → Access → Connect an agent → Copy URL, and add it.
2. Claude opens OCMGR in a browser. Check:
   - [ ] Signed out, you land on OCMGR's sign-in page — *not* an error —
         and after the magic link you arrive at the consent page rather than at
         the members list.
   - [ ] The consent page's heading is the **domain** (`claude.ai`), not the
         name the client chose; it says the identity is *Proved*; it names the
         **hostname the code will be sent to**; it names the **workspace** by
         name; it lists the **scopes** with a sentence each; and it says the
         actions will be recorded as done by you.
   - [ ] There is no ticked `admin` checkbox. As an **owner**, `admin` appears
         as its own unticked box; as a **member** it does not appear at all.
   - [ ] Allow returns you to Claude and the tools appear.
3. In a conversation:
   - [ ] "Who from Acme is in the community?" calls `search_members`.
   - [ ] A write tool asks before it runs, and the write appears in
         `ocmgr review list --json` with actor `user` and *your* user id —
         not `api`. This is the whole reason the hosted endpoint speaks OAuth.
   - [ ] Connected as a **member** rather than an owner, `set_workspace_settings`
         is refused with the `admin` scope named.
4. In OCMGR, **Settings → Access → Agents & connectors**:
   - [ ] Claude is listed as `claude.ai`, "verified · calls itself Claude",
         acting as your address.
   - [ ] `ocmgr activity`'s audit trail has an `agent.authorised` row for
         it, with your user id and the scopes you granted.
   - [ ] **Disconnect**, then ask Claude to call a tool again: it fails at once
         rather than an hour later, and asks to be reconnected.

## Claude Code over HTTP

```sh
claude mcp add --transport http datum https://ocmgr.example.com/mcp/<workspace-id>
claude   # then /mcp
```

- [ ] The browser opens on the same consent page, and `/mcp` shows the server
      connected afterwards.
- [ ] `claude mcp remove datum` leaves the connector listed in Datum's
      settings — removing the client's copy is not revocation, and **Disconnect**
      in Datum is. Both being true is the point; only one of them stops the
      token.

## Claude Desktop

1. Add to `~/Library/Application Support/Claude/claude_desktop_config.json`
   (macOS) or `%APPDATA%\Claude\claude_desktop_config.json`:

   ```json
   {
     "mcpServers": {
       "datum": {
         "command": "node",
         "args": ["/absolute/path/to/packages/cli/dist/bin.js", "mcp"],
         "env": {
           "DATABASE_URL": "postgres://user:pass@host:5432/ocmgr",
           "OCMGR_WORKSPACE": "<workspace id>"
         }
       }
     }
   }
   ```

2. Restart Claude Desktop. Check:
   - [ ] The server defaults to compact discovery; full mode lists 283 tools
         with `OCMGR_MCP_TOOLS=full`. Neither list is truncated or
         marked in error.
   - [ ] "Who from Acme is in the community?" calls `search_members` with a
         `company` filter rather than pulling every member and filtering itself.
   - [ ] "What's Alice's email?" calls `get_member` **with** `fields`, not the
         compact call followed by a guess.
   - [ ] "Why are these two accounts the same person?" calls `explain_link`.
   - [ ] Asking it to merge something reports the refusal and names the switch —
         no invented success.
   - [ ] `setup_ocmgr` is offered in the prompt picker and its text arrives
         with the community name filled in.
   - [ ] The MCP log (`~/Library/Logs/Claude/mcp-server-ocmgr.log`) has the
         startup line on stderr and **no JSON parse errors** — a parse error
         means something wrote to stdout that was not JSON-RPC.

3. With `"OCMGR_MCP_WRITE": "1"` added to `env` and a restart:
   - [ ] Deciding an item works, and the client shows the write annotation
         (Claude asks before calling it).
   - [ ] `ocmgr review list --status accepted --json` at a terminal shows
         the same decision, with actor `api`.

## One other client

Do the same list on **Claude Code** (`claude mcp add datum --env
DATABASE_URL=… --env OCMGR_WORKSPACE=… -- node /absolute/path/packages/cli/dist/bin.js mcp`,
then `/mcp` to confirm) or **Cursor** (`.cursor/mcp.json`, same JSON shape as
Claude Desktop). Run the same checklist there; the client-specific things to
watch for are:

- [ ] Cursor truncates long tool descriptions in its UI — confirm the *first
      sentence* of each description still says what the tool is for.
- [ ] Claude Code surfaces resources with `@ocmgr:` — confirm the three
      docs resources are readable there.

## When something fails

- Tool list empty, client shows "server disconnected": run the command by hand
  with the same env. A config error exits non-zero with
  `{"error": {"code": "CONFIG", …}}` on stderr and a hint naming the variable.
- "Unexpected token" in the client log: something wrote to stdout. Only
  JSON-RPC may go there; every diagnostic belongs on stderr.
- A write returns `isError` unexpectedly: read the message. It starts with the
  code the CLI exits with and REST answers (`CONFLICT: …`, `NOT_FOUND: …`,
  `FORBIDDEN: …`, `USAGE: …`, `INTERNAL: …`), and engine errors carry their hint
  (a settled item, a pair that needs a split first, a fragment source that
  claimed to be a connector).


## Analytics and saved reports (ADR 0032)

```sh
$INSPECT --method tools/call --tool-name get_metric \
  --tool-arg name=active_members --tool-arg 'period={"start":"2026-08-01","end":"2026-09-01"}'
$INSPECT --method tools/call --tool-name describe_analytics
$INSPECT --method tools/call --tool-name run_query \
  --tool-arg sql='select count(*)::int as members from analytics.members where not is_team'
$INSPECT --method tools/call --tool-name restore_default_reports --tool-arg dry_run=true
$INSPECT --method tools/call --tool-name list_reports
$WRITE --method tools/call --tool-name create_report \
  --tool-arg name='Community size' \
  --tool-arg description='Not team · current canonical people' \
  --tool-arg sql='select count(*)::int as members from analytics.members where not is_team' \
  --tool-arg chart='{"data":{"name":"rows"},"mark":"bar","encoding":{"y":{"field":"members","type":"quantitative"}}}'
$INSPECT --method tools/call --tool-name get_report --tool-arg id=<reportId>
$INSPECT --method tools/call --tool-name run_report --tool-arg id=<reportId> --tool-arg format=png
$WRITE --method tools/call --tool-name update_report --tool-arg id=<reportId> --tool-arg pinned=true
$WRITE --method tools/call --tool-name delete_report --tool-arg id=<reportId>
```

Use the ID returned by create. Check nine described views and the gate state,
a numeric count with `truncated: false`, the same saved definition on get,
`image/png` content beside structured rows on run, and a pinned then soft-deleted
report. Re-list after delete: the report is absent. Query/run/describe stay
read-only and require no write permission. The [community-metrics skill](../deploy/claude-plugin/skills/community-metrics/SKILL.md)
provides parameterised SQL recipes and metric definitions.

## Native destination management

Use the Inspector variables from the first section and a disposable workspace
with event delivery configured. Set `DESTINATION_ID` from `list_destinations`
and `ATTEMPT_ID` and `EVENT_ID` from `list_delivery_attempts`. The reads should
return the requested records. The writes should refuse over stdio because
they require admin scope.

```sh
$INSPECT --method tools/call --tool-name list_destination_types
$INSPECT --method tools/call --tool-name list_destinations
$INSPECT --method tools/call --tool-name get_destination --tool-arg id="$DESTINATION_ID"
$INSPECT --method tools/call --tool-name list_outbox_deliveries
$INSPECT --method tools/call --tool-name list_delivery_attempts
$INSPECT --method tools/call --tool-name get_delivery_attempt --tool-arg id="$ATTEMPT_ID"

$WRITE --method tools/call --tool-name create_destination --tool-arg type=webhook --tool-arg topics='["member.merged"]' --tool-arg config='{"url":"https://example.com/hook"}'
$WRITE --method tools/call --tool-name update_destination --tool-arg id="$DESTINATION_ID" --tool-arg topics='["member.split"]'
$WRITE --method tools/call --tool-name enable_destination --tool-arg id="$DESTINATION_ID"
$WRITE --method tools/call --tool-name disable_destination --tool-arg id="$DESTINATION_ID"
$WRITE --method tools/call --tool-name rotate_destination_secret --tool-arg id="$DESTINATION_ID"
$WRITE --method tools/call --tool-name retry_event_delivery --tool-arg eventId="$EVENT_ID" --tool-arg destinationId="$DESTINATION_ID"
$WRITE --method tools/call --tool-name delete_destination --tool-arg id="$DESTINATION_ID"
```

Usage counts (reads are free):

```sh
$INSPECT --method tools/call --tool-name get_usage
```

## Connector catalogue

```sh
$INSPECT --method tools/call --tool-name list_connectors
$INSPECT --method tools/call --tool-name describe_connector --tool-arg kind=discourse
```

Both reads return descriptors only: no environment or credential values.

```sh
$INSPECT --method tools/call --tool-name tag_activity --tool-arg event_id=<eventId> --tool-arg tag=feedback
$INSPECT --method tools/call --tool-name untag_activity --tool-arg event_id=<eventId> --tool-arg tag=feedback
```

```sh
$WRITE --method tools/call --tool-name alias_organisation --tool-arg canonical=domain:acme.io --tool-arg alias=github:acme
$INSPECT --method tools/call --tool-name list_organisation_aliases
$WRITE --method tools/call --tool-name unalias_organisation --tool-arg canonical=domain:acme.io --tool-arg alias=github:acme
```
Alias writes require admin scope.

```sh
$WRITE --method tools/call --tool-name tag_organisations --tool-arg organisations='["domain:acme.io"]' --tool-arg tag=customer
```

```sh
$WRITE --method tools/call --tool-name set_organisation_custom_field --tool-arg organisation=domain:acme.io --tool-arg field=plan --tool-arg value=Enterprise
```


## Thread tone

`get_tone_summary` mirrors `ocmgr tone summary` and `GET /v1/activity/tone-summary`:
pass exactly one `segment` or `organisation`, and optionally `days` (default 30).
`evaluate_tone` mirrors `ocmgr tone eval` and admin `GET /v1/activity/tone-eval`:
pass `connection`, `labels: [{event_id,label}]` and `dryRun: true` first. Confirm
zero calls, then omit dryRun only for an authorised provider-spending run.
Both tools are in the 283-tool count. See [tone.md](tone.md).

```sh
$INSPECT --method tools/call --tool-name list_event_triggers
$INSPECT --method tools/call --tool-name list_event_subscriptions
$INSPECT --method tools/call --tool-name cancel_event_subscription --tool-arg id=sub_0000000000000000000000000000000000000000000000000000000000000000
```

### Hosted MCP Events

Run the hosted protocol checks with Docker running.

```sh
OCMGR_REQUIRE_DOCKER=1 pnpm exec vitest run apps/api/test/mcp-events.test.ts packages/mcp/test/hosted-protocol.test.ts
```

With webhook delivery configured, `server/discover` advertises both
[`capabilities.events` for ChatGPT](https://developers.openai.com/plugins/build/mcp-events)
and [the Events extension](https://modelcontextprotocol.io/extensions/events/overview)
under `capabilities.extensions["io.modelcontextprotocol/events"]`. Both use
the same webhook subscriptions. The local stdio server offers neither.

For a July 28 request, send `MCP-Protocol-Version: 2026-07-28`, the matching
protocol version and client capabilities in `params._meta`, and `Mcp-Method`.
Include `Mcp-Name` with the event name on subscribe and unsubscribe.
Declaring `io.modelcontextprotocol/events` in the client capability
extensions explicitly selects SEP-3415. Check that the last catalogue page
omits `nextCursor` and that unsubscribe accepts `delivery` with just `url`.

The version header alone also occurs on ChatGPT draft requests. Requests
without per-request version metadata, clients declaring the draft `events`
capability, and clients identifying as ChatGPT or OpenAI retain the draft
behaviour unless they explicitly declare the extension. Repeat unsubscribe
succeeds on the draft path and returns `-32023` on the extension path.

Read a recorded snapshot (source/user fields are untrusted data):

```sh
$INSPECT --method tools/call --tool-name get_event_context --tool-arg eventId="$EVENT_ID"
```


### Organisation sets

Preview before creating or changing a filter. Set IDs below come from creation or list.

```sh
$INSPECT --method tools/call --tool-name list_organisation_sets
$INSPECT --method tools/call --tool-name preview_organisation_set --tool-arg filter='{"field":"organisation.members","op":"gte","value":3}'
$INSPECT --method tools/call --tool-name create_organisation_set --tool-arg name=Growing --tool-arg filter='{"field":"organisation.members","op":"gte","value":3}'
$INSPECT --method tools/call --tool-name get_organisation_set --tool-arg id=<setId>
$INSPECT --method tools/call --tool-name update_organisation_set --tool-arg id=<setId> --tool-arg name=Growing-companies
$INSPECT --method tools/call --tool-name refresh_organisation_set --tool-arg id=<setId>
$INSPECT --method tools/call --tool-name delete_organisation_set --tool-arg id=<setId>
```

Workflow recipes are also offered by `prompts/list`: `workflow_welcome_members`,
`workflow_quiet_members`, `workflow_tagged_activity`,
`workflow_organisation_threshold` and `workflow_segment_review`. Fetch each
through `prompts/get`; it should give an `events/subscribe` request, read-tool
steps, `skip_self` and `once_per_member` guidance, and the `untrusted_data` rule.
The review recipe requires a client scheduler; it does not promise a server digest.


## Own subscriptions (owner decision 2026-10-17)

`list_event_subscriptions` is a read tool. Read/write callers see only subscriptions
created by their OAuth user + client or API key, including `id`, `eventName`,
`arguments`, `createdAt`, `expiresAt`, `lastDeliveryAt` and `recommended`.
`expiresAt` is the `refreshBefore` deadline: renew with `events/subscribe` before it.
Admins retain the workspace-wide view, including `principal` and terminal failures.
Only admins may supply `all` (even false); other callers receive `FORBIDDEN`.
Callback URLs, verification hashes and signing secrets are never returned.

REST is `GET /v1/events/subscriptions` (optional admin `?all=true`); CLI is
`ocmgr events subscriptions list --json` (optional `--all`, terminal admin view).
For hosted OAuth smoke testing, subscribe with a read-scoped connection, call
`list_event_subscriptions`, and verify its expiry equals `refreshBefore`. Another
user or another client for the same user must see none of those subscriptions;
an admin sees them with principal. Check that a non-admin's `all: true` is refused.


Event-derived retry check: take `data.event_id` from a delivered event and pass
it as `event_id` to an authorized `send_member_card`. Repeat with regenerated
`note` text: verify the first result returns with `replayed: true` and
`input_differed: true`, and Slack receives only one post. For two workflows,
use different `idempotency_key` values alongside that event ID. Unknown or
foreign IDs must return `NOT_FOUND`. `add_note`, `send_routing_test` and
`send_sink_test` follow the same contract through REST and CLI `--event-id`.

## Explore

With a read credential, call `explore` with `{"code":"return await ocmgr.search('members')"}`.
Check that `search_members` has `callableInExplore: true`. Search for `get_digest`
and check that it has `callableInExplore: false`. Call that tool directly if your
scopes permit it. An empty search returns all reads. To list only the reads
available inside Explore, use `return (await ocmgr.search()).filter(t => t.callableInExplore)`.
Scope, privacy and input checks still apply.

Check that `ocmgr.help('search_members')` returns the same flag and the input
and output schemas. Compare `(await ocmgr.help('sync_presence')).annotations` with the
full listing. Both should have `openWorldHint: true` and `readOnlyHint: false`.
Searching for "members activity" should rank `search_members` and `list_activity`
above settings. Run the same checks at a terminal.

```sh
$INSPECT --method tools/call --tool-name explore --tool-arg 'code=return await ocmgr.search("members")'
$INSPECT --method tools/call --tool-name act --tool-arg 'code=return 1' --tool-arg 'dry_run=true'
ocmgr explore --code 'console.log("ready"); return await ocmgr.call("list_tags", {})' --json
```

Verify a write (`create_tag`) and an admin read (`get_ops_status`) return
`value.error.code: FORBIDDEN` even with an admin credential. `while(true){}` must
finish within the 10s deadline with a clean error, and a subsequent exploration
must still work. With `OCMGR_EXPLORE=off`, execution refuses with the switch named.
See [API limits and result shape](https://ocmgr.com/docs/agents/mcp#read-only-code-exploration).

Check continuation: loop while `ocmgr.budget().callsLeft > 1`, return
`{partial:true,cursor,...}`, then paste that cursor into a second explore call.
After `ocmgr.checkpoint({cursor:1})`, a loop attempting 51 calls must return
`partial:true`, `reason: "LIMIT"`, and that checkpoint in `value`. Oversized or
over-deep checkpoints are refused and cannot replace the last valid checkpoint.

### Claude routine destination

With an admin test workspace and a disposable Claude routine API trigger:

```sh
$INSPECT --method tools/call --tool-name get_destination_volume --tool-arg 'topics=["member.created"]'
$WRITE --method tools/call --tool-name send_destination_test --tool-arg id=<routineDestinationId>
$WRITE --method tools/call --tool-name send_member_to_agent --tool-arg member_id=<memberId> \
  --tool-arg destination_id=<routineDestinationId> --tool-arg activity_id=<activityId> \
  --tool-arg 'note=look at their last issue'
$WRITE --method tools/call --tool-name send_organisation_to_agent --tool-arg id=domain:acme.io \
  --tool-arg destination_id=<routineDestinationId> --tool-arg 'note=what have they asked about?'
```

1. Call `get_destination_volume` with `{"topics":["member.created"]}`. Verify
   `eventsLast7Days` and `highVolume` are present.
2. Call `create_destination` with `type: "claude_routine"`, those topics,
   `config.url` copied from Claude and `credentials.token` supplied privately.
   Verify the result, `get_destination` and `list_destinations` never return the token.
3. Call `update_destination` with the returned `id` and `config.instructions`.
   Verify the URL is retained. A look-alike host or query string must be refused.
4. Call `send_destination_test` with `id`. This starts a billable-plan test run.
   Inspect `list_delivery_attempts` with `destinationId`, then open `sessionUrl`.
   Verify the run sees labelled test text and no community data.
5. Call `send_member_to_agent` with a fixture `member_id`, the routine `destination_id`
   and a `note`. This starts a billable-plan run. Verify `sent: true`, open `sessionUrl`
   and check the run sees the note and `member_id` but no email address. Send the same
   member again at once: it must be refused with a wait. `list_delivery_attempts` shows
   the attempt, and `retry_event_delivery` on it is refused. With `activity_id`, the run
   also sees the activity's kind, title and link, and never its text; an activity of
   another member is refused with `USAGE`.
6. Call `send_organisation_to_agent` with an organisation key and the routine. Verify
   the run sees the organisation's name, domain and `organisation_id`, and that the
   attempt in `list_delivery_attempts` carries `organisationId`. An organisation only
   your own team is in is refused with `CONFLICT`.
7. Disable/archive the destination. Verify a further test is refused.
8. From ChatGPT, subscribe to `member.sent`. Call `list_event_subscriptions` and
   verify the subscription has `mine: true`. Call `send_member_to_agent` with its
   `sub_…` id and a `note`: ChatGPT receives one event with `member_id` and the note,
   and no other subscription does. A subscription owned by another principal is
   refused as not found. With `activity_id`, the event carries it as a pointer and
   `get_event_context` returns it beside the note.
9. Subscribe to `organisation.sent` and call `send_organisation_to_agent` with that
   `sub_…` id: ChatGPT receives one event with `organisation_id`, the organisation's
   page and `has_note`; `get_event_context` returns the note. A `member.sent`
   subscription is refused for an organisation, and the other way round.

CLI equivalents: `ocmgr events destination volume --file selection.json --json`,
`create --type claude_routine --url URL --token-stdin --topics member.created --json`,
`update ID --file patch.json --json`, `test ID --json`, and `disable ID --json`.
### Activity redesign B2

Call `list_activity` with `filters:{needs_reply:true,exclude_activity_tags:["handled"]}`,
`sort:"oldest"`, and `include:["status","totals"]`. Tag a root `handled`: its
whole thread leaves the page and totals; remove the tag and it returns. Unknown
excluded tag names match nothing. Repeat through `GET /v1/activity` and
`ocmgr activity --needs-reply --exclude-activity-tag handled --sort oldest --json`.

Call with `filters:{first_contribution:true}`, `include:["status","totals"]`:
every row has `firstContribution:true`, with no team or passive events. Merge
members and confirm only the earliest observed initiated event remains. A
minimal read omits the marker. Repeat with `until` and confirm the exact upper
boundary is excluded; `until <= since` and a cursor from the other sort fail
with `USAGE`. `export_activity` and `list_busy_threads` share the filters and until.

Call with `include:["daily"]`, `tz:"Europe/London"`, `days:30`, `limit:1`:
exactly 30 ascending dates, with zeroes, ending today locally. The date range
and job-tab filters do not change these buckets; source and team scope do.
An unknown time zone or days outside 1–90 fails with `USAGE`.

For the organisation reads above, verify `activeMembers90d`,
`activeMembersPrev90d`, `engagement` and twelve `activeTrend12w` values.
`warmingCount` covers the whole filtered list, even with `limit=1`.
The detail's `teamExcluded` is the staff count in that organisation; omitting
`team` returns zero. CSV exports carry both active counts and engagement.

Segment history: compare `direction=entered`, `left` and `status` with the same
`since`; `totals` must agree across directions and pages. Subtitles appear only
with `include`, without addresses. New explicit entries/departures retain their
own `change` and community `sizeAfter`; legacy rows omit both. A review merge or
split across an account-count threshold records the actual before/after counts.
A single activity window aging out records “no activity in N days”, cause `time`.

### Organisation exclusions (B10)

Use a disposable derived organisation. Exclude retains people and the company id;
restore ends the decision and the next recompute derives it again.

```sh
$WRITE --method tools/call --tool-name exclude_organisation --tool-arg id=domain:personal.example --tool-arg reason=Personal
$INSPECT --method tools/call --tool-name list_organisation_exclusions
$WRITE --method tools/call --tool-name restore_organisation --tool-arg id=domain:personal.example
```

### Start event delivery (admin)

```sh
$INSPECT --method tools/call --tool-name start_event_delivery
```

A stdio session refuses this admin action. With an admin hosted session, the
same call returns `configured`, `ok` and the immutable `eventsDeliverySince`.
Call it twice: the timestamp stays unchanged and no recorded event is sent.
An unconfigured instance returns `configured: false`; an unreachable service
returns `ok: false` with safe health detail and does not register a boundary.

- [ ] `propose_csv_mapping` returns an editable columns plan for headers and optional sample rows, without importing them.
```sh
$INSPECT --method tools/call --tool-name list_workspace_users
$INSPECT --method tools/call --tool-name list_my_workspaces
$INSPECT --method tools/call --tool-name list_agent_connections
$INSPECT --method tools/call --tool-name disconnect_agent --tool-arg client_id="$CLIENT_ID" --tool-arg user_id="$USER_ID"
```

- [ ] Archive or restore a custom-field definition: `$INSPECT --method tools/call --tool-name archive_custom_field --tool-arg field=example --tool-arg archived=true`

### Delivery parity

```sh
$INSPECT --method tools/call --tool-name get_routing_rule --tool-arg rule='<rule id or name>'
$INSPECT --method tools/call --tool-name list_routing_templates
$WRITE --method tools/call --tool-name verify_connections --tool-arg dryRun=true
$WRITE --method tools/call --tool-name enrich_members --tool-arg limit=2 --tool-arg dryRun=true
```

Replay, backfill, enrichment, routing tests and member/organisation card sends accept body `dryRun: true` over REST and MCP. Backfill previews read one page by default; set `pages` to inspect more. Card previews return `preview.text` and `preview.blocks`, leave cooldowns unchanged and do not send to Slack.

## Gateway administration (ADR 0047, Phase 2)

The full catalogue includes create_gateway_server, update_gateway_server,
delete_gateway_server, connect_gateway_server, list_gateway_servers,
get_gateway_server, set_gateway_policy, preview_resolution and list_resolutions.
Use [gateway setup](mcp-connector.md#gateway-servers) to register a server, set a field allowlist and preview
whole-value references. Confirm non-admin callers cannot configure or preview a gateway.
Resolution history requires read scope. Confirm every output excludes credentials and field values.
Connect the returned gateway URL to a test upstream, call a permitted whole-value reference, and confirm the upstream receives the value while the client sees its reference and resolution history records only ids and field names.

## Enterprise SSO (ADR 0050)

Use a disposable workspace and corporate DNS zone. Configure the client secret
through the terminal; hosted MCP refuses `set_sso_provider`. The other commands
require admin scope and a workspace owner.

```sh
$INSPECT --method tools/call --tool-name list_sso_domains
$INSPECT --method tools/call --tool-name add_sso_domain --tool-arg domain="$SSO_DOMAIN"
$INSPECT --method tools/call --tool-name verify_sso_domain --tool-arg domain="$SSO_DOMAIN"
$INSPECT --method tools/call --tool-name remove_sso_domain --tool-arg domain="$SSO_DOMAIN"
$INSPECT --method tools/call --tool-name get_sso_provider
$INSPECT --method tools/call --tool-name set_sso_provider --tool-arg issuer="$SSO_ISSUER" --tool-arg clientId="$SSO_CLIENT_ID" --tool-arg clientSecret="test-only-placeholder"
$INSPECT --method tools/call --tool-name remove_sso_provider
$INSPECT --method tools/call --tool-name test_sso_provider
```

The secret-bearing tool call must refuse on an agent channel. Verify the TXT
record before setting the provider through the CLI. Then test sign-in and confirm
the new membership is member (or viewer when configured), never owner/admin.


For a SAML provider, repeat the same domain, get and test calls after an owner
configures it through REST or the terminal:

```sh
ocmgr sso provider set --protocol saml --metadata-url https://idp.example.com/metadata --json
ocmgr sso provider show --json
ocmgr sso provider test --json
ocmgr sso provider set --protocol saml --refresh-metadata --json
```

Check `protocol: "saml"`, the SP URLs, certificate fingerprint/expiry and refresh
time in the result. Complete the returned sign-in URL and confirm the default
join role. `set_sso_provider` with SAML metadata or `refreshMetadata: true` must
still refuse on every agent channel and remain absent from hosted discovery.
A refresh keeps the provider ID; a changed IdP entity ID must fail with CONFLICT.


After enabling the test SSO provider, use the owner CLI to set `--require-sso`
(`--protocol saml`, or the saved OIDC `--issuer` and `--client-id`). Check
`.provider.requireSso`, `.sessionsEnded` and `.agentConnectionsEnded` in the set
result; `get_sso_provider` returns the policy too. Confirm an existing non-SSO
member session stops working, that member's connected agent is refused on its
next call and reconnects after an SSO sign-in,
an owner can still receive an email link, and an affected member receives an SSO
invitation. Public lookup returns `required: true`. Set `--no-require-sso` and
confirm `requireSso: false`; disabling the provider also clears it. The MCP tool
count remains 283 and `set_sso_provider` still refuses agent-channel calls.

### SCIM owner administration

Token issuance is terminal-only in MCP; never paste returned tokens into a report.

```sh
$INSPECT --method tools/call --tool-name get_scim_connection
$INSPECT --method tools/call --tool-name create_scim_connection
$INSPECT --method tools/call --tool-name rotate_scim_token
$INSPECT --method tools/call --tool-name revoke_scim_token --tool-arg credentialId=ba_scim_credential_test
$INSPECT --method tools/call --tool-name remove_scim_connection
```

Statements tools remain in the full list for parity and are excluded from compact/act discovery
and explore. Served REST and MCP refuse every workspace role, including admins, before the
shared pool is reached; stdio also refuses them because it holds no admin scope. Use the
instance-operator terminal commands instead. Only run `ocmgr db statements reset` against a
disposable diagnostic database: it clears query statistics (not community data) and records
request/completion audit rows.

## Enterprise-managed authorization administration (ADR 0056)

Use a hosted MCP connection for a signed-in workspace owner with read, write
and admin scopes. `MCP_URL` is that workspace's full-tool MCP URL; `OWNER_TOKEN`
is its bearer token. Use a test IdP with public metadata and JWKS, and an existing
workspace OIDC SSO provider for the copy check. Terminal trust commands use the
same operator exception as SSO; stdio does not provide a signed-in owner session.

```sh
npx @modelcontextprotocol/inspector --cli "$MCP_URL" --transport http --header "Authorization: Bearer $OWNER_TOKEN" --method tools/call --tool-name list_trusted_issuers
npx @modelcontextprotocol/inspector --cli "$MCP_URL" --transport http --header "Authorization: Bearer $OWNER_TOKEN" --method tools/call --tool-name add_trusted_issuer --tool-arg fromSso=true --tool-arg 'allowedGrants=["jwt_bearer","token_exchange"]' --tool-arg dry_run=true
npx @modelcontextprotocol/inspector --cli "$MCP_URL" --transport http --header "Authorization: Bearer $OWNER_TOKEN" --method tools/call --tool-name update_trusted_issuer --tool-arg id="$TRUST_ID" --tool-arg enabled=false --tool-arg dry_run=true
npx @modelcontextprotocol/inspector --cli "$MCP_URL" --transport http --header "Authorization: Bearer $OWNER_TOKEN" --method tools/call --tool-name remove_trusted_issuer --tool-arg id="$TRUST_ID" --tool-arg dry_run=true
npx @modelcontextprotocol/inspector --cli "$MCP_URL" --transport http --header "Authorization: Bearer $OWNER_TOKEN" --method tools/call --tool-name reconnect_agent --tool-arg client_id="$CLIENT_ID" --tool-arg grant_id="$GRANT_ID" --tool-arg dry_run=true
```

- [ ] Owner trust previews return `dryRun: true`, persist nothing and write no audit.
- [ ] A member, viewer or admin API key cannot administer trust.
- [ ] Copy from SSO returns a disabled independent trust with no upstream credentials.
- [ ] Enable, policy update, disable and remove work over REST/CLI/MCP; successful
      mutations write an audit. Re-enabling never revives previous token generations.
- [ ] Disconnect an enterprise grant. Fresh assertions and existing tokens fail.
      Only its person can Reconnect, whatever their role; another owner is refused.
- [ ] Settings shows Disconnected and a working Reconnect button only on your own row,
      for a member as well as an owner.
      Reconnect allows fresh assertions and keeps previous tokens revoked.
- [ ] `ocmgr idp trust add --from-sso --grants jwt_bearer --json --dry-run`
      returns `{ "dryRun": true, "tool": "add_trusted_issuer" }` without discovery.

Live Okta/Claude/Kong grant acceptance is pending; this checklist is not acceptance evidence.


## Gateway client administration (ADR 0056 step 1b)

Use an owner token with read, write and admin scopes. Set CLIENT_REGISTRATION_ID
from an existing registration. These commands preview changes; they issue no secrets.

```sh
npx @modelcontextprotocol/inspector --cli "$MCP_URL" --transport http --header "Authorization: Bearer $OWNER_TOKEN" --method tools/call --tool-name list_enterprise_clients
npx @modelcontextprotocol/inspector --cli "$MCP_URL" --transport http --header "Authorization: Bearer $OWNER_TOKEN" --method tools/call --tool-name add_enterprise_client --tool-arg name=Gateway --tool-arg authMethod=private_key_jwt --tool-arg jwksUri=https://gateway.example.com/jwks.json --tool-arg 'allowedGrants=["token_exchange"]' --tool-arg dry_run=true
npx @modelcontextprotocol/inspector --cli "$MCP_URL" --transport http --header "Authorization: Bearer $OWNER_TOKEN" --method tools/call --tool-name update_enterprise_client --tool-arg id="$CLIENT_REGISTRATION_ID" --tool-arg enabled=false --tool-arg dry_run=true
npx @modelcontextprotocol/inspector --cli "$MCP_URL" --transport http --header "Authorization: Bearer $OWNER_TOKEN" --method tools/call --tool-name rotate_enterprise_client_secret --tool-arg id="$CLIENT_REGISTRATION_ID" --tool-arg dry_run=true
npx @modelcontextprotocol/inspector --cli "$MCP_URL" --transport http --header "Authorization: Bearer $OWNER_TOKEN" --method tools/call --tool-name remove_enterprise_client --tool-arg id="$CLIENT_REGISTRATION_ID" --tool-arg dry_run=true
```

- [ ] List never returns a secret or hash. Private-key add needs a reachable public JWKS URL (replace the example); a preview leaves no row or audit.
- [ ] Hosted add with client_secret_basic or client_secret_post, and every hosted rotate call (including the example above), returns FORBIDDEN with a web/CLI path before issuance. Rotation is absent from hosted discovery, but direct calls retain the refusal.
- [ ] A non-owner or an admin API key cannot manage registrations. Stdio keeps the existing no-admin boundary and the OCMGR_MCP_WRITE gate; use the terminal command for operator registration.
- [ ] In the terminal, `ocmgr idp client add --name Kong --auth-method client_secret_basic --grants token_exchange --json --dry-run` validates without issuing a secret. A real add or rotation prints clientSecret once; human mode warns on stderr.
- [ ] REST DELETE with `?dry_run=true` and no body leaves the row and tokens intact; disagreeing query/body values fail. Disable/remove revoke old tokens; enabling requires a fresh assertion.
- [ ] Explore excludes all five admin tools. No secret-bearing result enters explore, act journals or idempotency receipts.
