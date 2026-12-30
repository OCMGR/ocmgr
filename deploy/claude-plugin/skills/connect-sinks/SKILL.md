---
name: connect-sinks
description: Push the community into Amplitude, Segment, Mixpanel or PostHog product analytics, a CRM or a warehouse — create a sink through a reviewed HubSpot, Salesforce, Snowflake, Postgres or S3 mapping, for people or for derived organisations, verify its key property, send one as a test, switch it on and backfill. Use when the user wants their members in HubSpot or Salesforce, a Company or Account per organisation, a table of people or companies in Snowflake or Postgres, a nightly export to S3, or asks why their CRM has gone stale.
---

# Connect a sink

A sink keeps a **record** on somebody else's system in step with this one
(ADR 0031, `https://ocmgr.com/docs/sinks/mappings`). That makes it different from every other write in
Datum, and it changes how you work:

- **Three of these commands reach into a system the user owns and you do not.**
  `sink verify` creates a custom property in their CRM. `sink test` upserts one
  real person. `sink backfill` writes a record for every member the filter
  selects. Say what each will do before running it, and never run a backfill
  without telling the user how many people it covers.
- **All six writes need the `admin` scope.** A hosted agent holding `write`
  cannot create or enable a sink; direct the owner to Destinations.
- **A sink is created switched off, and stays off until it has verified.** That
  is not caution for its own sake: without the key property on the far side,
  every delivery creates a new record instead of updating one.
- **A sink writes people *or* derived organisations, and the mapping decides
  which.** `hubspot`, `salesforce`, `snowflake`, `postgres`, `s3` write one
  record per member. `hubspot-companies`, `salesforce-accounts`,
  `snowflake-organisations`, `postgres-organisations`, `s3-organisations` write
  one per organisation — a HubSpot Company, a Salesforce Account, a second
  warehouse table. Ask which the user means before step 3: they are two sinks,
  not one, and a customer who wants both creates both against the same
  connection.

`$CF` below is `ocmgr`, however you reach it —
`docker compose -f deploy/docker-compose.yml exec -T app ocmgr` on a compose
stack. Every command takes `--json`.

## 1. Is there something to write through?

```sh
$CF connection list --json
$CF sink list --json     # paged at 50: follow nextCursor (the duplicate check below)
```

**Check**: CRM and warehouse sinks write through a reviewed piece, so the connection's
`connector` must start with `piece:` and must be the *same piece* the mapping
names — `piece:hubspot` for the `hubspot` mapping, `piece:snowflake` for the
`snowflake` one. A Slack or GitHub connection cannot carry a sink and the create
call will refuse it.

**One connection serves both subjects.** `hubspot-companies` writes through
`piece:hubspot` and `salesforce-accounts` through `piece:salesforce` — the same
connection kind as the Contact mapping, the same credential, the same installed
piece. There is no second connection to make for the company half.

If there is none, make it here rather than sending the user to
`connect-sources`: five of these six kinds are **sink-only** and there is
nothing to ingest from them.

```sh
$CF connection setup piece:snowflake --json      # the inputs, and what each is
$CF connection create --kind piece:snowflake \
  --config '{"account":"…","database":"…","warehouse":"…"}' \
  --secret programmaticAccessToken=<role-restricted-pat> --json
$CF connection verify <connectionId> --json
```

**Check**: `ok: true`, and for the five write-only kinds a message saying
sink-only. That is correct: they have no backfill recipe and no trigger, so
`ocmgr ingest` against one refuses. `piece:salesforce` is OAuth instead — create
it with `--secret clientId=… --secret clientSecret=…` and then `$CF connect
piece:salesforce`, and note that it authorises against a production org, not a
sandbox.

Snowflake uses the first-party SQL API transport and supports hosted private-egress
protection. Passwords and key pairs are not accepted. Connection verification checks
the PAT and SQL context; sink verification checks target columns without writing.
Use `sink live-check` below to prove write access.

**Google Sheets** (`piece:google-sheets`, sink-only) is OAuth too, with only
the `drive.file` scope: it reaches only files this app creates. So do **not**
ask for a spreadsheet id. Create the connection without one; the first
`sink verify` creates a spreadsheet titled "Datum community" with the
`ocmgr_members` and `ocmgr_organisations` tabs in the connecting account's
Drive and records its id on the connection.

