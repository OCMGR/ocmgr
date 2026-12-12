import { lockWorkspace, schema, type TenantDb, type TenantTx } from '@ocmgr/db';
import { invokeSinkAction, type SinkAction } from '@ocmgr/pieces-host';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { erasedGuard } from '../erasedGuard.js';
import { RequestRefusedError } from '../errors.js';
import { IdempotencyResult, idempotentPost } from '../idempotency.js';
import {
  loadSink,
  pieceContext,
  recordSinkAudit,
  type SinkRuntime,
  sinkProperties,
} from './runtime.js';

export const ResolveHubspotConflictInput = z
  .strictObject({
    delivery_id: z.uuid(),
    expected_sink_id: z.uuid().optional(),
    retired_member_id: z.uuid(),
    retired_contact_id: z.string().regex(/^[0-9]{1,30}$/),
    dry_run: z.boolean().default(true),
    confirm: z.boolean().default(false),
    expected_updated_at: z.iso.datetime({ offset: true }).max(40).optional(),
  })
  .refine((input) => input.dry_run || (input.confirm && input.expected_updated_at !== undefined), {
    message:
      'Preview first, then provide expected_updated_at and confirm: true to clear the retired contact email.',
  });
export type ResolveHubspotConflictInput = z.infer<typeof ResolveHubspotConflictInput>;
export const ResolveHubspotConflictOutput = z.object({
  status: z.enum(['preview', 'cleared', 'already_clear', 'retry']),
  deliveryId: z.uuid(),
  sinkId: z.uuid(),
  memberId: z.uuid(),
  retiredMemberId: z.uuid(),
  retiredContactId: z.string(),
  mergedIntoMemberId: z.uuid(),
  providerUpdatedAt: z.string(),
  retryAfterSeconds: z.number().optional(),
  retryAt: z.iso.datetime({ offset: true }).max(40).optional(),
  message: z.string(),
  ...IdempotencyResult,
});
export type ResolveHubspotConflictOutput = z.infer<typeof ResolveHubspotConflictOutput>;

const refuse = (message: string): never => {
  throw new RequestRefusedError('CONFLICT', message);
};
const Contact = z.object({
  body: z.object({
    id: z.string(),
    updatedAt: z.iso.datetime({ offset: true }).max(40),
    archived: z.boolean(),
    properties: z.record(z.string(), z.string().nullable()),
  }),
});

/** No lookup by email. Both the account's graph lineage and this sink's receipt are required. */
async function prepare(tx: TenantTx, input: ResolveHubspotConflictInput, runtime: SinkRuntime) {
  await lockWorkspace(tx, 'exclusive', 'sink.hubspot.recover');
  // After the lock: waiting for a busy workspace is not a slow statement.
  await tx.execute(sql`set local statement_timeout = '500ms'`);
  const [delivery] = await tx
    .select()
    .from(schema.sinkDeliveries)
    .where(eq(schema.sinkDeliveries.id, input.delivery_id))
    .limit(1);
  if (
    delivery?.action !== 'upsert' ||
    delivery.status !== 'skipped' ||
    !delivery.memberId ||
    !/^409(?:\s|:)/.test(delivery.lastError ?? '')
  )
    return refuse('Choose the original skipped HubSpot 409 upsert delivery.');
  if (input.expected_sink_id && delivery.sinkId !== input.expected_sink_id)
    return refuse('This delivery belongs to another destination.');
  const memberId = delivery.memberId;
  if (memberId === input.retired_member_id)
    return refuse('The retired and current members must differ.');
  await erasedGuard(tx, [memberId, input.retired_member_id]);
  const loaded = await loadSink(tx, delivery.sinkId, runtime);
  if (
    loaded.mapping.id !== 'hubspot' ||
    loaded.mapping.subject !== 'member' ||
    loaded.mapping.sink.piece !== '@activepieces/piece-hubspot' ||
    !loaded.mapping.sink.merge_property ||
    !loaded.sink.verifiedAt ||
    loaded.sink.deletedAt
  )
    return refuse('Recovery requires a verified, unarchived HubSpot contact sink.');
  const lineage = (
    await tx.execute<{ merged_into: string }>(sql`
    select retired.merged_into::text
    from members retired
    where retired.id = ${input.retired_member_id}::uuid
      and retired.status = 'tombstone' and retired.merged_into is not null
      and exists (select 1 from members active_member where active_member.id = ${memberId}::uuid and active_member.status = 'active')
      and exists (
        select 1 from sink_deliveries d
        where d.sink_id = ${delivery.sinkId}::uuid and d.member_id = retired.id
          and d.status = 'sent' and d.action = 'upsert' and d.far_id = ${input.retired_contact_id}
      )
      and exists (
        select 1 from audit_events a
        where a.action = 'member.merged'
          and a.subjects ->> 'loser' = retired.id::text
          and a.subjects ->> 'survivor' = retired.merged_into::text
          and jsonb_typeof(a.subjects -> 'moved') = 'array'
          and exists (select 1 from identities i where i.member_id = ${memberId}::uuid and a.subjects -> 'moved' ? i.id::text)
      )
    limit 1
  `)
  ).rows[0];
  if (!lineage)
    return refuse(
      'No proven same-sink retired contact and account lineage. Review the contact manually.',
    );
  const pending = (
    await tx.execute(sql`
    select 1 from sink_deliveries where sink_id = ${delivery.sinkId}::uuid
      and member_id in (${memberId}::uuid, ${input.retired_member_id}::uuid)
      and (status = 'pending' or leased_until > clock_timestamp()) limit 1
  `)
  ).rows;
  if (pending.length)
    return refuse('Wait for pending deliveries for these members to finish before recovery.');
  const { properties } = await sinkProperties(tx, loaded, memberId, 'upsert');
  const email = properties.email;
  if (typeof email !== 'string' || !email.trim())
    return refuse(
      'The current sink mapping and privacy settings must permit the current member email.',
    );
  return { loaded, memberId, mergedInto: lineage.merged_into, email };
}

