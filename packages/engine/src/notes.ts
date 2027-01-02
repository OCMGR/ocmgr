import { createHash, randomUUID } from 'node:crypto';
import { type Actor, CalendarDay, checkExpected, expectedFields, instantMillis } from '@ocmgr/core';
import {
  clockNow,
  type FollowUpPart,
  lockWorkspace,
  ownMemberships,
  schema,
  type TenantTx,
} from '@ocmgr/db';
import { lockWorkspace as lockVault } from '@ocmgr/vault';
import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { BULK_MEMBER_LIMIT } from './constants.js';
import { erasedGuard } from './erasedGuard.js';
import {
  BulkLimitError,
  NoteAccessError,
  NoteConflictError,
  NoteMentionError,
  SegmentStatusError,
} from './errors.js';
import {
  IdempotencyEventId,
  IdempotencyKey,
  IdempotencyResult,
  idempotentWrite,
} from './idempotency.js';
import { addToSegment, getSegment } from './labels.js';
import { resolveMemberId, resolveMemberIds } from './member-resolution.js';
import { getOrganisation } from './organisations.js';
import { enteredSinceSql } from './segment-carried.js';
import { evaluateSegmentsFor } from './segment-membership.js';

/**
 * What a note can be about (ADR 0036, decision 7). Organisation notes are
 * written by the account team about a company rather than any one person in it.
 */
export const NOTE_TARGET_TYPES = ['member', 'segment', 'organisation'] as const;
export type NoteTargetType = (typeof NOTE_TARGET_TYPES)[number];

const target = {
  targetType: z.enum(NOTE_TARGET_TYPES).describe('The kind of record this note belongs to.'),
  targetId: z
    .string()
    .trim()
    .min(1)
    .describe('Member UUID, segment name or UUID, or organisation key or UUID.'),
};
export const AddNoteInput = z
  .strictObject({
    idempotency_key: IdempotencyKey,
    event_id: IdempotencyEventId,
    ...target,
    mentions: z
      .array(z.string().min(1))
      .max(50)
      .optional()
      .describe(
        'Workspace user IDs from list_workspace_users. Omit to detect @name and @email from the body; an explicit list takes precedence.',
      ),
    body: z.string().trim().min(1).max(8192).describe('The note text.'),
    requestId: z
      .string()
      .trim()
      .min(1)
      .max(256)
      .optional()
      .describe(
        'Stable retry key for a manual note. Required unless event_id or idempotency_key is supplied; those keys take precedence.',
      ),
  })
  .refine((input) => input.targetType !== 'member' || z.uuid().safeParse(input.targetId).success, {
    path: ['targetId'],
    message: 'A member target needs a UUID.',
  })
  .refine(
    (input) =>
      input.requestId !== undefined ||
      input.event_id !== undefined ||
      input.idempotency_key !== undefined,
    {
      path: ['requestId'],
      message: 'Supply a stable requestId, or event_id / idempotency_key for retry safety.',
    },
  );
export const NoteOutput = z.strictObject({
  ...IdempotencyResult,
  mentions: z.array(z.string()),
  id: z.uuid(),
  ...target,
  targetId: z.uuid(),
  body: z.string().nullable(),
  createdAt: z.iso.datetime(),
  redactedAt: z.iso.datetime().nullable(),
  editedAt: z.iso.datetime().nullable(),
  createdBy: z.strictObject({ type: z.string(), id: z.string().nullable() }),
});
export const ListNotesInput = z
  .strictObject({
    ...target,
    limit: z.number().int().min(1).max(100).default(25),
    cursor: z.uuid().optional(),
  })
  .refine((input) => input.targetType !== 'member' || z.uuid().safeParse(input.targetId).success, {
    path: ['targetId'],
    message: 'A member target needs a UUID.',
  });
export const ListNotesOutput = z.strictObject({
  total: z.int().nonnegative().describe('Visible notes on this subject, before pagination.'),
  notes: z.array(NoteOutput),
  nextCursor: z.uuid().optional(),
});
/**
 * Set or clear a status in a segment, for one member or up to 500 (ADR 0036,
 * decision 6). `memberId` is the single form the route's path carries;
 * `memberIds` is the action bar's bulk form. Exactly one of the two.
 */