```sh
$CF connection create --kind piece:google-sheets \
  --secret clientId=<id> --secret clientSecret=<secret> --json
$CF connect piece:google-sheets --json
$CF connection verify <connectionId> --json
```

**Check**: `ok: true` and sink-only. Then `--mapping google-sheets` (members)
or `--mapping google-sheets-organisations` in step 3. After the first `sink
verify`, read `details.provisioned` (the spreadsheet id and URL) and tell the
user to share it or move it in Drive; `$CF connection show <connectionId>
--json` shows `config.spreadsheet_id`. A tab with any other header row is
refused at verify and left untouched. Rows are found by our id in column A,
deliveries are paced to about 20 rows a minute (erasures first), and a tab of
20,000 rows or more is refused rather than searched.

An **existing** Sheets connection that names a spreadsheet the user chose was
granted the older `spreadsheets` scope: verify says it keeps working. Do not
reconnect it. If verify answers `403: this connection cannot reach spreadsheet
…`, it was reconnected onto `drive.file`; run the two commands that message
names (`connection update … '{"spreadsheet_id":null}'`, then `sink verify`) and
tell the user their rows now go to the new spreadsheet.

`sink list` first, always: two sinks on the same mapping and the same connection
write the same records twice, and nothing downstream will tell you. The list is
paged (50 a page), so ask for the mapping you are about to use and read every
page: `$CF sink list --mapping <mappingId> --json`, then again with
`--cursor <nextCursor>` for as long as the answer carries a `nextCursor`. A
sink missing from the first page is not a sink that does not exist.

**One warehouse connection, both subjects.** A `piece:postgres` or
`piece:snowflake` connection with no `table` set writes members to
`ocmgr_members` and organisations to `ocmgr_organisations` (`OCMGR_…` on
Snowflake). If the user has given the members table a name of its own, set
`organisations_table` on the connection before creating the organisations sink:

```sh
$CF connection update <connectionId> --config '{"organisations_table":"<their organisations table>"}' --json
```

**Check**: the update succeeds. A connection whose two sinks would write one
table is refused with `CONFIG`, and the message names this same command.

## 2. Decide who it is about

For a **member** sink, that is a segment:

```sh
$CF segments list --json
$CF segments status <segment> --json
```

**Check**: `segments status` prints how many people are in it. **Report that
number to the user before creating the sink.** A CRM usually wants customers and
champions; a sink with no filter is the whole community, which is a real answer
and rarely the one somebody meant — and "40,000" is the moment to ask rather
than after the backfill.

For an **organisation** sink there is no segment to use, and that is not an
omission: a segment is a list of people, and a company is not in one. Use a
filter over the organisation vocabulary instead, and check it against the
organisations screen's own counts first:

```sh
$CF organisations list --min-members 3 --json     # how many companies that is
```

The seven fields are `organisation.members`, `organisation.activity_90d`,
`organisation.kind`, `organisation.domain`, `organisation.tags`,
`organisation.first_seen` and `organisation.last_seen`, with ADR 0025's
operators. "Accounts with three or more people in this community" is
`{"field":"organisation.members","op":"gte","value":3}`. A `contact.*` field is
refused with the path it is at: the two filter languages share no fields.

With the workspace's `events_include_personal_data` off (the default), an
organisation with at most one person in the community is never sent: its name
may be that person's (a vanity domain). Its upsert is `skipped` with a reason
starting `personal_organisation`. That is the rule working, not a broken sink,
so test with a company that has two or more people
(`$CF organisations list --min-members 2 --json`). Tell the user before
suggesting the setting: it also lets addresses travel in events and member sinks.

## 3. Create it

```sh
$CF sink create "Champions → HubSpot" \
  --mapping hubspot --connection <connectionId> --segment <segmentId> --json
$CF sink show <sinkId> --json
```

Or, for the companies beside them:

```sh
$CF sink create "Accounts → HubSpot" \
  --mapping hubspot-companies --connection <connectionId> \
  --filter '{"field":"organisation.members","op":"gte","value":3}' --json
```

**Check**: `enabled: false`, no `verifiedAt`, and `subject` saying which of the
two this sink writes. That is correct, not a failure. `--mapping` is one of the
twelve in `https://ocmgr.com/docs/sinks/mappings`; an unknown one is refused at this call with the list.
Passing `--segment` to an organisation mapping is refused with the reason, and
so is a `member.*` topic.

