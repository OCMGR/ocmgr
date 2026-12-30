/**
 * `sink` — the CLI half of the sink tools (ADR 0031, and ADR 0019: nothing
 * is web-only and nothing is tool-only).
 *
 * A sink writes *state* into a system this instance does not own, which changes
 * two habits this file otherwise shares with `routing.ts`.
 *
 * **`--dry-run` on a sink write means something stronger than usual.** Creating,
 * updating and archiving a sink are rows in our own database and roll back the
 * way everything else does. `verify`, `backfill` and `test` are not: `verify`
 * creates a property in somebody's CRM, `test` upserts a record in it, and
 * `backfill` asks a worker to do the second one for every member a filter
 * selects. None of those can be rolled back by a transaction we control, so
 * `--dry-run` on them prints what *would* be done and talks to nobody — which
 * is the only honest reading of the flag when the side effect is in another
 * company's database.
 *
 * **A sink writes members, organisations or activities**, as its mapping
 * decides: `--mapping hubspot` writes a Contact per person, `--mapping
 * hubspot-companies` a Company per derived organisation. Every command here
 * prints the `subject` so a terminal can tell them apart without resolving a
 * mapping id, and the topics and the `--filter` vocabulary follow from it.
 *
 * **Addressed by id, not by name.** A routing rule is addressable by name
 * because the engine resolves one; `sinks` has no name lookup, and inventing
 * one here would be a second answer to "which sink?" that the tools and the
 * REST routes do not share. `ocmgr sink list --json` is one command away.
 */

import { connectorForConnection } from '@ocmgr/connectors';
import { DeliveryWindowDays } from '@ocmgr/core';
import {
  backfillSink,
  closeHeldSinkErasure,
  createSink,
  deleteSink,
  getSink,
  listSinkDeliveries,
  listSinks,
  liveCheckSink,
  previewSinkBackfill,
  previewSinkTest,
  ResolveHubspotConflictInput,
  resolveHubspotConflict,
  retrySinkDelivery,
  SendToSinkInput,
  type SinkFilter,
  sendSinkTest,
  sendToSink,
  updateSink,
  verifySink,
} from '@ocmgr/engine';
import { CloseSinkErasureInput, ListSinkDeliveriesInput, PreviewScopeVersion } from '@ocmgr/mcp';
import type { Command } from 'commander';
import { terminalActor } from '../actor.js';
import { databaseUrl, openHandles, parseJsonFlag, requireWorkspace } from '../context.js';
import { isoDate } from '../date-flag.js';
import { CliError } from '../errors.js';
import { positiveInt } from '../number-flag.js';
import { isHosted } from '../runtime-env.js';
import { submitSinkBackfill } from '../worker.js';
import { type GlobalOptions, withOutput } from './shared.js';
import { read, write } from './tenant.js';

/** `--fields name,email` → `['name', 'email']`; an empty string clears the list. */
function csv(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
}

/**
 * `--topics` is the one list where empty is not "all of them".
 *
 * Omitting it is: the default is the mapping's, not a family this file names —
 * every `member.*` topic for a sink about people, and for a sink about derived
 * organisations the `organisation.*` topics its own mapping declares, which is
 * why the help says "the mapping's own default" rather than listing five.
 *
 * An empty `--fields` means every field the mapping declares, which is a real
 * answer. An empty topic list means the sink is subscribed to *nothing*: it
 * keeps its `enabled: true`, `sink list` shows it live, and it delivers
 * nothing, for ever, with no row anywhere saying why. The tools' schema takes
 * `.min(1)` and refuses it; the CLI must enforce the same constraint.
 */
function topicList(raw: string | undefined): string[] | undefined {
  const parsed = csv(raw);
  if (parsed !== undefined && parsed.length === 0) {
    throw new CliError(
      'USAGE',
      'a sink subscribed to no topics delivers nothing; name at least one',
      'A member sink: member.created, member.updated, member.merged, member.split, ' +
        'member.redacted. An organisation sink: organisation.created, organisation.updated, ' +
        'organisation.dissolved. To stop a sink delivering, ' +
        '`ocmgr sink update <sink> --disable`.',
    );
  }
  return parsed;
}

