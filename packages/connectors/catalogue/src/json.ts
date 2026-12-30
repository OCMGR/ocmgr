import type { BackfillPage, LabelAssertion } from '@ocmgr/core';
import {
  type ActivityAttribution,
  attributionFrom,
  compareInstants,
  IngestValidationError,
  linkSettingsFrom,
  transientBody,
} from '@ocmgr/core';
import { type ApplyContext, applyRecord, type MappedRecord, planFor } from './apply.js';
import { MappingBudget } from './budget.js';
import { JsonPointer, type Mapping } from './schema.js';

/** Own properties only: no prototype traversal, wildcards, eval or code generation. */
export function jsonPointer(value: unknown, pointer: string): unknown {
  JsonPointer.parse(pointer);
  if (pointer === '') return value;
  let current = value;
  for (const encoded of pointer.slice(1).split('/')) {
    const key = encoded.replace(/~1/g, '/').replace(/~0/g, '~');
    if (current === null || typeof current !== 'object' || !Object.hasOwn(current, key))
      return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}
function cell(value: unknown, budget: MappingBudget, split?: string): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number')
    return String(value);
  if (Array.isArray(value) && split !== undefined) {
    budget.charge(Buffer.byteLength(split) * Math.max(0, value.length - 1));
    const parts: string[] = [];
    for (const item of value) {
      const part = cell(item, budget);
      budget.text(part, 1);
      parts.push(part);
    }
    return parts.join(split);
  }
  throw new UnmappableValueError();
}
/**
 * A mapped field holding an object, or an array the column does not split. A
 * pushed delivery is still refused for it, naming the problem. A piece page
 * skips the record instead, as it skips an unattributable one: a vendor
 * field a customer fills — a PostHog person's `name` set to an object by their
 * own `identify` call — would otherwise fail the same page on every poll, and
 * the walk would never get past it to anybody else.
 */
export class UnmappableValueError extends IngestValidationError {
  constructor() {
    super('A mapped JSON field must be a scalar; arrays require split');
    this.name = 'UnmappableValueError';
  }
}
const PLACEHOLDER = /\{([A-Za-z][A-Za-z0-9_]*)\}/g;

/**
 * A piece mapping with its column `{prop}` placeholders filled from a
 * connection's config — the hidden field a Typeform operator named, the answer
 * ref they picked. A filled pointer segment is escaped (`~0`, `~1`), so a value
 * can name a key and never a path; a column whose placeholder has no value is
 * dropped, so an unconfigured identity field reads nothing rather than a key
 * literally called `{identity_field}`.
 */