A `CONFIG` error here naming two pieces means the connection is of the wrong
kind for the mapping — `--mapping snowflake` against a HubSpot connection, say.
Make the matching connection (step 1) rather than retrying.

## 4. Verify

```sh
$CF sink verify <sinkId> --json
```

**Check**: `ok: true`. On an organisation sink the key property is
`ocmgr_organisation_id` (`OCMGR_Organisation_Id__c` on a Salesforce Account),
and Salesforce cannot create custom fields through this piece at all — the hint
names the fields an admin has to make by hand. `ok: false` is **not** an error
and not something to retry — it is a fact about the user's own account, and `details.hint` names the
step they have to do by hand (usually: create the property, or grant the app
permission to). Relay that hint and stop; do not enable the sink.

Two HubSpot answers name exactly what is missing:

- `details.missingScopes` (e.g. `crm.objects.contacts.write`,
  `crm.schemas.contacts.write`): the connection was not granted HubSpot's
  write scopes. Datum requests these **optional** scopes only for a connection
  with a sink or an explicit `--for sinks` authorization. Have the user add the four write/schema scopes as optional
  scopes in `config.auth.optionalScopes` in `src/app/app-hsmeta.json` if they
  are not there, run `hs project upload`, then
  reconnect: `$CF connection connect <connectionId> --for sinks --json` prints the link the
  owner opens to approve sink access. REST/MCP uses `scopes: "sinks"`. Then verify again.
- `details.missingProperties`: properties this mapping writes that HubSpot does
  not have (or has with another type), which the app could not create.
  `details.hint` lists every one with its type; relay it, then verify again.
  Never enable a sink whose verify named either list.

## 5. Send one record, and read what left

On a **member** sink that is one person:

```sh
$CF members search <name> --json          # to get a member id
$CF sink test <sinkId> <memberId> --json
$CF sink deliveries --sink <sinkId> --json
```

On an **organisation** sink it is one company, named by its id or its key. A
member id here is refused before anything is sent — the sink's subject decides
what the argument is, and a test that wrote the wrong kind of record into
somebody's CRM would be worse than a refusal:

```sh
$CF organisations list --min-members 3 --json     # to get an organisation id
$CF sink test <sinkId> <organisationId> --json
$CF sink deliveries --sink <sinkId> --organisation <organisationId> --json
```

**Check**: `status: "sent"` with a `farId` — the record's id in their system.
`properties` is exactly what left this instance, with the personal-data gate
applied: an address absent there is an address that will never be sent. Show the
user those properties before switching the sink on; it is the only moment where
"what does this share?" has a concrete answer.

One test per sink per minute. A `CONFLICT` naming the wait is the cooldown, not
a fault.

## 6. Switch it on

```sh
$CF sink update <sinkId> --enable --json
```

**Check**: `enabled: true`. From here every change to one of those people is
written as it happens, in order per person.

## 7. Backfill the people who were already there

Review the counts and use the top-level `scopeVersion` from that preview.
On `CONFLICT`, preview again and review the new counts. The version checks
the settings and full audience at start or resume. Later pages read the live
audience. Activity totals can change.

```sh
$CF jobs status --json                    # a pieces worker must be live
$CF sink backfill <sinkId> --preview --json
$CF sink backfill <sinkId> --scope-version <scopeVersion> --json
$CF sink deliveries --sink <sinkId> --json
```

**Check**: `queued: true`. `queued: false` means the place was saved and nothing
is walking it — start `ocmgr worker --queues pieces` (or `--queues all`) and run
it again. Five hundred subjects a page — people, or organisations — resumable,
and idempotent on a re-run.

**Before running this**, tell the user how many people it covers (step 2) and
that there is no undo on the far side. A sink aimed at the whole community
writes a contact for every person in it.

## When the CRM has gone stale

```sh
$CF sink deliveries --status skipped --json
$CF jobs status --json
```

`--organisation <id>` is the organisation half of `--member`: everything ever
written about one company, including the dissolution.

