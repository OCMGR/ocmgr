import { maskEmailValues } from '@ocmgr/core';
import {
  backfillSink,
  closeHeldSinkErasure,
  createSink,
  deleteSink,
  getSink,
  listSinkDeliveries,
  listSinks,
  previewSinkBackfill,
  RequestRefusedError,
  retrySinkDelivery,
  sendToSink,
  sinkRecordsForMember,
  updateSink,
} from '@ocmgr/engine';
import {
  BackfillSinkInput,
  BackfillSinkOutput,
  CloseSinkErasureInput,
  CloseSinkErasureOutput,
  CreateSinkInput,
  DeleteSinkInput,
  DeleteSinkOutput,
  GetSinkInput,
  ListSinkDeliveriesInput,
  ListSinkDeliveriesOutput,
  ListSinksInput,
  ListSinksOutput,
  ResolveHubspotConflictInput,
  ResolveHubspotConflictOutput,
  RetrySinkDeliveryInput,
  SendSinkTestInput,
  SendSinkTestOutput,
  SendToSinkInput,
  SendToSinkOutput,
  SinkDeliveryView,
  SinkView,
  UpdateSinkInput,
  VerifySinkInput,
  VerifySinkOutput,
} from '../sink-schemas.js';
import { TOOL_PRIVACY } from '../tool-privacy.js';
import {
  defineTool,
  NO_SINK_RUNTIME,
  READ,
  requireSinkAdmin,
  sinkActor,
  sinkFilterFor,
  WRITE,
} from './shared.js';

export const list_sinks = // -------------------------------------------------------------------------
  // Sinks (ADR 0031)
  //
  // Sinks write *state* into a system this instance does not own. Mutations
  // take `admin` rather than the `write` their flags imply, for one reason stated
  // here: a `member` role holds `write`, and "which records exist in the
  // company CRM" is not a decision that role is documented as reaching. The
  // reads are `read`, like the routing rules beside them — a sink is
  // configuration, and seeing the configuration is not changing it.
  //
  // Nothing here takes a field *value*. What leaves is the catalogue mapping
  // and the workspace's personal-data flag, so an agent cannot compose a
  // payload; it can only choose a mapping somebody reviewed, narrow it, and
  // switch it on.
  // -------------------------------------------------------------------------

  defineTool({
    name: 'list_sinks',
    privacy: TOOL_PRIVACY.list_sinks,
    title: 'List sinks',
    description:
      'Includes deliveryStats over window_days (1–90, default 7), with all-time last success. Every sink: where this community is being written *into* — a CRM record per member, or a warehouse row — with the mapping it goes through, the topics it acts on, whether it has verified, and its last failure. Read this before creating one: two sinks on the same mapping and the same connection write the same records twice, and `enabled: false` beside a `verifiedAt` that is absent is the normal state of a sink nobody has finished setting up. Pass include_archived to list archived sinks; their deliveries stay on the record.',
    input: ListSinksInput,
    output: ListSinksOutput,
    annotations: READ('List sinks'),
    write: false,
    cli: 'ocmgr sink list',
    route: 'GET /v1/sinks',
    handler: (ctx, input) =>
      ctx.run((tx) =>
        listSinks(tx, {
          ...(input.segment === undefined ? {} : { segment: input.segment }),
          windowDays: input.window_days,
          ...(input.include_archived === undefined
            ? {}
            : { includeArchived: input.include_archived }),
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          ...(input.mapping !== undefined ? { mapping: input.mapping } : {}),
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
          ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
        }),
      ),
  });

export const get_sink = defineTool({
  name: 'get_sink',
  privacy: TOOL_PRIVACY.get_sink,
  title: 'One sink',
  description:
    'One sink by id, with its audience, the properties allowed to travel, and how far its backfill has walked. `backfill.cursor` present with no `completedAt` is a walk that stopped part-way — a worker that went away, usually — and `backfill_sink` resumes it from exactly there.',
  input: GetSinkInput,
  output: SinkView,
  annotations: READ('One sink'),
  write: false,
  cli: 'ocmgr sink show',
  route: 'GET /v1/sinks/{id}',
  handler: (ctx, input) => ctx.run((tx) => getSink(tx, input.sink)),
});