/** Explicit operator recovery. This never merges/rekeys contacts, alters the graph, or rewrites the 409 receipt. */
export async function resolveHubspotConflict(
  db: TenantDb,
  workspaceId: string,
  raw: ResolveHubspotConflictInput,
  runtime: SinkRuntime,
): Promise<ResolveHubspotConflictOutput> {
  const input = ResolveHubspotConflictInput.parse(raw);
  const run = async (resumedRetry = false): Promise<ResolveHubspotConflictOutput> => {
    const prepared = await db.tenant(workspaceId, (tx) => prepare(tx, input, runtime));
    const { loaded, memberId, mergedInto, email } = prepared;
    const now = runtime.now ?? (() => new Date());
    const ctx = await pieceContext(db, workspaceId, loaded, runtime, now, {
      requireVerified: true,
    });
    const action: SinkAction = {
      action: 'custom_api_call',
      method: 'GET',
      path: '/crm/v3/objects/contacts/{key}',
      query: {
        properties: [
          'email',
          loaded.mapping.sink.key_property,
          loaded.mapping.sink.merge_property,
        ].join(','),
      },
      ok_status: [200],
    };
    const read = await invokeSinkAction(ctx, {
      sink: loaded.mapping,
      piece: loaded.piece,
      action,
      tokens: { key: input.retired_contact_id },
      runtime,
    }).catch(() =>
      refuse('Could not execute the HubSpot contact preview. Check the connection and retry.'),
    );
    if (read.status !== 'ok')
      return refuse(
        'Could not read the retired HubSpot contact. Retry the preview after checking access.',
      );
    const parsed = Contact.safeParse(read.response);
    if (!parsed.success)
      return refuse('HubSpot did not return a complete contact version for safe recovery.');
    const contact = parsed.data.body;
    const properties = contact.properties;
    if (
      contact.id !== input.retired_contact_id ||
      contact.archived ||
      !Object.hasOwn(properties, 'email') ||
      properties[loaded.mapping.sink.key_property] !== input.retired_member_id ||
      properties[loaded.mapping.sink.merge_property as string] !== mergedInto
    )
      return refuse(
        'The contact no longer has the expected retired Datum key and merge marker. Nothing was changed.',
      );
    const base = {
      deliveryId: input.delivery_id,
      sinkId: loaded.sink.id,
      memberId,
      retiredMemberId: input.retired_member_id,
      retiredContactId: input.retired_contact_id,
      mergedIntoMemberId: mergedInto,
      providerUpdatedAt: contact.updatedAt,
    };
    if (!properties.email) {
      // Only an earlier `retry` receipt sent a PATCH that went unconfirmed. An
      // empty email on resume is that clear taking effect, so it is recorded
      // once here; the completed receipt then answers every later request.
      if (resumedRetry)
        await recordSinkAudit(
          db,
          workspaceId,
          {
            action: 'sink.hubspot_conflict_resolved',
            actor: runtime.actor,
            subjects: {
              sinkId: loaded.sink.id,
              memberId,
              retiredMemberId: input.retired_member_id,
              deliveryId: input.delivery_id,
              farId: input.retired_contact_id,
            },
            after: {
              cleared: ['email'],
              providerUpdatedAt: contact.updatedAt,
              confirmedOnRetry: true,
            },
            now: now(),
          },
          runtime.log,
        );
      return {
        ...base,
        status: 'already_clear',
        message:
          'The retired contact email is already empty. Send the current member again using its new Datum ID.',
      };
    }
    if (properties.email.trim().toLowerCase() !== email.trim().toLowerCase())
      return refuse(
        'The retired contact email does not match the current permitted mapped email. Review the contact manually.',
      );
    if (input.dry_run)
      return {
        ...base,
        status: 'preview',
        message:
          'Review this retired contact in HubSpot. Confirm only if its matching email should be cleared; all other contact properties and the original conflict receipt will remain.',
      };
    if (contact.updatedAt !== input.expected_updated_at)
      return refuse(
        'The HubSpot contact changed after preview. Preview and review it again. Nothing was changed.',
      );
    // Recheck graph lineage, privacy and delivery ordering after the provider read.
    const current = await db.tenant(workspaceId, (tx) => prepare(tx, input, runtime));
    if (
      current.email !== email ||
      current.mergedInto !== mergedInto ||
      JSON.stringify(current.loaded.connection.config) !==
        JSON.stringify(loaded.connection.config) ||
      JSON.stringify(current.loaded.sink.fields) !== JSON.stringify(loaded.sink.fields)
    )
      return refuse('The connection or current member changed after preview. Start again.');
    const clear = await invokeSinkAction(ctx, {
      sink: loaded.mapping,
      piece: loaded.piece,
      action: { ...action, method: 'PATCH', query: {}, body: { properties: { email: '' } } },
      tokens: { key: input.retired_contact_id },
      runtime,
    }).catch(() => ({
      status: 'retry' as const,
      seconds: 60,
      reason: 'The HubSpot response was not confirmed.',
    }));
    if (clear.status === 'retry')
      return {
        ...base,
        status: 'retry',
        retryAfterSeconds: clear.seconds,
        retryAt: new Date(now().getTime() + clear.seconds * 1000).toISOString(),
        message:
          'HubSpot did not confirm the change. Retry this confirmed request after the indicated delay; the contact will be checked again.',
      };
    if (clear.status !== 'ok')
      return refuse(
        'HubSpot refused the email clear. No member retry was sent; review the contact before trying again.',
      );
    await recordSinkAudit(
      db,
      workspaceId,
      {
        action: 'sink.hubspot_conflict_resolved',
        actor: runtime.actor,
        subjects: {
          sinkId: loaded.sink.id,
          memberId,
          retiredMemberId: input.retired_member_id,
          deliveryId: input.delivery_id,
          farId: input.retired_contact_id,
        },
        after: { cleared: ['email'], providerUpdatedAt: contact.updatedAt },
        now: now(),
      },
      runtime.log,
    );
    return {
      ...base,
      status: 'cleared',
      message:
        'Retired contact email cleared. Send the current member again using its new Datum ID; the original conflict receipt is preserved.',
    };
  };
  if (input.dry_run) return run();
  return idempotentPost(
    (fn) => db.tenant(workspaceId, fn),
    {
      tool: 'resolve_hubspot_conflict',
      actor: runtime.actor ?? { type: 'user' },
      key: `${input.delivery_id}:${input.retired_member_id}:${input.retired_contact_id}:${input.expected_updated_at}`,
      input,
    },
    run,
    {
      outcome: (result) => (result.status === 'retry' ? 'retry' : 'complete'),
      resume: (previous) =>
        previous.retryAt && Date.parse(previous.retryAt) > (runtime.now?.() ?? new Date()).getTime()
          ? Promise.resolve(previous)
          : run(true),
    },
  );
}