export const SegmentMemberStatusInput = z
  .strictObject({
    segment: z.string().min(1),
    memberId: z.uuid().optional(),
    memberIds: z.array(z.uuid()).min(1).optional(),
    status: z.string().trim().min(1).max(100).nullable().optional(),
    snooze_until: z
      .union([
        CalendarDay,
        z.iso.datetime().refine((at) => !at.startsWith('0000-'), 'Use a year from 0001 to 9999.'),
      ])
      .nullable()
      .optional()
      .describe(
        'Hide until this ISO timestamp or date (midnight UTC); null clears the snooze. Omit status to keep it.',
      ),
  })
  .refine((v) => v.status !== undefined || v.snooze_until !== undefined, {
    message: 'give status or snooze_until',
  })
  .refine((v) => (v.memberId === undefined) !== (v.memberIds === undefined), {
    message: 'give memberId (one member) or memberIds (several), not both and not neither',
  });
export const SegmentMemberStatusOutput = z.strictObject({
  segmentId: z.uuid(),
  member: z.boolean().optional(),
  kind: z.enum(['explicit', 'filter', 'both']).nullable().optional(),
  enteredAt: z.iso.datetime().nullable().optional(),
  /** The member, on the single form. */
  memberId: z.uuid().optional(),
  /** Every member the call named, after following merges. */
  memberIds: z.array(z.uuid()).optional(),
  status: z
    .string()
    .nullable()
    .optional()
    .describe('Omitted for bulk snooze-only writes; existing statuses are unchanged.'),
  snoozedUntil: z.iso.datetime().nullable().optional(),
  setByType: z
    .string()
    .nullable()
    .optional()
    .describe('user holds a manual choice; system means automatic.'),
  setById: z.string().nullable().optional(),
  /** Members whose status this call changed; the rest already had it. */
  changed: z.number().int().optional(),
});
const view = (row: typeof schema.notes.$inferSelect) => ({
  id: row.id,
  mentions: row.mentionUserIds,
  targetType: row.memberId
    ? ('member' as const)
    : row.segmentId
      ? ('segment' as const)
      : ('organisation' as const),
  targetId: row.memberId ?? row.segmentId ?? (row.organisationId as string),
  body: row.body,
  createdAt: row.createdAt.toISOString(),
  redactedAt: row.redactedAt?.toISOString() ?? null,
  editedAt: row.editedAt?.toISOString() ?? null,
  createdBy: { type: row.createdByType, id: row.createdById },
});
async function resolveTarget(
  tx: TenantTx,
  input: { targetType: NoteTargetType; targetId: string },
) {
  if (input.targetType === 'member') return resolveMemberId(tx, input.targetId);
  if (input.targetType === 'segment') return (await getSegment(tx, input.targetId)).id;
  return (await getOrganisation(tx, input.targetId, { limit: 1 })).id;
}

/** The note's subject as the three columns, exactly one of them set. */
function subjectColumns(targetType: NoteTargetType, id: string) {
  return {
    memberId: targetType === 'member' ? id : null,
    segmentId: targetType === 'segment' ? id : null,
    organisationId: targetType === 'organisation' ? id : null,
  };
}

async function noteRevision(tx: TenantTx, noteId: string, which: 'first' | 'last') {
  const revisions = schema.noteRevisions;
  const order = which === 'first' ? asc : desc;
  const [revision] = await tx
    .select({ body: revisions.body, mentionUserIds: revisions.mentionUserIds })
    .from(revisions)
    .where(eq(revisions.noteId, noteId))
    .orderBy(order(revisions.replacedAt), order(revisions.id))
    .limit(1);
  return revision;
}

// Keep receipts free of note text. The first edit saved the creation body and
// recipients together, and erasure clears that revision along with the note.
async function creationVersion(tx: TenantTx, row: typeof schema.notes.$inferSelect) {
  if (!row.editedAt || row.redactedAt) return row;
  const original = await noteRevision(tx, row.id, 'first');
  if (!original || original.body === null)
    throw new NoteConflictError('The original note is no longer available.');
  return { ...row, ...original, editedAt: null };
}

