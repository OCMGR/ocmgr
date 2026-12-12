# Zapier

The OCMGR Zapier app in `deploy/zapier` matches the seven community write actions and contact search in [Common Room's Zapier guide](https://www.commonroom.io/docs/signals/custom-integrations/zapier-api/zapier-integration/), checked 11 September 2026.

| Zapier operation | OCMGR behavior |
|---|---|
| Add or update contact | Upsert a source account, preserving field provenance; uncertain cross-source links enter review. |
| Add activity | A stable source activity ID deduplicates retries. Message bodies are excluded. |
| Add contact note | Attributed note with a required stable event ID. |
| Add contact tags | Add selected workspace tags. |
| Update contact custom field | Set an existing typed field. |
| Add contact to segment | Add explicit membership and optionally set its status. |
| Add segment note | Attributed note with retry protection. |
| Get a contact | Exact ID, email or social lookup; multiple matching people require an explicit ID. |

The hidden triggers only populate dropdowns; this version adds no public outbound Zap triggers. Existing outbound events remain available through Outpost.

## Connect an account

Use the app's private invitation after it is registered, or its directory listing after publication. **The source code does not itself create a Zapier listing.** An OCMGR operator must register and release the app under the organisation's Zapier developer account.

1. Upgrade OCMGR and run `ocmgr migrate` (the hosted app does this on boot).
2. In OCMGR Settings, create a workspace API key with `read,write` scopes. Admin scope is unnecessary.
3. In Zapier, connect OCMGR using that key and the instance's public HTTPS origin. Hosted and self-hosted instances use the same app.
4. Select an action, map the trigger's source user/event IDs, and test it. For incoming data, choose one stable Source ID for each upstream system.
5. Verify the result in OCMGR before turning on the Zap. A retry must reuse its event ID. Notes with the same event ID and different text are rejected rather than silently overwritten.

An existing Common Room Zap must switch its action app to OCMGR and reconnect credentials. Common Room's directory app cannot be redirected merely by replacing its API token. Reuse upstream IDs when migrating mappings.

Avoid Zapier Transfer for bulk historical imports: use `ocmgr migration` so history stays silent and reconciliation is explicit. New Zapier activities use the ordinary live ingestion/routing path.

## Notes and segment status

Notes contain deliberately supplied community-manager text, not copied chat bodies or matching evidence. Notes follow the survivor on a merge; a split keeps them with that member, like other member-level labels. Segment notes belong to the segment. Do not paste unrelated people's personal data into a segment note and expect a member erasure to identify it automatically.

Member erasure clears member-note text. The hashed request key remains to stop retries restoring erased notes. Notes cannot be edited or deleted through ordinary APIs. They appear on member and segment pages and are readable explicitly through these commands:

```sh
ocmgr notes add member <memberId> --body "Met at the meetup" --request-id event-001 --json
ocmgr notes list member <memberId> --json
# Pass --cursor <nextCursor> to read older notes.
ocmgr notes add segment <segmentId> --body "Plan next month's event" --request-id segment-001 --json
ocmgr notes list segment <segmentId> --json
ocmgr segments set-status <segmentId> <memberId> Welcomed --json
ocmgr segments member-status <segmentId> <memberId> --json
```

The write commands support `--dry-run`. Their REST and MCP equivalents are in [the API table](api.md). Setting a status adds explicit membership. Omitting status in the Zapier action preserves the previous value; omitting it on `segments set-status` clears it. If merged members have different statuses in the same segment, the survivor's existing status wins and conflicting values are recorded in the merge audit. Status also appears beside the segment on a member's page.

## Register and release

Use Node 22.9 or later and the pinned official Zapier Platform SDK/CLI. The package overrides pin security fixes for multipart boundaries, ZIP extraction, temporary files, brace expansion, HTTP parsing and the CLI's Yeoman dependency tree. The generator compatibility test covers the Yeoman upgrade. Its `simple-git` override uses 4.0.2 because the older release allows unsafe Git configuration and editor commands; it retains the `simpleGit`, `env` and `getConfig` APIs Yeoman uses. Git configuration reads now refuse inherited pager/editor command variables. For a generator command that reports this refusal, unset `PAGER`, `GIT_PAGER`, `EDITOR`, `VISUAL`, `GIT_EDITOR` and `GIT_SEQUENCE_EDITOR` for that invocation rather than enabling unsafe execution. This is a separate deployment artifact; it adds no SDK dependency or service to the OCMGR container.

```sh
cd deploy/zapier
npm ci --ignore-scripts
npm test
npm run validate
npx zapier-platform login
```

For a new integration, **`npx zapier-platform register "OCMGR"` is a step a person completes**.
Run it at a terminal, enter the app details and choose **Private** for staging.
For an existing integration, run `npx zapier-platform link` and select its ID.

On a newly registered app, Zapier requires version `0.0.0` as the first upload.
In a temporary copy of `deploy/zapier` that includes the generated `.zapierapprc`,
run `npm version 0.0.0 --no-git-tag-version`, install the pinned dependencies,
and run `npx zapier-platform push`. Confirm that **Versions** shows `0.0.0` as
**Private**. Return to the original directory and upload the repository version:

```sh
npx zapier-platform push
```

Registration creates a local `.zapierapprc` identifying the app; it is ignored by git, as are credentials. Share the private version with a test Zapier account, run every action against a staging OCMGR workspace, then follow [Zapier's release process](https://docs.zapier.com/integrations/build-cli/overview). Public listing approval and production publication are separate operator steps.

Validate a fresh contact, one activity retried twice, a note retried twice, two tags, one typed custom field, membership plus status, a segment note, and contact search by both ID and email. Test missing/expired credentials and ambiguous contacts too.

The validator's general ID-dropdown warnings are intentional: source IDs and
event IDs come from the trigger, while Contact ID comes from a prior step or an
exact lookup. Tag, segment, custom-field and activity-type choices have workspace
dropdowns. Instance URLs must be HTTPS origins; requests refuse redirects.

Get a Contact returns consistent fields for every lookup, including available
organisation domain, role, location, labels, segment IDs and custom fields.
Missing facts are omitted; no activity means no `last_active` date.

Email and social lookups use `GET /community/v1/members/ids` to resolve the
contact. This keeps profile fields out of Zapier's run history when a write
needs only the member ID. Upgrade the instance before updating the Zapier
client so this endpoint is available.