export const create_sink = defineTool({
  name: 'create_sink',
  privacy: TOOL_PRIVACY.create_sink,
  title: 'Create a sink',
  description:
    'Start writing this community into a CRM, warehouse or analytics project. Amplitude, Segment, Mixpanel and PostHog use reviewed analytics adapters and config.user_key (verified_email by default, requiring events_include_personal_data). Erasures for every non-member_id key, including email and custom-field keys, wait for admin confirmation because vendor deletion also removes the customer’s own product data. Members without a verified address are skipped unless missing_key is member_id. Three things are refused rather than stored, because each would otherwise surface as deliveries that never arrive: a mapping the catalogue does not have, a connection that is not the mapping’s own reviewed piece, and a topic a sink may not subscribe to. It is created **switched off** and should stay off until `verify_sink` has proved the key property — `ocmgr_member_id` for CRM and warehouse mappings — exists on the far side; without it every delivery would create a record instead of updating one. `filter` is who it is about: a segment id, or a saved filter, and `{}` means the whole community. `fields` narrows what the mapping declares and can never widen it.',
  input: CreateSinkInput,
  output: SinkView,
  annotations: WRITE('Create a sink', false),
  write: true,
  adminOnly: true,
  cli: 'ocmgr sink create',
  route: 'POST /v1/sinks',
  handler: (ctx, input) => {
    requireSinkAdmin(ctx, 'create_sink');
    return ctx.run((tx) =>
      createSink(tx, {
        name: input.name,
        mapping: input.mapping,
        connectionId: input.connection_id,
        actor: sinkActor(ctx.actor),
        ...(input.topics !== undefined ? { topics: input.topics } : {}),
        ...(input.filter !== undefined ? { filter: sinkFilterFor(input.filter) } : {}),
        ...(input.fields !== undefined ? { fields: input.fields } : {}),
        ...(input.config !== undefined ? { config: input.config } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      }),
    );
  },
});

export const update_sink = defineTool({
  name: 'update_sink',
  privacy: TOOL_PRIVACY.update_sink,
  title: 'Change a sink',
  description:
    'Rename a sink, change who it is about, narrow what travels, or switch it on and off. Every list is replaced whole rather than merged — a half-merged audience is how somebody ends up writing their whole community into a CRM that was meant to hold customers. Switching one on is refused until it has verified, which is the only place the two are coupled and the one that matters.',
  input: UpdateSinkInput,
  output: SinkView,
  annotations: WRITE('Change a sink', true),
  write: true,
  adminOnly: true,
  cli: 'ocmgr sink update',
  route: 'PATCH /v1/sinks/{id}',
  handler: (ctx, input) => {
    requireSinkAdmin(ctx, 'update_sink');
    return ctx.run((tx) =>
      updateSink(tx, input.sink, {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.topics !== undefined ? { topics: input.topics } : {}),
        ...(input.filter !== undefined ? { filter: sinkFilterFor(input.filter) } : {}),
        ...(input.fields !== undefined ? { fields: input.fields } : {}),
        ...(input.config !== undefined ? { config: input.config } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        actor: ctx.actor,
      }),
    );
  },
});

export const delete_sink = defineTool({
  name: 'delete_sink',
  privacy: TOOL_PRIVACY.delete_sink,
  title: 'Archive a sink',
  description:
    'Stop a sink and hide it. The row stays and keeps its id, because the record that copies of these people reached somebody else’s system has to remain legible afterwards — and because an erasure arriving tomorrow for a member this sink wrote yesterday is still owed to the far side. Nothing is removed from the CRM: the records over there stay until the vendor’s own tools remove them. Do not reach for `send_sink_test` to clear one — it upserts, so it writes the record again.',
  input: DeleteSinkInput,
  output: DeleteSinkOutput,
  annotations: WRITE('Archive a sink', true),
  write: true,
  adminOnly: true,
  cli: 'ocmgr sink delete',
  route: 'POST /v1/sinks/{id}/delete',
  handler: (ctx, input) => {
    requireSinkAdmin(ctx, 'delete_sink');
    return ctx.run((tx) => deleteSink(tx, input.sink, ctx.actor));
  },
});

export const verify_sink = defineTool({
  name: 'verify_sink',
  privacy: TOOL_PRIVACY.verify_sink,
  title: 'Verify a sink',
  description:
    'Ask the far side whether the key property exists, and create it where the mapping and the account allow — which is the whole of what stands between a sink and a CRM holding one contact per event. It **writes into somebody’s CRM schema**, so it takes the admin scope. A refusal comes back as `ok: false` with a hint naming what a person has to click, not as an error: "this account will not let the app create properties" is a fact about somebody’s account. SQL warehouse verification fails if the table lacks a mapped or status column, including `merged` for member mappings with `mark_merges` on. Analytics adapters perform read-only access checks and create no data. Segment checks its Public API token; Mixpanel checks GDPR endpoint access; PostHog checks personal-key project access. These checks do not verify ingestion keys. Amplitude checks both keys through privacy status. Only a verified sink may be enabled.',
  input: VerifySinkInput,
  output: VerifySinkOutput,
  annotations: WRITE('Verify a sink', true),
  write: true,
  adminOnly: true,
  cli: 'ocmgr sink verify',
  route: 'POST /v1/sinks/{id}/verify',
  handler: async (ctx, input) => {
    requireSinkAdmin(ctx, 'verify_sink');
    if (ctx.sinkVerify === undefined) throw new RequestRefusedError('CONFIG', NO_SINK_RUNTIME);
    return ctx.sinkVerify(input.sink);
  },
});

export const backfill_sink = defineTool({
  name: 'backfill_sink',
  privacy: TOOL_PRIVACY.backfill_sink,
  title: 'Backfill a sink',
  description:
    'Set preview:true to count users, events and groups without writing. Analytics backfills identify users, optionally identify groups, then walk activities oldest-first; backfill is free. Otherwise walk every member the sink’s filter selects into the far side, five hundred at a time, through the same mapping a live delivery uses. This writes a record per member into somebody’s CRM, so it is admin and it is worth reading `filter` on the sink first — a sink meant for customers and champions, pointed at the whole community, is how a CRM gains forty thousand contacts on a Tuesday. It resumes from its stored cursor rather than starting again, and re-running a page writes nothing new, because a backfill’s delivery ids are deterministic. `queued: false` means the cursor moved and no worker took it: start one, or run `ocmgr sink backfill` at a terminal.',
  input: BackfillSinkInput,
  output: BackfillSinkOutput,
  annotations: WRITE('Backfill a sink', true),
  write: true,
  adminOnly: true,
  cli: 'ocmgr sink backfill',
  route: 'POST /v1/sinks/{id}/backfill',
  handler: async (ctx, input) => {
    requireSinkAdmin(ctx, 'backfill_sink');
    if (input.preview)
      return ctx.run(async (tx) => ({
        id: (await getSink(tx, input.sink)).id,
        queued: false,
        preview: await previewSinkBackfill(tx, input.sink),
      }));
    const started = await ctx.run((tx) =>
      backfillSink(tx, input.sink, {
        ...(input.restart !== undefined ? { restart: input.restart } : {}),
        // Who asked for a record per member, on the audit row.
        actor: ctx.actor,
      }),
    );
    const submitted = await ctx.enqueueSinkBackfill?.(started.id);
    return { ...started, queued: submitted?.queued ?? false };
  },
});

export const list_sink_deliveries = defineTool({
  name: 'list_sink_deliveries',
  privacy: TOOL_PRIVACY.list_sink_deliveries,
  title: 'List sink deliveries',
  description:
    'What each sink actually wrote, and what it could not. One row per (sink, event) — that pair is unique, which is what makes a replayed event, a re-enqueued job and two workers racing converge on one upsert — carrying the subject it was about (a member, or a derived organisation), the action that ran, the record’s id over there, the attempt count and the vendor’s own reason for anything that did not go. This is the first call when somebody says the CRM is stale: a wall of `skipped` is a mapping or an account that is wrong and will stay wrong, which is a different problem from an empty list.',
  input: ListSinkDeliveriesInput,
  output: ListSinkDeliveriesOutput,
  annotations: READ('List sink deliveries'),
  write: false,
  cli: 'ocmgr sink deliveries',
  route: 'GET /v1/sink-deliveries',
  handler: async (ctx, input) => {
    const result = await ctx.run(async (tx) => {
      const page = await listSinkDeliveries(tx, {
        ...(input.since !== undefined ? { since: input.since } : {}),
        ...(input.offset !== undefined ? { offset: input.offset } : {}),
        ...(input.sink_id !== undefined ? { sinkId: input.sink_id } : {}),
        ...(input.member_id !== undefined ? { memberId: input.member_id } : {}),
        ...(input.organisation_id !== undefined ? { organisationId: input.organisation_id } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.held_erasures === true ? { heldErasures: true } : {}),
        ...(input.requested_erasures === true ? { requestedErasures: true } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      });
      /*
       * Asked about one person, answer the question they were really asking.
       *
       * "Where did a copy of Ada go?" is not the same question as "what did
       * each attempt do", and the delivery rows answer only the second: forty
       * updates are forty rows and one record in HubSpot. `records` is the
       * first question, with the sink's *name* on it — one more indexed read,
       * and only when a member was named.
       */
      if (input.member_id === undefined) return page;
      return { ...page, records: await sinkRecordsForMember(tx, input.member_id) };
    });
    if (ctx.adminEnabled) return result;
    /*
     * An email-keyed analytics sink's vendor user id is the member's address,
     * and an erasure keeps the addresses it owes the vendor until an admin
     * confirms it — so these can belong to people already erased. Only the
     * admin who decides that erasure (close_sink_erasure) needs them whole.
     */
    return maskEmailValues(result);
  },
});

export const retry_sink_delivery = defineTool({
  name: 'retry_sink_delivery',
  privacy: TOOL_PRIVACY.retry_sink_delivery,
  title: 'Retry a failed sink delivery',
  description:
    'Put one `failed` delivery back in the queue with its attempts reset, once whatever failed it is fixed. Nothing else re-queues a failed delivery, and a backfill skips erased members, so this is the only way back for an erasure that spent its six attempts (for example on a connection waiting to be reauthorised, before such deliveries were held). The next sweep delivers it through every check a fresh delivery passes. It writes to somebody else’s system again, so it is admin and audited. A skipped Amplitude erasure with the recorded HTTP 400 refusal can also be retried.',
  input: RetrySinkDeliveryInput,
  output: SinkDeliveryView,
  annotations: WRITE('Retry a failed sink delivery', true),
  write: true,
  adminOnly: true,
  cli: 'ocmgr sink retry',
  route: 'POST /v1/sink-deliveries/{id}/retry',
  handler: (ctx, input) => {
    requireSinkAdmin(ctx, 'retry_sink_delivery');
    return ctx.run((tx) =>
      retrySinkDelivery(tx, input.delivery_id, { actor: sinkActor(ctx.actor) }),
    );
  },
});

export const close_sink_erasure = defineTool({
  name: 'close_sink_erasure',
  privacy: TOOL_PRIVACY.close_sink_erasure,
  title: 'Resolve a held sink erasure',
  description:
    'Admin decision on a held erasure. action: close (default) sends no vendor deletion and stops retries, with the reason audited. action: confirm_vendor_deletion releases an analytics erasure awaiting_admin_confirmation for email/custom-field keys (every non-member_id key); member_id erasures run automatically. First preview with confirm:false; only after explicit owner approval send confirm:true with a non-personal reason. Confirming asks the selected vendor (Amplitude, Segment, Mixpanel or PostHog) to delete everything it holds for this user ID, including your own product data that Datum never sent. Close instead if you only want Datum to stop sending. Review delivery.deletion.confirmation.userIds. Both actions are admin-only, audited and idempotent. list_sink_deliveries with held_erasures:true lists these holds, vendor refusals and reconnect holds. Confirmation queues the existing deletion path; requested receipts do not claim completed erasure.',
  input: CloseSinkErasureInput,
  output: CloseSinkErasureOutput,
  annotations: {
    title: 'Resolve a held sink erasure',
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  write: true,
  adminOnly: true,
  cli: 'ocmgr sink close-erasure',
  route: 'POST /v1/sink-deliveries/{id}/close-erasure',
  handler: (ctx, input) => {
    requireSinkAdmin(ctx, 'close_sink_erasure');
    return ctx.run((tx) =>
      closeHeldSinkErasure(tx, input.delivery_id, {
        actor: sinkActor(ctx.actor),
        confirm: input.confirm,
        action: input.action,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      }),
    );
  },
});

export const send_sink_test = defineTool({
  name: 'send_sink_test',
  privacy: TOOL_PRIVACY.send_sink_test,
  title: 'Send one record to a sink',
  description:
    'Upsert one named subject into the far side, now, and report exactly what was sent — `member_id` on a sink about people, `organisation_id` on one about derived companies. This is a **real record in a real CRM**, not a preview, which is why it needs admin and why there is a minute’s cooldown between tests — a retry loop must not become thirty contacts. It runs whether or not the sink is enabled, because seeing what a sink would send is the reason to send one, but it still needs a verified key property: a test that created a duplicate would be a worse answer than a refusal. The `properties` it returns are the answer to "what leaves?" — with the personal-data gate applied, so an address absent here is an address that will never be sent. Pass the event’s data.event_id as event_id for actions responding to an event; Datum derives the retry key. Add idempotency_key only to separate workflows for the same event/tool. Completed retries return the first result even if text changes, with replayed: true and input_differed: true when different.',
  input: SendSinkTestInput,
  output: SendSinkTestOutput,
  annotations: WRITE('Send one record to a sink', false),
  write: true,
  adminOnly: true,
  cli: 'ocmgr sink test',
  route: 'POST /v1/sinks/{id}/test',
  handler: async (ctx, input) => {
    requireSinkAdmin(ctx, 'send_sink_test');
    if (ctx.sinkTest === undefined) throw new RequestRefusedError('CONFIG', NO_SINK_RUNTIME);
    // One of the two is present: the input refuses both and neither. The
    // sink's own subject is what decides how the engine reads it.
    return ctx.sinkTest(
      input.sink,
      (input.member_id ?? input.organisation_id) as string,
      input.idempotency_key,
      input.event_id,
    );
  },
});

export const send_to_sink = defineTool({
  name: 'send_to_sink',
  privacy: TOOL_PRIVACY.send_to_sink,
  title: 'Send selected records to a sink',
  description:
    'Queue 1–500 selected members or organisations for a verified, enabled sink. Admin only. First use dry_run to inspect the target and eligible count, ask the user to confirm that external write, then pass confirm: true. Writes that reach the CRM or warehouse cannot be recalled. The existing sync sweep submits durable upserts to sync.deliver on its minute sweeps; the live mapping, filter and personal-data gate apply at delivery. No test cooldown. Pass event_id for event-driven actions; idempotency_key separates workflows or retries. Completed retries return the first result with replayed and, when inputs changed, input_differed. A dry run writes nothing and contacts no external system.',
  input: SendToSinkInput,
  output: SendToSinkOutput,
  annotations: WRITE('Send selected records to a sink', false),
  write: true,
  adminOnly: true,
  cli: 'ocmgr sink send',
  route: 'POST /v1/sinks/{id}/send',
  handler: (ctx, input) => {
    requireSinkAdmin(ctx, 'send_to_sink');
    return ctx.run((tx) => sendToSink(tx, input, ctx.actor));
  },
});

export const resolve_hubspot_conflict = defineTool({
  name: 'resolve_hubspot_conflict',
  privacy: TOOL_PRIVACY.resolve_hubspot_conflict,
  title: 'Review a retired HubSpot contact conflict',
  description:
    'Preview a skipped HubSpot 409 using a proven retired member/contact from the same sink. Reads only that contact ID, checks its Datum key and merge marker, and compares its email with the current permitted mapped email. Default dry_run is read-only. After an owner reviews the contact, confirm:true with dry_run:false and the preview expected_updated_at clears only its email; it never merges or rekeys by email. Changed or unproven records are refused. The original skipped receipt is preserved. After cleared/already_clear, use send_sink_test for the returned current member ID. Confirmed retries are idempotent for this provider version; retry status gives a delay and rechecks before acting.',
  input: ResolveHubspotConflictInput,
  output: ResolveHubspotConflictOutput,
  annotations: {
    ...WRITE('Resolve a reviewed retired HubSpot contact conflict', false),
    destructiveHint: true,
    openWorldHint: true,
  },
  write: true,
  adminOnly: true,
  cli: 'ocmgr sink resolve-hubspot-conflict',
  route: 'POST /v1/sink-deliveries/{id}/resolve-hubspot-conflict',
  handler: (ctx, input) => {
    requireSinkAdmin(ctx, 'resolve_hubspot_conflict');
    if (!ctx.sinkResolveHubspotConflict) throw new RequestRefusedError('CONFIG', NO_SINK_RUNTIME);
    return ctx.sinkResolveHubspotConflict(input);
  },
});