export async function addNote(
  tx: TenantTx,
  raw: z.input<typeof AddNoteInput>,
  actor: Actor = { type: 'system' },
  beforeWrite?: () => Promise<void>,
) {
  const input = AddNoteInput.parse(raw);
  input.mentions = [...new Set(input.mentions ?? [])].sort();
  return idempotentWrite(
    tx,
    { tool: 'add_note', actor, key: input.idempotency_key, eventId: input.event_id, input },
    async () => {
      await beforeWrite?.();
      return addNoteOnce(
        tx,
        {
          ...input,
          requestId:
            input.idempotency_key === undefined && input.event_id === undefined
              ? input.requestId
              : `idempotency:${randomUUID()}`,
        },
        actor,
      );
    },
    {
      save: (note) => ({ id: note.id }),
      load: async (receipt) => {
        const [row] = await tx
          .select()
          .from(schema.notes)
          .where(eq(schema.notes.id, String(receipt.id)));
        if (!row) throw new NoteConflictError('The recorded note is no longer available.');
        return view(await creationVersion(tx, row));
      },
    },
  );
}
async function addNoteOnce(
  tx: TenantTx,
  raw: z.input<typeof AddNoteInput>,
  actor: Actor = { type: 'system' },
) {
  const input = AddNoteInput.parse(raw);
  input.mentions = [...new Set(input.mentions ?? [])].sort();
  const requestId = createHash('sha256')
    .update(input.requestId ?? randomUUID())
    .digest('hex');
  // Vault fence shared: only excludes erasure and rotation (ADR 0053).
  await lockVault(tx, 'shared');
  await lockWorkspace(tx, 'exclusive', 'notes.add');
  const id = await resolveTarget(tx, input);
  if (input.targetType === 'member') await erasedGuard(tx, [id]);
  const [existing] = await tx
    .select()
    .from(schema.notes)
    .where(eq(schema.notes.requestId, requestId));
  const subject = subjectColumns(input.targetType, id);
  if (existing) {
    const previous = await creationVersion(tx, existing);
    if (
      previous.memberId !== subject.memberId ||
      previous.segmentId !== subject.segmentId ||
      previous.organisationId !== subject.organisationId ||
      (!previous.redactedAt &&
        (previous.body !== input.body ||
          JSON.stringify(previous.mentionUserIds) !== JSON.stringify(input.mentions)))
    )
      throw new NoteConflictError(
        'This note request ID was already used for different content or a different target.',
      );
    return view(previous); // An erased request remains erased on retry.
  }
  const [row] = await tx
    .insert(schema.notes)
    .values({
      ...subject,
      body: input.body,
      mentionUserIds: input.mentions,
      requestId,
      createdByType: actor.type,
      createdById: actor.id ?? null,
    })
    .returning();
  if (!row) throw new Error('Note insert returned no row');
  await tx.insert(schema.auditEvents).values({
    action: 'note.added',
    actorType: actor.type,
    actorId: actor.id ?? null,
    subjects: {
      noteId: row.id,
      ...(row.memberId
        ? { memberId: row.memberId }
        : row.segmentId
          ? { segmentId: row.segmentId }
          : { organisationId: row.organisationId }),
    },
  });
  if (row.memberId) await evaluateSegmentsFor(tx, [row.memberId], { by: 'note.added' });
  return view(row);
}
export async function listNotes(tx: TenantTx, raw: z.input<typeof ListNotesInput>) {
  const input = ListNotesInput.parse(raw),
    id = await resolveTarget(tx, input);
  const subject =
    input.targetType === 'member'
      ? eq(schema.notes.memberId, id)
      : input.targetType === 'segment'
        ? eq(schema.notes.segmentId, id)
        : eq(schema.notes.organisationId, id);
  const [count] = await tx
    .select({ total: sql<number>`count(*)::int` })
    .from(schema.notes)
    .where(and(subject, isNull(schema.notes.redactedAt), isNull(schema.notes.deletedAt)));
  const rows = await tx
    .select()
    .from(schema.notes)
    .where(
      and(
        input.targetType === 'member'
          ? eq(schema.notes.memberId, id)
          : input.targetType === 'segment'
            ? eq(schema.notes.segmentId, id)
            : eq(schema.notes.organisationId, id),
        isNull(schema.notes.redactedAt),
        isNull(schema.notes.deletedAt),
        input.cursor
          ? sql`(${schema.notes.createdAt}, ${schema.notes.id}) < (select created_at, id from notes where id = ${input.cursor}::uuid)`
          : undefined,
      ),
    )
    .orderBy(desc(schema.notes.createdAt), desc(schema.notes.id))
    .limit(input.limit + 1);
  const page = rows.slice(0, input.limit);
  return {
    total: count?.total ?? 0,
    notes: page.map(view),
    ...(rows.length > input.limit ? { nextCursor: page.at(-1)?.id } : {}),
  };
}
export const GetSegmentMemberStatusInput = z.strictObject({
  segment: z.string().min(1),
  memberId: z.uuid(),
});