Check `lastError` on skipped writes for configuration problems, superseded
deliveries, confirmed absence or owner closure. Check `--held-erasures`
separately for rejected redactions and dissolutions. Provider prose is withheld
because it can echo personal data. Use the code to diagnose the configuration,
then `sink verify` again. If there are no
skips, read `sinks.pending` and `sinks.oldestPendingSeconds` in `jobs status`:
a growing backlog with a stale canary is an instance with no pieces worker.

**A connection that changed.** Replacing a connection's credentials or
configuration (`connection update`, a reconnect, an OAuth refresh that moved
the account to another endpoint) un-verifies every sink on it, because the far
account may not be the one that was checked:

```sh
$CF sink show <sinkId> --json
$CF sink deliveries --sink <sinkId> --status pending --json
```

`verifiedAt` is missing and `lastError` is "Connection changed; run sink verify
before sending ordinary deliveries.", and pending deliveries carry "The sink
connection changed; run sink verify again." Those writes are parked, not lost
and not failing: they spend no attempt and are looked at again after a minute,
then twice as long each time, up to an hour. Redactions and dissolutions still
go. Run `$CF sink verify <sinkId> --json` for each sink on the connection; a
successful verify releases the parked writes to the next sweep, within a minute.
**Check**: `sink show` has a `verifiedAt` again, and the parked deliveries'
`lastError` is cleared.

**A connection that needs reconnecting.** A sink whose connection is
disconnected or waits for reauthorisation holds every delivery, erasures
included, with `lastError` "The sink connection needs reconnecting …" and no
attempt spent; reconnecting it (Settings → Sources, or `connection connect`)
sends them. Pausing the connection does not stop a sink; `sink update
--disable` does.

To inspect recent attempts, use `sink deliveries --since <ISO timestamp> --limit 100 --offset 0 --json`.
The cutoff is inclusive on `updatedAt`, so an older delivery retried today is included.
**Check**: every returned `updatedAt` is at or after the cutoff. If `total` exceeds
the returned count, increase `--offset` by that count with the same filters.
These pages are a live view, ordered by newest update then id; concurrent retries can move rows.

**A `failed` delivery** has spent its six attempts and nothing re-queues it.
A `redact` or `dissolve` never fails this way: after the sixth attempt it stays
pending and is tried again every hour. Once the cause is fixed, put a failed
delivery back:

```sh
$CF sink deliveries --sink <sinkId> --status failed --json
$CF sink retry <deliveryId> --json
```

**Check**: it comes back `pending` with `attempts: 0`, and `sent` after the
next sweep (a minute, on a pieces worker). A `redact` or `dissolve` that failed
on an older version is still owed to the people in somebody else's CRM: retry
those first. A `dissolve` ends as `skipped` if the company came back in the
meantime: its record is live again, and there is nothing to clear.

**A held erasure** may await admin confirmation for analytics email/custom-field
keys, a reconnect, a missing Segment Public API token, local repair or a vendor
accepting cleanup. A vendor rejection, including HTTP 400, 422 or a HubSpot
batch error, stays pending without spending an attempt. A missing token,
credential refusal or known destination repair retries hourly. Other rejections
retry daily. A 404 or 410 alone does not prove the record is gone.
After repairing the destination or mapping, run `$CF sink verify <sinkId> --json`.
Success makes vendor and local repair holds due for the next sweep. They stay
listed until retried. Later writes for that subject wait, including a company
derived again after dissolution.
Other subjects can proceed. Close one only when the owner
says a repair is impossible, because closing erases nothing: tell them the record
may remain at the destination and must be removed there by hand.

```sh
$CF sink deliveries --sink <sinkId> --held-erasures --json
$CF sink close-erasure <deliveryId> --json
$CF sink close-erasure <deliveryId> --confirm --reason '<ticket>' --json
```

**Check**: `status` is `closed`, and `sinks.heldForReconnect` in `$CF jobs status
--json` has dropped by one.

## Retrying a test

