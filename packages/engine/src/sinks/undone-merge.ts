import { schema, type TenantTx } from '@ocmgr/db';
import type { SinkAction, SinkOutcome } from '@ocmgr/pieces-host';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { renderSinkSubjects } from '../sinks-render.js';
import type { LoadedSink } from './runtime.js';
import { sinkDeliveries } from './shared.js';

/**
 * A CRM upsert leaves out a field the graph has no value for, because the
 * record is shared with the customer's own staff and a blank would wipe what
 * they typed. Undoing a merge is the case where leaving it out is wrong: the
 * company, title or address Datum wrote while two people were one member stays
 * on the contact of somebody it was never about.
 *
 * So for the first full upsert after an undone merge, the contact is read
 * first, and a field is emptied only when it still holds what Datum put there.
 * Anything else is somebody's edit and is left alone.
 */
export interface UndoneMergeField {
  /** The property name on the far side. */
  to: string;
  /** What empties it, which is what an erasure would send. */
  clear: '' | null;
  /** Values Datum can have written there. */
  sent: string[];
  kind: 'email' | 'time' | 'text';
}

/**
 * How far before the last successful delivery a removed link still counts. A
 * delivery is created before it is rendered, and a split's timestamp is the
 * start of its transaction, so the two cannot be compared exactly. Too wide
 * costs one extra read; too narrow leaves the wrong person's details behind.
 */
const MARGIN = sql`interval '1 hour'`;

/** Accounts a removed merge can carry details from, at most. */
const MAX_DEPARTED = 500;

export async function undoneMergeFields(
  tx: TenantTx,
  loaded: LoadedSink,
  memberId: string,
  /** Fields this sink may write that the graph has no value for. */
  empty: readonly string[],
  previous: Readonly<Record<string, unknown>> | undefined,
): Promise<UndoneMergeField[]> {
  if (loaded.mapping.sink.kind !== 'crm' || loaded.mapping.subject !== 'member') return [];
  // Nothing was ever sent, so nothing over there is ours.
  if (empty.length === 0 || previous === undefined) return [];
  const [last] = await tx
    .select({ createdAt: sinkDeliveries.createdAt })
    .from(sinkDeliveries)
    .where(
      and(
        eq(sinkDeliveries.sinkId, loaded.sink.id),
        eq(sinkDeliveries.memberId, memberId),
        eq(sinkDeliveries.action, 'upsert'),
        eq(sinkDeliveries.status, 'sent'),
        // An activity refresh writes the activity fields alone.
        eq(sinkDeliveries.activityRefresh, false),
      ),
    )
    .orderBy(desc(sinkDeliveries.sequence))
    .limit(1);
  if (last === undefined) return [];
  const departed = (
    await tx.execute<{ id: string; member_id: string }>(sql`
      with recursive reach(id) as (
        select id from identities where member_id = ${memberId}::uuid
        union
        select case when l.a_identity_id = r.id then l.b_identity_id else l.a_identity_id end
        from reach r
        cross join lateral (
          select a_identity_id, b_identity_id, removed_at from links where a_identity_id = r.id
          union all
          select a_identity_id, b_identity_id, removed_at from links where b_identity_id = r.id
        ) l
        where l.removed_at >= ${last.createdAt.toISOString()}::timestamptz - ${MARGIN}
      )
      select i.id, i.member_id from reach r join identities i on i.id = r.id
      where i.member_id <> ${memberId}::uuid
      limit ${MAX_DEPARTED}
    `)
  ).rows;
  if (departed.length === 0) return [];

  const fields: UndoneMergeField[] = [];
  const personal: { field: UndoneMergeField; from: string }[] = [];
  for (const field of loaded.mapping.fields) {
    if (!empty.includes(field.to)) continue;
    // Salesforce refuses a Contact without a LastName; its erasure writes a
    // placeholder, which is no use here.
    const clear = field.redact_value === undefined ? '' : field.redact_value;
    if (clear !== '' && clear !== null) continue;
    const from = field.from.replace(/^\//, '');
    const entry: UndoneMergeField = {
      to: field.to,
      clear,
      sent: [],
      kind:
        from === 'primary_email'
          ? 'email'
          : from === 'first_seen' || from === 'last_seen'
            ? 'time'
            : 'text',
    };
    const value = previous[field.to];
    if (value !== undefined && value !== null && value !== '') entry.sent.push(String(value));
    // The delivery log never records a personal value, so what was sent is
    // worked out from the accounts it came from.
    else if (PERSONAL.has(from)) personal.push({ field: entry, from });
    fields.push(entry);
  }

  if (personal.length > 0) {
    const holders = await renderSinkSubjects(tx, [...new Set(departed.map((d) => d.member_id))], {
      includePersonalData: true,
    });
    const known = await tx
      .selectDistinct({
        field: schema.observations.field,
        value: schema.observations.value,
        norm: schema.observations.valueNorm,
      })
      .from(schema.observations)
      .where(
        and(
          inArray(
            schema.observations.identityId,
            departed.map((d) => d.id),
          ),
          inArray(schema.observations.field, ['email', 'profile_url']),
          isNull(schema.observations.redactedAt),
        ),
      );
    for (const { field, from } of personal) {
      const values = new Set<string>();
      for (const subject of holders.values()) {
        const value = (subject as unknown as Record<string, unknown>)[from];
        if (typeof value === 'string' && value !== '') values.add(value);
      }
      const source = from === 'primary_email' ? 'email' : from;
      for (const row of known) {
        if (row.field !== source) continue;
        for (const value of [row.value, row.norm]) if (value) values.add(value);
      }
      field.sent = [...values];
    }
  }
  return fields.filter((f) => f.sent.length > 0);
}

const PERSONAL: ReadonlySet<string> = new Set([
  'location_city',
  'location_country',
  'primary_email',
  'profile_url',
]);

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

/** The fields that still hold what Datum wrote, given the contact as it is now. */
export function stillOurs(
  loaded: LoadedSink,
  memberId: string,
  fields: readonly UndoneMergeField[],
  read: SinkOutcome,
): UndoneMergeField[] {
  if (read.status !== 'ok') return [];
  const body = object(object(read.response).body);
  const values = new Map(
    // Salesforce answers with its own spelling of a field name.
    Object.entries(loaded.mapping.id === 'hubspot' ? object(body.properties) : body).map(
      ([name, value]) => [name.toLowerCase(), value],
    ),
  );
  if (body.archived === true) return [];
  if (values.get(loaded.mapping.sink.key_property.toLowerCase()) !== memberId) return [];
  return fields.filter((field) => {
    const now = values.get(field.to.toLowerCase());
    if (now === undefined || now === null || now === '') return false;
    const held = comparable(field.kind, String(now));
    return field.sent.some((value) => comparable(field.kind, value) === held);
  });
}

function comparable(kind: UndoneMergeField['kind'], value: string): string {
  const text = value.trim();
  if (kind === 'email') return text.toLowerCase();
  if (kind === 'time') {
    // Salesforce writes an offset with no colon, `+0000`.
    const at = Date.parse(text.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
    if (!Number.isNaN(at)) return new Date(at).toISOString();
  }
  return text;
}

const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