/**
 * A member's status in a segment: the explicit row's first, then the open
 * membership's — a hand-added member's status lives on the explicit row, and a
 * filter member's on the membership the filter opened (ADR 0036).
 */
export async function getSegmentMemberStatus(
  tx: TenantTx,
  input: z.infer<typeof GetSegmentMemberStatusInput>,
) {
  const memberId = await resolveMemberId(tx, input.memberId),
    segmentId = (await getSegment(tx, input.segment)).id;
  const [row] = (
    await tx.execute<{
      kind: 'explicit' | 'filter' | 'both';
      entered_at: Date | string;
      status: string | null;
      set_by_type: string | null;
      set_by_id: string | null;
      snoozed_until: Date | string | null;
    }>(sql`
    select case when em.member_id is not null then em.status else sm.status end as status,
      case when em.member_id is not null then em.set_by_type else sm.set_by_type end as set_by_type,
      case when em.member_id is not null then em.set_by_id else sm.set_by_id end as set_by_id,
      case when em.member_id is not null then em.snoozed_until else sm.snoozed_until end as snoozed_until,
      ${enteredSinceSql('sm')} as entered_at, sm.kind
    from segment_memberships sm left join segment_members em
      on em.segment_id = sm.segment_id and em.member_id = sm.member_id
    where sm.segment_id = ${segmentId}::uuid and sm.member_id = ${memberId}::uuid and sm.left_at is null
  `)
  ).rows;
  return {
    segmentId,
    memberId,
    member: row !== undefined,
    kind: row?.kind ?? null,
    enteredAt: row ? new Date(row.entered_at).toISOString() : null,
    status: row?.status ?? null,
    snoozedUntil: row?.snoozed_until ? new Date(row.snoozed_until).toISOString() : null,
    setByType: row?.set_by_type ?? null,
    setById: row?.set_by_id ?? null,
  };
}

/**
 * Set or clear a status, for one member or for a selection (ADR 0036, decision 6).
 *
 * Three kinds of member, and each keeps its status where it belongs:
 *
 * - **Added by hand**: `segment_members.status`.
 * - **Matched by the filter**: the open `segment_memberships` row. Writing a
 *   `segment_members` row instead would make them explicit, and a person who
 *   marked somebody "contacted" did not mean to pin them into the segment for
 *   ever. It persists while the filter keeps matching them — a re-evaluation
 *   that keeps them in touches no row — and leaves with them.
 * - **Not in it at all**: added explicitly, then set, because "put them in the
 *   list as contacted" is a thing people do. Clearing is not that: a `null`
 *   for somebody outside the segment changes nothing and adds nobody, because
 *   there is no status of theirs here to clear.
 *
 * When the segment has a vocabulary, a status outside it is refused before
 * anything is written; a segment without one takes free text. Clearing
 * (`null`) is always allowed.
 * At most 500 in one call, one audit row per member whose status changed.
 */