export function configureMapping(
  mapping: Mapping,
  config: Readonly<Record<string, unknown>>,
): Mapping {
  const fill = (text: string, asPointer: boolean): string | null => {
    let missing = false;
    const out = text.replace(PLACEHOLDER, (_, name: string) => {
      const value = config[name];
      if (typeof value !== 'string' || value.length === 0) {
        missing = true;
        return '';
      }
      return asPointer ? value.replace(/~/g, '~0').replace(/\//g, '~1') : value;
    });
    return missing ? null : out;
  };
  const streams = Object.fromEntries(
    Object.entries(mapping.streams).map(([name, stream]) => {
      const columns: typeof stream.columns = {};
      for (const [id, column] of Object.entries(stream.columns)) {
        const pointer = column.pointer === undefined ? undefined : fill(column.pointer, true);
        const equals = column.select === undefined ? undefined : fill(column.select.equals, false);
        if (pointer === null || equals === null) continue;
        columns[id] = {
          ...column,
          ...(pointer === undefined ? {} : { pointer }),
          ...(column.select === undefined || equals === undefined
            ? {}
            : { select: { ...column.select, equals } }),
        };
      }
      return [name, { ...stream, columns }];
    }),
  );
  return { ...mapping, streams };
}

/**
 * The one element of an array whose `where` equals `equals`, read at `value`.
 * Nothing else in the array is read: Typeform's other answers are never cells.
 * A placeholder left unfilled matches nothing.
 */
function selectOne(
  record: unknown,
  select: { array: string; where: string; equals: string; value: string },
): unknown {
  if (/\{[A-Za-z][A-Za-z0-9_]*\}/.test(select.equals)) return undefined;
  const array = jsonPointer(record, select.array);
  if (!Array.isArray(array)) return undefined;
  const found = array.find((item) => jsonPointer(item, select.where) === select.equals);
  return found === undefined ? undefined : jsonPointer(found, select.value);
}
/**
 * A record the mapping cannot attribute: no external id, or an activity with no
 * actor, type or time. A pushed delivery is refused for it; a piece page may
 * skip it instead (`skipUnattributable`), because a webinar guest who never
 * registered and signed in as nobody is a row of a vendor's report, not a
 * malformed page.
 */
export class UnattributableRecordError extends IngestValidationError {
  constructor(message: string) {
    super(message);
    this.name = 'UnattributableRecordError';
  }
}
export function applyJsonRecord(
  mapping: Mapping,
  name: string,
  record: unknown,
  ctx: ApplyContext,
  budget = new MappingBudget(),
  /** A mapping's samples state what it reads, whatever this process's switch says. */
  options: { readAttribution?: boolean } = {},
): MappedRecord {
  const recordBudget = budget.record();
  const stream = mapping.streams[name];
  if (!stream) throw new Error('JSON mapping names an unknown stream');
  if (record === null || typeof record !== 'object' || Array.isArray(record))
    throw new IngestValidationError('JSON stream contains a non-object record');
  const ids = Object.keys(stream.columns);
  const row = ids.map((id) => {
    const column = stream.columns[id];
    if (!column) return '';
    if (column.value !== undefined) return column.value;
    if (column.select !== undefined) return cell(selectOne(record, column.select), recordBudget);
    return cell(
      jsonPointer(record, column.pointer ?? `/${id.replace(/~/g, '~0').replace(/\//g, '~1')}`),
      recordBudget,
      column.split,
    );
  });
  // Bind by column id, preserving all of the CSV engine's transforms, derived
  // fields, external-id namespaces, labels and activity dedupe rules.
  const bound = {
    ...stream,
    columns: Object.fromEntries(
      Object.entries(stream.columns).map(([id, column]) => [id, { ...column, aliases: [id] }]),
    ),
  };
  const effective = { ...mapping, streams: { ...mapping.streams, [name]: bound } };
  const out = applyRecord(effective, name, row, ctx, { plan: planFor(bound, ids), recordBudget });
  if (out.externalId === null)
    throw new UnattributableRecordError('JSON record has no mapped external ID');
  if (stream.kind === 'activity') {
    if (out.activities.length === 0)
      throw new UnattributableRecordError('JSON activity needs an actor, type and valid timestamp');
    // Transport bodies stay in the inbound log; a copy may leave transiently
    // for tone. Only bounded metadata is stored on the activity; in particular,
    // no message body can become an activity title.
    const attributionPointer = stream.activity_attribution?.object_from;
    const attribution =
      attributionPointer === undefined
        ? undefined
        : objectAttribution(
            jsonPointer(record, attributionPointer),
            recordBudget,
            options.readAttribution,
          );
    for (const activity of out.activities) {
      if (attribution) activity.attribution = attribution;
      if (stream.body_pointer !== undefined)
        Object.assign(activity, transientBody(jsonPointer(record, stream.body_pointer)));
      // `title` is a title — a form's, a video's, an event's — never a message
      // (the loader refuses a stream whose title column reads its body);
      // `thread_ref` and `event_id` join an activity to its community event,
      // and `attendance_basis` says how attendance is known.
      const allowed = new Set([
        'channel',
        'thread',
        'count',
        'score',
        'action',
        'emoji',
        'title',
        'thread_ref',
        'event_id',
        'attendance_basis',
      ]);
      activity.payload = Object.fromEntries(
        Object.entries(activity.payload ?? {}).filter(([key]) => allowed.has(key)),
      );
    }
  }
  return out;
}
/**
 * A pushed `attribution` object (ADR 0046). What conforms is kept and the rest is
 * dropped, as a mapping's named columns are: one untrimmed or over-long UTM, or a
 * key of the customer's own that happens to be called `attribution`, must not
 * refuse a delivery of up to 5,000 records. Absent, null, not an object or not
 * version 1 is no attribution. With links off the object is not looked at, because
 * nothing would store it.
 */
function objectAttribution(
  value: unknown,
  budget: MappingBudget,
  read = linkSettingsFrom(process.env).enabled,
): ActivityAttribution | undefined {
  if (!read || value === null || typeof value !== 'object' || Array.isArray(value))
    return undefined;
  const record = value as Record<string, unknown>;
  if (record.version !== 1) return undefined;
  const attribution = attributionFrom(record);
  if (attribution) budget.text(JSON.stringify(attribution), 1);
  return attribution;
}

export function applyJson(
  mapping: Mapping,
  payload: unknown,
  ctx: ApplyContext,
  budget = new MappingBudget(),
  options: { skipUnattributable?: boolean } = {},
): BackfillPage {
  if (mapping.format !== 'json') throw new Error('This mapping reads CSV, not JSON');
  const fragments: BackfillPage['fragments'] = [];
  const activities: BackfillPage['activities'] = [];
  const labels: LabelAssertion[] = [];
  let count = 0;
  let skipped = 0;
  for (const [name, stream] of Object.entries(mapping.streams)) {
    if (stream.records === undefined) throw new Error('JSON stream needs a records pointer');
    if (
      stream.when !== undefined &&
      jsonPointer(payload, stream.when.pointer) !== stream.when.equals
    )
      continue;
    const selected = jsonPointer(payload, stream.records);
    if (selected === undefined || selected === null) continue;
    const records = Array.isArray(selected) ? selected : [selected];
    const seen = new Set<string>();
    const earliest = stream.earliest_per_activity ? new Map<string, MappedRecord>() : undefined;
    for (const record of records) {
      if (++count > 5000)
        throw new IngestValidationError('JSON delivery exceeds 5000 mapped records; split it');
      if (
        stream.exclude_records.some((rule) => {
          budget.text(rule.pointer, 1);
          if (typeof rule.equals === 'string') budget.text(rule.equals);
          return jsonPointer(record, rule.pointer) === rule.equals;
        })
      )
        continue;
      let out: MappedRecord;
      try {
        out = applyJsonRecord(mapping, name, record, ctx, budget);
      } catch (error) {
        if (
          !(
            options.skipUnattributable &&
            (error instanceof UnattributableRecordError || error instanceof UnmappableValueError)
          )
        )
          throw error;
        skipped += 1;
        continue;
      }
      // Compare after mapping so invalid rows cannot claim a slot and optional
      // identifiers do not split one actor. Keep the winning row's fragments too.
      if (earliest) {
        const activity = out.activities[0];
        if (activity) {
          const prior = earliest.get(activity.externalId)?.activities[0];
          if (!prior || compareInstants(activity.occurredAt, prior.occurredAt) < 0)
            earliest.set(activity.externalId, out);
        }
        continue;
      }
      if (out.dedupeKey !== null && seen.has(out.dedupeKey)) continue;
      if (out.dedupeKey !== null) seen.add(out.dedupeKey);
      fragments.push(...out.fragments);
      activities.push(...out.activities);
      if (stream.kind === 'identity' && out.externalId !== null) {
        for (const value of out.custom) {
          budget.text(out.externalId, 1);
          // A tag or a segment is an assignment: the value *is* its name, and
          // the column's `custom_key` is only how the mapping referred to it —
          // the CSV importer's `labelsFor` says the same. Keyed on the
          // custom_key, every member would get one tag called "tags".
          labels.push(
            value.kind === 'custom'
              ? { kind: 'custom', externalId: out.externalId, key: value.key, value: value.value }
              : { kind: value.kind, externalId: out.externalId, key: value.value },
          );
        }
      }
    }
    if (earliest)
      for (const out of earliest.values()) {
        fragments.push(...out.fragments);
        activities.push(...out.activities);
      }
  }
  return {
    fragments,
    activities,
    labels,
    nextCursor: null,
    stats: { records: count, ...(skipped > 0 ? { unattributable: skipped } : {}) },
  };
}
