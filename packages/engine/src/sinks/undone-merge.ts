import { SKEW_MS, schema, type TenantTx } from '@ocmgr/db';
import {
  type SinkAction,
  type SinkMapping,
  type SinkOutcome,
  sinkMappingById,
  sinkSubjectFields,
} from '@ocmgr/pieces-host';
import { createVault, VaultError } from '@ocmgr/vault';
import { eq, sql } from 'drizzle-orm';
import { type LoadedSink, sinkProperties } from './runtime.js';
import { lastSentProperties } from './sent-history.js';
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
 * there. Anything else is somebody's edit and is left alone. Each undone merge
 * is dealt with once, and only when the contact was sent while it stood.
 */
export interface UndoneMergeField {
  /** The property name on the far side. */
  to: string;
  /** What it should hold: nothing, spelled as an erasure would, or this member's own value. */
  write: unknown;
  kind: 'email' | 'time' | 'text';
  /** What Datum last wrote there, for a field the delivery log records. */
  sent?: string;
  /** The digest of it, for a personal field (`privateSentFields`). */
  mark?: string;
}

/** What a delivery records of the undone merges behind it. */
export interface DealtWith {
  /** The removed links that need no other look. */
  links: readonly string[];
  /** What it had to leave for a later one. */
  open?: OpenMerge;
}

/**
 * Removed links whose clean-up is not finished: the contact could not be read,
 * or a field may not be sent for now. Only the fields named here still hold
 * what the merge put there; every other one has been looked at since, or
 * written with the member's own value.
 */
interface OpenMerge {
  since: string;
  links: readonly string[];
  fields: readonly string[];
}

export interface UndoneMerge {
  /** Every removed link this delivery knows of. */
  links: string[];
  /** Those an earlier one finished with. */
  handled: string[];
  since: string;
  /** Fields with a value of Datum's that may not be sent now, so not put right either. */
  withheld: string[];
  /** The members who hold the accounts that left. */
  departed: string[];
  /** The fields to look at. */
  fields: UndoneMergeField[];
}

/**
 * Where `sent_fields` keeps the digests of the personal values a CRM contact
 * was last sent. The log never records the values themselves. A digest is keyed
 * with the workspace's own key, the sink, the member and the field, so it
 * answers "is this what Datum wrote?" and nothing else. It lives in
 * `sent_fields` so that everything that clears that column for an erasure
 * clears it too. No property of a mapping can have this name.
 */
const SENT_MARKS = '~sent';

/** And the ids of the removed links that a delivery has dealt with. */
const HANDLED_LINKS = '~undone';

/** And the ones it had to leave for later (`OpenMerge`). */
const OPEN_MERGE = '~open';

/** `sent_fields` as a person may see it: the properties, and none of the above. */
export function shownSentFields(
  fields: Readonly<Record<string, unknown>> | null,
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields ?? {}).filter(([name]) => !name.startsWith('~')));
}

/**
 * How far before the last full delivery a removed link still counts. A delivery
 * is created before it is rendered, and a split's timestamp is the start of its
 * transaction, so the two cannot be compared exactly. Which links were dealt
 * with is known by id, so this only has to be wide enough.
 */
const MARGIN = sql`interval '1 hour'`;

const isCrmContact = (mapping: SinkMapping) =>
  mapping.sink.kind === 'crm' && mapping.subject === 'member';

/**
 * Per member of `t(id)`: since when a removed link counts, and until when a
 * merge must have been made for this contact to have been sent with it. An
 * activity refresh writes the activity fields alone, so only a full delivery
 * moves the start (unless a link was left for later), and with none on record (the first export can be a refresh) there is none. Before the first export, every link just removed counts: that
 * delivery is made without them.
 */