export async function setSegmentMemberStatus(
  tx: TenantTx,
  raw: z.input<typeof SegmentMemberStatusInput>,
  actor: Actor = { type: 'system' },
): Promise<z.infer<typeof SegmentMemberStatusOutput>> {
  const input = SegmentMemberStatusInput.parse(raw);
  const requested = input.memberIds ?? [input.memberId as string];
  if (requested.length > BULK_MEMBER_LIMIT)
    throw new BulkLimitError(requested.length, BULK_MEMBER_LIMIT, 'set_segment_member_status');
  await lockWorkspace(tx, 'exclusive', 'segment.status');
  const segment = await getSegment(tx, input.segment);
  if (
    input.status != null &&
    segment.statuses.length &&
    !segment.statuses.some((s) => s.key === input.status)
  ) {
    throw new SegmentStatusError(
      `"${input.status}" is not a status of "${segment.name}": it takes ${segment.statuses.map((s) => s.key).join(', ')}. Change the vocabulary with update_segment.`,
    );
  }
  const resolved = await resolveMemberIds(tx, requested);
  const memberIds = [...new Set(requested.map((id) => resolved.get(id) as string))];
  await erasedGuard(tx, memberIds);
  type StatusRow = {
    member_id: string;
    status: string | null;
    set_by_type: string | null;
    set_by_id: string | null;
    snoozed_until: Date | string | null;
    /** Where a status that came with a merge or an undo was written. */
    status_from?: FollowUpPart | null;
  };
  const readExplicit = async (members: string[]) =>
    (
      await tx.execute<StatusRow>(sql`
      select member_id,status,set_by_type,set_by_id,snoozed_until,
        follow_up->'status' as status_from from segment_members
      where segment_id = ${segment.id}::uuid and member_id = any(${sql.param(members)}::uuid[])
    `)
    ).rows;
  const explicit = new Map((await readExplicit(memberIds)).map((r) => [r.member_id, r]));
  const filtered = new Map(
    (
      await tx.execute<StatusRow>(
        sql`select member_id,status,set_by_type,set_by_id,snoozed_until,
            follow_up->'status' as status_from from segment_memberships
          where segment_id = ${segment.id}::uuid and left_at is null
            and member_id = any(${sql.param(memberIds)}::uuid[])`,
      )
    ).rows
      .filter((r) => !explicit.has(r.member_id))
      .map((r) => [r.member_id, r]),
  );
  const outside = memberIds.filter((id) => !explicit.has(id) && !filtered.has(id));
  if (outside.length && input.status != null) {
    await addToSegment(tx, { segment: segment.id, memberIds: outside, actor });
    // Adding a member can already have assigned a status by rule. The manual
    // transition starts at that value, just as it does in two separate calls.
    for (const row of await readExplicit(outside)) explicit.set(row.member_id, row);
  } else if (outside.length && input.snooze_until != null)
    throw new SegmentStatusError('snooze_until: only current segment members can be snoozed');
  // After the add above: this status comes after the membership that it is on.
  const now = await clockNow(tx);
  const snooze =
    input.snooze_until == null
      ? input.snooze_until
      : new Date(instantMillis(input.snooze_until)).toISOString();
  const statusChanged = (r: StatusRow) =>
    input.status !== undefined &&
    (r.status !== input.status ||
      r.set_by_type !== actor.type ||
      r.set_by_id !== (actor.id ?? null));
  const snoozeChanged = (r: StatusRow) =>
    snooze !== undefined &&
    (r.snoozed_until ? new Date(r.snoozed_until).toISOString() : null) !== snooze;
  const changed = (r: StatusRow) => statusChanged(r) || snoozeChanged(r);
  const changes: StatusRow[] = [];
  // A snooze says when to look again. It is no word about the member, so it goes
  // on the membership that shows, and with that one after an undone merge. A
  // status is about the member, also when somebody clears it.
  if (input.status !== undefined)
    await ownMemberships(
      tx,
      segment.id,
      [...explicit.values()].filter(statusChanged).map((r) => r.member_id),
      actor,
      now,
    );
  for (const [table, rows] of [
    [schema.segmentMembers, explicit],
    [schema.segmentMemberships, filtered],
  ] as const) {
    const selected = [...rows.values()].filter(changed);
    if (!selected.length) continue;
    await tx.execute(sql`update ${table} set
      status = ${input.status === undefined ? sql`status` : input.status},
      set_by_type = ${input.status === undefined ? sql`set_by_type` : sql`${actor.type}::actor_type`},
      set_by_id = ${input.status === undefined ? sql`set_by_id` : (actor.id ?? null)},
      snoozed_until = ${snooze === undefined ? sql`snoozed_until` : sql`${snooze}::timestamptz`}
      ${
        table === schema.segmentMembers && snooze != null
          ? // On the row of another account, nothing else says where it was written.
            sql`, follow_up = case when snoozed_until is distinct from ${snooze}::timestamptz
                and origin_identity_id <> (select m.anchor_identity_id from members m where m.id = member_id)
              then coalesce(follow_up, '{}'::jsonb) || jsonb_build_object('snooze', jsonb_build_object(
                'account', origin_identity_id, 'member', member_id, 'at', ${now}::timestamptz))
              else follow_up end`
          : sql``
      }
      where segment_id = ${segment.id}::uuid and member_id in (${sql.join(
        selected.map((r) => sql`${r.member_id}::uuid`),
        sql`, `,
      )})
      ${table === schema.segmentMemberships ? sql`and left_at is null` : sql``}`);
    changes.push(...selected);
  }
  // Each half by itself: a request can name one that stays as it is.
  for (const [kind, isChanged, nothing, something] of [
    [
      'status',
      statusChanged,
      sql`status = null, set_by_type = null, set_by_id = null`,
      sql`coalesce(status, set_by_type::text) is not null`,
    ],
    ['snooze', snoozeChanged, sql`snoozed_until = null`, sql`snoozed_until is not null`],
  ] as const) {
    // The filter's membership can still have what the one that somebody added by
    // hand took over. Nobody reads it there, and it is older than this edit.
    const replaced = [...explicit.values()].filter(isChanged).map((r) => r.member_id);
    if (replaced.length)
      await tx.execute(sql`update segment_memberships set ${nothing}
        where segment_id = ${segment.id}::uuid and left_at is null and ${something}
          and member_id = any(${sql.param(replaced)}::uuid[])`);
    // An older one of the same person can wait for an undo. This edit is newer.
    // A snooze goes with the membership that shows, which can be another person's.
    const edited = changes.filter(isChanged).map((r) => r.member_id);
    if (edited.length)
      await tx.execute(sql`update segment_memberships sm set
          follow_up = sm.follow_up #- ${sql.param([kind, 'waits'])}::text[],
          waits_behind = case when sm.follow_up -> ${kind === 'status' ? 'snooze' : 'status'}::text ? 'waits'
            then sm.waits_behind end
        from members m
        where m.id = any(${sql.param(edited)}::uuid[]) and sm.segment_id = ${segment.id}::uuid
          and sm.waits_behind is not null and sm.follow_up -> ${kind}::text ? 'waits'
          and sm.follow_up -> ${kind}::text ->> 'account' = m.anchor_identity_id::text
          ${
            kind === 'snooze'
              ? sql`and not exists (select from segment_members s
                where s.segment_id = sm.segment_id and s.member_id = m.id
                  and s.origin_identity_id <> m.anchor_identity_id)`
              : sql``
          }`);
  }
  if (changes.length)
    await tx.insert(schema.auditEvents).values(
      changes.map((r) => ({
        // Not `now`, which is cut to the millisecond: a rule's own entry, written
        // just before this one, would come after it.
        createdAt: sql`clock_timestamp()`,
        action: 'segment.member_status_changed',
        actorType: actor.type,
        actorId: actor.id ?? null,
        subjects: { memberId: r.member_id, segmentId: segment.id },
        before: {
          status: r.status,
          snoozedUntil: r.snoozed_until ? new Date(r.snoozed_until).toISOString() : null,
          // This edit names the text once more, and an erasure has to know whose it is.
          ...(r.status !== null && r.status_from
            ? {
                statusFrom: {
                  member: r.status_from.member,
                  at: r.status_from.at,
                  until: r.status_from.until,
                },
              }
            : {}),
        },
        after: {
          status: input.status === undefined ? r.status : input.status,
          snoozedUntil:
            snooze === undefined
              ? r.snoozed_until
                ? new Date(r.snoozed_until).toISOString()
                : null
              : snooze,
          reason: 'manual',
          setByType: input.status === undefined ? r.set_by_type : actor.type,
          setById: input.status === undefined ? r.set_by_id : (actor.id ?? null),
        },
      })),
    );
  if (input.memberIds === undefined)
    return getSegmentMemberStatus(tx, { segment: segment.id, memberId: memberIds[0] as string });
  return {
    segmentId: segment.id,
    memberIds,
    ...(input.status !== undefined ? { status: input.status } : {}),
    changed: changes.length,
    ...(snooze !== undefined ? { snoozedUntil: snooze } : {}),
  };
}

