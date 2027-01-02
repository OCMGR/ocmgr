/** Selected, confirmed upserts. The normal sync sweep hands these durable rows to sync.deliver. */
import { createHash, randomUUID } from 'node:crypto';
import type { Actor } from '@ocmgr/core';
import { lockWorkspace, schema, type TenantTx } from '@ocmgr/db';
import { eventsIncludePersonalData } from '@ocmgr/events';
import { AnalyticsSinkConfig, assertPieceEgress, sinkMappingById } from '@ocmgr/pieces-host';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { bindContactDelivery } from '../community-actions.js';
import { RequestRefusedError } from '../errors.js';
import {
  IdempotencyEventId,
  IdempotencyKey,
  IdempotencyResult,
  idempotencyPrincipal,
  idempotentWrite,
} from '../idempotency.js';
import { operationsAccess } from '../operations-access.js';
import { organisationReadySql } from '../organisation-erasure.js';
import { organisationKeyOf } from '../organisation-key.js';
import { organisationExportableSql } from '../organisation-send.js';
import { getWorkspaceSettings } from '../team-state.js';
import { audience } from './activity-backfill.js';
import { analyticsMembersWithKey } from './analytics-backfill.js';
import {
  assertConnectionCarriesPiece,
  organisationSinkPredicate,
  sinkPredicate,
  sinkRow,
} from './configuration.js';
import { sinkAuditRow } from './runtime.js';
import { SinkFilter } from './shared.js';

export const SendToSinkInput = z
  .strictObject({
    action_id: z
      .uuid()
      .optional()
      .describe(
        'Link one member write to your contact (CRM) or profile_sync (Google Sheets, BigQuery, PostgreSQL, Snowflake or S3) action.',
      ),
    sink: z.string().min(1).describe('The sink id or name.'),
    organisation_ids: z
      .array(z.string().min(1))
      .min(1)
      .max(500)
      .optional()
      .describe('Organisation ids or keys; live aliases resolve to their canonical organisation.'),
    member_ids: z.array(z.uuid()).min(1).max(500).optional(),
    idempotency_key: IdempotencyKey,
    event_id: IdempotencyEventId,
    confirm: z
      .boolean()
      .default(false)
      .describe(
        'Confirm the target and count before setting true. Queues real writes to another system.',
      ),
    dry_run: z
      .boolean()
      .default(false)
      .describe(
        'Return the plan without deliveries, receipts, audit writes or external calls; confirmation is not required.',
      ),
  })
  .refine((v) => (v.organisation_ids !== undefined) !== (v.member_ids !== undefined), {
    message:
      'Name exactly one of organisation_ids or member_ids (1–500), matching the sink subject.',
  });

export const SendToSinkOutput = z.object({
  ...IdempotencyResult,
  sink: z.uuid(),
  queued: z.int().nonnegative(),
  skipped: z.array(z.object({ id: z.string(), reason: z.string() })),
  deliveryIds: z.array(z.uuid()),
  plan: z
    .object({
      name: z.string(),
      subject: z.enum(['member', 'organisation']),
      count: z.int().nonnegative(),
      ids: z.array(z.uuid()),
    })
    .optional()
    .describe('Dry-run target and eligible subjects. queued is zero because nothing was written.'),
});