For a workflow's authorized `sink test`, pass `--idempotency-key
'<eventId>:<workflow name>'` from the first call. Reuse that key with the same
sink and subject on retries. Check `idempotency_replayed: true`: it returns the
completed result without another upsert. Keys last 30 days and are scoped to
the workspace, tool and principal. Use the native eventId UUID from
get_event_context when the transport ID exceeds the key limit. Changed input is CONFLICT; an in-progress
reservation is CONFLICT until its five-minute lease expires. A crash after
posting can still duplicate the upsert. Erased receipt results are unavailable
and cannot be used to post again. REST/MCP accept `idempotency_key` in the body.

## Never

- **Never run `sink backfill` to "just try it"** — every page is records in
  somebody's CRM, and deleting them is their afternoon, not yours.
- **Never key a sink on email.** It is not offered, and the reason is in
  ADR 0031: matching on an address means Datum deciding two records in somebody
  else's CRM are one person.
- **Never `sink delete` to remove data from the far side.** It archives the sink
  here and touches nothing over there. An erasure is
  `DELETE /community/v1/user/{email}`, which fires the mapping's `redact` action.
- **Never promise that an organisation sink can erase or merge a company.** It
  cannot, and the loader refuses a mapping claiming otherwise: there is no
  `organisation.redacted` and no `organisation.merged`. Erasure reaches a
  Company record through the people it was derived from, and an organisation
  nobody is left in publishes `organisation.dissolved`, which clears the key
  property and zeroes the community headcount so the record stops claiming a
  community that is not there. Every other field on it — including anything the
  customer's own staff typed — is left alone, except for an organisation last
  sent with one person in the community: its name, domain, key and GitHub login
  are blanked too, because they may be that person's (`https://ocmgr.com/docs/sinks/mappings`).

## Before you ship a CRM sink

For release verification, use real sandbox connections for HubSpot, Salesforce
and Snowflake. Never invent credentials or claim that fake-vendor tests prove
live behavior. Create a disabled sink for each vendor, then run:

```sh
$CF sink live-check <sinkId> --dry-run --json
$CF sink live-check <sinkId> --json
```

**Check**: the dry run has `ok: null`, planned requests and no writes. Review the
plan before executing it. The live run must exit 0 with `ok: true` and every step
`pass`; preserve the JSON report as release evidence. A failure exits 5 and stops
at the failing step. Do not report CF-jngdhucf confirmed until all three vendors
have live passing reports.

HubSpot creates the key property only if absent — through the mapping's own
`key_property_create` batch, the same request `sink verify` sends, so an account
the probe provisions is one `verify` can finish — and reads back `hasUniqueValue`.
Salesforce creates a new throwaway Contact, reads back a numeric custom field's
value `7`, PATCHes JSON null, then proves it is null. The field defaults to
`OCMGR_Activity_90d__c`; `--field My_Numeric_Field__c` selects another nillable,
createable and updateable numeric custom field. Snowflake runs `upsert_row` with
every non-key mapped bind NULL, plus a fresh UUID `version` and `redacted: true`
as production erasure writes them; use a scratch table whose non-key columns are
nullable. These checks retain their sandbox objects, print the synthetic
`probeId`, and never modify an existing Contact or enable a sink.

This terminal diagnostic has a documented REST/MCP parity exception because it
prints vendor response evidence and creates synthetic data outside the graph.
See `https://ocmgr.com/docs/sinks/mappings` → “Before you ship a CRM sink” for prerequisites and results.


## Amplitude analytics

Use the native, write-only `amplitude` connection and the `amplitude` mapping.
No piece installation is needed. Before choosing an email key, explain:
“Amplitude will receive each member’s verified email as their user ID. This
needs Include personal data in events to be on. Members without a verified
email are skipped.” `member_id` sends UUIDs instead; `custom_field:<key>` uses
the product ID stored on a custom field. The first ID is sticky even if that
field changes. Do not enable the personal-data switch on the user's behalf
without their authorization.

Each operation below is followed by its read or verification command. Use the
actual IDs returned, not the placeholders. Supply project keys through the
normal secure connection setup; never print or paste their values into reports.

```sh
$CF connection setup amplitude --json
$CF connection setup amplitude --json    # check apiKey, secretKey and region inputs
$CF connection create --kind amplitude --config '{"region":"eu"}' \
  --secret apiKey=<project-api-key> --secret secretKey=<project-secret-key> --json
$CF connection verify <connectionId> --json
$CF sink create 'Community analytics' --mapping amplitude \
  --connection <connectionId> --config '{"user_key":"member_id"}' --json
$CF sink show <sinkId> --json
$CF sink verify <sinkId> --json
$CF sink show <sinkId> --json             # verifiedAt present; no user was created
$CF sink update <sinkId> --enable --json
$CF sink show <sinkId> --json             # enabled true
$CF sink backfill <sinkId> --preview --json
$CF sink show <sinkId> --json             # preview did not start a backfill
```