/**
 * `--segment <id>` and `--filter <json>`, as the one audience a sink has.
 *
 * Refused together rather than merged, which is the engine's own rule: a
 * segment is an audience somebody already defined, and a filter typed beside it
 * is a second definition that will drift from the first.
 */
function audience(opts: { segment?: string; filter?: string }): SinkFilter | undefined {
  if (opts.segment === undefined && opts.filter === undefined) return undefined;
  if (opts.segment !== undefined && opts.filter !== undefined) {
    throw new CliError(
      'USAGE',
      '--segment and --filter are two ways to say who a sink is about; pass one',
    );
  }
  if (opts.segment !== undefined) return { segmentId: opts.segment };
  const parsed = parseJsonFlag(opts.filter, '--filter');
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new CliError(
      'USAGE',
      '--filter must be a JSON object',
      'A saved-filter tree in the language of the mapping’s subject: the member one, as ' +
        '`ocmgr segments preview --filter` takes it, or the organisation one — ' +
        '\'{"field":"organisation.members","op":"gte","value":3}\' is "accounts with three or ' +
        'more people in this community". A segment is a list of people, so an organisation ' +
        'sink takes --filter and not --segment.',
    );
  }
  return { filter: parsed };
}

const STATUSES = ['pending', 'sent', 'skipped', 'failed'] as const;

