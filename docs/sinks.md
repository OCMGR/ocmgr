# Sinks: CRM, warehouse and product analytics

A **sink** is a subscription over the event log that keeps a record on somebody
else's system in step with this one: a HubSpot or Salesforce contact, a row in
Snowflake or Postgres, a line of JSONL in S3. It is the pieces host run
backwards — the same sandbox, the same pinned packages, the same per-call
credential injection (ADR 0028) — driven by the same `outbound_events` stream
Outpost already delivers (ADR 0017). ADR 0031 is the
decision record; this page is the mapping half of it.

The following rules govern CRM and warehouse sinks. The [analytics section](#analytics-amplitude) explains their scoped identity exception.

**A CRM or warehouse key is ocmgr's member id, never an email address.** Every CRM sink upserts
on a custom property the customer creates for the purpose. HubSpot and
Salesforce will both happily match on an address instead, and doing so is how
ocmgr would merge two of somebody else's records on our evidence, with no review
queue and no undo from this side. A member's best address also changes when a
better observation arrives, and a key that moves is not a key.

**Nothing a sink sends is message text.** ocmgr does not store what people said
(ADR 0007), so there is no field a mapping could name that would carry any; the
loader refuses a mapping that tries, on both ends of every field.

**Erasure is owed downstream.** A `crm` mapping without a `redact` action does
not load. A sink that could write but not unwrite would launder a deletion
request into somebody else's database.

## Mappings

A mapping is a YAML file in `packages/connectors/catalogue/sinks/`, named for
its id, and it is data rather than code: RFC 6901 pointers into a rendered
subject, property names on the far side, and a closed set of `{tokens}` in the
requests. **The mapping decides its `subject`** — a person, or a derived
organisation — and that decides which vocabulary its pointers may name, which
field is the key, which topics the sink takes and which actions are allowed.
The section on [organisations](#organisations-the-company-beside-the-contact)
is the other subject; everything up to it is about people.

There is no expression language, for the reason the inbound catalogue has none
(ADR 0020) — a mapping is a file a customer edits, and a catalogue that can run
arbitrary code in a YAML file is a different security posture entirely.

Four parts, in every file:

- `sink:` — the pinned piece, the kind (`crm`, `warehouse` or `analytics`; analytics uses a reviewed `adapter` instead of a piece), the
  `key_property` the far record is keyed on, the topics an organisation mapping
  acts on, and the actions.
- `fields:` — `from` a pointer into the rendered subject, `to` the far side's
  own property name, `when` it travels, and an optional `join` for a list.
- `samples:` — recorded subjects and the properties they must produce. A
  mapping with no samples does not load: it would be a claim nobody has checked.
- optional `key_property_check` / `key_property_create` / `key_property_hint` —
  what `ocmgr sink verify` does about the custom property, and what to tell
  somebody when it cannot make it. With `properties_check` (HubSpot) verify
  also reads the far side's property list and refuses while **any** property a
  delivery writes is missing or of another type, and the hint must name every
  one of them, with its type (CF-ghfhiaay).
- optional `scopes` — OAuth scopes the connection's grant must hold for the
  sink to write; verify names any the grant lacks (CF-xnqkhcxj). Optional
  `provision` and `legacy_scopes` are Google Sheets' (below).

### The field vocabulary

Everything a mapping's `from` may name, and nothing else — a pointer outside
this list is refused at load rather than sending `undefined` to a customer's CRM
for a fortnight. The list is `SINK_SUBJECT_FIELDS` in
`packages/connectors/catalogue/src/sinks.ts`, which is the rendered member
payload's own keys; a test in `test/sinks-mappings.test.ts` fails if this table
and that list stop agreeing, in either direction.

"Gate" says what it takes for the value to leave the instance at all. `personal
data` means it is withheld unless the workspace has turned
`events_include_personal_data` on — and withheld by being *absent* from the
subject, so a mapping naming it maps nothing, rather than sending a blank that
would clear the far side's own copy.

| Field | What it is | Gate |
|---|---|---|
| `member_id` | The graph's own id. The key every CRM sink upserts on. | — |
| `name` | Display name. | — |
| `handle` | The handle the golden record settled on. | — |
| `company` | Derived from a corporate domain or a GitHub org. | — |
| `title` | Job title, where a source reported one. | — |
| `location` | Combined location string. | personal data |
| `location_city` | City half of the location. | personal data |
| `location_country` | Country half of the location. | personal data |
| `primary_email` | The member's best address; verified preferred. | personal data |
| `email_verified` | Whether a source proved that address. | personal data |
| `profile_url` | A link to one of their accounts. | personal data |
| `avatar_url` | Their avatar, as a source served it. | personal data |
| `tags` | The workspace's own labels (ADR 0023). | — |
| `segments` | Segment names this member is in now (ADR 0025). | — |
| `sources` | The sources this member is known on. | — |
| `first_seen` | First activity, ISO 8601. | — |
| `last_seen` | Most recent activity, ISO 8601. | — |
| `activity_90d` | Activity events in the last ninety days. | — |
| `organisation_name` | The derived organisation's name. | — |
| `organisation_domain` | Its domain, where the key is a domain. | — |
| `organisation_github` | Its GitHub login, where the key is one. | — |

Two absences are deliberate. There is no revenue, funding, tech stack, industry
or lead score, because ocmgr holds none of it and a column called `employees`
carrying our *member* count would be worse than no column (the same position
`/api/v2` takes on the enrichment class). And `tags` and `segments` are not
personal data at any setting: they are the customer's own labels about their own
community, not observations about a person, and they are the entire point of
most sinks.

Only `email_verified` may be the source of a claim that an address was
verified — a mapping that writes a property matching `verif` from anything else
is refused. None of the shipped mappings sends it: a CRM told "verified" about
an address a forum user typed is a CRM that will send mail on our word.

### When a field travels

| `when` | What it means |
|---|---|
| `present` | The default. Sent when the graph has a value, omitted when it does not — so a sink never overwrites something a human typed in the CRM with our blank. |
| `always` | Sent even when empty, which is how a property gets *cleared* rather than left holding last month's answer. What `tags` and `segments` use: losing your last tag has to clear the field. |
| `changed` | Sent only when this delivery's value differs from the last one we sent. The quiet setting, for a property somebody's workflow fires on. |

A list can carry a `join` (`;` or `,`), which is what a single-line text property
on the far side needs; without one it stays an array, which is what a JSONL line
or a `VARIANT` column wants.

### Actions and tokens

Each action names the piece action to run and the request to make. Four tokens
may appear in a path or a body, and a token is replaced with the **value**, not
interpolated into a string, so nothing a member's name contains can change the
shape of a request:

| Token | What it is |
|---|---|
| `{key}` | The member id the delivery is about. On a merge, the member that stopped existing. |
| `{key_property}` | The custom property the far record is keyed on. |
| `{fields}` | The mapped properties, as an object. |
| `{survivor}` | The member a merge kept. Only a `merge` action may name it, and it must. |

`upsert` is required. `redact` is required of a `crm` mapping and present on
every shipped mapping anyway; for a redact the engine builds `{fields}` from
every property the mapping writes, blanked, so a mapping cannot forget the field
it grew last week. Salesforce retains an anonymous required LastName and clears
its optional fields to NULL; warehouse dates and counts also clear to NULL. `merge` marks the losing record with `merged_into` — and only a `crm`
mapping has one. A warehouse row is keyed by ocmgr's member id, so a merge there
is simply the survivor's row being written and the loser's ceasing to be written
to; rewriting the key in the one store whose value is that it does not get
rewritten would be the wrong trade, and `GET /v1/members/{old}` still follows a
merge for any reader who kept the old id.

## HubSpot contact conflicts

A `409 [CONFLICT]` can indicate a unique contact property conflict. Email is a
common cause even though OCMGR addresses contacts by `ocmgr_member_id`. A merge
followed by a split can expose this: the old contact retains its email and
`ocmgr_merged_into` marker, while the split member receives a new OCMGR ID.

OCMGR keeps the delivery skipped and does not merge, re-key or clear contacts
automatically by email. When membership history proves a current account belonged to a retired
member and this sink previously wrote its contact, the error names up to three
historical contact IDs to review. Those are review candidates, not proof that
one caused the conflict or that OCMGR owns its current email. Legacy history
without recorded account moves cannot provide that hint.

1. Open the destination in **Settings → Destinations**. Its **Skipped deliveries**
   list shows each delivery ID and member ID, and any historical contact IDs in
   the error.
2. In HubSpot, compare those contacts' `ocmgr_member_id`, `ocmgr_merged_into`,
   email and property history. Preserve customer edits and unrelated records.
3. For a proven retired copy, open **Resolve a retired HubSpot contact conflict**
   on that destination. Enter the original skipped delivery ID and the retired
   member/contact IDs. **Preview recovery** checks the same-sink receipt,
   account-move history, current key/merge marker and permitted mapped email.
   It does not search for contacts by email or infer ownership from an address.
4. After reviewing the contact and its property history, confirm **Clear retired
   email**. The operation rechecks the provider version and graph before clearing
   only `email`; every other property and the original receipt remain. Changes
   detected since preview, pending deliveries, missing lineage or privacy-blocked
   email stop recovery. This is a preflight check, not a lock on HubSpot: avoid
   editing that contact during the operation.
5. Use **Send current member** and confirm the separate delivery. It writes the
   fresh OCMGR member ID. Verify the new delivery and HubSpot record before
   enabling wider sync. Other records or additional email addresses can still
   cause a conflict; no further fields are automatically cleared.

The same operator flow is available without the browser:

```sh
ocmgr sink resolve-hubspot-conflict <skippedDeliveryId> \
  --retired-member <retiredMemberId> --retired-contact <contactId> --json
# Review the preview and the contact, then use the providerUpdatedAt it returned:
ocmgr sink resolve-hubspot-conflict <skippedDeliveryId> \
  --retired-member <retiredMemberId> --retired-contact <contactId> \
  --expected-updated-at <providerUpdatedAt> --confirm --json
ocmgr sink test <sinkId> <currentMemberId> --json
```

REST/MCP expose `resolve_hubspot_conflict`, defaulting to read-only `dry_run`.
A confirmed request is idempotent for that delivery/contact/provider version.
A transient failure returns `retryAt`; repeated requests before it make no
provider calls, and the form offers **Retry email clear** after it. An ambiguous failed response is re-read before retrying, so an
already-empty email is not cleared twice. No contact values enter recovery
audit or idempotency results. Legacy history without account-move evidence
still requires manual CRM review.

The original skipped delivery stays in history. **Retry** is for transient failed
deliveries, not this permanent rejection. Repeatedly sending unchanged data will
produce the same conflict. Source import, contact and company upserts do not
constitute proof that this split scenario has been repaired.


## The shipped mappings

| Mapping | Kind | Far side | Keyed on |
|---|---|---|---|
| `hubspot` | crm | Contacts, `batch/upsert` by `idProperty` | `ocmgr_member_id` |
| `salesforce` | crm | Contacts, `PATCH /sobjects/Contact/{field}/{id}` | `ocmgr_member_id__c` |
| `snowflake` | warehouse | One row per member, `MERGE INTO` | `member_id` |
| `postgres` | warehouse | One row per member, `INSERT … ON CONFLICT` | `member_id` |
| `s3` | warehouse | Gzipped JSONL, one object per delivery, partitioned by sink and day | `member_id` |
| `google-sheets` | warehouse | One row per member in a tab, found by its id in column A | `member_id` |

These six are about people; six more write derived organisations and are
[below](#organisations-the-company-beside-the-contact). **All twelve can have a
sink created against them.** A sink writes through a
*piece connection*, and a `piece:*` connection kind now comes from a reviewed
mapping in **either** direction — `pieces/` for the read side, `sinks/` for the
write side (CF-uiauatsw). Four of these five packages are named only by a sink
mapping, so `piece:salesforce`, `piece:snowflake`, `piece:postgres` and
`piece:s3` are kinds whose whole job is to hold a credential:

```sh
ocmgr connection setup piece:snowflake --json          # the inputs, and what each is
ocmgr connection create --kind piece:snowflake \
  --config '{"account":"myorg-account1","database":"COMMUNITY","warehouse":"WH"}' \
  --secret programmaticAccessToken=<PAT> --json
ocmgr connection verify <connectionId> --json          # "sink-only connection"
ocmgr sink create "Champions → Snowflake" --mapping snowflake --connection <connectionId> --json
```

`verify` on one of these runs the pinned piece in isolation, checks the
credentials are accepted and says it is **sink-only**: there is no backfill
recipe and no trigger, because nothing ingests from Salesforce, Snowflake,
Postgres or S3. `ocmgr ingest` against one refuses for the same reason rather
than running a page of nothing. `ocmgr connection create --kind` is still the
list that is true.

**Salesforce** writes Contacts. The custom fields it needs cannot be created
through this piece — Salesforce makes custom fields through the Metadata API —
so `key_property_hint` tells an admin what to make, including the one thing that
is easy to get wrong: mark `OCMGR_Member_Id__c` Unique and External ID.
Merges keep the loser’s unique ID and set `OCMGR_Merged_Into__c` to the survivor.
HubSpot likewise requires a unique `ocmgr_member_id`. Verification checks the
field metadata; an HTTP success alone does not prove the key is usable.
Verification also checks every mapped field and the merge marker on Contacts,
and every mapped field on Accounts. Missing fields are listed in
`details.missingProperties`; verification does not create Salesforce fields.

Create these custom fields before verifying a Contact sink. Leave them optional
and grant the connecting user read/write field access:

| Contact field API name | Salesforce type |
| --- | --- |
| `OCMGR_Member_Id__c` | Text(80), Unique and External ID |
| `OCMGR_Merged_Into__c` | Text(80) |
| `OCMGR_Handle__c`, `OCMGR_Company__c`, `OCMGR_Profile_Url__c` | Text(255) |
| `OCMGR_Organisation__c`, `OCMGR_Organisation_Domain__c` | Text(255) |
| `OCMGR_Tags__c`, `OCMGR_Segments__c`, `OCMGR_Sources__c` | Long Text Area |
| `OCMGR_First_Seen__c`, `OCMGR_Last_Seen__c` | Date/Time |
| `OCMGR_Activity_90d__c` | Number(18, 0) |

For an Account sink, create the following fields on Account instead:

| Account field API name | Salesforce type |
| --- | --- |
| `OCMGR_Organisation_Id__c` | Text(80), Unique and External ID |
| `OCMGR_Organisation_Key__c`, `OCMGR_Derivation__c`, `OCMGR_Github__c` | Text(255) |
| `OCMGR_Community_Members__c`, `OCMGR_Employees__c`, `OCMGR_Activity_90d__c` | Number(18, 0) |
| `OCMGR_First_Seen__c`, `OCMGR_Last_Seen__c` | Date/Time |
| `OCMGR_Tags__c` | Long Text Area |

The external ID is sent in the upsert URL and omitted from the PATCH body, as
required by Salesforce's [external-ID REST endpoint](https://developer.salesforce.com/docs/platform/api-rest/guide/resources-sobject-upsert.html).
Merges and erasure keep that same addressing key. Account dissolution first
looks up the record by its existing external ID, then clears the key and zeroes
the community count by Salesforce record ID. A repeat after the key was cleared
succeeds without creating a replacement Account. Salesforce answers an incorrect
external ID field with the same 404 as a record nobody holds, so a 404 re-reads
the mapping's describe check first: only a key field that is still a unique
External ID counts as already done. Otherwise the dissolution stays pending and
is retried hourly until the field is restored and `sink verify` passes. A Contact
redaction reads a 404 the same way, so an erasure is not closed by a deleted or
hidden key field.

Create a Local OAuth app in Salesforce Setup → External Client App Manager.
Copy OCMGR's callback URL exactly, keep PKCE and client-secret requirements
enabled, and select `api` plus `refresh_token` (shown as
`refresh_token, offline_access`). OCMGR's REST actions do not require `full`.
Store the consumer key and secret on the connection and authorize with a user
whose Contact/Account permissions cover only the intended sync. OAuth scopes
inherit that user's permissions; sink filters are not Salesforce access controls.

Connection verification reads Salesforce's API limits without changing records;
destination verification separately checks the mapped Contact or Account fields.
Salesforce sessions can expire without an `expires_in` value. On an HTTP 401,
OCMGR refreshes the rejected session once and retries the same request. Concurrent
requests reuse a refresh that already completed. A revoked refresh grant requires
reconnecting; a refresh that changes the Salesforce instance invalidates
verification before further ordinary deliveries. See Salesforce's
[refresh-token flow](https://help.salesforce.com/s/articleView?id=sf.remoteaccess_oauth_refresh_token_flow.htm)
and [REST status codes](https://developer.salesforce.com/docs/platform/api-rest/guide/errorcodes.html).
The production login endpoint supports Developer Edition organisations, but
this mapping does not support sandbox login at `test.salesforce.com`.

**HubSpot needs write scopes a source does not, and asks for them as optional
scopes** (owner decision 2026-10-05, CF-xnqkhcxj). `piece:hubspot` requests
`crm.objects.contacts.read` and `crm.objects.companies.read` as required scopes
and `crm.objects.contacts.write`, `crm.schemas.contacts.write`,
`crm.objects.companies.write` and `crm.schemas.companies.write` as HubSpot
`optional_scope`s only when the connection already has a sink or authorization
explicitly requests `--for sinks` (REST/MCP `scopes: "sinks"`). A plain source
connect requests reads only. HubSpot optional scopes can be dropped for accounts
that do not support them; they are not conditional consent controls. The
HubSpot app must list those four as **optional** scopes in its Auth settings.
HubSpot's token response lists what was actually granted (`scopes`), and that
is what the connection stores. `sink verify` compares it with the mapping's
`scopes` before calling HubSpot at all: a connection that was not granted them
— including every connection made before this change — is refused with
`details.missingScopes` and the command that reconnects it:

```sh
ocmgr sink verify <sinkId> --json         # ok: false, details.missingScopes: [...]
ocmgr connection connect <connectionId> --for sinks --json   # the owner approves sink access
ocmgr sink verify <sinkId> --json         # ok: true
```

**Every property, not only the key** (CF-ghfhiaay). An upsert that names a
property HubSpot does not have is refused whole, so a key property created by
hand with the rest missing used to verify and then fail every delivery. Verify
now reads `GET /crm/v3/properties/{contacts|companies}` and compares it with
every property the mapping writes: the `ocmgr_*` ones must exist as
single-line text (`string`), and the standard ones (`email`, `company`,
`jobtitle`, `city`, `country`, `website`; `name`, `domain` for companies) must
exist. Where something is missing it tries `key_property_create` once, reads
again, and refuses with `details.missingProperties` while anything is still
missing or mistyped; the hint lists every property with its type. An
Account per derived organisation is a second *mapping* rather than a second
action here — a sink header has one key and one upsert, and an organisation
needs a key and a rendered subject of its own — and it is
`salesforce-accounts`, below. It writes Accounts and nothing else: it does not
touch the `AccountId` on a Contact the member mapping wrote, because
re-parenting somebody's Contacts under an Account our derivation chose is a
re-organisation of their CRM that they did not ask for.

**Warehouse mappings use typed actions.**
`sinkTransport` reads the action name: `custom_api_call` *is* the HTTP surface,
so a CRM action composes a method, a URL and a body; anything else — Snowflake's
`upsert_row`, Postgres's `run-query`, S3's `upload-file` — is a typed action and
passes through a reviewed adapter to produce its required `propsValue`, with `path`
ignored. Postgres uses bound SQL parameters and validated identifiers; Snowflake
uses the first-party SQL API adapter with bound values and a qualified table; S3 receives gzip bytes and a deterministic object key. Composing an HTTP request for one of those would have sent a `url` prop
to an action that has no such prop: a call that succeeds and writes nothing,
which is the worst failure a sink has.

**Private egress policy.** PostgreSQL and S3 use vendor SDK network
transports outside the fetch guard. With `OCMGR_EGRESS_PRIVATE=deny` (the hosted
default), connection verification and sink execution refuse those pieces before
sending credentials, and say so: `connection verify`, `sink verify`, `sink test`,
`sink backfill` and enabling a sink all answer `CONFIG` with that reason rather
than a generic failure, and `sink verify` no longer marks such a sink verified.
Deliveries already queued when an operator switches from allow to deny spend no
attempt: an upsert is skipped with the reason, and a `redact` or `dissolve`
stays pending and is retried hourly, because an erasure is owed downstream
(ADR 0016) and goes once private egress is permitted again. They remain
available on self-hosted instances whose operator permits private egress. HTTP-based HubSpot and Salesforce mappings
use the checked, DNS-pinned fetch path. Metadata inspection is always available.

**Snowflake SQL API.** Snowflake uses the first-party adapter in
`packages/pieces/host/src/snowflake.ts`, under both hosted and self-hosted policies.
The original SDK never receives a credential. All requests use `policyFetch`
with redirects refused, a fixed account-derived HTTPS origin, bounded responses
and at most 30 seconds of submission/status polling. Mapped values are SQL
bindings; table and column identifiers are allowlisted. A hash of the delivery UUID and projected query is
used as Snowflake's request ID with `retry=true`, including after an ambiguous
network timeout. New deliveries pin their retry protocol in the same transaction
as their first claim, before sending SQL. A confirmed cancellation derives a
stable successor from the cancelled **request ID**, so a later response omitting
or changing its statement handle does not select a different successor. Without
a valid handle, recovery requires both SQLSTATE `57014` and code `000604` or
`000630`; an ambiguous timeout, transport failure or server error keeps the same
request ID. No malformed handle becomes a status URL. The invocation stops after
30 requests or 30 seconds; an exhausted chain fails closed and remains subject
to the sink's retry limit, rather than claiming a completed delivery. A changed
projection (such as erasure during retry) gets a new request ID.

Existing deliveries retain their original handle-based protocol, including after
manual retry resets the attempt count. Changing it could repeat a successor that
already committed before its response was lost. If such a delivery reports
`legacy_request_identity`, inspect its destination record and Snowflake query
history before creating a fresh delivery; retrying that receipt preserves the
old identity. During rolling upgrades an old worker can claim a new, unclaimed
row under the legacy protocol, but cannot claim a row already pinned to the new
protocol. Ordinary cleanup and failed-delivery requeue remain available. See Snowflake's [error responses](https://docs.snowflake.com/en/developer-guide/sql-api/handling-errors)
and [request retry contract](https://docs.snowflake.com/en/developer-guide/sql-api/submitting-requests#resubmitting-a-request-to-execute-sql-statements).
Only terminal success marks a delivery complete; 202 never does.

After a submission response is lost or a status poll ends without a terminal
result, the accepted statement can still execute. Each affected delivery keeps
its two-minute lease, including after a worker cancellation or the last retry.
Cleanup waits for that lease before replacing the row. Snowflake admissions
reserve enough time for both the client request and the server's 30-second
execution timeout. A batch
uses the earliest admission deadline among its rows. When upgrading, drain old
workers and allow their already-submitted statements to finish before resuming
writes with the new workers.

Create a role-restricted [programmatic access token](https://docs.snowflake.com/en/user-guide/programmatic-access-tokens)
for a service user and store it as `programmaticAccessToken` through connection
setup. Give its role USAGE on the selected warehouse, database and schema,
and SELECT, INSERT and UPDATE on the specific existing sink tables. No CREATE,
DELETE, ownership or account-administration grant is required. Keep Snowflake's
network policy enabled; allow the worker's static outbound IPs where required.
Token expiry/revocation and policy requirements remain Snowflake's responsibility.
The account input is the URL-compatible organisation-account identifier such as
`myorg-account1`, not a URL. Account names containing underscores require their
documented hyphen form.
Legacy username/password vault values stay encrypted but are no longer used:
replace them with a PAT using `ocmgr connection update <connectionId>
--secret-file <protected-credential-json-path> --json` and verify again. Do not paste
secrets into logs or commit them to files.

Connection verification checks authentication and the selected SQL context.
Sink verification runs a zero-row SELECT of every mapped target column plus
its operational stamps, separately for member and organisation tables. It
validates read access and column existence; it does not claim INSERT/UPDATE
privileges, compatible write types, nullability or uniqueness are proven.
Run `ocmgr sink live-check <sinkId> --dry-run --json` first, then the live check
against a scratch table to prove a synthetic tombstone write. Read that row back
in Snowflake to verify null handling. Existing duplicate member/organisation keys
must be resolved by the operator; Snowflake standard-table UNIQUE constraints
are not an enforced deduplication mechanism.

### Snowflake tables and permission checks

After connecting, open the Snowflake source's **Settings → Destination tables**
to change **Schema**, **Members table** or **Organisations table**. Press
**Save table settings**. Only changed table settings are saved; the stored
service token and account, database, warehouse and role are kept. If a legacy
connection shares an implicit organisation-table setting, changing its members
table keeps the organisation destination shown in the form. Verify each
destination again before sending records. Saving settings does not create a
table or prove write permissions.

**Changing a table does not move or erase what is already there.** Erasures and
every other write go only to the table the connection names now, so personal
rows in the previous table stay until you clear them by hand. OCMGR cannot reach
that table again or tell you when it is done.

Before entering a token in **Sources → Snowflake**, ask your Snowflake administrator
for a database, warehouse and dedicated role. Use the SQL below as a starting
point for **new** tables; replace `OCMGR_TEST`, `COMPUTE_WH` and `OCMGR_WRITER` with
your approved names. Run table creation as the table owner, not the connector role.
`CREATE TABLE IF NOT EXISTS` preserves an existing table; it does not repair missing
columns or incompatible types. Inspect an existing table before reusing it.

```sql
CREATE TABLE IF NOT EXISTS OCMGR_TEST.PUBLIC.OCMGR_MEMBERS (
  MEMBER_ID VARCHAR NOT NULL,
  NAME VARCHAR,
  HANDLE VARCHAR,
  COMPANY VARCHAR,
  TITLE VARCHAR,
  LOCATION VARCHAR,
  LOCATION_CITY VARCHAR,
  LOCATION_COUNTRY VARCHAR,
  EMAIL VARCHAR,
  PROFILE_URL VARCHAR,
  TAGS VARCHAR,
  SEGMENTS VARCHAR,
  SOURCES VARCHAR,
  FIRST_SEEN VARCHAR,
  LAST_SEEN VARCHAR,
  ORGANISATION_NAME VARCHAR,
  ORGANISATION_DOMAIN VARCHAR,
  ORGANISATION_GITHUB VARCHAR,
  ACTIVITY_90D NUMBER,
  VERSION VARCHAR,
  REDACTED BOOLEAN
);

CREATE TABLE IF NOT EXISTS OCMGR_TEST.PUBLIC.OCMGR_ORGANISATIONS (
  ORGANISATION_ID VARCHAR NOT NULL,
  ORGANISATION_KEY VARCHAR,
  KIND VARCHAR,
  NAME VARCHAR,
  DOMAIN VARCHAR,
  GITHUB_LOGIN VARCHAR,
  EMPLOYEES NUMBER,
  MEMBERS NUMBER,
  FIRST_SEEN VARCHAR,
  LAST_SEEN VARCHAR,
  TAGS VARCHAR,
  ACTIVITY_90D NUMBER,
  VERSION VARCHAR,
  DISSOLVED BOOLEAN
);
```

Dates remain ISO 8601 strings as supplied by the mapping; cast them in downstream
queries if needed. All non-key columns are nullable: a member erasure writes SQL
NULLs, while an organisation dissolution preserves its key and sets `MEMBERS = 0`
and `DISSOLVED = TRUE`. The role must not own the tables or receive broad future-table
grants. An administrator grants the existing dedicated role only:

```sql
GRANT USAGE ON WAREHOUSE COMPUTE_WH TO ROLE OCMGR_WRITER;
GRANT USAGE ON DATABASE OCMGR_TEST TO ROLE OCMGR_WRITER;
GRANT USAGE ON SCHEMA OCMGR_TEST.PUBLIC TO ROLE OCMGR_WRITER;
GRANT SELECT, INSERT, UPDATE ON TABLE OCMGR_TEST.PUBLIC.OCMGR_MEMBERS TO ROLE OCMGR_WRITER;
GRANT SELECT, INSERT, UPDATE ON TABLE OCMGR_TEST.PUBLIC.OCMGR_ORGANISATIONS TO ROLE OCMGR_WRITER;
```

Create a service-user PAT restricted to that role, keep its network policy enabled,
and allow only the instance's approved static outbound IPs. Copy the PAT directly
into OCMGR's token field. Do not put it in the worksheet, SQL history or a support
message. See Snowflake's [table creation](https://docs.snowflake.com/en/sql-reference/sql/create-table),
[grants](https://docs.snowflake.com/en/sql-reference/sql/grant-privilege) and
[PAT setup](https://docs.snowflake.com/en/user-guide/programmatic-access-tokens) references.

In OCMGR, enter the account identifier, token, database, warehouse and role.
Advanced settings hold the schema and table names; the defaults match this SQL.
Keep the member and organisation tables separate. Then use these checks in order:

| Check | What passing proves | If it fails |
| --- | --- | --- |
| Connection **Verify** | The PAT can authenticate and select the database, warehouse and role. | Check token expiry, role restriction, account identifier and network policy. |
| Destination **Verify** | The role can read every required column of that destination's table. | Compare the table columns with the SQL above and check SELECT/USAGE grants. Verify each table separately. |
| Scratch destination `sink live-check` | A synthetic write completed, including nullable fields. | Check INSERT/UPDATE grants and column types; inspect the result in Snowflake. |

The terminal equivalents use the same checks as REST and MCP:

```sh
ocmgr connection verify <connectionId> --json
ocmgr sink verify <sinkId> --json
ocmgr sink live-check <scratchSinkId> --dry-run --json
ocmgr sink live-check <scratchSinkId> --json
```

The last command writes a synthetic tombstone. Use a dedicated scratch destination
and inspect its reported key in Snowflake before enabling a production destination.
Verification alone does not prove uniqueness: standard Snowflake tables do not
enforce UNIQUE keys. OCMGR upserts on its member/organisation ID; do not add rows with
duplicate IDs by another route.

**Postgres and S3 now load and deliver.** They spent a while pinned to releases
that could not be described in the sandbox at all — `piece-postgres@0.2.5`
requires a `src/reserved.js` its own tarball omits, `piece-amazon-s3@0.6.1`
throws on load — because those were the newest releases of each package with no
runtime dependencies, and `installPiece` refused a piece that had any. The rule
was the problem rather than the packages: it chose broken code over working code
with an MIT package beside it. Pieces may now carry reviewed dependencies
(CF-jcnvwvxi, ADR 0028's 2026-09-14
amendment), so all five mappings are pinned to a release that loads and all five
carry an `integrity`.

### Google Sheets

`google-sheets` writes one row per member, and `google-sheets-organisations` one
row per derived organisation, into two tabs of one spreadsheet (hand-off 28).
Both write through one `piece:google-sheets` connection, which holds the Google
OAuth grant and three config values: `spreadsheet_id`, `sheet` (default
`ocmgr_members`) and `organisations_sheet` (default `ocmgr_organisations`).

**The grant is `https://www.googleapis.com/auth/drive.file` and nothing else**
(owner decision 2026-10-04, CF-acodhylg). It reaches only files this app
created, not every spreadsheet the connecting person can open, so the sink
creates its own: create the connection **without** a `spreadsheet_id`, and the
first `sink verify` creates a spreadsheet titled "OCMGR community" with both
tabs in the connecting account's Drive, records its id on the connection
(`spreadsheet_id`, with a `connection.updated` audit row) and writes the
header. The second sink on the connection finds that spreadsheet and creates no
other. `verify`'s message and `details.provisioned` carry the id and the URL;
share the spreadsheet with your team, or move it to a shared drive, afterwards.
Recording it changes the connection's config, so every sink on it re-verifies
and `connection verify` runs again, as after any config edit. `sink verify
--dry-run` still creates nothing and talks to nobody.

```sh
ocmgr connection setup piece:google-sheets --json
ocmgr connection create --kind piece:google-sheets \
  --secret clientId=<id> --secret clientSecret=<secret> --json
ocmgr connect piece:google-sheets --json                 # the owner completes Google's consent
ocmgr sink create "Members → Sheet" --mapping google-sheets --connection <connectionId> --json
ocmgr sink verify <sink> --json                          # creates the spreadsheet, writes the header
ocmgr connection show <connectionId> --json              # config.spreadsheet_id is now set
```

**A connection made before drive.file** was granted
`https://www.googleapis.com/auth/spreadsheets` and names a spreadsheet somebody
chose. It keeps working exactly as it did: the stored grant still holds that
scope, and `sink verify` says so (`holds the older … grant and keeps working`).
Do not reconnect it to "upgrade" it: a new grant is `drive.file`, which cannot
reach a spreadsheet named by hand. If it is reconnected anyway, `verify` and
every delivery answer `403: this connection cannot reach spreadsheet …`, naming
the repair, which is the move to `drive.file`:

```sh
ocmgr connection update <connectionId> --config '{"spreadsheet_id":null}' --json
ocmgr sink verify <sink> --json                          # creates a new spreadsheet and records it
```

then copy the old rows across (column A is our id, so a copied row is found and
updated in place) and point people at the new spreadsheet. The old one is left
as it was.

- **Keyed on our id, found by a bounded read.** Column A is the member (or
  organisation) id. A delivery first checks the tab's allocated row count,
  then reads column A alone, `A2:A20001`, to find the row; it never searches by
  an email, a name or a remembered row number. A tab with more than 20,000
  allocated rows including its header is refused (`413`), even if many are
  empty. Delete unused rows or use a smaller tab before retrying. Google omits
  trailing empty cells from value reads, so a short response alone cannot rule
  out another copy beyond the window; a truncated read could append a duplicate
  or leave an erased person's other row intact. The pinned piece's
  own row actions find a row by reading the whole sheet and talk to Google
  through googleapis rather than the egress-guarded `fetch`, so the mapping uses
  the piece's `custom_api_call` only, and the host composes the requests
  (`transport: sheet`; `packages/pieces/host/src/sheets.ts`).
- **Do not sort the tab or insert rows into it.** A delivery reads column A,
  then writes cells by row number, about a second later. Sheets has no
  conditional write, so a person who sorts the tab or inserts a row in between
  moves another member's row under that number, and the delivery's cells land
  on it. Use a filter view (Data → Filter views), which changes nobody's row
  numbers, or a second tab built from this one (`=SORT(ocmgr_members!A:Z, 2,
  TRUE)`). Appending below the last row and editing cells in place are safe.
  Following a row through a sort needs Sheets developer metadata on every row,
  which the sink does not write (CF-apggibec).
- **Upsert** updates the cells a delivery carries on the found row
  (`values:batchUpdate`), so a property the golden record has nothing to say
  about does not blank what a person typed; a new id is appended. Every write is
  `valueInputOption=RAW`: a name beginning with `=` is text, not a formula.
  Text beginning with `=`, `+`, `-`, `@`, a tab or a carriage return is also
  written with a leading `'`, as `ocmgr export` does, so it stays text in a CSV
  downloaded from the tab and opened in Excel; the quote is visible in the
  cell. Numbers keep their sign.
- **Redact** writes the blanks the engine builds into every mapped column, keeps
  the id and sets `redacted`. **Merge** blanks the losing member's row and writes
  the survivor's id into `merged_into`; the key column keeps the loser's id, and
  the survivor's own row is rewritten by its own update. **Dissolve** keeps an
  organisation's row and id, writes its community headcount as 0 and `dissolved`
  as true. Each applies to **every** row holding the id — two sinks on one tab,
  or a person copying a row, leave two, and an erasure that blanked only the
  first would leave the second. A row we never wrote has nothing to erase, and
  that is not an error. Nothing is ever deleted from the sheet.
- **Verify** creates the spreadsheet first when the connection names none
  (above), then reads the header row: an empty tab is given this mapping's header
  (`member_id`, the mapped fields, `version`, `redacted`, `merged_into`; for
  organisations `organisation_id` … `version`, `dissolved`), a matching tab
  verifies, and a tab whose header differs is refused and left untouched.
- **Pacing.** Sheets allows 60 requests a minute per user, and a delivery reserves
  three requests (tab metadata, find, write). The host spends at most fifty a
  minute per connection, counted
  in the worker process, and holds the rest back with the wait before calling
  anything. A held-back delivery keeps its attempts — nothing was refused, so
  the six attempts that bound a vendor saying no are not spent on a queue we
  keep ourselves — and a backfill of thousands of members proceeds at about 13
  rows a minute instead of exhausting the quota or ending in `failed` rows.
  Upserts may spend forty of the fifty; the last ten are kept for `redact`,
  `merge` and `dissolve`, so an erasure is not queued behind a backfill. A 429
  from Google is a retry that spends an attempt, as for every sink.
  The count is per process: run one worker consuming the pieces partition
  while a Sheets sink is enabled, because two would each spend fifty a minute
  on the same Google user and the 429s would spend attempts. Persisting the
  budget in the database would lift that, and is not built (CF-bcrfpzcp).

The warehouse mappings also carry a `version` column holding the delivery's
event id, so that a reader can keep the last write per member and recognise a
replay, and a `redacted` boolean beside it. There is no pointer for either in
the vocabulary above — an event id is not an attribute of a person — so the
engine stamps both, which is also why a mapping cannot forget to.

## Pinned pieces

Every mapping names an exact version, and what makes a version safe to run is a
review: the licence, the integrity digest npm must match on install, and whether
`installPiece` will accept the package at all. The digest lives in the mapping's
own `sink.integrity`, which is what `installPiece` and `locatePiece` check; this
table is the same values where a person reads them, and a test keeps the two in
step. A mapping with no digest is a mapping with no pin, and is refused rather
than installed unpinned. HubSpot is the one row here without a `sink.integrity`
of its own, and deliberately: it is read as well as written, and
`pieces/hubspot.yaml` carries the pin for the single installed copy both
directions use. Launch bundles omit their licence
field, so each carries a reviewed MIT override pointing at the upstream
Activepieces licence, under which `packages/pieces` are MIT and the enterprise
exclusions cover only `packages/ee` and `server/api/src/app/ee`.

| Mapping | Package | Version | Integrity | Licence |
|---|---|---|---|---|
| `hubspot` | `@activepieces/piece-hubspot` | `0.9.0` | `sha512-J1oU+8a2psrfbnH34c9AU6R9ZRqnHcGUaGe2HWJlxWvpVl/GJnSPmV5aaCiSf00TNad0FueR2No7KlYrp65daA==` | MIT |
| `salesforce` | `@activepieces/piece-salesforce` | `0.7.8` | `sha512-GqBR3MH7w7v0mVEMIgYDxAYAoZNfXpTnUeZuubSIZCDuvzG0H2ZCgBQPoFcWXKM+My8u1iQuF6ysIGhrwrJHdA==` | MIT |
| `snowflake` | `@activepieces/piece-snowflake` | `0.3.5` | `sha512-diaSpNzJB9qY5QANW8qBSdvVZHGAiIMlwQl4rgMY8i4BvS47c8a7xv80G1FGWOyaDRBrtZE6qdvWrxH36Mz/hQ==` | MIT |
| `postgres` | `@activepieces/piece-postgres` | `0.3.1` | `sha512-7aEGFA5WP8clpBzSBmstta8qU5C5s5N0RYlw7a72pGbxmfV4ZG8siIhwY97cA3YUkCECVm5taU2ZhhenyeoNpg==` | MIT |
| `s3` | `@activepieces/piece-amazon-s3` | `0.7.0` | `sha512-EJiPcOcAd+CkWkdJuAHuKHAGqnDxR1AZppoDzLdfDcHvCqpnkLo4MZKdPHuUlsrfHzkto48GDnqQJEs3u3kngQ==` | MIT |
| `google-sheets` | `@activepieces/piece-google-sheets` | `0.17.0` | `sha512-E7CEFy6OeLfjcJnmcv1Cy1FWZUCv1HZ5N+Pb1nZty0MyyeJlhHY2kX9KpCkq5O6sBPa7ta6spDi5fU2fZrvU3g==` | MIT |

Three of the five are the newest release of their package. Salesforce is one
behind on purpose: 0.8.0 exists and is dependency-free, and moving onto it is a
review of its actions and request shapes rather than an edit to a string.
Snowflake is one behind because the sandbox refuses 0.3.6: its `open`
dependency reads `/proc/sys/fs/binfmt_misc/WSLInterop` at load, a path outside
the read allow-list, so `describe` fails with `ERR_ACCESS_DENIED` on Linux —
and only on Linux, which is why a laptop run of the live pins test passed it
and the image build did not. The image build is the gate.

**Two of them carry runtime dependencies, and that is allowed.** Postgres
brings `pg-format` (MIT), and Amazon S3 brings `openpgp`, which is LGPL-3.0-or-later and is
therefore named in that mapping's `licence_override.dependencies` with its real
identifier and the reason it is acceptable — a separate library that Datum's
Apache-2.0 code may use, unmodified, used only by a `decrypt-pgp-file` action no
mapping calls, and installed into the piece's private prefix. The licence gate walks every
package the install puts on disk and refuses anything the allow-list does not
cover and no mapping names; `--ignore-scripts` applies to dependencies exactly
as it does to the piece; and the receipt's SHA-256 is over the whole installed
tree, so the pin above (which is the piece's published archive) is not the only
thing watching those bytes. ADR 0028's
2026-09-14 amendment has the argument: the sandbox is the isolation boundary,
not the dependency count.

`SinkHeader.integrity` is the digest the code checks and this table is where a
person reads it; `packages/connectors/catalogue/test/sinks-mappings.test.ts`
fails if the two stop agreeing. The image's `preinstall` walks `sinks/` as well
as `pieces/`, so all five packages are in the image and a self-host instance
with no outbound npm access still has the whole write direction.

## Using sinks

Nine capabilities, at three addresses each (AGENTS.md ground rule 1): the CLI
below, the tools `create_sink`, `list_sinks`, `get_sink`, `update_sink`,
`delete_sink`, `verify_sink`, `backfill_sink`, `list_sink_deliveries` and
`send_sink_test`, and the routes under `/v1/sinks`. Everything takes `--json`.
A sink is named by its id or its name on all three surfaces (`list_sink_deliveries`'
`sink_id` too); a name two live sinks share is refused and asks for the id
(CF-iztvgpxl).

The six writes need the **admin** scope on every one of them, and three of them
reach the far side: `verify` changes the schema of your own CRM account, `test`
upserts one real person, and `backfill` writes a record for every member the
filter selects.

**Those three and the terminal-only `live-check` leave an audit row naming who
asked**, which `ocmgr audit list`,
`GET /v1/audit` and `list_audit` all read:

| Action | Written | Subjects | After |
|---|---|---|---|
| `sink.verified` | after the far side answers, whether it agreed or refused | the sink, mapping, connection, piece and key property | `ok`, `created`, and a safe HTTP-status reason on a refusal |
| `sink.test_sent` | after the upsert returns | the sink, mapping, **member** and delivery | the delivery's status and far id |
| `sink.backfill_started` | with the cursor move, not with each page | the sink, mapping and connection | whether it restarted, the filter, and where it resumed |
| `sink.live_checked` | after the live probe completes, on success or a reported probe failure; never for a dry run | the sink, mapping and synthetic probe id | `ok` |

The member is on the test row and on no other, because a test is the one
far-side call that names a person somebody chose. A failed `verify` is recorded
too — "somebody tried to add a property to our Salesforce and was refused" is
exactly what an admin wants to see — and a `verify` of a warehouse mapping,
which reaches nothing, writes no row at all: a trail of calls that were never
made is the noise that hides the ones that were. The row is written **after**
the call, never before, for the reason `send_routing_test`'s is: an audit trail
of records that were never written is worse than none. It is also never what
fails the call, because the far side cannot be un-written.

`sinks.created_by_*` says who *made* a sink; these rows say who *sent*. Over the
hosted MCP endpoint the actor is the person who connected the agent (ADR 0009),
which is the whole reason that endpoint is OAuth rather than a shared key. The
delivery rows name nobody, so without these "who put forty thousand contacts in
our HubSpot on Tuesday" has no answer.

### HubSpot, end to end

This is the sequence, each step followed by the one that proves it worked. It
assumes `OCMGR_WORKSPACE` is exported and a reviewed HubSpot connection exists
(`ocmgr connection setup piece:hubspot`, then `ocmgr connection create`).

```sh
# 1. Who is this about? A CRM usually wants customers and champions, not
#    everybody. Make the segment first; a sink with no filter is the whole
#    community, which is a real answer and rarely the one somebody meant.
ocmgr segments create "Champions" --filter-tag champion --json
ocmgr segments status Champions --json          # how many people that is

# 2. Create the sink. It is created switched off, on purpose.
ocmgr sink create "Champions → HubSpot" \
  --mapping hubspot --connection <hubspotConnectionId> \
  --segment <segmentId> --json
ocmgr sink list --json                          # enabled: false, no verifiedAt

# 3. Verify: was the connection granted the write scopes, does HubSpot hold
#    `ocmgr_member_id` and every other property the mapping writes, and can we
#    create what is missing? This is what stands between the sink and a CRM
#    with one contact per event. `details.missingScopes` means reconnect
#    (`ocmgr connection connect <hubspotConnectionId>`) and grant them.
ocmgr sink verify <sinkId> --json               # {"ok": true, …}

# 4. Send one person and read exactly what left. `properties` is the answer to
#    "what does this actually send?" — with the personal-data gate applied, so
#    an address absent here is one that will never be sent.
ocmgr sink test <sinkId> <memberId> --json
ocmgr sink deliveries --sink <sinkId> --json    # the attempt, and the far id
#    On an organisation sink the argument is an organisation instead — its id,
#    or its key (`domain:acme.io`) — because the sink's subject decides what is
#    being tested. A member id there is refused before anything is sent.


# 5. Switch it on. From here every change to one of those people is written as
#    it happens, in order per person.
ocmgr sink update <sinkId> --enable --json

# 6. Backfill the people who were already there. Five hundred a page, resumable,
#    and idempotent on a re-run. Needs a live `pieces` worker:
#    `ocmgr worker --queues pieces` (or --queues all).
ocmgr sink backfill <sinkId> --json             # {"queued": true, …}
ocmgr sink deliveries --sink <sinkId> --status skipped --json
```

After explicitly changing a connection's credentials or configuration, run
`ocmgr sink verify <sinkId> --json` again for each sink using it. Queued ordinary
deliveries wait for verification without spending retry attempts: each is
parked with `lastError` "The sink connection changed; run sink verify again."
and looked at again after a minute, then twice as long as it last waited, up to
an hour, and a successful verify releases them all to the next sweep. Routine
OAuth refreshes on the same account preserve verification; a changed account
endpoint requires verification again. Redaction and dissolution remain owed and
are still attempted while a sink awaits verification.

Pausing the sink's connection does not stop deliveries: pause is about
reading sources, and a sink has its own switch (`ocmgr sink update <sinkId>
--disable --json`). A connection that is **disconnected or needs
reauthorisation** holds every delivery through it, redactions, merges and
dissolutions included, with `lastError` "The sink connection needs
reconnecting (Settings → Sources); deliveries resume when it is reconnected."
and no attempt spent, so none ends `failed` on a token that cannot work.
Reconnecting releases them to the next minute's sweep. A later write for the
same person or organisation is held behind the first and goes after it.

This is where an erasure owed downstream and waiting on a reconnect shows:
`sinks.heldForReconnect` in `ocmgr jobs status --json`, `GET /v1/ops` and
`get_ops_status` counts the held deliveries (`total`), the redactions, merges
and dissolutions among them (`erasures`), and how long the oldest has waited
(`oldestSeconds`). A connection whose OAuth app credentials (client id and
secret) are missing waits the same way, retried at most hourly, until it is
reconnected or the sink is verified again. An erasure held for a vendor refusal
counts here too. It has no attempt limit, so it stays pending and retries
hourly until the connection is repaired, even on an archived sink.

**Step 6 is the one to read twice.** A sink aimed at the whole community writes
a contact for every person in it, and HubSpot has no undo for that either.
`ocmgr sink show <sinkId> --json` prints the filter before you start.

When somebody says the CRM has gone stale, the first command is the last one
above. A `skipped` delivery is the vendor refusing in a way another attempt
cannot fix — a property that does not exist, a payload it will not take — with
a safe status and reviewed vendor error code on `lastError`, or this end
refusing for the same reason: a Snowflake connection with no `database` is
skipped with the `ocmgr connection update` that repairs it for ordinary writes.
After the repair, `ocmgr sink backfill <sinkId> --restart --json` sends skipped
upserts again. On an activity sink this re-queues each skipped activity row it
walks past if the owner is unchanged or there is no evidence of a prior write.
Receipts for possible remote copies keep their original owner for erasure.
Rows already sent and rows replaced by erasure stay as they are.
Redactions and organisation dissolutions remain pending: local configuration
failures delay them for an hour without spending a vendor attempt, and the
worker retries after the repair even if the sink is disabled or archived.
A vendor's credential or permission refusal of a redaction or dissolution (401,
403, or Salesforce's `INSUFFICIENT_ACCESS_OR_READONLY` and
`INVALID_FIELD_FOR_INSERT_UPDATE`) waits the same way on every sink, as does a
Snowflake 4xx that is not a cancellation, because retrying a skipped delivery is
refused and the erasure is still owed. Fix the credential or its permissions: the
next hourly attempt goes through, and a reconnect or a passing `sink verify`
releases a credential refusal to the next minute's sweep. A vendor's "no such record" stays skipped,
as the erasure is already satisfied. So does any other refusal of the request,
such as an unknown property or a HubSpot conflict; check the record by hand. An
upsert refused the same way stays skipped; run `ocmgr sink backfill` after the
repair to send those again. The recovery sweep also restores erasures skipped
for these reasons by earlier releases.

When a repair is impossible, say the account is gone, an owner can close a held
erasure. **Closing erases nothing.** The person's record may remain in the
destination and must be removed there by hand, and nothing retries it afterwards.
Use **Close erasure…** under **Held erasures** on the sink, or preview and confirm
it with a non-personal reason:

```sh
ocmgr sink deliveries --sink <sinkId> --held-erasures --json
ocmgr sink close-erasure <deliveryId> --json
ocmgr sink close-erasure <deliveryId> --confirm --reason "TICKET-123" --json
```

REST and MCP expose `close_sink_erasure` with admin scope. Only a pending redact
or dissolve held for admin confirmation, after a vendor refusal, or because
its connection needs reconnecting, can be closed. A closed row reads as
skipped with its closed message and leaves the held and pending counts, a
`sink.erasure_closed` audit row records the actor, sink, delivery and reason, and
a later `member.redacted` for the same person makes a new delivery. A wall of these errors is a configuration mistake
rather than an outage, and `ocmgr jobs status --json` carries the `sinks` block
(`pending`, `skipped`, `failed`, `oldestPendingSeconds`) for the other case.

### Over HTTP

```sh
curl -s -H "Authorization: Bearer ocmgr_live_…" localhost:3000/v1/sinks | jq .

curl -s -H "Authorization: Bearer ocmgr_live_…" \
  -X POST -H 'content-type: application/json' \
  -d '{"name":"Champions → HubSpot","mapping":"hubspot",
       "connection_id":"<connectionId>","filter":{"segment_id":"<segmentId>"}}' \
  localhost:3000/v1/sinks

curl -s -H "Authorization: Bearer ocmgr_live_…" \
  -X POST localhost:3000/v1/sinks/<sinkId>/verify

curl -s -H "Authorization: Bearer ocmgr_live_…" \
  "localhost:3000/v1/sink-deliveries?sink_id=<sinkId>&status=skipped" | jq .
```

The key needs `admin` for every write here; `ocmgr apikey create --scopes
read,write,admin` mints one. A lapsed hosted plan answers `402` to the six
writes and keeps answering the three reads (ADR 0018). This is a request
gate: an already enabled subscription continues scheduled delivery after a
plan lapses. The worker does not consult the HTTP billing gate. The workspace
can still inspect where its people went.

### In the web UI

Settings → Destinations, below Outpost. The same nine capabilities, with the
three far-side ones behind confirmations that name what lands over there, and a
member's page carrying "In HubSpot as 4207" for each sink a copy of them
reached.

For a company or organization mapping, choose **organizations matching a filter**
in **About**, set the criteria, and **Preview audience** before saving. Use an
organization key or ID to limit a test destination to a synthetic company.
Changing the criteria requires another preview. Existing saved filters remain
unchanged when you edit other settings; new destinations are created switched off.

## What leaves, and what never does

- **Never**: message text (ADR 0007), review state, scores, an address ocmgr
  cannot say was verified, or anything outside the field vocabulary above.
- **Only with `events_include_personal_data` on**: the address, location, the profile
  link, the avatar. The gate is applied where the subject is rendered, once, so
  there is no second place an address could reappear — and a field the gate
  withholds is absent rather than blank, which is the difference between "we
  have nothing to say" and "clear what your own staff typed".
- **Always**: the member id, the labels, the counts and the dates. A record
  nobody can read is a record nobody acts on.

## Erasure, downstream

A `member.redacted` event (ADR 0016) fires the `redact` action, which blanks
every property the mapping writes and leaves the far record itself alone:
deleting somebody else's CRM record is a decision for the person whose CRM it
is, and what we put there is the whole of what we owe. A warehouse gets a
tombstone instead — the same row, every mapped column blank, and for S3 a
tombstone line appended rather than yesterday's objects rewritten. A row that
simply vanished could not be told from a row that never arrived by the reader
who has to act on it; an emptied row can.

That reader's obligation is the point: a tombstone means *drop this person from
whatever you materialise from these rows*. The local delivery record keeps the
far id for audit, because the fact that we wrote to a system is not itself
something erasure removes.

Which records get the `redact` is the same question `redactMember` answers
locally: the erased member's own, the one under each old member id that died
in a merge holding the erased person's accounts (`erasureSubjects`,
CF-nsqkfjva), and the one under any other member id that held those accounts
for a while — the survivor of a wrong merge that was later undone — when a
delivery reached it inside that while (CF-rxtjtlpb, ADR 0016's 2026-09-30
amendment). A delivery renders the member when it is attempted, so one counts
when anything between its `created_at` and its last attempt falls in the
window. That record is one record: it held both people's data, so it is
blanked for either. The other person's record is then written straight back
(CF-gjijzwia): an `upsert` for the member that holds the id now follows the
`redact`, delivered after it, with what the graph holds about them today —
none of which is the erased person's. It is an ordinary write in every other
respect, so it goes only to an enabled sink whose filter selects them, never
for an erased member, and a replayed event writes it once.
It is not the chain of `merged_into` pointers: undoing a wrong merge leaves
the loser pointing at the other person, and following it would blank that
person's record and miss the erased one's. The accounts are the
`identity_ids` the `member.redacted` event names, not what the erased id holds
when the sweep gets to it.

### Warehouse target configuration

Postgres defaults to `public.ocmgr_members`; Snowflake defaults to
`<database>.PUBLIC.OCMGR_MEMBERS`. Set `schema` and `table` on the connection to
change these. Create columns for the mapped fields plus `version` (text/string)
and `redacted` (boolean); `member_id` must be unique. Erasure writes NULL to
mapped columns, so those columns must be nullable.

The organisation mappings default to `public.ocmgr_organisations` and
`<database>.PUBLIC.OCMGR_ORGANISATIONS`, so one connection with no `table` set
serves both subjects (a `table` of `ocmgr_members` / `OCMGR_MEMBERS`, the
members default a connection stores, counts as none for an organisation row).

Activity mappings share that connection and its schema, with `activities_table`
selecting their separate table (default `ocmgr_activities` for Postgres,
`OCMGR_ACTIVITIES` for Snowflake). Like `table` and `organisations_table`, this
is non-secret connection configuration, not a sink setting or credential.

When the members table has a name of its own, set **`organisations_table`** on
the same connection to the table the organisation rows belong in (it needs an
`organisation_id` key column); an organisation sink writes there and the members
sink goes on writing to `table`:

```sh
ocmgr connection update <connectionId> --config '{"organisations_table":"ocmgr_organisations"}'
```

Without it, a `table` naming anything other than the members default applies to
both member and organisation sinks on the connection, which is right for a
connection only an organisation sink uses. A connection whose members and organisation sinks would
share one table is refused with a `CONFIG` error naming that `connection update`
call, because `ON CONFLICT (organisation_id)` against a members table fails every
delivery: at `sink create` for the second subject, at a `connection update` that
would put the two back in one table, and at the organisation sink's `sink verify`,
`sink test` and live check.

Only the organisation side is refused. The members sink's rows belong in `table`,
so it goes on verifying and delivering. The organisation sink's deliveries are
held, pending with that reason and no attempt spent, until the connection's
configuration changes (or a `sink verify` of the organisation sink passes, or no
members sink shares the connection any more);
`ocmgr sink deliveries --sink <id> --status pending` lists them. Setting
`organisations_table` is such a change. Like any change to a connection, it asks
for `ocmgr sink verify` again before ordinary deliveries go.

S3 uses connection settings `bucket` and `prefix`, not `activities_table`, and
defaults to prefix `ocmgr`. Each delivery writes
`<prefix>/sink=<sink-id>/dt=YYYY-MM-DD/<delivery-id>.jsonl.gz` privately. A retry
uses the same key. Each gzip contains one JSON line; select the largest
`delivery_sequence` per sink/member, and remove `redacted: true` members from
materialized views. Objects are separate to avoid lost updates from concurrent
members. Old objects retain history; downstream erasure must apply the tombstones.

## Organisations: the company beside the contact

A sink’s mapping decides **who it is about**. The six above write people; six
more write the other object a CRM holds — one record per *derived* organisation,
so an account team sees "Acme: 14 people in the community, first seen March, 3
active this month" on the record they already work in.

| Mapping | Kind | Far side | Keyed on |
|---|---|---|---|
| `hubspot-companies` | crm | Companies, `batch/upsert` by `idProperty` | `ocmgr_organisation_id` |
| `salesforce-accounts` | crm | Accounts, `PATCH /sobjects/Account/{field}/{id}` | `OCMGR_Organisation_Id__c` |
| `snowflake-organisations` | warehouse | One row per organisation, `MERGE INTO` | `organisation_id` |
| `postgres-organisations` | warehouse | One row per organisation, `INSERT … ON CONFLICT` | `organisation_id` |
| `s3-organisations` | warehouse | Gzipped JSONL, one object per delivery | `organisation_id` |
| `google-sheets-organisations` | warehouse | One row per organisation in its own tab, found by its id in column A | `organisation_id` |

```sh
ocmgr sink create "Accounts → HubSpot" --mapping hubspot-companies \
  --connection <hubspotConnectionId> \
  --filter '{"field":"organisation.members","op":"gte","value":3}' --json
ocmgr sink verify <sinkId> --json      # creates ocmgr_organisation_id on Company
ocmgr sink list --json                 # "subject": "organisation"
```

**The key is the organisation id, never the domain and never the name.**
HubSpot's own dedupe for companies is the domain and Salesforce will happily
match an Account on `Website`; either would be ocmgr merging two of somebody
else's company records on our evidence. An organisation here is *derived* — from
a non-enrichment corporate email domain, or a GitHub org membership — and a
derivation that changes its mind about which domain is canonical would re-point
their CRM. The domain travels as an ordinary property.

### The organisation field vocabulary

`SINK_ORGANISATION_SUBJECT_FIELDS` in
`packages/connectors/catalogue/src/sinks.ts`, and nothing else. No *field* here
is gated: each mapping records a sample with the personal-data flag either way,
and the properties are the same. What the flag decides is whether a one-person
organisation is sent at all ([below](#a-one-person-organisation-is-not-sent)).

| Field | What it is |
|---|---|
| `organisation_id` | The graph's own id. The key every organisation sink upserts on. |
| `key` | `domain:acme.io` or `github:acme` — stable across rebuilds. |
| `kind` | How it was derived: `email_domain` or `github_org`. |
| `name` | The name the derivation settled on. |
| `domain` | Its domain, where the key is a domain. A property, never the key. |
| `github_login` | Its GitHub login, where the key is one. |
| `employees` | BYO enrichment headcount; **absent** when nobody has told us, never zero. |
| `members` | How many of *this community* work there, your own staff left out (ADR 0036). Not a headcount. |
| `activity_90d` | Their activity events in the last ninety days, staff's left out. |
| `first_seen` / `last_seen` | First and most recent activity by any of them, staff left out. |
| `tags` | The workspace's own labels on the organisation (ADR 0023). |

**Your own staff are not the community** (ADR 0036). Every count above leaves
out anybody who is team, an organisation sink's filter (`organisation.members
>= 5`) counts the same way, and a company only your staff work at is never
sent. One that *becomes* staff-only — its last community member left, or was
tagged `team` — is sent `dissolve`, once: the key cleared and the community
headcount zeroed, as for a company that stopped being derived. Team-tag and
team-domain edits commit the cleanup delivery with the edit; the worker
recovers it through `sync.retry`. This includes disabled or archived sinks
that hold a copy. Other organisation changes trigger cleanup through their
organisation event. Backfill also dissolves previously sent staff-only
companies, including copies left by an older release. Repeated backfills and
team edits do not dissolve an already dissolved copy again. A sink that wrote counts with staff in them corrects
each company on its next upsert; `ocmgr sink backfill` corrects them all.

**`members` and `employees` are not the same number and never become one.**
Neither is ever written into a CRM's standard headcount field: our member count
in `numberofemployees` would overwrite whatever the customer's own data has to
say about their own account, and would be wrong for every company whose
community is not its payroll.

A BYO enrichment answer writes `employees` on the organisation row and, when
the stored number actually changes (none to 1,200, or 1,200 to 1,300), publishes
`organisation.updated` with `changed: ["employees"]` itself, so the next sweep
sends the new headcount (CF-dppruesq). A provider re-reporting the number
already stored publishes nothing and sends nothing. A company only your staff
work at is not announced (ADR 0036), and neither is an alias.

### A one-person organisation is not sent

An organisation is derived from any non-freemail domain, however few people use
it, so a vanity `ada-lovelace.com` becomes a Company called "Ada Lovelace"
whose domain is half of one person's address. With `events_include_personal_data`
off, an organisation sink sends nothing about an organisation with at most one
person in the community (staff and erased people left out). Its upsert is
recorded as `skipped` with the reason `personal_organisation`, and no vendor
call is made. The `organisation.*` events about it leave the name out too
([events.md](events.md#what-events-do-and-do-not-carry)).

It is skipped rather than written without a name for two reasons
(ADR 0031):

- **Its name is the person's.** The setting is what decides whether a
  person's details leave this graph, in events and member sinks alike. With it
  on, the one-person organisation is sent, and its dissolution blanks the name
  again ([below](#a-one-person-organisations-dissolution-blanks-its-name)).
- **A Company without a name is not a record.** HubSpot would create a blank
  one keyed on our id, and Salesforce refuses an Account without `Name`.

What you will see: a company with one person from the community gets its
Company record when a second person joins, from the `organisation.updated` that
reports them. The person's own Contact still carries `organisation_name` and
`organisation_domain` from a member sink. A company that had two people and
drops to one keeps its last record, unchanged, until it dissolves. To send
one-person organisations as well, turn the setting on (which also lets
addresses travel in events and member sinks) and backfill:

```sh
ocmgr workspace settings set --events-include-personal-data
ocmgr sink backfill <sinkId> --json
```

To see which deliveries the rule held back:

```sh
ocmgr sink deliveries --sink <sinkId> --status skipped --json \
  | jq '.deliveries[] | select((.lastError // "") | startswith("personal_organisation"))'
```

### The topics, and what a dissolution is

An organisation sink subscribes to `organisation.created`,
`organisation.updated` and `organisation.dissolved`, and to nothing else. The
first two are the mapping's `upsert`; the third is its `dissolve`.

`organisation.updated` carries the names of the fields that changed, because a
Company written once and never corrected claims last March's headcount for
ever. A rebuild that changed nothing publishes nothing — which matters, because
the incremental rebuild runs on every profile recompute.

`organisation.dissolved` says it stopped being derived: the last member left,
the domain turned out to be freemail, a rebuild no longer produces it. The
mapping's `dissolve` action then **clears the key property and sets the
community headcount to 0**, and touches nothing else — what we owe is to stop
claiming a community that is not there, not to tidy up somebody else's record.
A warehouse keeps its key and stamps a `dissolved` column instead: a row keyed
on the organisation id with the key blanked is a row nothing can address again,
and `dissolved` rather than `redacted` because a company never asked to be
forgotten.

#### A one-person organisation's dissolution blanks its name

With `events_include_personal_data` on, a one-person organisation is sent, so a
vanity `ada-lovelace.com` reaches your CRM as "Ada Lovelace". When Ada is erased
the organisation dissolves, and a dissolution that only cleared the key would
leave her name on a record nothing can reach again. So when the organisation
had at most one person in the community the last time this sink sent it, its
dissolution also blanks the fields fed by `key`, `name`, `domain` and
`github_login`
(ADR 0031):

| Mapping | Also blanked |
|---|---|
| `hubspot-companies` | `name`, `domain`, `ocmgr_key`, `ocmgr_github` → `''` |
| `salesforce-accounts` | `Name` → `Redacted` (an Account requires one); `Website`, `OCMGR_Organisation_Key__c`, `OCMGR_Github__c` → null |
| `postgres-organisations`, `snowflake-organisations`, `s3-organisations`, `google-sheets-organisations` | `organisation_key`, `name`, `domain`, `github_login` → null; the row keeps its `organisation_id` |

A company that had two or more people when it was last sent keeps its name.
"Last sent" is the latest upsert with anybody in it: a tagged company that went
to `members: 0` is judged by the send before that. The headcount each upsert
wrote is recorded on its delivery, so a sink whose field allow-list leaves
`members` out is judged the same way. Our own record of what was sent to that
organisation (`sent_fields` on its earlier deliveries) is cleared when the
dissolution is queued, even if the connection is disconnected or the vendor
has already removed the record. A receipt from before the dedicated headcount
column retains only its numeric count until remote cleanup succeeds.

The worker checks the full history, including when more than 100 empty-company
backfills follow the last positive headcount. If a one-person write timed out,
its retry keeps that privacy decision until a successful write with a positive
headcount establishes who the sink last received.

For dissolutions completed by an older worker, check the destination's
retained company or row ID against the original sink and organisation
delivery receipts. Older workers could miss a personal upsert after 100 later
inconclusive receipts or overwrite its headcount during a retry. For each
confirmed affected dissolution, clear the identity fields listed above on
the verified destination record. CRM dissolution already removed its lookup
key, so verify ownership with the recorded vendor ID and its property history
before editing it. Review the local receipts through the dissolution as well.
In a workspace-scoped maintenance transaction, clear `sink_deliveries.sent_fields`
to `'{}'::jsonb` for that sink and organisation up to and including the
confirmed dissolution's sequence. Older workers also left local fields on
pending, refused or closed personal dissolutions. For those rows, clear the
earlier receipt fields after recording any legacy positive headcount in
`organisation_headcount` on its original upsert, so a pending retry still
knows which remote properties to clear. Keep the receipt IDs and later deliveries.

**A tagged organisation does not dissolve; it goes to zero.** The rebuild
spares a row nobody is left in when somebody has tagged it — a tag is that
person's own decision, and deleting it because a domain went quiet would lose
work nobody asked us to lose. So its community headcount is set to 0 and what a
sink receives is `organisation.updated` with `members: 0`, never
`organisation.dissolved`. `employees` is not zeroed with it: a headcount a BYO
enrichment provider reported is a fact about the company rather than about this
community, so the update carries `members: 0` beside whatever `employees`
already said. The key property stays, and the far record goes on
saying two true things: this is a company the workspace tracks, and nobody from
this community works there. Remove the tag and the next rebuild dissolves it in
the ordinary way.

**A dissolution reaches a sink that has been switched off**, exactly as an
erasure does and for the neighbouring reason: a workspace that sent Acme to
HubSpot in March and switched the sink off in June still has a Company record
in July saying fourteen people from this community work there, and "they
switched it off" is not an answer to a wrong answer an account team is acting
on.

There is **no `organisation.redacted` and no `organisation.merged`**, and the
loader refuses a mapping declaring either action. An organisation is not a
person: erasure reaches a company record through the people it was derived
from, and an organisation nobody is left in stops being derived.

### An audience of companies

An organisation sink takes a `filter` and **not a segment**: a segment is a list
of people, and reading one as "companies somebody in it works for" would be a
second definition of an audience nobody wrote. The vocabulary is seven fields
with ADR 0025's operators and limits:

| Field | Type | Example |
|---|---|---|
| `organisation.members` | number | `{"field":"organisation.members","op":"gte","value":3}` |
| `organisation.activity_90d` | number | `{"field":"organisation.activity_90d","op":"gt","value":0}` |
| `organisation.kind` | enum | `{"field":"organisation.kind","op":"any_of","value":["email_domain"]}` |
| `organisation.domain` | text | `{"field":"organisation.domain","op":"is","value":"acme.io"}` |
| `organisation.tags` | list | `{"field":"organisation.tags","op":"any_of","value":["customer"]}` |
| `organisation.first_seen` | date | `{"field":"organisation.first_seen","op":"within_last","value":{"days":90}}` |
| `organisation.last_seen` | date | `{"field":"organisation.last_seen","op":"not_within_last","value":{"days":180}}` |

"Accounts with three or more people in this community" is the first row. The
compiler is a *sibling* of the segment one and shares no field list with it:
the segment language's `organisation.*` group narrows people **by** their
employer, where these select the employer, and a `contact.*` field here is
refused with the path it is at and a sentence saying which language it belongs
to. `employees` is deliberately absent — it comes from a BYO enrichment
provider or from nowhere, so a sink filtered on it would select nothing at all
on most workspaces while looking like it worked.

`ocmgr sink backfill` on an organisation sink walks organisations by keyset,
five hundred a page, through the same delivery rows.

### One connection kind per package

`hubspot-companies` writes through `piece:hubspot` and `salesforce-accounts`
through `piece:salesforce` — the same connection kinds, the same installed copy
of the same piece, the same pin. An organisation mapping carries no
`integrity`, no `licence_override` and no `auth_props` of its own: one package
has one digest, and a second beside it is how two pins for it come apart. The
pin table above is therefore the whole of the repository's sink pins, in both
subjects.

## What the sweep remembers, and for how long

`sync.sweep` reads the event log for each sink once a minute and writes a
receipt per `(sink, event)` — including for an event the sink's filter threw
away, because a filtered event has to advance the scan too. A committed-event
page examines at most 500 candidates per commit across at most 1,000 commits,
then admits at most 500 candidates to topic, creation-time and receipt checks.
Receipted and unsubscribed rows count toward that outer page limit. A full
candidate page or an unfinished commit window earns another page even when
nothing is delivered. After 20 seconds the worker finishes the current page
and its enqueue; the next minute’s sweep checks every sink again.

The sink saves a watermark through completed commits and, for an unfinished
commit, the last candidate’s exact `(created_at, id)` position. These commit
in the same tenant transaction as the page’s deliveries and receipts. A restart
resumes from that position without rechecking an ever-growing receipt prefix.
A transaction that commits late receives a later sequence even if its events
have older timestamps. A topic-set change invalidates the watermark and position;
a filter, mapping-version or other eligibility-setting change invalidates the
in-commit position. Existing receipts still prevent repeated consumption.
Legacy events without a commit and events in the sweep’s own open transaction
use their separate compatibility reads; the candidate-work bound applies to
the committed-event path.

If PostgreSQL rolls back a page because of a deadlock (`40P01`), its delivery
rows, receipts, watermark and in-commit position roll back together. The worker
can try that page twice more in fresh transactions. A third deadlock fails the job. If the worker is
stopping between attempts, the next sweep picks up the page. Earlier pages
stay committed, and each page’s deliveries are enqueued only after it commits.

Selection uses the current graph in groups of at most 500 upsert targets, with
a fresh selection after an erasure, merge or dissolution. Eligibility is checked
again before delivery. Filters do not reconstruct the graph when an event was
recorded.

They are now pruned, once an hour from the same sweep, under three rules:

- **A receipt whose event produced a delivery stays.** That row is the trace of
  a copy of somebody reaching another company, and an erasure arriving next year
  is owed to whoever holds it. `sink_deliveries` itself is never touched here.
- **Everything else goes after thirty days.** The delete runs as
  `ocmgr_sweeper`, which may read five columns of that one table and delete from
  it, under a restrictive policy that refuses any row younger than thirty days.
  No tenant transaction can remove a receipt at all.
- **A pruned receipt's event is out of the scan's reach, not back in it.**
  `sinks.receipts_pruned_through` records the point before which everything is
  settled, and the sweep reads events at or after it. It is only ever advanced
  to the earlier of thirty days ago and the oldest event that sink has yet to
  consume — so an install whose worker was off for a month still delivers the
  backlog, and a month-old event is never re-decided under today's filter. A
  sink somebody has **switched off** has a backlog of exactly that kind: the
  sweep continues to read mandatory cleanup topics while its subscriptions
  wait. Those topics are `member.redacted` for people and activities,
  `organisation.dissolved` for companies, and both for analytics. Archiving
  a sink retires its subscriptions and preserves those cleanup obligations.
  Upgrading requeues a previously missed analytics dissolution when the group
  is gone, currently aliased or currently excluded, and retained event and
  delivery records identify the remote copy. Reversing an alias or exclusion
  before the upgrade preserves the active group.

One hourly run removes up to a hundred batches of a thousand receipts per
workspace, and stops after thirty seconds whichever it reaches first, because it
rides inside the per-minute sweep. A run that stops early — at either limit, or
because its worker went away — is finished by the next one: every run looks
behind the boundary again rather than assuming the last one got to the end.

One consequence is worth stating: adding a topic to a sink that has been running
for more than a month delivers that topic's events from the boundary onwards,
not from the beginning of the log. Use `ocmgr sink backfill` to write the people
who were already there. The retention itself is unaffected by that — the
boundary keeps moving, because an event behind it is one the sweep will never
read rather than one the sink has yet to decide about.

## Before you ship a CRM sink

Run the vendor probes with sandbox accounts before enabling production sinks.
There are no live credentials in the repository test suite: fake-vendor tests
prove the requests and comparisons, not what HubSpot, Salesforce or Snowflake
actually do. CF-jngdhucf remains an owner check until all three live reports pass.

Create a disabled sink against each real sandbox connection using the existing
`hubspot`, `salesforce` and `snowflake` mappings. Install its reviewed piece with
`ocmgr pieces install <mapping>`. Then run the matching sink ID:

```sh
ocmgr sink live-check <sinkId> --dry-run --json
ocmgr sink live-check <sinkId> --json
```

The first command prints only a plan: no credential resolution, vendor calls or
audit writes. The second runs the probe for that sink's vendor and prints every
request's action/props, sanitized response and `pass`/`fail`. `ok: true` and exit
0 mean all steps passed; a failed probe exits 5. Execution stops at the first
failed step. Keep the complete JSON report as release evidence; a failure includes
what ran before it. Credentials are never printed. If the restricted runner
withholds an exception body, the report says so rather than inventing a response.

- **HubSpot:** read the Contact key property, create it only after a 404, then
  read it back and require the response to carry `hasUniqueValue: true`. An
  existing property is inspected without being overwritten. Creation requires
  property-write permission; a denied read does not trigger a create. The create
  is the mapping's own `key_property_create` — the batch `sink verify` sends,
  making every `ocmgr_*` property at once. It has to be: `verify` creates only
  after a 404, so a probe that made the key property alone would leave an
  account it then found, skipped, and could never finish provisioning.
- **Salesforce:** inspect Contact metadata and require a custom, nillable,
  createable and updateable numeric field. Create a throwaway Contact with a new
  UUID external key and field value `7`, read back `7`, PATCH that field with
  JSON `null`, and require a read response explicitly containing `null`.
  The default field is `OCMGR_Activity_90d__c`; use
  `ocmgr sink live-check <sinkId> --field My_Numeric_Field__c --json` for another
  numeric custom field. A missing field, rejected insert, omitted response field
  or ignored null fails the check. No existing Contact is modified.
- **Snowflake:** invoke the first-party SQL API `upsert_row` adapter against the configured
  database/schema/table with a new UUID member key and every other mapped bind
  set to NULL, plus a fresh UUID `version` and `redacted: true` as production
  erasure writes them. Require the action's explicit `success: true`. Use a scratch
  table with all non-key columns nullable (including any extra metadata columns),
  and the same mapped column types as production. The report contains the exact
  quoted column props and a sanitized completion result. It does not yet read the row back.

These probes leave their key property, throwaway Contact or scratch row in the
sandbox. They never delete records and never insert a synthetic graph member;
`probeId` identifies their synthetic data. Each live run records
`sink.live_checked` in the tenant audit with the probe ID and outcome. They do not
verify or enable a sink automatically. The operator can inspect the retained
sandbox objects after the check.

`live-check` is a documented REST/MCP parity exception in
`packages/mcp/src/parity.ts`: it is a terminal release diagnostic that creates
synthetic vendor data and prints response evidence outside the graph's normal
read surface. Normal `sink verify` and `sink test` retain REST/CLI/MCP parity.

Organisation aliases are reversible metadata links. The canonical company keeps its organisation ID and receives the union of people on all its keys. An aliased company's existing sink copy receives `organisation.dissolved`, even at an archived or disabled sink that previously sent it. Its local ID and metadata are retained for reversal; pending upserts skip live aliases. Unlinking re-derives the separate organisation.

Organisation custom fields are available to Company/Account/warehouse mappings
as `custom.<key>` (for example `custom.plan`). Definitions must apply to
`organisation` or `both`; member-only fields never enter an organisation subject.
Use `when: always` on a mapped custom property when clearing the source value
must clear the destination. The organisation id remains the upsert key. These
are corporate assertions, never matcher evidence. No organisation segments are
introduced; save organisation list filters as sidebar views instead.

Saved tag and segment references in sink filters use stable IDs. Names supplied
on save resolve to IDs; reads retain those IDs and include current names in
`referenceLabels`. Existing name-based filters resolve lazily and are pinned
before a tag or segment is renamed, so a rename changes no sink selection.

Concurrent first Sheets verifies share a durable provisioning claim on the
connection. If creation is interrupted, verify does not create a second file.
Find “OCMGR community” in the connecting account’s Drive, set the existing id
with `ocmgr connection update <connectionId> --config '{"spreadsheet_id":"<existing-file-id>"}'`,
and run `ocmgr sink verify <sinkId> --json` again. A returned id retained before
the configuration write is reused automatically.

## Send a selection

An admin can send up to 500 chosen subjects to an enabled, verified sink:

```sh
ocmgr sink send "Accounts → HubSpot" --organisation domain:acme.io --dry-run --json
ocmgr sink send "Accounts → HubSpot" --organisation domain:acme.io --confirm --idempotency-key account-handoff-1 --json
```

Read the dry-run `plan.name`, `plan.count` and `plan.ids`, then confirm that target
and count. `--member <id> …` selects people instead; name exactly one subject list,
matching the sink. A dry run creates no deliveries, audit rows or retry receipts
and contacts no external system. Its `queued` is zero. Confirmed sends return
`queued`, `skipped` (duplicate or ineligible subjects) and `deliveryIds`; missing
or foreign subjects fail the whole request with `NOT_FOUND`. Each skipped subject
carries its resolved UUID. When an older retry receipt holds a domain or GitHub
key, the upgrade replaces that field with `unavailable` and preserves the skip
reason, queue count and delivery IDs.

The existing pieces worker picks up these durable rows on its minute sweeps
and submits `sync.deliver`. Recovery waits until a row is 30 seconds old and
takes up to 200 pending deliveries per sweep, so large selections and existing
backlogs can wait longer. Live filters, erasure, community exclusions, the
reviewed mapping and the personal-data setting still apply at delivery. Sending
has no test cooldown. A write that reaches a destination cannot be recalled.

REST uses `POST /v1/sinks/{id}/send`; MCP uses `send_to_sink`, with `dry_run` and
`confirm` corresponding to the CLI flags. Pass `event_id` (`--event-id`) for an
event-driven send, and add `idempotency_key` to separate workflows for that event.
Completed retries return the first result for 30 days, even if the selection
changes, with `replayed` and `input_differed`. Delivery rows additionally keep a
hashed, principal-scoped key per sink and subject to prevent duplicate enqueueing
after receipt expiry. Raw retry keys and personal properties are never stored in
these rows. The `sink.send_requested` audit names the actor and delivery ids.

TODO (section 7.14, Phase 2 screen 07): the Send to CRM dialog must show the target
and count before passing `confirm: true`; B15 supplies the backend contract only.

### Snowflake failure diagnostics

A failed Snowflake delivery retains a bounded transport diagnostic in its error
reason, available in the delivery view, REST, CLI and MCP. It records the failure
category (for example timeout or failed), submission versus polling, the stage
(preparation, submission, response reading/decoding, or polling), HTTP status when
received, a numeric provider code and SQL state when valid, and whether a statement
handle was present and valid. It never retains the handle itself, provider messages,
SQL, bindings, URLs or credentials. Retry failures also write this projection to
the worker log. These fields explain where a request stopped; they do not change
its retry classification or prove that a statement committed.

## Analytics: Amplitude

The `amplitude` mapping is an **analytics** sink with an **activity** subject.
It uses the same sink delivery log and `sync.*` jobs as CRM and warehouse
sinks. A reviewed host adapter calls fixed US or EU endpoints through pinned
egress; no Activepieces package or vendor SDK is installed. Its write-only
connection kind is `amplitude`. Store `apiKey` and `secretKey` in the vault via
connection setup; the secret key is used only for the User Privacy API.

Activities become events such as `Community: GitHub issue opened`, with the
original occurrence time in milliseconds. Properties contain the source,
connection ID, safe source locator/container, activity tags, `ocmgr_member_id`
and `ocmgr_activity_id`. Arbitrary payload fields and message text never leave.
Titles are off unless `include_titles: true` **and** the workspace's
`events_include_personal_data` switch is on. Team and classified bots are
excluded from users, events and groups. Segment and saved filters select the
member whose activity is sent.

The sink's `config.user_key` chooses the analytics `user_id`:

| Choice | Behavior |
|---|---|
| `verified_email` (default) | Sends the verified primary email, lowercased unless `lowercase_email: false`. Requires **Include personal data in events** (`events_include_personal_data`) to be on when creating, updating or enabling the sink. |
| `member_id` | Uses the OCMGR UUID; product analytics must use that same ID to join the events. |
| `custom_field:<key>` | Uses the member's custom field value. Choose a field holding your product's stable user ID. An ID containing `@` requires **Include personal data in events**, including its first delivery. |

Missing, invalid or shorter-than-five-character keys produce a skipped delivery
with a reason. `missing_key: member_id` explicitly chooses a UUID fallback.
The first attempted user ID is reserved in delivery history and reused even
when an email or custom field changes. Ambiguous attempts retain that ID too.
The survivor keeps its own ID after a merge; the losing ID receives
`ocmgr_merged_into` with the survivor's member UUID. Old events stay under their
original user. `ocmgr_member_id` is always included in identify properties.
Email keys are an analytics-only exception to the CRM identity rule: they let
these events join product data already keyed by email, without asking a CRM
to merge records.

Member changes identify users. Segment entry and departure replace the
`ocmgr_segments` array with current segment names. `segment_events: true`
additionally sends `Community: Segment entered` / `Community: Segment left`
events; it is off by default. When a previously sent member leaves the segment
that selects the sink's audience, the identify clears `ocmgr_segments` on the
existing analytics ID. The optional departure event names that segment. Further
profile and segment updates resume if the member re-enters the audience.
Identify precedes a member's first activity.

`groups: true` enables organisation group identifies and event associations.
It requires Amplitude's paid **Accounts** add-on; leave it off otherwise.
The default group type is `ocmgr_organisation` (override with `group_type`),
the group value is the organisation UUID, and properties contain its name,
domain and community headcount. At most ten groups accompany an event.
Once a group delivery has been attempted, changing its type requires a new sink
so cleanup can still address the original group. Cleanup removes the previously
sent name and domain and sets the count to zero. PostHog displays the opaque
group ID when clearing its name. For groups already retired by an older version,
remove any retained identifying labels in the destination, including under any
previous group type.

### Verify, preview, then backfill

`ocmgr connection setup amplitude --json` describes the two project keys and
`region: us | eu`. `ocmgr sink verify <sink> --json` validates both keys with a
privacy status GET for today through today; it creates no probe user and
requests no deletion. Choose the same region as the Amplitude project.

```sh
ocmgr sink create 'Community analytics' --mapping amplitude \
  --connection <connectionId> --config '{"user_key":"member_id"}' --json
ocmgr sink show <sinkId> --json
ocmgr sink verify <sinkId> --json
ocmgr sink update <sinkId> --enable --json
ocmgr sink backfill <sinkId> --preview --json
# Read preview.users, preview.events and preview.groups before starting.
ocmgr sink backfill <sinkId> --json
ocmgr sink show <sinkId> --json
ocmgr sink deliveries --sink <sinkId> --json
```

`--dry-run` also previews. REST uses
`POST /v1/sinks/{id}/backfill` with `{"preview":true}`; MCP uses
`backfill_sink` with `preview:true`. Preview does not start a walk or write
receipts. Counts reflect the current audience and usable keys; concurrent graph
changes can change the eventual count. Already-recorded activities are excluded.

Backfill identifies all selected users, optionally identifies groups, then
walks activities by `(occurred_at, id)`, oldest first, through the Batch API.
It reads activity rows directly, including silent migrations and history that
was never published on the event log. Each page drains before the next phase;
streaming resumes when the walk completes. Backfill delivery rows carry
`usage_backfill: true` and remain free under ADR 0034. Live analytics rows
explicitly carry `false` so derived delivery IDs cannot misclassify them as
backfill in usage rollups.

HTTP V2 and Batch requests contain at most 2,000 events, stay below 1 MB / 20 MB,
and split on HTTP 413. Identify batches use a conservative 100 users because
Amplitude documents no limit; group identify uses at most 1,024 and 1 MB.
Retries retain the insert ID derived from `(sink ID, activity ID)` and the
one-per-activity delivery row. Amplitude's insert-ID deduplication lasts seven
days per device; an ambiguous retry outside that window can duplicate an event.
Rate limits persist retry deadlines, including the rolling daily user quota.
Per-event 400 rejections retain individual reasons without retaining vendor
error prose or credentials.

### Erasure is asynchronous

After upgrading, use `ocmgr sink retry <deliveryId> --json` for an Amplitude erasure previously skipped with `Amplitude request refused (400)`. The next sweep submits the original deletion and records its vendor receipt, even for a disabled or archived sink.

Every sink that may have sent a member owes deletion, even when disabled or
archived. Erasure follows membership history under every sticky user ID that
sink sent for the person, including merged-away IDs. `member_id` keys request
vendor deletion automatically. **Every non-`member_id` key, including verified
email and custom-field keys, waits for an admin to confirm.** The held delivery
stays pending without expiry or retries, with `lastError: awaiting_admin_confirmation`,
`deletion.state: awaiting_admin_confirmation` and the exact IDs in
`deletion.confirmation.userIds`. It remains in pending/held counts, including
when the sink is disabled or archived. No new data may be sent under those IDs.

Confirming asks Amplitude to delete everything it holds for this user ID,
including your own product data that OCMGR never sent. Close instead if you
only want OCMGR to stop sending.

In Settings → Sinks → Held erasures, review the IDs and choose **Confirm vendor
deletion…** or **Close erasure…**, supplying a non-personal reason. The terminal
operator can use the same existing command with an explicit action:

```sh
ocmgr sink deliveries --sink <sinkId> --held-erasures --json
ocmgr sink close-erasure <deliveryId> --action confirm_vendor_deletion --json
ocmgr sink close-erasure <deliveryId> --action confirm_vendor_deletion --confirm --reason "TICKET-123" --json
ocmgr sink deliveries --sink <sinkId> --json
```

The proof command shows the released delivery as `confirmed`, then `requested`
once a worker sends it. `confirmation.confirmedAt` records approval and the
reviewed IDs stay on the delivery through chunk retries. REST and MCP use
`close_sink_erasure` with `action: "confirm_vendor_deletion"`, `confirm: true`
and `reason`; both require admin scope. Confirmation is idempotent and writes
one `sink.erasure_confirmed` audit row with the actor and reason. The direct
CLI records the terminal operator. Default `action: close` sends no vendor
deletion and records `sink.erasure_closed`; it also requires a reason.
A reconnect or verify never grants approval. Already accepted chunks retain
their receipts if an older partial delivery is held for confirmation.

After confirmation (or automatically for member-ID keys), OCMGR uses the
GA User Privacy v1 API. It accepts up to 100 IDs per call, with one call per
second per connection. It returns a scheduled **day**, not a job ID.

Delivery reads expose `deletion.state: requested`, `days` (every scheduled day),
`day` (the earliest, when supplied), `userIds` and `vendorStatus`. Status is
normalized to `staging`, `submitted`, `done` or `unknown`. A successful HTTP 200
with an unfamiliar or empty body is an accepted request with unknown status,
not a reason to POST it again. A delivery marked `sent` confirms that all its
IDs were requested; it does **not** mean erasure is complete. More than 100 IDs
are requested in chunks: each accepted chunk is committed in the delivery
receipt before the next attempt, respecting the persisted one-call-per-second
budget. A pending delivery with a receipt still has IDs left to request.

**Status is a snapshot at request time.** Delivery reads and `sink verify` do
not refresh existing receipts. To check current status in Amplitude, use its
User Privacy v1 status endpoint with the same project's API key and secret key
in HTTP Basic authentication (keep both out of logs and reports):

- US: `GET https://amplitude.com/api/2/deletions/users?start_day=YYYY-MM-DD&end_day=YYYY-MM-DD`
- EU: `GET https://analytics.eu.amplitude.com/api/2/deletions/users?start_day=YYYY-MM-DD&end_day=YYYY-MM-DD`

Use the receipt's earliest/latest `days` as the range; split ranges longer than
six months. Read the returned jobs for the relevant project and days. Report
`status: done` as “vendor reports done”, with `active_scrub_done_date` when
present. If the accepted receipt supplied no day, check the project's privacy
requests in Amplitude before requesting deletion again; OCMGR does not invent
a schedule or poll an unknown job. Amplitude stages and submits the request
before processing it, and backup removal can take up to 30 days. Deletion does
not itself prevent ingestion; OCMGR fences erased members and IDs with owed
deletion from later sends.
The beta v2 API needs an organisation-level key and is not used here.

## Analytics user IDs and erasure scope (all four vendors)

Amplitude, Segment, Mixpanel and PostHog share the analytics sink controls:
`config.user_key` is `verified_email`, `member_id` or `custom_field:<key>`;
`missing_key` defaults to `skip` and can explicitly fall back to `member_id`.
The first user ID is sticky. Verified email requires
`events_include_personal_data`; titles additionally require `include_titles`.
Message text never travels. Team and classified bots are excluded. Current
segment membership is the `ocmgr_segments` property, with optional entry/exit
events. Merges set `ocmgr_merged_into` on the loser; they do not alias users or
rewrite old events. Groups default off.

**Email and custom-field keys (every non-`member_id` key) hold erasure for admin
confirmation; `member_id` keys request deletion automatically only when every
reserved ID matches the member's UUID.** Changing the configuration leaves
historical email and product IDs subject to confirmation. No vendor call
or deletion budget is spent while held. The delivery remains
`awaiting_admin_confirmation` with exact `deletion.confirmation.userIds`, even
when the sink is disabled or archived. Review those IDs, preview
`close_sink_erasure` with `action: confirm_vendor_deletion`, then confirm with
a non-personal reason to release the vendor request. Default `action: close`
stops sending without requesting deletion. Verification and reconnects never
approve deletion; the [erasure commands above](#erasure-is-asynchronous) apply
to all four vendors.

Confirming asks the selected vendor to delete everything it holds for this
user ID, including your own product data that OCMGR never sent. Choose
`member_id` for an OCMGR-specific identity, accepting that it will not join your
existing product user. After confirmation (or automatically for member-ID
keys), deletion receipts mean REQUESTED, not finished.

All adapters use the same preview and phased keyset backfill: identify users,
optional groups, then activities oldest-first. Each page batches requests and
records outcomes per row. Preview writes nothing; backfill is free under ADR
0034. A credential refusal holds delivery until repaired and verified; 429
keeps work pending, and erasure is never dropped for a quota limit.

## Segment analytics

OCMGR is a **source** in your Segment workspace. Create a write-only `segment`
connection with vault credentials `writeKey` and `publicApiToken`, and config
`region: us|eu`. Use mapping `segment`. US tracking goes to
`https://api.segment.io/v1`, EU to `https://events.eu1.segmentapis.com/v1`.
EU write keys work only on the EU host; Segment rejects wrong-region data.
Authentication is Basic with the write key as username and an empty password
(the encoded value includes the trailing colon). JSON `/batch` carries track,
identify and group calls, ISO timestamps and deterministic UUID message IDs
under 100 characters. Calls/events are capped below 32 KB, batches below
500 KB and at 2,500 events; larger batches can return 200 while rejecting events.
Segment recommends no more than 1,000 requests/s per workspace. 429 honours
`Retry-After` and `X-RateLimit-Reset`; connection cooldowns survive restarts.

**A delivery receipt means “Segment accepted the request”.** Segment returns
200 for nearly all errors other than oversize payloads and invalid JSON; no
per-event acceptance mapping is possible. Groups need no paid Segment add-on,
but remain off by default. Organisation-only group updates use the fixed
`ocmgr_group_setup` user because Segment requires a user or anonymous ID.

Email/custom-field erasures wait for admin confirmation; member-ID erasures
run automatically. Confirming asks Segment to delete everything it holds for
this user ID, including your own product data that OCMGR never sent. Close
instead if you only want OCMGR to stop sending. After confirmation (or
automatically for member-ID keys), the following deletion API is used.

Deletion uses the Public API Bearer token, `POST /regulations` with
`subjectType: USER_ID`, up to 5,000 subject IDs. `regulationType: DELETE_ONLY`
(the default connection setting) deletes within Segment and forwards to
destinations that support deletion; `DELETE_INTERNAL` deletes in Segment only.
The receipt stores `data.regulateId`. Status is `GET /regulations/{regulateId}`:
INITIALIZED, INVALID, NOT_SUPPORTED, RUNNING, PARTIAL_SUCCESS, FAILED or FINISHED.
The host is `https://api.segmentapis.com`; the EU host
`https://eu1.api.segmentapis.com` **needs a live check before release**.
The API limit is 600 requests/minute and the workspace quota is 110,000 users
per month. Quota refusals remain owed and retry later.

`sink verify` makes only `GET /regulations?pagination.count=1`. It proves Public
API access; **the write key cannot be verified without sending data**.

```sh
ocmgr connection setup segment --json
ocmgr connection show <connectionId> --json
ocmgr sink create 'Segment community' --mapping segment --connection <connectionId> --config '{"user_key":"member_id"}' --json
ocmgr sink show <sinkId> --json
ocmgr sink verify <sinkId> --json
ocmgr sink show <sinkId> --json
ocmgr sink backfill <sinkId> --preview --json
```

## Mixpanel analytics

Use a write-only `mixpanel` connection and mapping `mixpanel`. Vault credentials
are `projectToken` and `gdprToken` (GDPR OAuth token); config `region` is `us`,
`eu` or `in`. Ingestion hosts are `https://api.mixpanel.com`,
`https://api-eu.mixpanel.com` and `https://api-in.mixpanel.com`. Both streaming
and backfill use `/import?strict=1` with Basic `projectToken:` and no project_id.
`/track` is not used because it only accepts the last five days.

Import sends JSON arrays with millisecond time, distinct_id and UUID $insert_id
(36 bytes, alphanumeric/hyphens). Deduplication uses event, time, distinct_id
and $insert_id. Dates before 1971 or more than an hour ahead are skipped.
Requests hold at most 2,000 events and less than 10 MB, each event below 1 MB
and 255 properties. OCMGR property strings are truncated to 255 characters.
Reserved distinct IDs (including anon, anonymous, null, none, undefined,
unknown, 0, -1, true, false, [], {}, n/a, na, nil, <nil> and the zero UUID)
are missing keys and follow the configured skip/fallback choice.

Strict import 400 can mean **valid events in the same request were ingested**.
Only `failed_records[].index` rows are skipped; other rows are marked sent.
Both `$insert_id` and `insert_id` response spellings are tolerated; row indices
are authoritative. 400 is not retried. 413 splits batches; 401 holds credentials.
429 and 502/503 retry with exponential delays starting at 2 seconds, capped at
60 seconds, plus 1–5 seconds of jitter. The project limit is approximately
2 GB/minute or 30,000 events/second.

Profiles use `/engage?strict=1&ip=0`, arrays of $set updates and separate $unset
updates, at most 2,000 updates and 1 MB each, without gzip. Strict response
errors are inspected even on HTTP 200. Groups use `/groups?strict=1`.
**Register `ocmgr_organisation` (or your configured `group_type`) as a group key
in project settings before enabling groups. Group Analytics is a paid add-on.**
Events carry the group key as a property; if several organisations apply, the
first in stable ID order is used.

Email/custom-field erasures wait for admin confirmation; member-ID erasures
run automatically. Confirming asks Mixpanel to delete everything it holds for
this user ID, including your own product data that OCMGR never sent. Close
instead if you only want OCMGR to stop sending. After confirmation (or
automatically for member-ID keys), the following deletion API is used.

GDPR v3 uses `https://mixpanel.com/api/app`, `https://eu.mixpanel.com/api/app`
or `https://in.mixpanel.com/api/app`. POST
`/data-deletions/v3.0/?token=<project token>` with Bearer GDPR OAuth token,
`distinct_ids` and `compliance_type: GDPR`; at most 1,999 IDs/request. Receipts
accept results.task_id or tracking_id in a results object/array. GET the same
path followed by the receipt ID for PENDING, STAGING, STARTED, SUCCESS, FAILURE,
REVOKED, NOT_FOUND or UNKNOWN. The persisted connection budget is one request
per second; completion can take 30 days.

`sink verify` GETs status for the fixed nonexistent task UUID
`00000000-0000-4000-8000-000000000000`. It proves access to the GDPR endpoint;
the verifier recognizes both the structured NOT_FOUND status and the HTTP 404
error “Could not find task matching given task id” returned by the EU API. Other
404 responses fail verification. The check creates no
data and does not prove that ingestion will accept the project token.

```sh
ocmgr connection setup mixpanel --json
ocmgr connection show <connectionId> --json
ocmgr sink create 'Mixpanel community' --mapping mixpanel --connection <connectionId> --config '{"user_key":"member_id"}' --json
ocmgr sink show <sinkId> --json
ocmgr sink verify <sinkId> --json
ocmgr sink show <sinkId> --json
ocmgr sink backfill <sinkId> --preview --json
```

## PostHog analytics

Use mapping `posthog` and the separate write-only **`posthog-analytics`**
connection. The existing `piece:posthog` connection ingests product activity;
its credentials do not replace this capture/deletion contract. Store
`projectApiKey` (`phc_…`) and `personalApiKey` in the vault. Set `projectId` and
`region: us|eu|custom`; custom requires `host`, an HTTPS origin without path,
query or credentials. All HTTP goes through `@ocmgr/egress`; hosted policy
refuses private addresses, including after DNS resolution.

Capture uses `https://us.i.posthog.com` or `https://eu.i.posthog.com`, or the
custom host, with `/batch/`. The JSON body holds api_key, historical_migration
(true for backfill) and events with ISO timestamp and deterministic UUID.
Bodies stay below 20 MB. PostHog documents no event count limit; **OCMGR caps
batches at 1,000**. Missing names/IDs are rejected locally because PostHog
silently drops them with 200. IDs longer than 200 characters count as missing,
rather than allowing PostHog to truncate them into another user's key.
**PostHog does not document deduplication on UUID; local (sink, activity)
uniqueness is the real guarantee.** An ambiguous network retry can duplicate
an event at the vendor.

Person updates are `$identify` with $set/$unset; no `$create_alias` is sent.
Groups use $groups on events and `$groupidentify` with type, key and name.
One key per group type is sent (first organisation in stable ID order), with
at most five types; group type/key are limited to 400 characters. Group
Analytics is a paid add-on and stays off by default.

Email/custom-field erasures wait for admin confirmation; member-ID erasures
run automatically. Confirming asks PostHog to delete everything it holds for
this user ID, including your own product data that OCMGR never sent. Close
instead if you only want OCMGR to stop sending. After confirmation (or
automatically for member-ID keys), the following deletion API is used.

The private API host is `https://us.posthog.com` / `https://eu.posthog.com`,
or the configured self-hosted origin. Deletion POSTs
`/api/projects/{projectId}/persons/bulk_delete/`, with Bearer personal API key
(scope `person:write`), distinct_ids (at most 1,000) and delete_events:true.
A 202 receipt's persons_queued_for_deletion is the success signal. If
persons_found is zero with no deletion_errors, OCMGR records a REQUESTED
receipt with vendorStatus `not_found` and stops retrying those IDs. Nonempty
deletion_errors or persons found but not queued leave erasure owed and visible.
For partial responses, the receipt retains the latest response's counts with
vendorStatus `partially_queued`. The documented response has no per-distinct-ID
success list, and multiple IDs may identify one person, so counts cannot tell
OCMGR which IDs succeeded. The whole affected chunk is retried; previously
accepted chunks are excluded. Only acknowledged IDs enter the receipt's
userIds. No request ID is returned. Deletion is asynchronous, in off-peak
batches. The read status endpoint is
`/api/projects/{projectId}/persons/deletion_status/?status=all&person_uuid=<uuid>`
(scope `person:read`), returning person_uuid, created_at, status and
delete_verified_at. The request receipt does not supply a person UUID for
polling; OCMGR does not invent one or claim completion.

`sink verify` reads `/api/projects/{projectId}/persons/?limit=1` with the
personal key, discarding person data. It proves project read access, not
capture-key validity or write scope. Configure both person:read and
person:write for deletion and verification.

```sh
ocmgr connection setup posthog-analytics --json
ocmgr connection show <connectionId> --json
ocmgr sink create 'PostHog community' --mapping posthog --connection <connectionId> --config '{"user_key":"member_id"}' --json
ocmgr sink show <sinkId> --json
ocmgr sink verify <sinkId> --json
ocmgr sink show <sinkId> --json
ocmgr sink backfill <sinkId> --preview --json
```

## Activity warehouse tables and BigQuery (PR 3)

Choose `postgres-activities`, `snowflake-activities`, `s3-activities` or
`bigquery-activities` under Warehouse in Settings → Sinks. Google Sheets does
not support activity rows. Member filters and segments select whose activities
travel; staff and classified bots are excluded. Preview reports
`preview.events`: **this will send M activity rows**. Backfill walks activities
oldest-first by `(occurred_at, id)`, including silent historical imports. Each
warehouse page has at most 100 rows and uses one parameterised statement where
SQL is available. Backfill is free under ADR 0034. Streaming reads
`activity.created` through `sync.sweep`.

The shared columns are `activity_id` (key), `member_id`, `version` (event ID),
`occurred_at` (timestamp), `type`, `event_name`, `source`, `connection_id`,
`container`, `ref`, `url`, `tags`, `title`, `organisation_ids` and `redacted`.
SQL stores arrays as JSON text; S3 keeps native JSON arrays. Locators use the
same conservative rules as analytics. The renderer accepts repository and channel references and reviewed repository, article, discussion, post and event URL shapes. It omits unrecognised routes, profile URLs, encoded paths, URLs with credentials and URLs with query strings. `title` is null unless the sink sets
`include_titles: true` **and** `events_include_personal_data` is on. Turning
either off makes subsequent titles null. Message text is never sent, and a
mapping naming it is refused at load.

Activity rows are upserted on `activity_id`, so streaming, replay and backfill
converge. Erasure queues a durable redact delivery for each activity the erased
accounts sent to the warehouse, including attempted writes and archived sinks.
Retry resets the attempt budget. An interrupted write or an earlier attempt
recorded in the retry audit still counts when selecting copies for erasure.
A row can also carry organisation IDs from a member who briefly held those
accounts. It receives a tombstone if its delivery overlapped that membership.
Rows from the holder's other accounts sent before the merge or after the split
keep their history. If another source holds a copy of an erased account, the
first erasure of that copy closes its membership window. Later activity from
the holder’s remaining accounts survives a delayed sweep or repeat erasure.
Tombstones retain `activity_id`, `member_id`, `occurred_at`
and published event types. A source-defined type becomes `redacted` and its
event name becomes `Community: Redacted`. Tombstones clear `title`,
`container`, `ref`, `url`, `tags` and `organisation_ids`, and set
`redacted = true`. The original activity delivery stays in the history; the
redact receipt's `farId` is the activity key. Bounded 500-receipt selection
batches prevent building an unbounded insert. Inspect and retry through
`ocmgr sink deliveries` and `ocmgr sink retry` as for member erasures.
If an earlier release delivered a tombstone that still contains a custom
event type, repeat the reviewed `ocmgr members redact <memberId>` procedure.
The next sink sweep scrubs the retained receipt and queues a corrective
tombstone with a new delivery sequence for downstream readers.
The admin-confirmation hold applies only to analytics sinks; warehouse activity
tombstones run automatically because they blank OCMGR’s own rows keyed on OCMGR
IDs and touch no customer product data.

Merges never rewrite existing activity keys or member IDs. New rows use the
survivor's member ID. Keep the members table alongside activities to interpret
member identity history; existing member warehouse merge behavior is unchanged.
S3 writes one immutable gzipped JSONL object per delivery under the existing
`sink=…/dt=…/<delivery-id>.jsonl.gz` layout. Erasure writes a new object, never
deletes or overwrites an old object. Materialisers must choose the greatest
`delivery_sequence` per `activity_id`, apply tombstones and remove personal
columns from their own stored copies.

### Prepare Postgres or Snowflake

Set `activities_table` on the connection to override `ocmgr_activities`
(`OCMGR_ACTIVITIES` for Snowflake). Member, organisation and activity mappings
on one connection must target separate tables. Verify checks every activity
column without changing an existing table. Create this Postgres table first:

```sql
CREATE TABLE public.ocmgr_activities (
  activity_id text PRIMARY KEY, member_id text, version text,
  occurred_at timestamptz, type text, event_name text, source text,
  connection_id text, container text, ref text, url text, tags text,
  title text, organisation_ids text, redacted boolean
);
```

For Snowflake, in the configured database/schema, use:

```sql
CREATE TABLE OCMGR_ACTIVITIES (
  ACTIVITY_ID VARCHAR NOT NULL, MEMBER_ID VARCHAR, VERSION VARCHAR,
  OCCURRED_AT TIMESTAMP_TZ, TYPE VARCHAR, EVENT_NAME VARCHAR, SOURCE VARCHAR,
  CONNECTION_ID VARCHAR, CONTAINER VARCHAR, REF VARCHAR, URL VARCHAR,
  TAGS VARCHAR, TITLE VARCHAR, ORGANISATION_IDS VARCHAR, REDACTED BOOLEAN,
  UNIQUE (ACTIVITY_ID)
);
```

Use the same table grants as the existing member mapping and run
`ocmgr sink verify <sinkId> --json` before enabling or backfilling.

### BigQuery and Looker Studio

The connection kind is `bigquery`, a reviewed host adapter. The npm registry
was unreachable during this change, so the available
`@activepieces/piece-google-bigquery@0.1.3` could not be integrity/licence/lockfile
reviewed here. It is not installed or executed. No Google SDK is installed.
All requests use pinned egress. `serviceAccountJson` lives only in the vault;
it must parse as a service account with `client_email` and `private_key`.
RS256 JWT assertions exchange for short-lived access tokens cached only in
memory per connection and key, never persisted or logged.

1. Create a BigQuery dataset and service account. Grant the service account
   `roles/bigquery.dataEditor` on the dataset and `roles/bigquery.jobUser` on the
   project. Enable the BigQuery API. Store the service account JSON key using
   connection setup's secure secret input.
2. Run `ocmgr connection setup bigquery --json`. Create a `bigquery` connection
   with `projectId`, `dataset`, and `location` (`US`, `EU`, or the dataset's
   region). The table defaults are `ocmgr_members`, `ocmgr_organisations` and
   `ocmgr_activities`, overridden by `table`, `organisations_table`, and
   `activities_table`. The key is `--secret serviceAccountJson=<service-account-json>`;
   supply the actual value through secure input, never a report or shell history.
3. Create sinks with mappings `bigquery`, `bigquery-organisations` and
   `bigquery-activities`. Run `ocmgr sink verify <sinkId> --json` for each.
   Verification reads tables.get, creates a missing table with tables.insert,
   and refuses an incompatible existing schema with a repair hint. It never
   alters a table. Connection verification checks the members table.
4. Enable the chosen sinks, run `ocmgr sink backfill <sinkId> --preview --json`,
   then `ocmgr sink backfill <sinkId> --json`. Inspect
   `ocmgr sink deliveries --sink <sinkId> --json` to prove delivery.
5. In Looker Studio, create a data source using the BigQuery connector. Select
   the project, dataset and table. Chart `ocmgr_activities` for activity over
   time, `ocmgr_members` for people, or `ocmgr_organisations` for companies.
   With the default **Owner's credentials**, only the data source owner needs
   `roles/bigquery.dataViewer` on the dataset and `roles/bigquery.jobUser` on the
   project; report viewers do not each need those BigQuery roles. Viewer's
   credentials are a different access model.

A weekly active-member chart can use this BigQuery custom query (substitute
only your project and dataset):

```sql
SELECT TIMESTAMP_TRUNC(occurred_at, WEEK(MONDAY), 'UTC') AS week,
       COUNT(DISTINCT member_id) AS weekly_active_members
FROM `YOUR_PROJECT.YOUR_DATASET.ocmgr_activities`
WHERE NOT COALESCE(redacted, FALSE)
GROUP BY week
ORDER BY week;
```

BigQuery writes a Standard SQL MERGE with typed parameters and at most 100
activity rows per batch. Before submission the worker records the job ID,
location and a fingerprint of the selected rows. A later write to the same
table, including an erasure, waits until BigQuery reports the previous job
as `DONE`. A worker that lost the submission response asks for the original
job ID. If a different write is waiting and the job cannot be found, the
worker reserves that ID with `SELECT 1` so a delayed submission cannot write
later. The stored record contains no SQL, parameter values or credentials.
If credentials change, restore access to the prior job on its original
connection when the deliveries view reports that it cannot be settled.

On upgrade, a table previously used by the older adapter is checked once
under each connection that wrote it. The check reads that service account's
active jobs for a matching MERGE. New tables skip this check. If an earlier
submission is unresolved and the connection could have changed credentials
since that delivery, writes wait until eight days after the last possible
submission with the old credentials. This covers up to 48 hours of query
queueing, seven hours of DML queueing and six hours of execution for each
of three attempts. Check `ocmgr sink deliveries --status pending --json`
for the wait. A settled single-attempt delivery alone causes no such wait.
[BigQuery queue configuration](https://docs.cloud.google.com/bigquery/docs/default-configuration)
and [BigQuery limits](https://docs.cloud.google.com/bigquery/quotas) document these bounds.