Report preview.users, preview.events and preview.groups before starting. After
the user's existing instructions authorize that external write:

```sh
$CF sink backfill <sinkId> --scope-version <scopeVersion> --json
$CF sink show <sinkId> --json             # backfill cursor / completedAt
$CF sink deliveries --sink <sinkId> --json       # individual outcomes and skip reasons
```

New analytics sinks use `event_format: descriptive`. In Amplitude and Mixpanel,
choose `Community: Message Sent` and break it down by `Community Source` or
`Community Channel`. Older sinks keep `classic` names. Changing the format
splits chart history, so leave it unchanged when editing unrelated settings.
Unrecognised types share `Community: Other Activity Recorded` in descriptive mode.

Titles require `include_titles: true` and the personal-data switch. Message
text never travels. Groups (`groups: true`) need Amplitude's paid Accounts
add-on and default off, as do optional segment track events (`segment_events`)
and Outcomes test groups and results (`outcome_tests`). Keep a sink that sends
tests free of audience filters, or a test can skew its own results.
Team and classified bots are excluded. Backfill sends users, optional groups,
activities oldest-first, then test groups and results. Backfill is free.
A merge only marks the losing user. Events already sent are immutable. A redact owes erasure even for an archived
sink. `member_id` keys request asynchronous vendor deletion automatically.
Every non-`member_id` key, including email and custom-field keys, instead waits
indefinitely for admin confirmation. Review `deletion.confirmation.userIds` and
the `hint` before asking the owner to confirm or close:

“Confirming asks Amplitude to delete everything it holds for this user ID,
including your own product data that Datum never sent. Close instead if you
only want Datum to stop sending.”

```sh
$CF sink deliveries --sink <sinkId> --held-erasures --json
$CF sink close-erasure <deliveryId> --action confirm_vendor_deletion --json
# Only after explicit owner approval, with their non-personal reason:
$CF sink close-erasure <deliveryId> --action confirm_vendor_deletion --confirm --reason '<ticket>' --json
$CF sink deliveries --sink <sinkId> --json
```

**Proof:** the delivery moves from `awaiting_admin_confirmation` to `confirmed`,
then `requested` after the worker sends it. The confirmation and terminal actor
are audited once. To close without sending deletion, omit `--action` and use
`--confirm --reason '<ticket>'`; prove `status: skipped` with the closed message.
No new data may be sent under held or closed IDs. Report `deletion.state: requested`
and its scheduled day as a request receipt, never as completed erasure.

## Outcomes tests in analytics sinks

In PostHog, you must set `community_experiment_viewed` as the experiment's custom exposure event.

Filter the result property to `Met` to count successes. If a late sync changes the result, Datum sends another event with the correction property set to true.

| Format | Tool | Result event | Result property | Correction property |
| --- | --- | --- | --- | --- |
| Descriptive | Amplitude, Mixpanel | `Community: Test Result Recorded` | `Community Test Result` | `Community Is Correction` |
| Descriptive | Segment | `Community: Test Result Recorded` | `community_test_result` | `community_is_correction` |
| Descriptive | PostHog | `community_test_result_recorded` | `community_test_result` | `community_is_correction` |
| Classic | All four tools | `Community: Test result` | `result` | `correction` |

## Segment, Mixpanel and PostHog analytics

Use the same key, audience, preview and backfill workflow as Amplitude above.
For **all four vendors**, email/custom-field keys (every non-`member_id` key)
hold erasure indefinitely for admin confirmation; member-ID keys request
vendor deletion automatically. Before choosing a shared key or confirming an
erasure, name the selected vendor: “Confirming asks `<Vendor>` to delete everything
it holds for this user ID, including your own product data that Datum never
sent.” Use Segment, Mixpanel or PostHog in that warning, as Amplitude above.
Review the exact `deletion.confirmation.userIds` and vendor-specific `hint`.
Use the preview, confirmation and proof commands in the Amplitude section;
confirmation requires explicit owner approval and a non-personal reason.
Close instead if the owner only wants Datum to stop sending. Verification or
reconnecting credentials never approves deletion.

