# HubSpot enrichment readback

OCMGR reads contacts and companies that already exist in HubSpot, including properties filled by Data Enrichment, a person or another integration. It does not create CRM records or initiate paid enrichment. Standard HubSpot enrichment requires eligible business emails; personal-email members may remain unenriched. See [HubSpot eligibility](https://knowledge.hubspot.com/records/enrich-your-contact-and-company-data).

## Connect and verify

Add both `crm.objects.contacts.read` and `crm.objects.companies.read` to your HubSpot OAuth app as required scopes. Existing installations must reconnect to grant company reads. For a HubSpot **sink** (docs/sinks.md), also add `crm.objects.contacts.write`, `crm.schemas.contacts.write`, `crm.objects.companies.write` and `crm.schemas.companies.write` as **optional** scopes: OCMGR requests them as HubSpot `optional_scope`s only when the connection already has a sink or `connection connect --for sinks` explicitly requests them. For an existing installation, enable the new optional scopes under HubSpot Connected Apps → Approved apps → Manage access → Data Permissions, save, then reconnect; otherwise the consent page locks them off. A plain source connect requests reads only, and `ocmgr sink verify` names any the connection was not granted. Credentials use the existing vault and connection flow:

```sh
ocmgr connection setup piece:hubspot --json
ocmgr connection connect <connectionId> --json
ocmgr connection verify <connectionId> --json
ocmgr ingest <connectionId> --json
ocmgr crm list --connection <connectionId> --type company --include-data --json
ocmgr crm list --member <memberId> --include-data --json
```

The explicit backfill pages all contacts, then companies. `ocmgr ingest` resumes its saved cursor. A running worker performs independent reconciliation every 15 minutes; run `ocmgr jobs ls --json` and `ocmgr connection show <connectionId> --json` to inspect health. The first worker cycle and then a daily cycle use a full paged read. Incremental cycles search source modification times, overlap the previous day and end one minute before their start to allow indexing. Sorted object-ID keyset pages avoid the CRM Search offset ceiling. A page and its durable checkpoint commit together. Failed permissions, throttling, malformed/truncated responses and repeated cursors fail collection visibly.

HubSpot search indexing and source edits are not a snapshot guarantee. Daily reconciliation recovers values that fall outside the overlap. Source deletion/merge events are refused for review rather than deleting OCMGR observations or applying irreversible grouping changes. The full list reads active records and does not infer deletions from missing rows.

### On an instance with its own HubSpot app

When the instance sets the three `OCMGR_HUBSPOT_APP_*` variables (ADR 0026's 2026-11-12 amendment), a HubSpot connection created without client credentials of its own needs no app: the connection link goes straight to HubSpot's consent screen for that public app. The callback binds the connection to the account HubSpot authorised (`hubspotPortalId`) and stores its tokens with a grant tied to this connection and that account, never the app's client ID or secret. Token refreshes supply the instance's client credentials only while the grant matches. Webhooks arrive at the shared `/webhooks/hubspot/app`, signed with HubSpot's v3 signature and routed by portal, so there is no webhook URL to prepare. One HubSpot account feeds one connection at a time. HubSpot sends no uninstall notice: uninstalling the app shows up at the connection's next token refresh, which marks it `needs_reauth` and releases the account. To use an app of your own instead, create the connection with `"app": "customer"` in its config and add `clientId` and `clientSecret`.

## Fields and mappings

Defaults:

| OCMGR contact field | HubSpot property |
|---|---|
| email, firstName, lastName | email, firstname, lastname |
| company, title | company, jobtitle |
| city, state, country | city, state, country |
| linkedin | hs_linkedin_url |
| role, seniority, subRole | hs_role, hs_seniority, hs_sub_role |

Company defaults: `name`, `domain`, `industry`, `numberofemployees` (employees), `city`, `state`, `country`, `linkedin_company_page` (linkedin), and `website`.

Property availability varies by account. The latest source facts report `missingProperties` explicitly; a missing field does not mean the person has no role. Multiple association labels for the same company appear once in the contact's company IDs. Map custom enrichment output properties by their **internal names**. In Sources → HubSpot → Settings, expand **Contact properties** or **Company properties**, change the required fields, then **Save and verify**. Blank fields restore the standard properties. Run an import to refresh facts; this does not change destination mappings. The same configuration is available through REST, MCP and CLI:

```sh
ocmgr connection update <connectionId> --config '{"hubspotProperties":{"contact":{"role":"community_role","seniority":"job_seniority"},"company":{"employees":"enriched_employee_count"}}}' --json
ocmgr connection verify <connectionId> --json
ocmgr ingest <connectionId> --cursor null --json
```

Unspecified mappings retain their defaults. To discover defaults, run `ocmgr connection discover <connectionId> --json`. Use the connection update command above to change mappings; Sources shows imported HubSpot facts for each connection. Company associations are source-reported links, not proof of employment. Paginated associations are read completely; excessive or invalid responses fail the page.

## Webhooks and recovery

Set `hubspotPortalId` to the account ID in your HubSpot URL and configure the existing secret webhook destination. The portal id binds the connection's contact and company ids to one HubSpot account, so it can be set once and then not changed or cleared (the update is refused with `USAGE`; create a new connection for another portal, CF-likdizza):

```sh
ocmgr connection update <connectionId> --config '{"hubspotPortalId":"123456"}' --json
ocmgr connection webhook <connectionId> --json
ocmgr inbound list --connection <connectionId> --json
```

**Prepare webhook** generates and vaults a missing OCMGR URL secret for older HubSpot connections without rotating existing secrets or changing OAuth credentials. A dry run does not generate or store anything.

Use the webhook setup instructions in [pieces setup](pieces.md) to register the destination in your HubSpot app. Subscribe to contact/company creation and property changes, plus contact association changes. Property-change subscriptions must name each property you map; there is no catch-all last-modified subscription. The receiver checks the configured portal ID and re-reads the current record, so delayed notifications cannot overwrite newer data with their old payload. Contact/company association changes refresh the contact's company links. Other documented association types, such as contact-to-deal or contact-to-contact, are ignored without blocking relevant notifications in the same batch. Unknown event or association types remain visible failures. Existing gateway authentication, retention, retries and replay apply. New HubSpot receipts retain only record and event references; property values from webhook payloads are discarded before storage.

## Read and interpret

`GET /v1/crm`, `ocmgr crm list` and MCP `list_crm_assertions` share the same Zod schemas. They accept connection, member, object type, source record ID and exact company domain filters. Default reads return IDs and dates; `includeData=true` / `--include-data` opts into property values, company IDs, missing-field reports and property provenance. Follow `nextCursor` to page.

The member Profile card and organisation About tab load CRM assertions only after **Show all HubSpot fields** opens. Modeled fields then appear as value rows with HubSpot/date provenance; other fields stay inside the disclosure. The field count appears after loading, with `+` while more pages remain. Associated company facts stay in the disclosure on a member, rather than becoming that person’s profile. The connection screen retains **HubSpot source facts**. Organisation facts use an exact domain match. Unmatched companies remain available on the connection view and through CRM reads. Headcounts and industry remain HubSpot assertions; they do not replace OCMGR's derived organization membership counts.

Snapshots retain the HubSpot record ID, source update time, collection time and each property's source metadata when provided. They are labelled HubSpot, not automatically Clearbit/Breeze: a CRM field may have been filled by a person or another integration. Contact profile fields are unverified. Role, seniority and state remain source facts rather than identity-matching evidence. Existing human profile overrides and reversible identity links remain authoritative.

### Fields cleared in HubSpot

Cleared source properties always appear as null in current source facts. What that does to the member depends on the connection's `crmClears` setting.

- **`retain` (the default, also when unset).** Historical profile observations are retained, so a blank CRM field does not change a prior profile value or a derived organisation.
- **`retract`.** An explicit clear stops this contact's earlier value for that field showing in the member's current profile and organisation derivation. Observations are not erased, and identity links and matching evidence do not change. Member search reads the current profile, so it stops finding the person by a cleared value. Common Room compatibility lookups by address read observations, so they still find them.

Turn it on with **Explicit clears** on the source's settings, or the same config through any surface:

```sh
ocmgr connection update <connectionId> --config '{"crmClears":"retract"}'   # PATCH /v1/connections/{id}, MCP update_connection
ocmgr ingest <connectionId>                                                 # apply it now rather than at the next daily full read
```

An admin decides this because it can write to a CRM: when the last current evidence for a derived organisation goes, the organisation dissolves and `organisation.dissolved` reaches every Company sink that has received it, even one now off, clearing its key and headcount there. Turning it on applies to fields already blank at the next full read, so expect those dissolutions together. Try a disposable contact first. Turning it off (`"crmClears":"retain"`) removes the recorded clears at once, and the `crm_clears.rebuild` job brings every affected member's profile and organisations back a page at a time, starting within a minute. Until it finishes, those profiles can still lack a value that segments' `contact.has_email` already counts. It needs no read, so a paused connection or an archived contact catches up too; `ocmgr jobs ls --queue crm_clears.rebuild --json` shows it. Turning it on again starts from reads, so a value set while it was off stays, and a field still blank retracts at its next read.

**What counts as a clear.** Each read states every mapped field as `VALUE`, `CLEARED` or `UNAVAILABLE` (`fieldStates` in CRM reads, when this setting is on).

| What HubSpot returned | State |
|---|---|
| A value | `VALUE` |
| The property present and null or blank, with a value in its history (or no history requested) | `CLEARED` |
| The property left out, but its newest history entry is blank | `CLEARED` |
| The property left out of the response (denied or unknown) | `UNAVAILABLE` |
| The property blank with no history: it has never held anything | `UNAVAILABLE` |
| A value the mapping refused, such as a malformed address | `UNAVAILABLE` |
| An archived record, whatever it holds | `UNAVAILABLE` |

A failed read (a 403, a failed hydration) produces no state, and neither does a missing row or a deletion event. A name clears only when first and last name are both `CLEARED`.

**Ordering.** Per field, reads order by the newer of the record's update time and the property's timestamp, then by collection time. A delayed or replayed older read changes nothing. A newer value reinstates that field from then on, including the same value as before. Values from before the latest clear stay retracted.

**What is left alone.** Only that contact's contribution to that field stops. Another source, or another HubSpot contact linked to the member, keeps its value, including the same email address. A value set by hand keeps precedence. After a split or merge, the clear follows the contact's identity. The Profile card and `get_member`'s `provenance` say `Cleared in HubSpot; history kept`, and an organisation with other members or other current evidence stays. Segments' `contact.has_email` and `/api/v2` contact email read the same current evidence.

**Enrichment can bring a value back.** BYO enrichment still looks a member up by every LinkedIn URL observed, including a cleared one, and what the provider returns (a URL, title or company) is a separate source that a clear in HubSpot does not retract. If that matters for a field, set the value by hand or turn enrichment off. A cleared email is never a lookup key, because HubSpot addresses are unverified.

This is HubSpot only. Salesforce connections are write-only sinks in OCMGR, so no Salesforce read exists to give the same certainty.

No activities are created for enrichment updates. Repeated unchanged reads do not add snapshots, rows or events. Source facts follow identity ownership after a split or merge, and existing negative assertions prevent repaired links being recreated. Member erasure clears contact snapshots and blocks their reintroduction by subsequent HubSpot reads. Independent company facts persist.

## Verify locally

```sh
pnpm test -- hubspot crm pieces
pnpm typecheck
pnpm lint
```

A customer-account pilot should verify granted scopes, actual internal property names, source metadata and webhook subscriptions before claiming full enrichment coverage.
