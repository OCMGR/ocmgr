import { DeliveryStats, DeliveryWindowDays, expectedFields } from '@ocmgr/core';
import { IdempotencyEventId, IdempotencyKey, IdempotencyResult } from '@ocmgr/engine';
/**
 * Shapes for the sink tools (ADR 0031).
 *
 * A sink turns this graph into *state* somewhere else — a contact in a CRM, a
 * row in a warehouse — so the schemas say more about consequence than most of
 * their neighbours do. Three habits are worth reading before editing them:
 *
 * 1. **The mapping is an enum read off the catalogue**, not a free string. The
 *    ids are the files in `packages/connectors/catalogue/sinks/`, so an agent
 *    that has never seen this instance can list the mappings from the tool
 *    schema alone, and a typo is `USAGE` at the call rather than a sink that
 *    never delivers. It is also what the web's mapping picker reads, which is
 *    why there is no separate tool answering "what mappings exist".
 * 2. **Nothing here takes a field value.** A sink is a subscription plus a
 *    mapping; what leaves is decided by the catalogue and by the workspace's
 *    personal-data flag, never by a caller. `fields` narrows what the mapping
 *    already declares and cannot widen it.
 * 3. **Every write says what it writes *over there*.** `verify_sink` creates a
 *    property in somebody's CRM; `send_sink_test` upserts a real record;
 *    `backfill_sink` walks the whole filtered community into one. The
 *    descriptions say so, because an agent reading only the name would think
 *    "test" and "verify" were reads.
 */
import {
  ANALYTICS_TOPICS,
  AnalyticsErasure,
  AnalyticsSinkConfig,
  loadSinkCatalogue,
  WarehouseActivityConfig,
  WarehouseMemberConfig,
} from '@ocmgr/pieces-host';
import { z } from 'zod';
import { cursor, PreviewScopeVersion } from './shared.js';

/**
 * The catalogue's sink mapping ids, sorted.
 *
 * Read once at import, the way the catalogue is read everywhere else. An
 * install with no `sinks/` directory answers with an empty list rather than
 * throwing (`loadSinkCatalogue` is written that way), and the enum falls back
 * to a plain string so the tools still load and still refuse an unknown id
 * inside `createSink` — a surface that cannot see the catalogue must not become
 * a surface that cannot be called.
 */
export function sinkMappings(): string[] {
  return [...loadSinkCatalogue().byId.keys()].sort();
}

const MAPPING_IDS = sinkMappings();

const mappingDescription =
  'Which catalogue mapping to send through: use list_connectors and describe_connector to find the required piece connection and its setup. A `crm` mapping upserts a record; a `warehouse` mapping writes a row carrying the key, `version` and a tombstone flag. An analytics mapping uses its native write-only analytics connection, tracks activities and identifies members, with optional organisation groups. The mapping also decides **who** the sink is about: a `member` mapping writes one record per person, an `organisation` mapping one per derived company (`hubspot-companies`, `salesforce-accounts`, `*-organisations`), keyed on the organisation id and never on a domain.';

export const sinkMapping: z.ZodType<string> =
  MAPPING_IDS.length === 0
    ? z.string().min(1).describe(mappingDescription)
    : (z
        .enum(MAPPING_IDS as [string, ...string[]])
        .describe(mappingDescription) as z.ZodType<string>);

/*
 * By id or by name, as `ocmgr sink …` accepts it: the engine resolves either,
 * preferring a live sink, and refuses a name two live sinks share by asking
 * for the id.
 */
const sinkRef = z
  .string()
  .min(1)
  .max(200)
  .describe(
    'The sink, by id or by name, as `list_sinks` reports them. A name two sinks share is refused; use the id.',
  );

/** What a member sink may subscribe to, and nothing else. Mirrors `SINK_TOPICS`. */
export const SINK_TOPIC_VALUES = [
  'member.created',
  'member.updated',
  'member.merged',
  'member.split',
  'member.redacted',
] as const;

/** And the other family, for a sink whose subject is a derived organisation. */
export const SINK_ORGANISATION_TOPIC_VALUES = [
  'organisation.created',
  'organisation.updated',
  'organisation.dissolved',
] as const;