Choose `segment` → mapping `segment`, `mixpanel` → mapping `mixpanel`, or
`posthog-analytics` → mapping `posthog`. Do not reuse `piece:posthog`: it is an
ingest connection with a different credential contract. No piece install is
needed. Use the actual returned IDs. Keep secret values out of reports and
supply them through the normal secure connection setup.

For each vendor, inspect setup and prove the stored configuration:

```sh
$CF connection setup segment --json
$CF connection setup segment --json      # writeKey, optional publicApiToken, region, regulationType
$CF connection create --kind segment --config '{"region":"eu","regulationType":"DELETE_ONLY"}' --secret writeKey=<write-key> --secret publicApiToken=<public-api-token> --json
$CF connection show <segmentConnectionId> --json
$CF connection verify <segmentConnectionId> --json
$CF connection show <segmentConnectionId> --json
$CF sink create 'Segment community' --mapping segment --connection <segmentConnectionId> --config '{"user_key":"member_id"}' --json
$CF sink show <segmentSinkId> --json

$CF connection setup mixpanel --json
$CF connection setup mixpanel --json      # projectToken, gdprToken, region us/eu/in
$CF connection create --kind mixpanel --config '{"region":"eu"}' --secret projectToken=<project-token> --secret gdprToken=<gdpr-token> --json
$CF connection show <mixpanelConnectionId> --json
$CF connection verify <mixpanelConnectionId> --json
$CF connection show <mixpanelConnectionId> --json
$CF sink create 'Mixpanel community' --mapping mixpanel --connection <mixpanelConnectionId> --config '{"user_key":"member_id"}' --json
$CF sink show <mixpanelSinkId> --json

$CF connection setup posthog-analytics --json
$CF connection setup posthog-analytics --json  # projectApiKey, personalApiKey, projectId, region, host
$CF connection create --kind posthog-analytics --config '{"region":"eu","projectId":"123"}' --secret projectApiKey=<project-key> --secret personalApiKey=<personal-key> --json
$CF connection show <posthogConnectionId> --json
$CF connection verify <posthogConnectionId> --json
$CF connection show <posthogConnectionId> --json
$CF sink create 'PostHog community' --mapping posthog --connection <posthogConnectionId> --config '{"user_key":"member_id"}' --json
$CF sink show <posthogSinkId> --json
```

For the chosen sink, every operation has a proof command:

```sh
$CF sink verify <sinkId> --json
$CF sink show <sinkId> --json             # verifiedAt; no data created
$CF sink update <sinkId> --enable --json
$CF sink show <sinkId> --json             # enabled true
$CF sink backfill <sinkId> --preview --json
$CF sink show <sinkId> --json             # preview did not move the cursor
```

Report preview.users, preview.events and preview.groups. When the user's
instructions authorize backfill, use the backfill and proof commands in the
Amplitude section. Verification is read-only. Segment requires a write key
but cannot test it. It checks Public API access only when `publicApiToken`
is present. Otherwise it returns a notice without making a request.
Mixpanel checks GDPR endpoint access with a
nonexistent task, not import; PostHog checks personal-key project read access,
not capture or deletion permission. Do not describe it as an ingestion test.

Segment DELETE_ONLY forwards deletion to supported destinations;
DELETE_INTERNAL stays inside Segment. The EU Public API host still needs a
live check. Segment receipts mean request accepted, not event acceptance.
Mixpanel requires registering the configured group key in project settings and
paid Group Analytics. PostHog groups also require a paid add-on, while Segment
groups do not. Groups stay off until requested. PostHog custom hosts require
an HTTPS origin and obey the instance egress policy.

Without `publicApiToken`, Segment erasures stay pending even after confirmation.
Add the token to the connection and verify the sink again. Report REQUESTED
only for a recorded request receipt. Include the Segment regulateId, Mixpanel
task/tracking ID or PostHog counts and distinct IDs when available.
PostHog supplies no request ID. Deletions listed in `deletion_errors` remain
owed. Never equate a request receipt with completion.
See `https://ocmgr.com/docs/sinks/mappings` for exact hosts, limits and status interpretation.

## Warehouse activity tables and BigQuery