const contactHistory = (sinkId: string) => sql`
  left join lateral (
    select d.sequence, d.action, d.sent_at from sink_deliveries d
    where d.sink_id = ${sinkId}::uuid and d.member_id = t.id and d.status = 'sent'
    order by d.sequence desc limit 1
  ) sent on true
  left join lateral (
    select d.sequence, d.created_at from sink_deliveries d
    where d.sink_id = ${sinkId}::uuid and d.member_id = t.id and d.status = 'sent'
      and d.action = 'upsert' and not d.activity_refresh
    order by d.sequence desc limit 1
  ) whole on true
  left join lateral (
    -- A delivery to somebody outside the audience can end with nothing sent.
    select d.sent_fields -> ${OPEN_MERGE}::text as open from sink_deliveries d
    where d.sink_id = ${sinkId}::uuid and d.member_id = t.id and d.sequence >= whole.sequence
      and (d.sent_fields ? ${OPEN_MERGE}::text or d.sent_fields ? ${HANDLED_LINKS}::text)
    order by d.sequence desc limit 1
  ) last on true
  cross join lateral (select
    case when sent.sequence is null then now() - ${MARGIN}
      else coalesce(least(whole.created_at - ${MARGIN}, (last.open ->> 'since')::timestamptz),
        '-infinity') end as since,
    coalesce(sent.sent_at + ${SKEW_MS} * interval '1 millisecond', 'infinity') as through offset 0
  ) span`;

interface RemovedLinks extends Record<string, unknown> {
  since: string;
  open: OpenMerge | null;
  handled: string[];
  fresh: string[];
  departed: string[];
}

/** The removed links that took accounts from this member since, and who holds those. */
async function removedLinks(tx: TenantTx, sinkId: string, memberId: string): Promise<RemovedLinks> {
  const { rows } = await tx.execute<RemovedLinks>(sql`
    with recursive history as materialized (
      select span.since, span.through, last.open, coalesce((
        select array_agg(distinct h.id::uuid) from sink_deliveries d
        cross join lateral jsonb_array_elements_text(
          coalesce(d.sent_fields -> ${HANDLED_LINKS}::text, '[]'::jsonb)) h(id)
        where d.sink_id = ${sinkId}::uuid and d.member_id = t.id
          and d.sequence >= coalesce(whole.sequence, 0)
      ), '{}'::uuid[]) as handled
      from (select ${memberId}::uuid as id) t ${contactHistory(sinkId)}
    ), reach(id) as (
      select id from identities where member_id = ${memberId}::uuid
      union
      select case when l.a_identity_id = r.id then l.b_identity_id else l.a_identity_id end
      from reach r
      cross join lateral (
        select id, a_identity_id, b_identity_id, created_at, removed_at
          from links where a_identity_id = r.id
        union all
        select id, a_identity_id, b_identity_id, created_at, removed_at
          from links where b_identity_id = r.id
      ) l
      join history h on l.removed_at >= h.since and l.created_at <= h.through
        and l.id <> all(h.handled)
    )
    select (select since::text from history) as since,
      (select open from history) as open,
      array(select l.id::text from history h join links l on l.id = any(h.handled)
        where l.removed_at >= h.since) as handled,
      array(select l.id::text from history h cross join reach r
        join links l on l.a_identity_id = r.id
        where l.removed_at >= h.since and l.created_at <= h.through
          and l.id <> all(h.handled)) as fresh,
      array(select distinct i.member_id::text from reach r join identities i on i.id = r.id
        where i.member_id <> ${memberId}::uuid) as departed
  `);
  return rows[0] as RemovedLinks;
}

/**
 * What an undone merge asks of this contact.
 *
 * `leaving` is somebody the undo took out of the sink's audience. An ordinary
 * update writes every value the member has, and for them there is none to come,
 * so a field that should now say something else is looked at as well.
 */