export function registerSinks(program: Command): void {
  const sink = program
    .command('sink')
    .description('Write this community into a CRM or a warehouse: sinks, and what they delivered');

  sink
    .command('list')
    .option('--segment <segment>', 'Only entries using this segment, by id or name')
    .description('Every sink, with its mapping, audience and last failure')
    .option('--window-days <n>', 'Delivery stats window, 1–90 days (default 7)')
    .option('--enabled', 'Only live sinks')
    .option('--disabled', 'Only switched-off sinks')
    .option('--include-archived', 'Include archived sinks')
    .option('--mapping <id>', 'Only sinks through this catalogue mapping')
    .option('--limit <n>', 'Page size (default 50, max 200)')
    .option('--cursor <cursor>', 'The nextCursor of the previous page')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            segment?: string;
            windowDays?: string;
            enabled?: boolean;
            disabled?: boolean;
            includeArchived?: boolean;
            mapping?: string;
            limit?: string;
            cursor?: string;
          },
        ) => {
          const ws = requireWorkspace(opts.workspace);
          const limit = positiveInt(opts.limit, '--limit');
          const windowDays = DeliveryWindowDays.parse(
            positiveInt(opts.windowDays, '--window-days'),
          );
          // Two flags rather than `--enabled=false`, for `routing rule list`'s
          // reason: at a terminal the negation reads better as a word.
          const enabled = opts.enabled === true ? true : opts.disabled === true ? false : undefined;
          out.result(
            await read(ws, (tx) =>
              listSinks(tx, {
                ...(opts.segment === undefined ? {} : { segment: opts.segment }),
                windowDays,
                ...(opts.includeArchived === undefined
                  ? {}
                  : { includeArchived: opts.includeArchived }),
                ...(enabled !== undefined ? { enabled } : {}),
                ...(opts.mapping !== undefined ? { mapping: opts.mapping } : {}),
                ...(limit !== undefined ? { limit } : {}),
                ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}),
              }),
            ),
          );
        },
      ),
    );

  sink
    .command('show <sink>')
    .description('One sink, with how far its backfill has walked')
    .action(
      withOutput(async (out, opts: GlobalOptions, id: string) => {
        const ws = requireWorkspace(opts.workspace);
        out.result(await read(ws, (tx) => getSink(tx, id)));
      }),
    );

  sink
    .command('create <name>')
    .description(
      'Start writing this community into a CRM, warehouse or analytics project (switched off)',
    )
    .option(
      '--config <json>',
      'Warehouse settings (mark_merges for members, include_titles and workflow_events for activities) or analytics settings (user_key, missing_key, lowercase_email, include_titles, groups, group_type, segment_events, outcome_tests, workflow_events, event_format [descriptive or classic])',
    )
    .requiredOption(
      '--mapping <id>',
      'The catalogue mapping, which also decides who the sink is about: hubspot, ' +
        'salesforce, snowflake, postgres, s3, google-sheets write people; hubspot-companies, ' +
        'salesforce-accounts, snowflake-organisations, postgres-organisations, s3-organisations, google-sheets-organisations write derived organisations; amplitude, segment, mixpanel and posthog track activities and identify users',
    )
    .requiredOption(
      '--connection <id>',
      'The reviewed piece or write-only analytics connection holding its credentials',
    )
    .option(
      '--topics <list>',
      'Comma-separated; omit for the mapping’s own default — every `member.*` topic for ' +
        'a sink about people, the `organisation.*` ones its mapping names for a sink about ' +
        'derived organisations',
    )
    .option('--segment <id>', 'Only members of this segment')
    .option('--filter <json>', 'A saved-filter tree instead of a segment')
    .option('--fields <list>', 'Only these of the mapping’s properties; omit for all of them')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            mapping: string;
            connection: string;
            topics?: string;
            segment?: string;
            filter?: string;
            fields?: string;
            config?: string;
          },
          name: string,
        ) => {
          const ws = requireWorkspace(opts.workspace);
          // Match `create_sink`'s `min(1)`: nothing below refuses `name: ""`,
          // which would leave the sink with no name to address it by.
          if (name === '') throw new CliError('USAGE', 'a sink needs a name');
          const topics = topicList(opts.topics);
          const fields = csv(opts.fields);
          const filter = audience(opts);
          out.result(
            await write(ws, opts.dryRun === true, (tx) =>
              createSink(tx, {
                name,
                mapping: opts.mapping,
                connectionId: opts.connection,
                actor: terminalActor(),
                ...(topics !== undefined ? { topics } : {}),
                ...(filter !== undefined ? { filter } : {}),
                ...(fields !== undefined ? { fields } : {}),
                ...(opts.config !== undefined
                  ? { config: parseJsonFlag(opts.config, '--config') as Record<string, unknown> }
                  : {}),
              }),
            ),
          );
        },
      ),
    );

  sink
    .command('update <sink>')
    .option('--expected <json>', 'Require these fields to still match before saving')
    .description('Rename a sink, change who it is about, or switch it on and off')
    .option(
      '--config <json>',
      'Replace analytics or warehouse settings (omit event_format to keep current names, changing mark_merges requires verification)',
    )
    .option('--name <name>', 'Rename it')
    .option('--topics <list>', 'Replace the topic list whole; at least one')
    .option('--segment <id>', 'Replace the audience with this segment')
    .option('--filter <json>', 'Replace the audience with this saved filter')
    .option('--fields <list>', 'Replace the allowed properties (empty string means all of them)')
    .option('--enable', 'Switch it on (refused until it has verified)')
    .option('--disable', 'Switch it off')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            name?: string;
            topics?: string;
            segment?: string;
            filter?: string;
            fields?: string;
            config?: string;
            enable?: boolean;
            disable?: boolean;
          },
          id: string,
        ) => {
          const ws = requireWorkspace(opts.workspace);
          if (opts.enable === true && opts.disable === true) {
            throw new CliError('USAGE', '--enable and --disable are opposites; pass one');
          }
          if (opts.name === '') throw new CliError('USAGE', '--name cannot be empty');
          const enabled = opts.enable === true ? true : opts.disable === true ? false : undefined;
          const topics = topicList(opts.topics);
          const fields = csv(opts.fields);
          const filter = audience(opts);
          out.result(
            await write(ws, opts.dryRun === true, (tx) =>
              updateSink(tx, id, {
                expected: opts.expectedFields,
                ...(opts.name !== undefined ? { name: opts.name } : {}),
                ...(topics !== undefined ? { topics } : {}),
                ...(filter !== undefined ? { filter } : {}),
                ...(fields !== undefined ? { fields } : {}),
                ...(opts.config !== undefined
                  ? { config: parseJsonFlag(opts.config, '--config') as Record<string, unknown> }
                  : {}),
                ...(enabled !== undefined ? { enabled } : {}),
                actor: terminalActor(),
              }),
            ),
          );
        },
      ),
    );

  sink
    .command('delete <sink>')
    .description('Archive a sink: it stops delivering, and what it wrote stays on the record')
    .action(
      withOutput(async (out, opts: GlobalOptions, id: string) => {
        const ws = requireWorkspace(opts.workspace);
        out.result(
          await write(ws, opts.dryRun === true, (tx) => deleteSink(tx, id, terminalActor())),
        );
      }),
    );

  sink
    .command('live-check <sink>')
    .description('Probe real vendor semantics using a throwaway record; --dry-run prints the plan')
    .option(
      '--field <name>',
      'Salesforce nillable numeric custom field (default OCMGR_Activity_90d__c)',
    )
    .action(
      withOutput(async (out, opts: GlobalOptions & { field?: string }, id: string) => {
        const ws = requireWorkspace(opts.workspace);
        const h = openHandles();
        try {
          const result = await liveCheckSink(
            h.db,
            ws,
            id,
            {
              connectorFor: connectorForConnection,
              actor: terminalActor(),
            },
            { dryRun: opts.dryRun === true, ...(opts.field ? { field: opts.field } : {}) },
          );
          out.result(result);
          if (result.ok === false)
            throw new CliError(
              'CONNECTOR',
              'Sink live check failed; inspect the step evidence on stdout',
            );
        } finally {
          await h.close();
        }
      }),
    );

  sink
    .command('verify <sink>')
    .description('Prove the key property exists on the far side, creating it where it can')
    .action(
      withOutput(async (out, opts: GlobalOptions, id: string) => {
        const ws = requireWorkspace(opts.workspace);
        const h = openHandles();
        try {
          // `--dry-run` cannot roll this back: the write it would make is a
          // schema change in somebody else's CRM. So it does not make it.
          if (opts.dryRun === true) {
            const found = await h.db.tenant(ws, (tx) => getSink(tx, id));
            out.result({ dryRun: true, sinkId: found.id, mapping: found.mapping });
            return;
          }
          out.result(
            await verifySink(h.db, ws, id, {
              connectorFor: connectorForConnection,
              actor: terminalActor(),
            }),
          );
        } finally {
          await h.close();
        }
      }),
    );

  sink
    .command('backfill <sink>')
    .option(
      '--scope-version <digest>',
      'Check the preview’s sink settings and full audience before the live walk',
    )
    .option('--preview', 'Count users, events and groups without starting')
    .description(
      'Send the selected members and, with mark_merges enabled, mark previously exported retired IDs',
    )
    .option('--restart', 'Start from the beginning rather than resuming the stored cursor')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { restart?: boolean; preview?: boolean; scopeVersion?: string },
          id: string,
        ) => {
          const ws = requireWorkspace(opts.workspace);
          const h = openHandles();
          try {
            if (opts.dryRun === true || opts.preview === true) {
              if (opts.scopeVersion !== undefined)
                throw new CliError('USAGE', 'Use --scope-version only when confirming a backfill.');
              const found = await h.db.tenant(ws, (tx) => getSink(tx, id));
              const { scopeVersion, ...preview } = await h.db.tenant(ws, (tx) =>
                previewSinkBackfill(tx, found.id),
              );
              out.result({
                dryRun: true,
                scopeVersion,
                preview,
                sinkId: found.id,
                filter: found.filter,
                cursor: found.backfill.cursor ?? null,
              });
              return;
            }
            const started = await h.db.tenant(ws, (tx) =>
              backfillSink(tx, id, {
                ...(opts.scopeVersion !== undefined
                  ? { scopeVersion: PreviewScopeVersion.parse(opts.scopeVersion) }
                  : {}),
                ...(opts.restart === true ? { restart: true } : {}),
                actor: terminalActor(),
              }),
            );
            // The cursor has moved whatever happens next; what may not have is
            // the walk. `queued: false` says so, and the hint names the fix.
            const submitted = await submitSinkBackfill({
              db: h.db,
              connectionString: databaseUrl(),
              ops: h.pool,
              workspaceId: ws,
              sinkId: started.id,
            });
            if (submitted.hint !== undefined) out.note(submitted.hint);
            out.result({ ...started, queued: submitted.queued });
          } finally {
            await h.close();
          }
        },
      ),
    );

  sink
    .command('retry <deliveryId>')
    .description(
      'Retry a failed delivery or a legacy Amplitude erasure skipped with “Amplitude request refused (400)”',
    )
    .action(
      withOutput(async (out, opts: GlobalOptions, deliveryId: string) => {
        const ws = requireWorkspace(opts.workspace);
        out.result(
          await write(ws, opts.dryRun === true, (tx) =>
            retrySinkDelivery(tx, deliveryId, { actor: terminalActor() }),
          ),
        );
        if (opts.dryRun !== true)
          out.note('Queued: a pieces worker sends it on its next sweep, within a minute.');
      }),
    );

  sink
    .command('close-erasure <deliveryId>')
    .description(
      'Preview resolving a held erasure; close sends no deletion, confirm_vendor_deletion releases analytics deletion',
    )
    .option(
      '--action <action>',
      'close (default) or confirm_vendor_deletion (admin confirmation of analytics deletion)',
    )
    .option('--confirm', 'Perform the selected action after reviewing its warning and user IDs')
    .option('--reason <text>', 'Request or ticket reference, without personal details')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { confirm?: boolean; reason?: string; action?: string },
          deliveryId: string,
        ) => {
          const ws = requireWorkspace(opts.workspace);
          const input = CloseSinkErasureInput.parse({
            delivery_id: deliveryId,
            confirm: opts.dryRun ? false : opts.confirm,
            reason: opts.reason,
            action: opts.action,
          });
          const result = await write(ws, opts.dryRun === true, (tx) =>
            closeHeldSinkErasure(tx, input.delivery_id, {
              actor: terminalActor(),
              confirm: input.confirm,
              action: input.action,
              ...(input.reason !== undefined ? { reason: input.reason } : {}),
            }),
          );
          out.result(result);
          out.note(result.warning);
        },
      ),
    );

  sink
    .command('deliveries')
    .description('List sink deliveries, outcomes and safe failure reasons')
    .option('--sink <id>', 'Only this sink’s deliveries')
    .option('--member <id>', 'Everything written about one person')
    .option('--organisation <id>', 'Everything written about one derived organisation')
    .option('--status <status>', 'pending, sent, skipped or failed')
    .option('--requested-erasures', 'Only sent analytics erasures with a vendor request receipt')
    .option(
      '--held-erasures',
      'Only erasures held for admin confirmation, a Segment Public API token, vendor rejection, local repair or reconnect',
    )
    .option(
      '--since <iso>',
      'Only deliveries updated at or after this instant, newest update first',
    )
    .option('--offset <n>', 'Matching deliveries to skip (default 0; live view, not a snapshot)')
    .option('--limit <n>', 'Page size (default 25, max 200)')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            sink?: string;
            member?: string;
            organisation?: string;
            status?: string;
            heldErasures?: boolean;
            requestedErasures?: boolean;
            since?: string;
            offset?: string;
            limit?: string;
          },
        ) => {
          const ws = requireWorkspace(opts.workspace);
          const limit = positiveInt(opts.limit, '--limit');
          const status = opts.status;
          const { since, offset } = ListSinkDeliveriesInput.parse({
            ...(opts.since !== undefined ? { since: isoDate(opts.since, '--since') } : {}),
            ...(opts.offset !== undefined ? { offset: Number(opts.offset) } : {}),
          });
          if (status !== undefined && !(STATUSES as readonly string[]).includes(status)) {
            throw new CliError('USAGE', `--status must be ${STATUSES.join(', ')}, got "${status}"`);
          }
          out.result(
            await read(ws, async (tx) => {
              return listSinkDeliveries(tx, {
                ...(since !== undefined ? { since } : {}),
                ...(offset !== undefined ? { offset } : {}),
                ...(opts.sink !== undefined ? { sinkId: opts.sink } : {}),
                ...(opts.member !== undefined
                  ? { memberId: opts.member, includeRecords: true }
                  : {}),
                ...(opts.organisation !== undefined ? { organisationId: opts.organisation } : {}),
                ...(status !== undefined ? { status: status as (typeof STATUSES)[number] } : {}),
                ...(opts.heldErasures === true ? { heldErasures: true } : {}),
                ...(opts.requestedErasures === true ? { requestedErasures: true } : {}),
                ...(limit !== undefined ? { limit } : {}),
              });
            }),
          );
        },
      ),
    );

  sink
    .command('send <sink>')
    .description(
      'Queue selected records for a verified, enabled sink after confirming the target and count',
    )
    .option('--organisation <key...>', 'Organisation ids or keys (1–500)')
    .option('--member <id...>', 'Member ids (1–500)')
    .option(
      '--action-id <uuid>',
      'Link one member write to a contact (CRM) or profile_sync (warehouse) action',
    )
    .option('--confirm', 'Confirm sending these records to the named external system')
    .option('--event-id <id>', 'Event data.event_id; derives a retry key')
    .option('--idempotency-key <key>', 'Retry key or workflow discriminator (1–200 characters)')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            organisation?: string[];
            member?: string[];
            actionId?: string;
            confirm?: boolean;
          },
          sink: string,
        ) => {
          const input = SendToSinkInput.parse({
            sink,
            organisation_ids: opts.organisation,
            action_id: opts.actionId,
            member_ids: opts.member,
            confirm: opts.confirm,
            dry_run: opts.dryRun,
            event_id: opts.eventId,
            idempotency_key: opts.idempotencyKey,
          });
          out.result(
            await read(requireWorkspace(opts.workspace), (tx) =>
              sendToSink(tx, input, terminalActor()),
            ),
          );
          if (!input.dry_run)
            out.note('Queued: a pieces worker picks up eligible records on its minute sweeps.');
        },
      ),
    );

  sink
    .command('test <sink> <subject>')
    .option('--event-id <id>', 'Event data.event_id; derives a retry key for 30 days')
    .option(
      '--idempotency-key <key>',
      'Optional retry key or workflow discriminator with --event-id (1–200 characters; 30 days)',
    )
    .description(
      'Upsert one named member — or one derived organisation, on an organisation sink — now, and print exactly what was sent',
    )
    .action(
      withOutput(async (out, opts: GlobalOptions, id: string, subject: string) => {
        const ws = requireWorkspace(opts.workspace);
        const hosted = isHosted();
        const h = openHandles();
        try {
          // As `verify`: the side effect is a record in a CRM, so the dry run
          // reads the sink and stops rather than pretending to roll one back.
          if (opts.dryRun === true) {
            const preview = await h.db.tenant(ws, (tx) =>
              previewSinkTest(tx, id, subject, { hosted }),
            );
            out.result({ dryRun: true, ...preview });
            return;
          }
          out.result(
            await sendSinkTest(h.db, ws, id, subject, {
              hosted,
              ...(opts.eventId === undefined ? {} : { event_id: opts.eventId }),
              ...(opts.idempotencyKey === undefined
                ? {}
                : { idempotency_key: opts.idempotencyKey }),
              connectorFor: connectorForConnection,
              actor: terminalActor(),
            }),
          );
        } finally {
          await h.close();
        }
      }),
    );
  sink
    .command('resolve-hubspot-conflict <delivery>')
    .description(
      'Preview a proven retired HubSpot contact; confirm a reviewed email clear, then send the current member again',
    )
    .requiredOption(
      '--retired-member <id>',
      'Retired Datum member ID proved by the original account lineage',
    )
    .requiredOption(
      '--retired-contact <id>',
      'Exact HubSpot contact ID previously written by this sink',
    )
    .option('--expected-sink <id>', 'Refuse unless the delivery belongs to this sink')
    .option('--expected-updated-at <timestamp>', 'Provider version returned by the preview')
    .option('--confirm', 'Confirm clearing only the reviewed retired contact email')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            retiredMember: string;
            retiredContact: string;
            expectedSink?: string;
            expectedUpdatedAt?: string;
            confirm?: boolean;
          },
          delivery: string,
        ) => {
          const input = ResolveHubspotConflictInput.parse({
            delivery_id: delivery,
            expected_sink_id: opts.expectedSink,
            retired_member_id: opts.retiredMember,
            retired_contact_id: opts.retiredContact,
            dry_run: opts.dryRun === true || !opts.confirm,
            confirm: opts.confirm ?? false,
            expected_updated_at: opts.expectedUpdatedAt,
          });
          if (opts.dryRun) {
            out.result({ dryRun: true, ...input, contactsProvider: false });
            return;
          }
          const h = openHandles();
          try {
            out.result(
              await resolveHubspotConflict(h.db, requireWorkspace(opts.workspace), input, {
                connectorFor: connectorForConnection,
                actor: terminalActor(),
              }),
            );
          } finally {
            await h.close();
          }
        },
      ),
    );
}
