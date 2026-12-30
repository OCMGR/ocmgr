import { isDeepStrictEqual } from 'node:util';
import type { TenantTx } from '@ocmgr/db';
import {
  type SinkAction,
  type SinkMapping,
  type SinkOutcome,
  sinkMappingById,
  sinkSubjectFields,
} from '@ocmgr/pieces-host';
import { createVault, VaultError } from '@ocmgr/vault';
import { type SQL, sql } from 'drizzle-orm';
import { lastSentProperties } from './delivery.js';
import { type LoadedSink, publicSinkFields, sinkProperties } from './runtime.js';
import type { SinkRow } from './shared.js';

/**
 * A CRM upsert leaves out a field the graph has no value for, because the
 * record is shared with the customer's own staff and a blank would wipe what
 * they typed. Undoing a merge is the case where leaving it out is wrong: the
 * company, title or address Datum wrote while two people were one member stays
 * on the contact of somebody it was never about.
 *
 * So for the first full upsert after an undone merge, the contact is read
 * first, and a field is emptied only when it still holds what Datum last put
 * there. Anything else is somebody's edit and is left alone. Once looked at, a
 * field is no longer Datum's (`forgetSent`), so it is looked at once.
 */
export interface UndoneMergeField {
  /** The property name on the far side. */
  to: string;
  /** What empties it, which is what an erasure would send. */
  clear: '' | null;
  kind: 'email' | 'time' | 'text';
  /** What Datum last wrote there, for a field the delivery log records. */
  sent?: string;
  /** The digest of it, for a personal field (`sentMarks`). */
  mark?: string;
}

export interface UndoneMerge {
  fields: UndoneMergeField[];
  /** The members who hold the accounts that left. */
  departed: string[];
}

const NONE: UndoneMerge = { fields: [], departed: [] };

/**
 * Where `sent_fields` keeps the digests of the personal values a CRM contact
 * was last sent. The log never records the values themselves. A digest is keyed
 * with the workspace's own key, the sink, the member and the field, so it
 * answers "is this what Datum wrote?" and nothing else. It lives in
 * `sent_fields` so that everything that clears that column for an erasure
 * clears it too. No property of a mapping can have this name.
 */
export const SENT_MARKS = '~sent';

/** Recorded when a contact cannot be put right after its member left the audience. */
export const CONTACT_NOT_PUT_RIGHT =
  'the member no longer matches the sink filter, and the contact could not be read to take out what an undone merge left on it';

/**
 * How far before the last successful delivery a removed link still counts. A
 * delivery is created before it is rendered, and a split's timestamp is the
 * start of its transaction, so the two cannot be compared exactly. Too wide
 * costs one extra read; too narrow leaves the wrong person's details behind.
 */
const MARGIN = sql`interval '1 hour'`;

/** Accounts a removed merge can carry details from, at most. */
const MAX_DEPARTED = 500;

const isCrmContact = (mapping: SinkMapping) =>
  mapping.sink.kind === 'crm' && mapping.subject === 'member';

/** When this member's contact was last sent whole. An activity refresh writes the activity fields alone. */
const lastFull = (sinkId: string, memberId: SQL) => sql`(
  select d.created_at from sink_deliveries d
  where d.sink_id = ${sinkId}::uuid and d.member_id = ${memberId}
    and d.action = 'upsert' and d.status = 'sent' and not d.activity_refresh
  order by d.sequence desc limit 1)`;

// With no whole delivery on record (the first export can be a refresh) any
// undone merge counts.
const undoneSince = (sinkId: string, memberId: SQL) =>
  sql`coalesce(${lastFull(sinkId, memberId)} - ${MARGIN}, '-infinity')`;

export async function undoneMerge(
  tx: TenantTx,
  loaded: Pick<LoadedSink, 'sink' | 'mapping'>,
  memberId: string,
  /** Fields this sink may write that the graph has no value for. */
  empty: readonly string[],
  previous: Readonly<Record<string, unknown>> | undefined,
): Promise<UndoneMerge> {
  // Nothing was ever sent, so nothing over there is ours.
  if (!isCrmContact(loaded.mapping) || previous === undefined) return NONE;
  const marks = object(previous[SENT_MARKS]);
  const fields: UndoneMergeField[] = [];
  for (const field of loaded.mapping.fields) {
    if (!empty.includes(field.to)) continue;
    // Salesforce refuses a Contact without a LastName; its erasure writes a
    // placeholder, which is no use here.
    const clear = field.redact_value === undefined ? '' : field.redact_value;
    if (clear !== '' && clear !== null) continue;
    const entry: UndoneMergeField = { to: field.to, clear, kind: kindOf(field.from) };
    const sent = previous[field.to];
    const mark = marks[field.to];
    if (typeof mark === 'string') fields.push({ ...entry, mark });
    else if (!blank(sent)) fields.push({ ...entry, sent: String(sent) });
  }
  if (fields.length === 0) return NONE;
  const departed = await departedMembers(tx, loaded.sink.id, memberId);
  return departed.length > 0 ? { fields, departed } : NONE;
}