export async function undoneMerge(
  tx: TenantTx,
  loaded: Pick<LoadedSink, 'sink' | 'mapping'>,
  memberId: string,
  rendered: { properties: Readonly<Record<string, unknown>>; empty?: readonly string[] },
  previous: Readonly<Record<string, unknown>> | undefined,
  leaving: boolean,
): Promise<UndoneMerge | undefined> {
  if (!isCrmContact(loaded.mapping)) return undefined;
  const { since, open, handled, fresh, departed } = await removedLinks(
    tx,
    loaded.sink.id,
    memberId,
  );
  const links = [...handled, ...fresh];
  const fields: UndoneMergeField[] = [];
  const withheld: string[] = [];
  const merge = { links, handled, since, withheld, departed, fields };
  // Nothing was ever sent, so nothing over there is ours.
  if (departed.length === 0 || previous === undefined) return merge;
  const marks = object(previous[SENT_MARKS]);
  const left = open && fresh.every((link) => open.links.includes(link)) ? open.fields : undefined;
  let digest: Digest | undefined;
  for (const field of loaded.mapping.fields) {
    if (left && !left.includes(field.to)) continue;
    const kind = kindOf(field.from);
    const sent = previous[field.to];
    const mark = marks[field.to];
    if (typeof mark !== 'string' && blank(sent)) continue;
    const was = typeof mark === 'string' ? { mark } : { sent: String(sent) };
    if (rendered.empty?.includes(field.to)) {
      const clear = field.redact_value === undefined ? '' : field.redact_value;
      // Salesforce refuses a Contact without a LastName; its erasure writes a
      // placeholder, which is no use here.
      if (clear === '' || clear === null) fields.push({ to: field.to, write: clear, kind, ...was });
    } else if (!Object.hasOwn(rendered.properties, field.to)) {
      // Personal data was switched off, or the sink's list of fields narrowed.
      withheld.push(field.to);
    } else if (leaving) {
      const write = rendered.properties[field.to];
      if (was.mark !== undefined) digest ??= await digester(tx, loaded, memberId);
      const same =
        was.mark !== undefined
          ? digest?.(field.to, held(kind, write)) === was.mark
          : comparable(kind, was.sent) === held(kind, write);
      if (!same) fields.push({ to: field.to, write, kind, ...was });
    }
  }
  return merge;
}

/** The removed links a delivery that looks at nothing (an activity refresh) knows of. */
export async function knownRemovedLinks(
  tx: TenantTx,
  loaded: Pick<LoadedSink, 'sink' | 'mapping'>,
  memberId: string,
): Promise<string[]> {
  if (!isCrmContact(loaded.mapping)) return [];
  const { handled, fresh } = await removedLinks(tx, loaded.sink.id, memberId);
  return [...handled, ...fresh];
}

/** What there is to record once a delivery has looked, or was refused the look. */
export function dealtWith(merge: UndoneMerge | undefined, refused: boolean): DealtWith {
  if (!merge) return { links: [] };
  const { links, handled, since } = merge;
  const fields = [...merge.withheld, ...(refused ? merge.fields.map((field) => field.to) : [])];
  if (fields.length === 0) return { links };
  return {
    links: handled,
    open: { since, links: links.filter((link) => !handled.includes(link)), fields },
  };
}

/** The same, as `sent_fields` keeps it. */
export const dealtWithFields = ({ links, open }: DealtWith): Record<string, unknown> => ({
  ...(links.length > 0 ? { [HANDLED_LINKS]: [...links] } : {}),
  ...(open ? { [OPEN_MERGE]: open } : {}),
});

/**
 * Which of these members, who no longer match the sink's filter, still have
 * somebody else's details on their contact.
 *
 * A filter decides who travels, and somebody who leaves the audience keeps the
 * record they had. An undone merge can be the reason they left (they were in it
 * for the other person's company or title), and then that record is wrong, down
 * to the name, and no later update would put it right.
 */