const sinkTopics = z
  .array(z.enum([...SINK_TOPIC_VALUES, ...SINK_ORGANISATION_TOPIC_VALUES, ...ANALYTICS_TOPICS]))
  .min(1)
  .describe(
    'The event topics this sink acts on, from the family its mapping\u2019s subject belongs to — the five `member.*` ones for a sink about people, the three `organisation.*` ones for a sink about derived companies. Mixing the two is refused: a mapping has one key, one renderer and one set of actions. Omit it for the whole family, which is what somebody who has not thought about topics yet means. Analytics consumes activity.created and segment changes as well as member changes; optional groups consume organisation changes.',
  );

const sinkFilter = z
  .strictObject({
    segmentId: z
      .uuid()
      .optional()
      .describe('Alias for segment_id, matching the read response. Supply only one spelling.'),
    segment_id: z
      .uuid()
      .optional()
      .describe(
        'Only members of this segment. A CRM usually wants customers and champions. Refused on an organisation sink: a segment is a list of people, and a company is not in one.',
      ),
    filter: z
      .unknown()
      .optional()
      .describe(
        'A saved-filter tree for an audience nobody has made a segment of, in the language of the mapping\u2019s subject: the member vocabulary (ADR 0025), as `segments.definition` holds one, or the organisation one — `{"field":"organisation.members","op":"gte","value":3}` is "accounts with three or more people in this community", over `organisation.search`, `organisation.corporate`, `organisation.key`, `organisation.members`, `organisation.activity_90d`, `organisation.kind`, `organisation.domain`, `organisation.tags`, `organisation.first_seen` and `organisation.last_seen`. Give this or `segment_id`, never both.',
      ),
  })
  .refine((value) => value.segmentId === undefined || value.segment_id === undefined, {
    message: 'Supply segment_id or segmentId, not both.',
  })
  .describe(
    'Who this sink is about. `{}` — the default — is the whole community, which is a real answer rather than an oversight.',
  );

const sinkFields = z
  .array(z.string().min(1))
  .describe(
    'The mapping’s property names this workspace lets travel, narrowing what the mapping declares. Empty — the default — means every field the mapping names. It can never widen a mapping, and it is not the personal-data gate: addresses and URLs also need `events_include_personal_data`.',
  );

// ---------------------------------------------------------------------------
// The view
// ---------------------------------------------------------------------------