/** Who holds the accounts that undone merges took from this member since their contact was last sent whole. */
async function departedMembers(tx: TenantTx, sinkId: string, memberId: string): Promise<string[]> {
  const departed = await tx.execute<{ member_id: string }>(sql`
    with recursive since(at) as materialized (
      select ${undoneSince(sinkId, sql`${memberId}::uuid`)}
    ), reach(id) as (
      select id from identities where member_id = ${memberId}::uuid
      union
      select case when l.a_identity_id = r.id then l.b_identity_id else l.a_identity_id end
      from reach r
      cross join lateral (
        select a_identity_id, b_identity_id, removed_at from links where a_identity_id = r.id
        union all
        select a_identity_id, b_identity_id, removed_at from links where b_identity_id = r.id
      ) l
      where l.removed_at >= (select at from since)
    )
    select distinct member_id from (
      select i.member_id from reach r join identities i on i.id = r.id
      where i.member_id <> ${memberId}::uuid
      limit ${MAX_DEPARTED}
    ) gone
  `);
  return departed.rows.map((row) => row.member_id);
}

/**
 * Which of these members, who no longer match the sink's filter, still have
 * somebody else's details on their contact.
 *
 * A filter decides who travels, and somebody who leaves the audience keeps the
 * record they had. An undone merge can be the reason they left (they were in it
 * for the other person's company or title), and then that record is wrong, down
 * to the name, and no later update would put it right. So they are sent once
 * more, as an update of the contact they have.
 */
export async function undoneMergeOwed(
  tx: TenantTx,
  sink: SinkRow,
  memberIds: readonly string[],
  known?: SinkMapping,
): Promise<ReadonlySet<string>> {
  const owed = new Set<string>();
  if (memberIds.length === 0 || sink.kind !== 'crm' || sink.subject !== 'member') return owed;
  const undone = await tx.execute<{ id: string }>(sql`
    select m.id from unnest(${sql.param([...memberIds])}::uuid[]) t(id)
    join members m on m.id = t.id and m.status = 'active'
    cross join lateral (
      select d.sequence, d.action from sink_deliveries d
      where d.sink_id = ${sink.id}::uuid and d.member_id = m.id and d.status = 'sent'
      order by d.sequence desc limit 1
    ) sent
    cross join lateral (select ${undoneSince(sink.id, sql`m.id`)} as at offset 0) since
    where exists (
      select 1 from identities i
      cross join lateral (
        select removed_at from links where a_identity_id = i.id
        union all
        select removed_at from links where b_identity_id = i.id
      ) l
      where i.member_id = m.id and l.removed_at >= since.at
    )
    -- An erasure blanked it; that is the last word on somebody not in the audience.
    and sent.action = 'upsert'
    and not exists (
      select 1 from sink_deliveries d
      where d.sink_id = ${sink.id}::uuid and d.member_id = m.id and d.status = 'skipped'
        and d.sequence > sent.sequence and d.last_error = ${CONTACT_NOT_PUT_RIGHT}
    )`);
  if (undone.rows.length === 0) return owed;
  const mapping = known ?? sinkMappingById(sink.mapping);
  for (const { id } of undone.rows) {
    const previous = await lastSentProperties(tx, sink.id, { kind: 'member', id });
    const { properties, empty } = await sinkProperties(tx, { sink, mapping }, id, 'upsert', {
      ...(previous ? { previous } : {}),
    });
    const { fields } = await undoneMerge(tx, { sink, mapping }, id, empty ?? [], previous);
    const now = Object.entries(publicSinkFields(mapping, properties));
    const differs = now.some(([to, value]) => !isDeepStrictEqual(previous?.[to], value));
    if (fields.length > 0 || (differs && (await departedMembers(tx, sink.id, id)).length > 0))
      owed.add(id);
  }
  return owed;
}

/** What `sent_fields` remembers of a delivery without these fields. */
export function forgetSent(
  previous: Readonly<Record<string, unknown>> | undefined,
  fields: readonly UndoneMergeField[],
): Record<string, unknown> {
  const kept: Record<string, unknown> = { ...previous };
  const marks = { ...object(kept[SENT_MARKS]) };
  for (const { to } of fields) {
    delete kept[to];
    delete marks[to];
  }
  return { ...kept, [SENT_MARKS]: marks };
}

/**
 * The digests to record beside the public fields of a CRM contact, for what
 * this delivery sent and, for a field it left out, what an earlier one did.
 */