export async function undoneMergeOwed(
  tx: TenantTx,
  sink: SinkRow,
  memberIds: readonly string[],
  known?: SinkMapping,
  /** Removed links the caller has just looked into, whatever came of it. */
  lookedAt: readonly string[] = [],
): Promise<ReadonlySet<string>> {
  const owed = new Set<string>();
  if (memberIds.length === 0 || sink.kind !== 'crm' || sink.subject !== 'member') return owed;
  const undone = await tx.execute<{ id: string }>(sql`
    select t.id from unnest(${sql.param([...memberIds])}::uuid[]) t(id)
    join members m on m.id = t.id and m.status = 'active'
    ${contactHistory(sink.id)}
    -- An erasure blanked it; that is the last word on somebody not in the audience.
    where sent.action = 'upsert' and exists (
      select 1 from identities i
      cross join lateral (
        select created_at, removed_at from links where a_identity_id = i.id
        union all
        select created_at, removed_at from links where b_identity_id = i.id
      ) l
      where i.member_id = t.id and l.removed_at >= span.since and l.created_at <= span.through
    )`);
  if (undone.rows.length === 0) return owed;
  const mapping = known ?? sinkMappingById(sink.mapping);
  for (const { id } of undone.rows) {
    const previous = await lastSentProperties(tx, sink.id, { kind: 'member', id });
    const rendered = await sinkProperties(tx, { sink, mapping }, id, 'upsert', {
      ...(previous ? { previous } : {}),
    });
    const merge = await undoneMerge(tx, { sink, mapping }, id, rendered, previous, true);
    if (merge && merge.fields.length > 0 && merge.links.some((link) => !lookedAt.includes(link)))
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
 * What to record beside the public fields of a CRM contact: the digests of what
 * this delivery sent and, for a field it left out, of what an earlier one did,
 * and the undone merges that have been dealt with.
 */
export async function privateSentFields(
  tx: TenantTx,
  loaded: Pick<LoadedSink, 'sink' | 'mapping'>,
  memberId: string,
  previous: Readonly<Record<string, unknown>> | undefined,
  properties: Readonly<Record<string, unknown>>,
  dealt: DealtWith,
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
    if (blank(properties[field.to])) continue;
    digest ??= await digester(tx, loaded, memberId);
    // An instance with no key keeps no digest: that field is never emptied.
    if (digest) marks[field.to] = digest(field.to, held(kindOf(field.from), properties[field.to]));
  }
  return {
    ...(Object.keys(marks).length > 0 ? { [SENT_MARKS]: marks } : {}),
    ...dealtWithFields(dealt),
  };
}

/** Whether a delivery took the address Datum had put on a HubSpot contact off it. */
export function addressFreed(
  loaded: Pick<LoadedSink, 'mapping'>,
  before: Readonly<Record<string, unknown>> | undefined,
  after: Readonly<Record<string, unknown>>,
): boolean {
  if (loaded.mapping.id !== 'hubspot') return false;
  const address = loaded.mapping.fields.find((field) => kindOf(field.from) === 'email')?.to ?? '';
  const mark = object(before?.[SENT_MARKS])[address];
  return mark !== undefined && object(after[SENT_MARKS])[address] !== mark;
}

type Digest = (field: string, value: string) => string;

/**
 * Takes no lock: a settlement holds the graph's, and an erasure takes the
 * vault's before that one. A key that is rotated meanwhile only makes a digest
 * that matches nothing, and the field is then left alone.
 */
async function digester(
  tx: TenantTx,
  loaded: Pick<LoadedSink, 'sink'>,
  memberId: string,
): Promise<Digest | undefined> {
  const [key] = await tx
    .select()
    .from(schema.workspaceKeys)
    .where(eq(schema.workspaceKeys.workspaceId, tx.workspaceId));
  if (!key) return undefined;
  try {
    const vault = createVault().fromKeyRow(tx.workspaceId, key);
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
 * The fields that still hold what Datum wrote and should not, and the ones that
 * hold somebody's edit, given the contact as it is now. Undefined when the
 * answer is not this member's contact.
 */
export async function readContact(
  tx: TenantTx,
  loaded: LoadedSink,
  memberId: string,
  fields: readonly UndoneMergeField[],
  read: SinkOutcome,
): Promise<{ ours: UndoneMergeField[]; theirs: UndoneMergeField[] } | undefined> {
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
  const ours: UndoneMergeField[] = [];
  const theirs: UndoneMergeField[] = [];
  for (const field of fields) {
    const now = values.get(field.to.toLowerCase());
    const holds = held(field.kind, now);
    const matches =
      field.mark !== undefined
        ? digest?.(field.to, holds) === field.mark
        : field.sent !== undefined && comparable(field.kind, field.sent) === holds;
    if (blank(now) || !matches) theirs.push(field);
    else if (held(field.kind, field.write) !== holds) ours.push(field);
  }
  return { ours, theirs };
}

const blank = (value: unknown) => value === undefined || value === null || value === '';
const held = (kind: UndoneMergeField['kind'], value: unknown) =>
  blank(value) ? '' : comparable(kind, String(value));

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