export interface NoteMentionService {
  detect?(
    body: string,
    previous?: { body: string; mentions: readonly string[]; legacyPlaceholder?: boolean },
  ): Promise<string[]>;
  validate(ids: string[]): Promise<boolean>;
  notify(input: {
    userId: string;
    noteId: string;
    targetType: NoteTargetType;
    targetId: string;
  }): Promise<void>;
}

/**
 * The check `addNoteWithMentions` makes before it writes anything: every
 * mention names a current member of this workspace. On its own so a dry run
 * makes it too — a `--dry-run` that says yes to a mention the real call
 * refuses is misleading.
 */
export async function validateNoteMentions(
  mentions: readonly string[],
  service?: NoteMentionService,
): Promise<void> {
  if (mentions.length === 0) return;
  if (!service)
    throw new NoteMentionError('Workspace sign-in must be configured to mention teammates.');
  if (!(await service.validate([...mentions])))
    throw new NoteMentionError('Mentions must name current members of this workspace.');
}

/** One attempt per recipient; claims commit before mail leaves the process. */
export async function addNoteWithMentions(
  run: <T>(fn: (tx: TenantTx) => Promise<T>) => Promise<T>,
  raw: z.input<typeof AddNoteInput>,
  actor: Actor,
  service?: NoteMentionService,
) {
  const input = AddNoteInput.parse(raw);
  if (raw.mentions === undefined && service?.detect)
    input.mentions = await service.detect(input.body);
  const note = await run((tx) =>
    addNote(tx, input, actor, () => validateNoteMentions(input.mentions ?? [], service)),
  );
  // Replays load the stored note, including its original recipients. Claims
  // resume recipients not reached before a crash and suppress previous attempts.
  await notifyNoteMentions(run, note, service);
  return note;
}