export async function sentMarks(
  tx: TenantTx,
  loaded: Pick<LoadedSink, 'sink' | 'mapping'>,
  memberId: string,
  previous: Readonly<Record<string, unknown>> | undefined,
  properties: Readonly<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  if (!isCrmContact(loaded.mapping)) return {};
  const vocabulary = sinkSubjectFields(loaded.mapping.subject, loaded.mapping.sink.kind);
  const before = object(previous?.[SENT_MARKS]);
  const marks: Record<string, unknown> = {};
  let digest: Digest | undefined;
  for (const field of loaded.mapping.fields) {
    if (vocabulary[field.from.replace(/^\//, '')]?.personal !== true) continue;
    if (!(field.to in properties)) {
      if (before[field.to] !== undefined) marks[field.to] = before[field.to];
      continue;
    }
    const value = properties[field.to];
    if (blank(value)) continue;
    digest ??= await digester(tx, loaded, memberId);
    // An instance with no key keeps no digest: that field is never emptied.
    if (digest) marks[field.to] = digest(field.to, comparable(kindOf(field.from), String(value)));
  }
  return Object.keys(marks).length > 0 ? { [SENT_MARKS]: marks } : {};
}

type Digest = (field: string, value: string) => string;

async function digester(
  tx: TenantTx,
  loaded: Pick<LoadedSink, 'sink'>,
  memberId: string,
): Promise<Digest | undefined> {
  try {
    const vault = await createVault().forWorkspace(tx);
    return (field, value) =>
      vault.digest(`sink-sent:${loaded.sink.id}:${memberId}:${field}`, value).slice(0, 32);
  } catch (error) {
    // The write has already happened; a missing key must not make it happen again.
    if (error instanceof VaultError) return undefined;
    throw error;
  }
}

/** What makes HubSpot's upsert an update: it refuses a contact that is not there. */
export const HUBSPOT_UPDATE_ONLY = {
  path: '/crm/v3/objects/contacts/batch/update',
  ok_status: [200, 207],
};

/** Read one contact by Datum's own key, or undefined for a CRM this cannot read. */
export function contactRead(
  loaded: LoadedSink,
  fields: readonly UndoneMergeField[],
): SinkAction | undefined {
  const names = [loaded.mapping.sink.key_property, ...fields.map((f) => f.to)].join(',');
  if (loaded.mapping.id === 'hubspot')
    return {
      action: 'custom_api_call',
      method: 'GET',
      path: '/crm/v3/objects/contacts/{key}',
      query: { idProperty: '{key_property}', properties: names },
      ok_status: [200],
    };
  if (loaded.mapping.id === 'salesforce')
    return {
      action: 'custom_api_call',
      method: 'GET',
      path: '/services/data/v59.0/sobjects/Contact/{key_property}/{key}',
      query: { fields: names },
      ok_status: [200],
    };
}

/**
 * The fields that still hold what Datum wrote, given the contact as it is now,
 * or undefined when the answer is not this member's contact.
 */
export async function stillOurs(
  tx: TenantTx,
  loaded: LoadedSink,
  memberId: string,
  fields: readonly UndoneMergeField[],
  read: SinkOutcome,
): Promise<UndoneMergeField[] | undefined> {
  if (read.status !== 'ok') return undefined;
  const body = object(object(read.response).body);
  const values = new Map(
    // Salesforce answers with its own spelling of a field name.
    Object.entries(loaded.mapping.id === 'hubspot' ? object(body.properties) : body).map(
      ([name, value]) => [name.toLowerCase(), value],
    ),
  );
  if (body.archived === true) return undefined;
  if (values.get(loaded.mapping.sink.key_property.toLowerCase()) !== memberId) return undefined;
  const digest = fields.some((field) => field.mark !== undefined)
    ? await digester(tx, loaded, memberId)
    : undefined;
  return fields.filter((field) => {
    const now = values.get(field.to.toLowerCase());
    if (blank(now)) return false;
    const held = comparable(field.kind, String(now));
    if (field.mark !== undefined) return digest?.(field.to, held) === field.mark;
    return field.sent !== undefined && comparable(field.kind, field.sent) === held;
  });
}

const blank = (value: unknown) => value === undefined || value === null || value === '';

function kindOf(pointer: string): UndoneMergeField['kind'] {
  const from = pointer.replace(/^\//, '');
  if (from === 'primary_email') return 'email';
  return from === 'first_seen' || from === 'last_seen' ? 'time' : 'text';
}

function comparable(kind: UndoneMergeField['kind'], value: string): string {
  const text = value.trim();
  if (kind === 'email') return text.toLowerCase();
  if (kind === 'time') {
    // Salesforce writes an offset with no colon, `+0000`.
    const at = Date.parse(text.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
    // and drops the milliseconds.
    if (!Number.isNaN(at)) return String(Math.floor(at / 1000));
  }
  return text;
}

const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