export const SinkView = z.object({
  archivedAt: z.iso
    .datetime()
    .nullable()
    .describe('Archive timestamp; archived sinks remain readable and still owe erasures.'),
  referenceLabels: z
    .record(z.string(), z.string())
    .optional()
    .describe(
      'Current names for the ids in the saved filter: tag and segment ids, and custom fields as `contact.custom.<id>`.',
    ),
  id: z.string().describe('The sink id.'),
  name: z.string().describe('What somebody called it, e.g. "Champions → HubSpot".'),
  kind: z
    .enum(['crm', 'warehouse', 'analytics'])
    .describe(
      'From the mapping, not from the caller. `crm` upserts a record on a key property; `warehouse` writes a row carrying the key, `version` and a tombstone flag.',
    ),
  subject: z
    .enum(['member', 'organisation', 'activity'])
    .describe(
      'Who this sink writes: one record per person, or one per *derived* organisation — a HubSpot Company, a Salesforce Account, a warehouse table beside the members one. From the mapping, never from the caller. An organisation sink is keyed on the organisation id and never on a domain or a name, takes the `organisation.*` topics and the organisation filter vocabulary, and has no `redact` or `merge`: erasure reaches a company record through the people it was derived from.',
    ),
  mapping: z.string().describe('The catalogue mapping id.'),
  config: z.record(z.string(), z.unknown()),
  mappingVersion: z.int().describe('The mapping’s version when the sink was created.'),
  connectionId: z.string().describe('The piece connection whose credential this sink writes with.'),
  topics: z.array(z.string()).describe('The topics it acts on.'),
  filter: z
    .object({
      segmentId: z.string().optional(),
      filter: z.unknown().optional(),
    })
    .describe('Who it is about. Empty means the whole community.'),
  fields: z
    .array(z.string())
    .describe('The properties allowed to travel. Empty means every field the mapping names.'),
  enabled: z
    .boolean()
    .describe(
      'False means it delivers nothing. A sink is created switched off and `verify_sink` is what lets it be switched on: without the key property on the far side, every delivery would create a record instead of updating one.',
    ),
  status: z
    .enum(['not_verified', 'active', 'disabled', 'failing'])
    .describe('Verification and delivery state. A recorded error takes precedence.'),
  verifiedAt: z.iso
    .datetime()
    .nullable()
    .describe('When the key property was last proved to exist. Null means it never has been.'),
  lastError: z.string().optional().describe('The most recent failure, with a safe reason.'),
  backfill: z
    .object({
      cursor: z
        .string()
        .optional()
        .describe('Where the walk got to. Present means it is part-way through.'),
      startedAt: z.iso.datetime().optional(),
      completedAt: z.iso.datetime().optional(),
    })
    .describe('The filtered keyset walk: started, where it is, and whether it finished.'),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

export const SinkDeliveryView = z.object({
  id: z.string().describe('The delivery id.'),
  sinkId: z.string().describe('The sink that asked for it.'),
  eventId: z
    .string()
    .describe(
      'The event it is about. Unique with the sink, which is what makes a replayed event, a re-enqueued job and two workers racing converge on one upsert.',
    ),
  subjectKind: z
    .enum(['member', 'organisation', 'activity'])
    .describe('The member, organisation or activity this delivery writes.'),
  memberId: z.string().optional().describe('The person it is about, when it is about a person.'),
  activityId: z.uuid().optional(),
  hint: z
    .string()
    .optional()
    .describe(
      'Warning about deleting the customer’s own product data when confirming a held erasure.',
    ),
  deletion: AnalyticsErasure.optional().describe(
    'Analytics erasure: awaiting_admin_confirmation holds exact confirmation.userIds without a vendor call; confirmed is released; requested is an accepted vendor deletion request, not completed erasure. Status is a snapshot at request time. Reference includes scheduled days when supplied and accepted user IDs; pending deliveries may still have IDs left to request.',
  ),
  organisationId: z
    .string()
    .optional()
    .describe('The derived organisation it is about, when it is about one.'),
  organisationName: z
    .string()
    .optional()
    .describe(
      'That organisation’s name, where it still exists. Absent for a dissolution read back later: the organisation row is deleted when it stops being derived, and this delivery outlives it on purpose — the record of where a copy went has to outlive the copy.',
    ),
  action: z
    .enum(['upsert', 'redact', 'merge', 'dissolve'])
    .describe(
      'Which of the mapping’s actions ran. `redact` blanks the far record for an erasure; `merge` re-points the loser’s key at the survivor; `dissolve` is the organisation half — an organisation that stopped being derived, whose far record has its key cleared and its community headcount set to 0 so it stops claiming a community that is not there. A member’s `dissolve` in product analytics clears a name that came from somebody since erased.',
    ),
  status: z
    .enum(['pending', 'sent', 'skipped', 'failed'])
    .describe(
      'Rejected erasures stay `pending` without spending attempts. `skipped` includes superseded writes, confirmed absence and owner closure. Check `lastError` for the reason. `failed` spent every attempt.',
    ),
  farId: z
    .string()
    .optional()
    .describe(
      'The record’s id over there. Kept after an erasure on purpose: the record of where a copy went has to outlive the copy.',
    ),
  attempts: z.int().describe('Attempts made, including the one in flight.'),
  lastError: z.string().optional().describe('Why the last attempt did not go through.'),
  sentAt: z.iso.datetime().optional().describe('When it landed.'),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

// ---------------------------------------------------------------------------
// Inputs and outputs
// ---------------------------------------------------------------------------

export const CreateSinkInput = z.strictObject({
  name: z.string().min(1).describe('What to call it. Names are how people address a sink.'),
  mapping: sinkMapping,
  connection_id: z
    .uuid()
    .describe(
      'The connection whose stored credential the piece is handed, per call, inside the sandbox. It must be a `piece:*` connection carrying the mapping’s own piece: a sink writes through reviewed code, and "which code?" is not a question to answer from a row somebody wrote last month.',
    ),
  topics: sinkTopics.optional(),
  filter: sinkFilter.optional(),
  fields: sinkFields.optional(),
  config: z.union([WarehouseMemberConfig, WarehouseActivityConfig, AnalyticsSinkConfig]).optional(),
  enabled: z
    .boolean()
    .optional()
    .describe(
      'Defaults to false and should usually stay there: `verify_sink` is what proves the key property exists, and only a verified sink may be switched on.',
    ),
});

export const ListSinksInput = z.strictObject({
  include_archived: z
    .boolean()
    .optional()
    .describe('Include archived sinks and their retained configuration.'),
  segment: z.string().min(1).optional().describe('Only entries using this segment, by id or name.'),
  window_days: DeliveryWindowDays,
  enabled: z.boolean().optional().describe('true for live sinks, false for switched-off ones.'),
  mapping: z.string().optional().describe('Only sinks through this catalogue mapping.'),
  limit: z.int().min(1).max(200).optional().describe('How many to return, 1–200. Defaults to 50.'),
  cursor: cursor.optional(),
});

export const ListSinksOutput = z.object({
  sinks: z
    .array(SinkView.extend({ deliveryStats: DeliveryStats }))
    .describe('Newest first. Use include_archived to include archived sinks.'),
  nextCursor: z
    .string()
    .optional()
    .describe('Present when more sinks follow: pass it back as `cursor` for the next page.'),
});

export const GetSinkInput = z.strictObject({ sink: sinkRef });

const UpdateSinkInputFields = z.strictObject({
  sink: sinkRef,
  name: z.string().min(1).optional().describe('Rename it.'),
  topics: sinkTopics.optional().describe('Replace the topic list whole; it is never merged.'),
  filter: sinkFilter.optional().describe('Replace the audience whole; it is never merged.'),
  fields: sinkFields.optional().describe('Replace the allowed property list whole.'),
  config: z
    .union([WarehouseMemberConfig, WarehouseActivityConfig, AnalyticsSinkConfig])
    .optional()
    .describe(
      'Replace all analytics or warehouse settings. Changing mark_merges requires sink verification.',
    ),
  enabled: z
    .boolean()
    .optional()
    .describe(
      'Switching one on is refused until it has verified. That is the only place the two are coupled, and it is the one that matters: without the key property every delivery creates a new record.',
    ),
});
export const UpdateSinkInput = UpdateSinkInputFields.extend({
  expected: expectedFields(
    UpdateSinkInputFields.shape,
    'name',
    'topics',
    'filter',
    'fields',
    'config',
    'enabled',
  ),
});

export const DeleteSinkInput = z.strictObject({ sink: sinkRef });

export const DeleteSinkOutput = z.object({
  id: z.string().describe('The sink id, which the row keeps.'),
  archivedAt: z.iso.datetime(),
  archived: z
    .literal(true)
    .describe(
      'Archived, not removed: the record that a copy of a member reached somebody else’s system stays legible, and an erasure arriving afterwards is still delivered.',
    ),
});

export const VerifySinkInput = z.strictObject({ sink: sinkRef });

export const VerifySinkOutput = z.object({
  ok: z
    .boolean()
    .describe(
      'False is a fact about somebody’s account rather than an error: "this HubSpot will not let the app create properties" is something a person fixes, so it is reported rather than thrown.',
    ),
  message: z.string().describe('What was found, in a sentence.'),
  details: z.object({
    mapping: z.string().describe('The mapping checked.'),
    piece: z.string().describe('The piece it writes through.'),
    keyProperty: z
      .string()
      .describe(
        'The custom property holding Datum’s member id. Never an email address: matching on one would merge two records in somebody else’s CRM on our evidence, and an address moves.',
      ),
    created: z.boolean().optional().describe('True when this call created the property.'),
    hint: z.string().optional().describe('What a person has to do by hand, when it could not.'),
    retryable: z
      .boolean()
      .optional()
      .describe(
        'True when the worker was too busy to make the request. Nothing was learned about the account and nothing changed: run the same verify again.',
      ),
    provisioned: z
      .object({
        configKey: z.string().describe('The connection config key the id was recorded under.'),
        id: z.string().describe('The id of what was created, e.g. a spreadsheet id.'),
        url: z.string().optional().describe('Where to open it, when the far side said.'),
      })
      .optional()
      .describe(
        'What this call created because the connection named none, and recorded on the connection: a Google Sheets spreadsheet on a `drive.file` grant, which reaches only files this app created. Share it or move it in Drive afterwards.',
      ),
    missingScopes: z
      .array(z.string())
      .optional()
      .describe(
        'OAuth scopes this sink needs that the connection’s grant does not hold, e.g. HubSpot’s `crm.objects.contacts.write`, which a read-only install was never asked for (they are optional scopes). Reconnect the connection and grant them, then verify again.',
      ),
    missingProperties: z
      .array(z.string())
      .optional()
      .describe(
        'Properties a delivery writes that the far side lacks, or holds with another type than the mapping creates. Every upsert naming one would be refused; `hint` lists every property with its type.',
      ),
  }),
});

export const BackfillSinkInput = z.strictObject({
  scope_version: PreviewScopeVersion.optional().describe(
    'Pass scopeVersion to check settings and the full audience before starting or resuming.',
  ),
  preview: z
    .boolean()
    .optional()
    .describe(
      'Count planned writes without changing the cursor or sending anything. With mark_merges enabled the user count includes retired keys awaiting a marker.',
    ),
  sink: sinkRef,
  restart: z
    .boolean()
    .optional()
    .describe(
      'Start again from the beginning rather than resuming the stored cursor. Defaults to restarting only when the last walk finished.',
    ),
});

export const BackfillSinkOutput = z.object({
  scopeVersion: PreviewScopeVersion.optional().describe(
    'Preview digest of sink settings and audience IDs.',
  ),
  id: z.string().describe('The sink.'),
  startedAt: z.iso.datetime().optional().describe('When this walk began; absent on preview.'),
  preview: z.object({ users: z.int(), events: z.int(), groups: z.int() }).optional(),
  cursor: z
    .string()
    .optional()
    .describe('The member id it will resume after, when it is resuming rather than restarting.'),
  queued: z
    .boolean()
    .describe(
      'Whether a worker was asked to walk it. False means the cursor was set and nothing is moving it: run `ocmgr sink backfill` where a worker is live, or start one.',
    ),
});

export const ListSinkDeliveriesInput = z.strictObject({
  since: z.iso
    .datetime()
    .optional()
    .describe(
      'Only deliveries updated at or after this instant; orders by updated time, newest first, then id. Without it, orders by creation time. Pages are a live view, not a snapshot.',
    ),
  offset: z
    .int()
    .min(0)
    .optional()
    .describe(
      'Number of matching deliveries to skip (default 0). Apply the same filters to subsequent pages.',
    ),
  sink_id: sinkRef.optional().describe('Only this sink’s deliveries, by id or by name.'),
  member_id: z
    .uuid()
    .optional()
    .describe('Everything sent about one person. Merged ids follow to the survivor.'),
  organisation_id: z.uuid().optional().describe('Everything sent about one derived organisation.'),
  status: z
    .enum(['pending', 'sent', 'skipped', 'failed'])
    .optional()
    .describe(
      'Only deliveries in this state. `skipped` is the first thing to ask for when somebody says the CRM is stale.',
    ),
  requested_erasures: z
    .boolean()
    .optional()
    .describe(
      'Only sent analytics erasures with a vendor request receipt. A request does not confirm deletion.',
    ),
  held_erasures: z
    .boolean()
    .optional()
    .describe(
      'Only erasures that `close_sink_erasure` can close, held for admin confirmation, a missing Segment Public API token, a vendor rejection (including 400 or 422), local repair or a reconnect.',
    ),
  limit: z.int().min(1).max(200).optional().describe('How many to return, 1–200. Defaults to 25.'),
});

export const RetrySinkDeliveryInput = z.strictObject({
  delivery_id: z.uuid().describe('A delivery `list_sink_deliveries` shows as `failed`.'),
});

export const CloseSinkErasureInput = z.strictObject({
  action: z
    .enum(['close', 'confirm_vendor_deletion'])
    .default('close')
    .describe(
      'close sends no vendor deletion. confirm_vendor_deletion releases an analytics erasure held for admin confirmation of email/custom-field IDs. Both preview by default; require confirm:true and a reason to act.',
    ),
  delivery_id: z
    .uuid()
    .describe('An erasure `list_sink_deliveries` returns with `held_erasures: true`.'),
  confirm: z
    .boolean()
    .default(false)
    .describe(
      'False previews the selected action. True performs it: close erases nothing; confirm_vendor_deletion releases the vendor deletion request.',
    ),
  reason: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .optional()
    .describe(
      'Required to close or confirm vendor deletion. Use a request or ticket reference, never personal details.',
    ),
});

export const CloseSinkErasureOutput = z.object({
  status: z.enum(['preview', 'closed', 'already_closed', 'confirmed', 'already_confirmed']),
  hint: z.string().optional(),
  delivery: SinkDeliveryView,
  warning: z
    .string()
    .describe(
      'Consequence of the selected action: closing erases nothing; confirming deletes all vendor data for the reviewed IDs, including product data Datum never sent.',
    ),
});

export const ListSinkDeliveriesOutput = z.object({
  deliveries: z
    .array(SinkDeliveryView)
    .describe(
      'Newest update first when since is supplied; otherwise newest creation first. Ties are ordered by id.',
    ),
  total: z.int().describe('How many match, before the limit.'),
  records: z
    .array(
      z.object({
        sinkId: z.string(),
        sink: z.string().describe('The sink’s name, so a chip can read "In HubSpot as 4207".'),
        farId: z.string().describe('The record’s id over there.'),
        sentAt: z.iso.datetime().optional().describe('When it was last written.'),
      }),
    )
    .optional()
    .describe(
      'Present only when `member_id` was given: one row per sink this person actually reached, newest first, deduplicated — forty updates are forty deliveries and one record over there. This is where a copy of somebody went, which is a different question from what each attempt did.',
    ),
});

export const SendSinkTestInput = z
  .strictObject({
    idempotency_key: IdempotencyKey,
    event_id: IdempotencyEventId,
    sink: sinkRef,
    member_id: z
      .string()
      .min(1)
      .refine((id) => id.trim() !== '', 'Provide a member ID.')
      .optional()
      .describe(
        'The member to upsert, on a sink whose subject is `member`. This writes a real record into a real CRM — one person, now — which is why the tool is admin and why there is a cooldown of a minute between tests.',
      ),
    organisation_id: z
      .string()
      .min(1)
      .optional()
      .describe(
        'The derived organisation to upsert, on a sink whose subject is `organisation` — by id, or by key (`domain:acme.io`). The sink’s own subject decides which of these two is read, so naming the wrong one for a sink is a `NOT_FOUND` rather than a record in somebody’s CRM about the wrong thing.',
      ),
  })
  .refine((v) => (v.member_id !== undefined) !== (v.organisation_id !== undefined), {
    message:
      'name one subject: `member_id` on a member sink, `organisation_id` on an organisation sink',
  });

export const SendSinkTestOutput = z.object({
  ...IdempotencyResult,
  sinkId: z.string(),
  subjectKind: z
    .enum(['member', 'organisation', 'activity'])
    .describe(
      'Which of the two subjects this sink writes. Read off the sink, not from the caller: the mapping has one key, one renderer and one set of actions.',
    ),
  memberId: z
    .string()
    .optional()
    .describe('The member upserted, resolved through any merge, on a member sink.'),
  organisationId: z
    .string()
    .optional()
    .describe('The derived organisation upserted, on an organisation sink.'),
  deliveryId: z.string().describe('The delivery row, so the attempt is auditable like any other.'),
  status: z
    .enum(['sent', 'noop', 'skipped', 'retry_after', 'failed'])
    .describe(
      '`noop` means the mapping had nothing to send for this person — the personal-data gate is off and every mapped field is personal, say.',
    ),
  farId: z.string().optional().describe('The record’s id over there, when it landed.'),
  reason: z.string().optional().describe('A safe reason for an unsuccessful delivery.'),
  properties: z
    .record(z.string(), z.unknown())
    .describe(
      'Exactly what was sent, so somebody can read it before enabling the sink. This is the answer to "what leaves?" that does not require a database.',
    ),
});

/** The sink half of `get_ops_status`. Counts and an age; no member, no address. */
export const SinkOpsView = z.object({
  sinks: z.int().describe('Live sinks in this workspace.'),
  enabled: z.int().describe('How many of them are switched on.'),
  pending: z.int().describe('Deliveries decided on and not yet written to the far side.'),
  skipped: z
    .int()
    .describe(
      'Skipped deliveries include rejected ordinary writes, superseded writes and erasures closed by an owner.',
    ),
  failed: z.int().describe('Deliveries that spent every attempt.'),
  oldestPendingSeconds: z
    .int()
    .nullable()
    .describe(
      'How old the oldest undelivered change is. This is what distinguishes a worker chewing through a backfill from nothing having reached the CRM since Tuesday.',
    ),
  heldForReconnect: z
    .object({
      total: z
        .int()
        .describe(
          'Deliveries held for a reconnect, a vendor rejection, local repair, a missing Segment Public API token or analytics erasure confirmation.',
        ),
      erasures: z
        .int()
        .describe(
          'Of those, redact, merge and dissolve deliveries: erasure and correction owed to somebody else’s system, waiting on repair or admin confirmation.',
        ),
      oldestSeconds: z
        .int()
        .nullable()
        .describe('How long the oldest held delivery has waited, or null when none is held.'),
    })
    .describe(
      'Deliveries held for reconnect, vendor rejection, local repair, a missing Segment Public API token or analytics admin confirmation. They spend no attempts. Only an explicit admin decision releases an awaiting_admin_confirmation erasure; reconnect and verify cannot approve deletion.',
    ),
});

export {
  ResolveHubspotConflictInput,
  ResolveHubspotConflictOutput,
  SendToSinkInput,
  SendToSinkOutput,
} from '@ocmgr/engine';