async function notifyNoteMentions(
  run: <T>(fn: (tx: TenantTx) => Promise<T>) => Promise<T>,
  note: z.infer<typeof NoteOutput>,
  service?: NoteMentionService,
) {
  if (!service) return;
  for (const userId of note.mentions) {
    const claimed = await run(async (tx) => {
      await lockWorkspace(tx, 'exclusive', 'notes.notify');
      const rows = await tx
        .update(schema.notes)
        .set({ notifiedUserIds: sql`array_append(${schema.notes.notifiedUserIds}, ${userId})` })
        .where(
          and(
            eq(schema.notes.id, note.id),
            isNull(schema.notes.redactedAt),
            isNull(schema.notes.deletedAt),
            // A replay can describe an earlier revision. Never notify a removed mention.
            sql`${userId} = any(${schema.notes.mentionUserIds})`,
            sql`not (${userId} = any(${schema.notes.notifiedUserIds}))`,
          ),
        )
        .returning({ id: schema.notes.id });
      return rows.length === 1;
    });
    if (claimed)
      await service.notify({
        userId,
        noteId: note.id,
        targetType: note.targetType,
        targetId: note.targetId,
      });
  }
}

export { NoteConflictError, NoteMentionError } from './errors.js';

const UpdateNoteInputFields = z.strictObject({
  note_id: z.uuid().describe('UUID of the note to edit, from list_notes.'),
  body: AddNoteInput.shape.body,
  dry_run: z
    .boolean()
    .default(false)
    .describe('Check permission and return the proposed result without changing the note.'),
});
export const UpdateNoteInput = UpdateNoteInputFields.extend({
  expected: expectedFields(UpdateNoteInputFields.shape, 'body'),
});
export const DeleteNoteInput = z.strictObject({
  note_id: z.uuid().describe('UUID of the note to delete, from list_notes.'),
  dry_run: z
    .boolean()
    .default(false)
    .describe('Check permission and return the proposed result without changing the note.'),
});
export const UpdateNoteOutput = NoteOutput.extend({
  dryRun: z.boolean().describe('True for a preview: the note has not been changed.'),
});
export const DeleteNoteOutput = z.strictObject({
  note_id: z.uuid(),
  deleted: z.literal(true),
  dryRun: z.boolean().describe('True for a preview: the note has not been deleted.'),
});

async function authoredNote(tx: TenantTx, id: string, actor: Actor) {
  if (!['user', 'operator', 'api'].includes(actor.type) || !actor.id) throw new NoteAccessError();
  const [note] = await tx.select().from(schema.notes).where(eq(schema.notes.id, id));
  if (note?.createdByType !== actor.type || note.createdById !== actor.id)
    throw new NoteAccessError();
  if (note.redactedAt) throw new NoteConflictError('An erased note cannot be changed.');
  return note;
}