Use `snowflake-activities`, `postgres-activities`, `s3-activities` or
`bigquery-activities`; never a Sheets activity mapping. The first three share
the existing `piece:snowflake`, `piece:postgres`, `piece:s3` connections.
BigQuery uses the native `bigquery` connection, no piece install. Explain the
vault-only `serviceAccountJson` input and the service account's dataset
`roles/bigquery.dataEditor` / project `roles/bigquery.jobUser` roles. Follow
`https://ocmgr.com/docs/sinks/mappings` for target schemas and secure credential entry; do not put the
JSON key into a report.

Every operation below has a proof command. Replace IDs with returned values:

```sh
$CF connection setup bigquery --json
$CF connection setup bigquery --json  # inspect credential/config requirements
$CF connection create --kind bigquery --config '{"projectId":"YOUR_PROJECT","dataset":"community","location":"EU"}' --secret serviceAccountJson=<service-account-json> --json
$CF connection show <connectionId> --json
$CF connection verify <connectionId> --json
$CF connection show <connectionId> --json
$CF sink create 'Warehouse activities' --mapping bigquery-activities --connection <connectionId> --config '{"include_titles":false}' --json
$CF sink show <sinkId> --json
$CF sink verify <sinkId> --json
$CF sink show <sinkId> --json
$CF sink update <sinkId> --enable --json
$CF sink show <sinkId> --json
$CF sink backfill <sinkId> --preview --json
$CF sink show <sinkId> --json  # cursor unchanged
$CF sink backfill <sinkId> --scope-version <scopeVersion> --json
$CF sink deliveries --sink <sinkId> --json
```

Report “this will send M activity rows” using preview.events before starting
backfill, within the user's authorized scope. Backfill is free and oldest-first;
member filters/segments select the audience and staff/bots are excluded. Titles
stay null unless the sink and workspace personal-data switches are both on.
Message text never travels. Merges do not rewrite old activity member IDs.
Erasure writes tombstones even for disabled or archived holders. S3 also
overwrites earlier copies found through retained delivery records in the
configured bucket and prefix. Noncurrent versions require separate cleanup.
Show redact status and retryable failures using sink deliveries.

For Looker Studio, select the BigQuery project/dataset/table. Chart
ocmgr_activities excluding redacted rows; keep member and organisation tables
for joins. With default Owner's credentials, only the data source owner needs
roles/bigquery.dataViewer on the dataset and roles/bigquery.jobUser on the
project. Viewers do not each need them. Use the weekly active-member query in
https://ocmgr.com/docs/sinks/mappings and verify its output before describing the chart as ready.

For one-off HubSpot contact actions through agent references, register a piece
gateway using the same vaulted `piece:hubspot` connection: `ocmgr gateway create
--kind piece --connection <id> --mapping hubspot-contacts --slug crm --display-name
CRM --policy '{"fields":["email","first_name","last_name"]}' --json`. The
connection needs `crm.objects.contacts.write`. Discover `create_contact` through
the gateway or act; see `https://ocmgr.com/docs/agents/client-setup` for policy and ephemeral lifetime.

## Relay the app setup guide

Read `ownApp` from `describe_connector` or `ocmgr connection setup <kind> --json`.
Relay each numbered step, its link, warning and every value exactly as returned.
Keep redirect URI encoding intact; use the cell's own redirect, never the OAuth
relay URL. Explain `empty` as “Leave empty” and `after_connect` as deferred; use
`prepare_connection_webhook` after saving for an actual webhook URL. Never invent
a connection ID or secret URL. Keep required and destination scope groups distinct.
For HubSpot project apps, copy the returned auth JSON under config in
`src/app/app-hsmeta.json`; keep destination scopes in `optionalScopes` and run
`hs project upload`. The webhook JSON is a template: replace its target URL only
after `prepare_connection_webhook` returns the connection’s secret URL.

When `instanceApp` is true, explain `humanSteps[0].what_to_say` and the
`ownApp.instance` permission and creation facts first. After saving the connection,
call `connect_connection` with its ID and give the owner the returned `human_url`
for approval. The setup links and callback URLs cannot start consent. Top-level `inputs`
keep the instance path’s requirements; resolve the disclosure’s step input names
against `ownApp.inputs` for the customer app’s field definitions. Offer the own-app path only when
`ownApp.customerApp` is true, saving `app: 'customer'` for that choice. A guide
with `mode: 'token'` asks for a personal access token, not an OAuth app.
`humanSteps` remains the complete prose fallback, including all copyable values.