export async function sendToSink(
  tx: TenantTx,
  raw: z.input<typeof SendToSinkInput>,
  actor: Actor,
): Promise<z.infer<typeof SendToSinkOutput>> {
  const input = SendToSinkInput.parse(raw);
  const { confirm, dry_run, ...request } = input;
  const send = async (): Promise<z.infer<typeof SendToSinkOutput>> => {
    const sink = await sinkRow(tx, input.sink, false, !dry_run);
    if (!sink.enabled || sink.verifiedAt === null)
      throw new RequestRefusedError(
        'CONFLICT',
        'Enable and verify the sink before sending records',
      );
    if (sink.subject === 'activity' && sink.kind === 'warehouse')
      throw new RequestRefusedError(
        'USAGE',
        'Use sink backfill with the member filter to send activity rows.',
      );
    if (
      input.action_id &&
      ((sink.kind !== 'crm' &&
        !(
          sink.kind === 'warehouse' &&
          ['google-sheets', 'bigquery', 's3', 'snowflake', 'postgres'].includes(sink.mapping)
        )) ||
        sink.subject !== 'member' ||
        input.member_ids?.length !== 1)
    )
      throw new RequestRefusedError(
        'USAGE',
        'Link an action only to a single CRM, Google Sheets, BigQuery, PostgreSQL, Snowflake or S3 member write.',
      );
    const organisation = sink.subject === 'organisation';
    if (organisation !== (input.organisation_ids !== undefined))
      throw new RequestRefusedError(
        'USAGE',
        organisation
          ? 'This sink writes one record per organisation. Name organisations, not members.'
          : 'This sink writes records about members. Name members, not organisations.',
      );
    const mapping = sinkMappingById(sink.mapping);
    const { piece } = await assertConnectionCarriesPiece(tx, sink.connectionId, mapping);
    assertPieceEgress(piece.piece);
    const refs = input.organisation_ids ?? (input.member_ids as string[]);
    const uniqueRefs = [...new Set(refs.map((ref) => (organisation ? ref : ref.toLowerCase())))];
    const resolved = organisation
      ? (
          await tx.execute<{ ref: string; id: string | null }>(sql`
          select r.ref, o.id from (values ${sql.join(
            uniqueRefs.map((ref) => {
              const key = organisationKeyOf(ref);
              // Only UUID references need an id lookup. Keep the column typed
              // so a maximum-size selection cannot scan the graph 500 times.
              const id = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(key) ? key : null;
              return sql`(${ref}::text, ${id}::uuid, ${key}::text)`;
            }),
            sql`, `,
          )}) r(ref, id, key)
          left join organisations source on source.id = r.id and ${organisationReadySql(sql`source.id`)}
          left join organisation_aliases a
            on a.alias_key = coalesce(source.key, r.key) and a.removed_at is null
          left join organisations o on o.key = coalesce(a.canonical_key, source.key, r.key) and ${organisationReadySql(sql`o.id`)}
        `)
        ).rows
      : (
          await tx.execute<{ ref: string; id: string | null }>(sql`
          select r.ref, m.id from (values ${sql.join(
            uniqueRefs.map((ref) => sql`(${ref}::text)`),
            sql`, `,
          )}) r(ref)
          left join members m on m.id = r.ref::uuid
        `)
        ).rows;
    const missing = resolved.find((row) => row.id === null);
    if (missing)
      throw new RequestRefusedError(
        'NOT_FOUND',
        `No ${sink.subject} ${missing.ref} in this workspace.`,
      );
    const byRef = new Map(resolved.map((row) => [row.ref, row.id as string]));
    const ids = [...new Set(resolved.map((row) => row.id as string))];
    const filter = SinkFilter.parse(sink.filter);
    const predicate = organisation
      ? sql`${await organisationSinkPredicate(tx, filter, ids)} and ${organisationExportableSql(await getWorkspaceSettings(tx))}`
      : sink.kind === 'analytics'
        ? await audience(tx, sink)
        : sql`m.status = 'active'
            and not exists (select 1 from audit_events a where a.action = 'member.redacted'
              and a.subjects->>'memberId' = m.id::text)
            and ${(await sinkPredicate(tx, filter)) ?? sql`true`}`;
    const targets = sql.join(
      ids.map((id) => sql`${id}::uuid`),
      sql`, `,
    );
    const matches = (
      await tx.execute<{ id: string }>(
        organisation
          ? sql`select o.id from organisations o where o.id in (${targets}) and ${predicate}`
          : sql`select m.id from members m
          left join lateral (select p.* from member_profiles p
            where p.workspace_id = m.workspace_id and p.member_id = m.id offset 0) p on true
          where m.id in (${targets}) and ${predicate}`,
      )
    ).rows.map((row) => row.id);
    const eligible = new Set(matches);
    const keyed =
      sink.kind === 'analytics'
        ? new Set(
            await analyticsMembersWithKey(
              tx,
              sink,
              matches,
              AnalyticsSinkConfig.parse(sink.config),
              await eventsIncludePersonalData(tx),
            ),
          )
        : undefined;
    const skipped: { id: string; reason: string }[] = [];
    const chosen: string[] = [];
    const seen = new Set<string>();
    for (const ref of refs) {
      const id = byRef.get(organisation ? ref : ref.toLowerCase()) as string;
      if (seen.has(id)) skipped.push({ id, reason: 'duplicate subject' });
      else if (!eligible.has(id))
        skipped.push({
          id,
          reason: organisation
            ? 'organisation is outside the sink filter or withheld by community or personal-data rules'
            : 'subject is not eligible under the sink filter and community or erasure rules',
        });
      else if (keyed && !keyed.has(id))
        skipped.push({ id, reason: 'no usable analytics destination ID' });
      else chosen.push(id);
      seen.add(id);
    }
    if (input.action_id) {
      const member = chosen[0];
      if (!member)
        throw new RequestRefusedError(
          'CONFLICT',
          'The member is ineligible. No action was linked.',
        );
      if (dry_run)
        await bindContactDelivery(
          tx,
          operationsAccess(actor, false, false),
          input.action_id,
          member,
          undefined,
          sink.kind === 'crm' ? 'contact' : 'profile_sync',
        );
    }
    if (dry_run)
      return {
        sink: sink.id,
        queued: 0,
        skipped,
        deliveryIds: [],
        plan: {
          name: sink.name,
          subject: organisation ? 'organisation' : 'member',
          count: chosen.length,
          ids: chosen,
        },
      };
    if (!confirm)
      throw new RequestRefusedError(
        'USAGE',
        `Confirm sending ${chosen.length} ${sink.subject} records to ${sink.name} with confirm: true (--confirm). Writes that reach the destination cannot be recalled.`,
      );
    // Never store a caller's raw retry key. Scope matches tool receipts, including
    // event workflows' client identity; distinct admins/workflows cannot suppress each other.
    const key =
      input.idempotency_key === undefined && input.event_id === undefined
        ? null
        : createHash('sha256')
            .update(
              JSON.stringify([
                tx.workspaceId,
                'send_to_sink',
                idempotencyPrincipal(actor),
                input.event_id === undefined ? null : (actor.clientId ?? null),
                input.event_id?.toLowerCase() ?? null,
                input.idempotency_key ?? null,
              ]),
            )
            .digest('hex');
    const created =
      chosen.length === 0
        ? []
        : await tx
            .insert(schema.sinkDeliveries)
            .values(
              chosen.map((id) => ({
                sinkId: sink.id,
                eventId: randomUUID(),
                usageBackfill: false,
                requestProtocol: 0 as const,
                idempotencyKey: key,
                subjectKind: organisation ? 'organisation' : 'member',
                ...(organisation ? { organisationId: id } : { memberId: id }),
                action: 'upsert',
              })),
            )
            .onConflictDoNothing()
            .returning({
              id: schema.sinkDeliveries.id,
              memberId: schema.sinkDeliveries.memberId,
              organisationId: schema.sinkDeliveries.organisationId,
            });
    const bound = created[0];
    if (input.action_id && !bound?.memberId)
      throw new RequestRefusedError(
        'CONFLICT',
        'Delivery already queued. No new action was linked. Check Outbox.',
      );
    if (input.action_id && bound?.memberId)
      await bindContactDelivery(
        tx,
        operationsAccess(actor, false, false),
        input.action_id,
        bound.memberId,
        bound.id,
        sink.kind === 'crm' ? 'contact' : 'profile_sync',
      );
    const delivered = new Map(created.map((row) => [row.organisationId ?? row.memberId, row.id]));
    for (const id of chosen)
      if (!delivered.has(id))
        skipped.push({ id, reason: 'already queued for this idempotency key' });
    const deliveryIds = chosen.flatMap((id) =>
      delivered.has(id) ? [delivered.get(id) as string] : [],
    );
    await sinkAuditRow(tx, {
      action: 'sink.send_requested',
      actor,
      subjects: { sinkId: sink.id, mapping: sink.mapping },
      after: { queued: deliveryIds.length, skipped: skipped.length, deliveryIds },
      now: new Date(),
    });
    return { sink: sink.id, queued: deliveryIds.length, skipped, deliveryIds };
  };
  // A dry run never reserves a receipt. Confirmation is required even on a retry.
  if (dry_run || !confirm) return send();
  // Fence action binding before taking the idempotency and sink row locks.
  if (input.action_id) await lockWorkspace(tx, 'shared');
  return idempotentWrite(
    tx,
    {
      tool: 'send_to_sink',
      actor,
      key: input.idempotency_key,
      eventId: input.event_id,
      input: request,
    },
    send,
  );
}