export async function updateNote(
  tx: TenantTx,
  raw: z.input<typeof UpdateNoteInput>,
  actor: Actor,
  mentions: string[] = [],
) {
  const input = UpdateNoteInput.parse(raw);
  // Vault fence shared: only excludes erasure and rotation (ADR 0053).
  await lockVault(tx, 'shared');
  await lockWorkspace(tx, 'exclusive', 'notes.update');
  const before = await authoredNote(tx, input.note_id, actor);
  if (before.deletedAt) throw new NoteConflictError('A deleted note cannot be edited.');
  const ids = [...new Set(mentions)].sort();
  const unchanged =
    before.body === input.body && JSON.stringify(before.mentionUserIds) === JSON.stringify(ids);
  // An exact retry may still expect the version this edit just replaced.
  // Never allow an older expectation to authorize a new change.
  const prior =
    unchanged &&
    before.editedAt &&
    input.expected?.body !== undefined &&
    input.expected.body !== before.body
      ? await noteRevision(tx, before.id, 'last')
      : undefined;
  checkExpected(input.expected, prior ?? before);
  if (unchanged) return view(before);
  await tx
    .insert(schema.noteRevisions)
    .values({ noteId: before.id, body: before.body, mentionUserIds: before.mentionUserIds });
  const [row] = await tx
    .update(schema.notes)
    .set({ body: input.body, mentionUserIds: ids, editedAt: sql`clock_timestamp()` })
    .where(eq(schema.notes.id, before.id))
    .returning();
  if (!row) throw new Error('Note update returned no row');
  await tx.insert(schema.auditEvents).values({
    action: 'note.updated',
    actorType: actor.type,
    actorId: actor.id,
    subjects: {
      noteId: row.id,
      ...(row.memberId
        ? { memberId: row.memberId }
        : row.segmentId
          ? { segmentId: row.segmentId }
          : { organisationId: row.organisationId }),
    },
  });
  return view(row);
}

export async function deleteNote(tx: TenantTx, raw: z.input<typeof DeleteNoteInput>, actor: Actor) {
  const input = DeleteNoteInput.parse(raw);
  // Vault fence shared: only excludes erasure and rotation (ADR 0053).
  await lockVault(tx, 'shared');
  await lockWorkspace(tx, 'exclusive', 'notes.delete');
  const note = await authoredNote(tx, input.note_id, actor);
  if (!note.deletedAt) {
    await tx
      .update(schema.notes)
      .set({ deletedAt: sql`clock_timestamp()` })
      .where(eq(schema.notes.id, note.id));
    await tx.insert(schema.auditEvents).values({
      action: 'note.deleted',
      actorType: actor.type,
      actorId: actor.id,
      subjects: {
        noteId: note.id,
        ...(note.memberId
          ? { memberId: note.memberId }
          : note.segmentId
            ? { segmentId: note.segmentId }
            : { organisationId: note.organisationId }),
      },
    });
    if (note.memberId) await evaluateSegmentsFor(tx, [note.memberId], { by: 'note.deleted' });
  }
  return { note_id: note.id, deleted: true as const, dryRun: input.dry_run };
}

class NoteDryRun<T> {
  constructor(readonly result: T) {}
}
export async function mutateNote<T>(
  run: <R>(fn: (tx: TenantTx) => Promise<R>) => Promise<R>,
  dry: boolean,
  fn: (tx: TenantTx) => Promise<T>,
): Promise<T> {
  try {
    return await run(async (tx) => {
      const result = await fn(tx);
      if (dry) throw new NoteDryRun(result);
      return result;
    });
  } catch (error) {
    if (error instanceof NoteDryRun) return error.result as T;
    throw error;
  }
}

export async function updateNoteWithMentions(
  run: <T>(fn: (tx: TenantTx) => Promise<T>) => Promise<T>,
  raw: z.input<typeof UpdateNoteInput>,
  actor: Actor,
  service?: NoteMentionService,
) {
  const input = UpdateNoteInput.parse(raw);
  const previous = await run((tx) => authoredNote(tx, input.note_id, actor));
  // The prior note lets an ambiguous label keep the teammate it already named.
  // Only the old member profile composer inserted a generic "@Team member".
  const mentions =
    (await service?.detect?.(input.body, {
      body: previous.body ?? '',
      mentions: previous.mentionUserIds,
      legacyPlaceholder: Boolean(previous.memberId && previous.createdByType === 'user'),
    })) ?? [];
  await validateNoteMentions(mentions, service);
  const note = await mutateNote(run, input.dry_run, (tx) => updateNote(tx, input, actor, mentions));
  // On retry the edited list is already stored. The durable claims tell us
  // which attempts are outstanding even if the first call stopped mid-list.
  if (!input.dry_run) {
    const pending = note.mentions.filter((id) => !previous.notifiedUserIds.includes(id));
    await notifyNoteMentions(run, { ...note, mentions: pending }, service);
  }
  return { ...note, dryRun: input.dry_run };
}
