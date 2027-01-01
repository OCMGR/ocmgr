/**
 * The mapping engine: one record in, fragments and activities out.
 *
 * CSV addresses columns by name; json.ts resolves RFC 6901 pointers into the
 * same columns before calling this engine. Both paths share transforms,
 * external-id namespaces, activity attribution and sample assertions.
 *
 * Pure: no file system, no clock, no database. `applyRecord` is given the
 * already-parsed row and the run's identifiers, so it is the same function the
 * sample tests in the catalogue YAML execute.
 */
import { createHash } from 'node:crypto';
import type { ActivityAttribution, ActivityEvent, IdentityFragment } from '@ocmgr/core';
import {
  ActivityContext,
  attributionFrom,
  IngestValidationError,
  isRoleAddress,
  preciseIsoTimestamp,
} from '@ocmgr/core';
import { MappingBudget } from './budget.js';
import { csvActivityStreams, describesActivities } from './detect.js';
import { foldHeader, type HeaderPlan, planHeaders } from './headers.js';
import type { ColumnMapping, Mapping, StreamMapping } from './schema.js';
import { isEmptyValue, TRANSFORMS } from './transforms.js';
import { isShortMetadata, keepsUnknownColumn } from './unknown-columns.js';

export interface ApplyContext {
  connectionId: string;
  ingestRunId: string;
  /** `observedAt` for every fragment: when we read the file, not when the row happened. */
  observedAt: string;
}

/**
 * A value from a declared column that is not an observation field.
 *
 * `kind` says where it belongs: a `tag` or `segment` is a label on the member,
 * a `custom` is a value under `key` in the workspace's own custom fields
 * (ADR 0023). An unknown header is always `custom` — we know it is the
 * customer's data and nothing more than that.
 */
export interface CustomValue {
  kind: 'tag' | 'segment' | 'custom';
  key: string;
  value: string;
  /** The header exactly as the file wrote it, for the report. */
  header: string;
}

export interface MappedRecord {
  /** `null` when the external-id rule is `drop` and no candidate had a value. */
  externalId: string | null;
  roleAddresses: number;
  noUsableKey: boolean;
  fragments: IdentityFragment[];
  activities: ActivityEvent[];
  custom: CustomValue[];
  /**
   * The value the stream's `dedupe_key` produced, or `null` when the stream
   * declares none. Two records with the same non-null key are the same record.
   * For a CSV row it hashes every cell, and compares rows of one file only.
   */
  dedupeKey: string | null;
  /**
   * For a CSV row, the hash of its `dedupe_key` columns: rows that share it are
   * about one person, though each can carry something new.
   */
  repeatKey: string | null;
  /** Non-empty cells the transform refused, by column id — a data-quality report. */
  rejected: Array<{ columnId: string; value: string }>;
}

/**
 * Separator for hashed parts. A NUL cannot appear in a CSV cell, so no two
 * different part lists can collide: with a space, ['a b', 'c'] and
 * ['a', 'b c'] would hash identically.
 */
const SEP = '\u0000';

// Existing fallback IDs include V8's millisecond reading of long fractions.
// Keep those bytes only in keys. A re-import must not create a second event.
function timestampKey(raw: string, parsed: string): string {
  const fraction = /:\d\d\.(\d{10,})/.exec(raw)?.[1];
  if (!fraction) return parsed;
  // Node 22 kept nine significant digits, then read that number as
  // nanoseconds. Reproduce its key even if the host date parser changes.
  const nanos = fraction.replace(/^0+/, '').slice(0, 9).padStart(9, '0');
  return `${parsed.slice(0, -4)}${nanos.slice(0, 3)}Z`;
}

function sha256(parts: readonly string[], budget: MappingBudget): string {
  const h = createHash('sha256');
  for (const p of parts) {
    budget.text(p, 1);
    budget.text(SEP);
    h.update(p).update(SEP);
  }
  return h.digest('hex').slice(0, 32);
}

/**
 * A CSV row's cells under the headers, empty ones left out, so a short row and
 * a padded one agree, and each after its length, as a cell can hold any
 * character. It reads bytes that the record's budget already counts.
 */
function cellsHash(row: readonly string[], plan: HeaderPlan): string {
  const h = createHash('sha256');
  for (const { index } of plan.matches) {
    const cell = row[index];
    if (cell) h.update(`${index}:${cell.length}:${cell}`);
  }
  return h.digest('hex').slice(0, 32);
}

/** Same bytes as hashing columns.map(values => values.join('\u0001')), without that allocation. */
function dedupeHash(
  mapped: ReadonlyMap<string, string[]>,
  columns: readonly string[],
  budget: MappingBudget,
): string {
  const h = createHash('sha256');
  for (const id of columns) {
    budget.text(id, 1);
    const values = mapped.get(id) ?? [];
    for (let index = 0; index < values.length; index++) {
      const value = values[index] as string;
      budget.text(value, 1);
      if (index > 0) {
        budget.charge(1);
        h.update('\u0001');
      }
      h.update(value);
    }
    budget.text(SEP);
    h.update(SEP);
  }
  return h.digest('hex').slice(0, 32);
}

/**
 * Every value a column contributes: one, or several when the column declares a
 * `split`. Splitting happens before transforming, so `emails` holding
 * `a@x.io; b@y.io` becomes two addresses rather than one rejected string.
 */
function* rawValuesFor(cell: string, column: ColumnMapping, budget: MappingBudget) {
  budget.text(cell);
  let start = 0;
  for (;;) {
    // Charge before slicing or retaining a token; never allocate a full split array.
    budget.charge(0, 1);
    const end = column.split === undefined ? -1 : cell.indexOf(column.split, start);
    if (end < 0) {
      yield cell.slice(start);
      return;
    }
    yield cell.slice(start, end);
    start = end + (column.split?.length ?? 0);
  }
}

function transformed(raw: string, column: ColumnMapping, keepPlaceholder = false): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || (!keepPlaceholder && isEmptyValue(trimmed))) return null;
  let value = column.transform === undefined ? trimmed : TRANSFORMS[column.transform](trimmed);
  if (value === null) return null;
  // A closed table: a word it does not name is dropped, never passed through.
  if (column.map !== undefined)
    value = Object.hasOwn(column.map, value) ? (column.map[value] ?? null) : null;
  if (value === null) return null;
  return column.prefix === undefined ? value : `${column.prefix}${value}`;
}

/**
 * Whether a cell means what it says although it looks like a placeholder.
 * In JSON activities `NA` can be the ID of an event, a thread or a post, and `unknown`
 * is one of the visibilities. The other placeholders stay empty in an ID too. A
 * sender's template writes `null`, `None` or `undefined` for a field it does not
 * have, and keeping that would join every such activity into one thread.
 */
function keepsPlaceholder(
  mapping: Mapping,
  stream: StreamMapping,
  columnId: string,
  column: ColumnMapping,
  cell: string,
  row: readonly string[],
): boolean {
  // Namibia's ISO code. Keep the exception out of free-form locations and row hashes.
  // R and similar tools write `NA` in every empty cell, so a second one in the
  // record means this one is empty too, not that everybody lives in Namibia.
  if (column.field === 'location_country' && column.split === undefined && cell.trim() === 'NA')
    return row.filter((v) => v.trim() === 'NA').length === 1;
  if (mapping.format !== 'json' || stream.kind !== 'activity' || column.split !== undefined)
    return false;
  // JSON null and absent fields already arrive as empty cells. A nonempty
  // title or campaign can literally be "NA". Keep this opt-in out of IDs.
  const value = cell.trim();
  if (mapping.piece && column.keep_placeholder && value && isEmptyValue(value)) return true;
  const context = stream.activity_context;
  if (value === 'unknown') return columnId === context?.visibility_from;
  if (value.toUpperCase() !== 'NA') return false;
  return (
    column.custom_key === 'title' ||
    columnId === context?.content_from ||
    columnId === context?.target_content_from ||
    columnId === context?.target_identity_from ||
    column.custom_key === 'event_id' ||
    column.custom_key === 'thread_ref' ||
    column.custom_key === 'thread'
  );
}

/**
 * The cells of a name split across columns that hold part of it. `Na` is a real
 * given name and surname, so it stays beside another part. Alone it remains
 * ambiguous, and is dropped with the placeholders.
 */
export function nameParts(cells: readonly string[]): string[] {
  const named = cells.some((v) => !isEmptyValue(v));
  return cells.filter((v) => (named && v === 'Na') || !isEmptyValue(v));
}

/** Cell for a column id, as the file wrote it; `''` when the file has no such column. */
function cellFor(row: readonly string[], plan: HeaderPlan, columnId: string): string {
  const index = plan.byColumnId.get(columnId);
  if (index === undefined) return '';
  return row[index] ?? '';
}

/**
 * The external id.
 *
 * Namespaced by the column it came from. Common Room exposes no contact primary
 * key — a documented decision, because merging and unmerging would break it —
 * so the id we settle on is whichever of the export's candidate columns the
 * file actually carries, and two files carrying different ones must not produce
 * colliding ids. `contact_token:abc` and `primary_email:a@b.io` are visibly
 * different identities, which is the truth: nothing in the export says they are
 * the same person, and inventing that claim here is exactly the auto-merge ADR
 * 0008 forbids.
 *
 * Read from the *mapped* values, not the raw cell, so a split column
 * contributes its first value rather than the whole cell: a contact that has
 * been merged in the source carries several tokens in one cell, and
 * `contact_token:tok-a;tok-b` would match nothing on the activity side.
 */
function externalIdFor(
  mapped: ReadonlyMap<string, string[]>,
  stream: StreamMapping,
  mappedParts: readonly string[],
  customParts: readonly string[],
  csv: boolean,
  budget: MappingBudget,
  plan: HeaderPlan,
): { externalId: string | null; noUsableKey: boolean } {
  let roleOnly = false;
  // A dedicated identifier header takes precedence over email. A secondary
  // reading of the combined "Email or Identifier" cell retains its fallback.
  const directIdentifiers = csv
    ? stream.external_id.from.filter(
        (id) => stream.columns[id]?.reads !== undefined && plan.byColumnId.has(id),
      )
    : [];
  const keys = [
    ...directIdentifiers,
    ...stream.external_id.from.filter((id) => !directIdentifiers.includes(id)),
  ];
  for (const columnId of keys) {
    budget.text(columnId, 1);
    const value = mapped.get(columnId)?.[0];
    if (value === undefined || value.length === 0) continue;
    budget.text(value);
    if (csv && value.includes('@') && isRoleAddress(value)) {
      roleOnly = true;
      continue;
    }
    return { externalId: `${columnId}:${value}`, noUsableKey: false };
  }
  // `drop` means what it says, for a role mailbox as for an empty cell. An
  // activity stream says `drop` because a row it cannot attribute to a person
  // is not an activity it can store, and `support@` is the definition of
  // unattributable: minting a row hash there would make one member per message,
  // which is a worse answer to "how many people are in this community" than
  // saying so. Verify counts the row under `rowsWithNoUsableKey` either way.
  if (stream.external_id.fallback === 'drop') return { externalId: null, noUsableKey: true };
  // Only a role row reaches for the cells no column claimed. Two role rows
  // differing only in an unmapped name must stay two people; every *other*
  // row-hash row excludes them to keep its id stable across imports.
  return {
    externalId: `row:${sha256(roleOnly ? [...mappedParts, ...customParts] : mappedParts, budget)}`,
    noUsableKey: true,
  };
}

/**
 * Cheap rejection for CSV history scans. Only a possible match goes through
 * the full mapper (which still decides the ID, fallback and role policy).
 * A row hash needs every mapped cell, but only a row without a usable key gets
 * one. Without that test, one such row on a page would send the whole file
 * through the mapper. Split or timestamp keys can also need more than a simple
 * cell transform, so leave those to the mapper.
 */
export function csvIdentityCandidate(
  stream: StreamMapping,
  plan: HeaderPlan,
  ids: ReadonlySet<string>,
) {
  if (stream.external_id.from.some((key) => key.includes(':'))) return () => true;
  const namespaces = new Set([...ids].map((id) => id.slice(0, id.indexOf(':'))));
  const rowHash = namespaces.has('row');
  const cells = stream.external_id.from.flatMap((key) => {
    const column = stream.columns[key];
    if (!column || !(rowHash || namespaces.has(key))) return [];
    const index = plan.byColumnId.get(key) ?? (column.reads && plan.byColumnId.get(column.reads));
    return typeof index === 'number' ? [{ key, column, index }] : [];
  });
  return (row: readonly string[]) => {
    let keyless = rowHash;
    for (const { key, column, index } of cells) {
      const raw = row[index];
      if (!raw) continue;
      if (column.transform === 'datetime' || (column.split && raw.includes(column.split)))
        return true;
      const value = transformed(raw, column);
      if (value === null) continue;
      if (ids.has(`${key}:${value}`)) return true;
      if (keyless && !(value.includes('@') && isRoleAddress(value))) keyless = false;
    }
    return keyless;
  };
}

export interface ApplyOptions {
  /** Page-wide budget; recordBudget is supplied when JSON preprocessing already spent it. */
  budget?: MappingBudget;
  recordBudget?: MappingBudget;
  /**
   * Header plan for this file. Computed once per file by the caller and reused
   * for every row — matching aliases per row would dominate the import.
   */
  plan: HeaderPlan;
}

/** Build the header plan for a stream once, before reading any rows. */
export function planFor(stream: StreamMapping, headers: readonly string[]): HeaderPlan {
  return planHeaders(headers, stream.columns);
}

export interface StreamDetection {
  name: string;
  stream: StreamMapping;
  matched: number;
  /**
   * Whether the file carries one of the stream's `requires_one_of` columns.
   * An anchored stream beats an unanchored one whatever the scores: the anchor
   * is a header that only this shape of file has, and a score is a count of
   * headers several mappings share.
   */
  anchored: boolean;
}

/** Ranking: anchored first, then the higher score. */
function better(a: StreamDetection, b: StreamDetection | null): boolean {
  if (b === null) return true;
  if (a.anchored !== b.anchored) return a.anchored;
  return a.matched > b.matched;
}

/**
 * Which stream of a mapping a file belongs to, by how many of each stream's
 * `detect` columns its headers carry. `null` when no stream reaches its
 * `min_matches`, or when a stream that declares `requires_one_of` finds none of
 * them — a wrong `--mapping`, or a file from the same export that this mapping
 * does not cover (organizations, say).
 */
export function detectStream(
  mapping: Mapping,
  headers: readonly string[],
  events = describesActivities(csvActivityStreams([mapping]), headers),
): StreamDetection | null {
  const folded = new Set(headers.map(foldHeader));
  let best: StreamDetection | null = null;
  for (const [name, stream] of Object.entries(mapping.streams)) {
    if (events && stream.kind !== 'activity') continue;
    // A header this shape of file cannot have settles the question before any
    // score is counted, and before an anchor can overrule one.
    if (stream.detect.excludes.some((h) => folded.has(foldHeader(h)))) continue;
    const plan = planHeaders(headers, stream.columns);
    const required = stream.detect.requires_one_of;
    const anchored = required.some((id) => plan.byColumnId.has(id));
    // A stream that names an anchor and does not find it is not this file,
    // however much else happens to line up.
    if (required.length > 0 && !anchored) continue;
    const matched = stream.detect.columns.filter((id) => plan.byColumnId.has(id)).length;
    if (matched < stream.detect.min_matches) continue;
    const candidate = { name, stream, matched, anchored };
    if (better(candidate, best)) best = candidate;
  }
  return best;
}

export interface ExactMappingDetection extends StreamDetection {
  mapping: Mapping;
}

/**
 * The mapping *and* stream a file belongs to, across a whole catalogue: what a
 * connection with no `mapping` configured has to answer.
 *
 * Anchors carry the decision. Common Room's upload template and its data export
 * share most of their headers — `First Name`, `Company Name`, `Website URL` —
 * so a score alone would flip between the two mappings on a column a customer
 * happened to include. The upload template's required column is not shared, and
 * a mapping that finds its anchor has said something about the file that a
 * count of common headers has not.
 *
 * Ties fall to the alphabetically first mapping id so that a directory of files
 * imports the same way twice.
 */
export function detectExactMapping(
  mappings: Iterable<Mapping>,
  headers: readonly string[],
): ExactMappingDetection | null {
  let best: ExactMappingDetection | null = null;
  const all = [...mappings];
  const events = describesActivities(csvActivityStreams(all), headers);
  for (const mapping of all.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    if (mapping.format !== 'csv') continue;
    const found = detectStream(mapping, headers, events);
    if (found === null) continue;
    if (better(found, best)) best = { ...found, mapping };
  }
  return best;
}

export function applyRecord(
  mapping: Mapping,
  streamName: string,
  row: readonly string[],
  ctx: ApplyContext,
  options: ApplyOptions,
): MappedRecord {
  const stream = mapping.streams[streamName];
  if (stream === undefined) {
    throw new Error(`mapping ${mapping.id} has no stream ${streamName}`);
  }
  const { plan } = options;
  let inputBytes = 0;
  for (const value of row) inputBytes += Buffer.byteLength(value);
  const budget = options.recordBudget ?? (options.budget ?? new MappingBudget()).record(inputBytes);
  budget.charge(inputBytes);

  const fragments: IdentityFragment[] = [];
  const custom: CustomValue[] = [];
  /**
   * Rejections carry the cell they came from: when two columns read one cell
   * (see `reads`), a value one of them refuses is only a data-quality problem
   * if the other refused it too.
   */
  const rejected: Array<{ columnId: string; value: string; index: number }> = [];
  /** Header indices some column did make sense of. */
  const accepted = new Set<number>();
  /** Every mapped value, in column order, for the row hash and the dedupe key. */
  const mappedByColumn = new Map<string, string[]>();
  const keyOverrides = new Map<string, string[]>();
  /** Columns whose value `keepsPlaceholder` kept. */
  const keptPlaceholders: string[] = [];

  const emit = (field: IdentityFragment['field'], value: string, verified: boolean): void => {
    budget.text(value, 1);
    fragments.push({
      source: mapping.source_kind,
      connectionId: ctx.connectionId,
      externalId: '',
      field,
      value,
      verified: verified && mapping.source_kind !== 'csv',
      observedAt: ctx.observedAt,
      ingestRunId: ctx.ingestRunId,
    });
  };

  for (const [columnId, column] of Object.entries(stream.columns)) {
    // A column with no header of its own may re-read another column's cell.
    const index =
      plan.byColumnId.get(columnId) ??
      (column.reads === undefined ? undefined : plan.byColumnId.get(column.reads));
    if (index === undefined) continue;
    const cell = row[index] ?? '';
    const values: string[] = [];
    const keepPlaceholder = keepsPlaceholder(mapping, stream, columnId, column, cell, row);
    if (keepPlaceholder) keptPlaceholders.push(columnId);
    for (const raw of rawValuesFor(cell, column, budget)) {
      const value = transformed(raw, column, keepPlaceholder);
      if (value === null) {
        const t = raw.trim();
        // Only a cell that held *something* is a rejection worth reporting;
        // an empty cell is the normal state of most columns in an export.
        if (t.length > 0 && !isEmptyValue(t)) {
          budget.text(t, 1);
          rejected.push({ columnId, value: t, index });
        }
        continue;
      }
      budget.text(value, 1);
      if (column.transform === 'datetime' && !column.prefix && !column.map) {
        const key = timestampKey(raw, value);
        if (key !== value && !keyOverrides.has(columnId)) keyOverrides.set(columnId, [...values]);
        keyOverrides.get(columnId)?.push(key);
      }
      values.push(value);
    }
    if (values.length === 0) continue;
    accepted.add(index);
    // A `skip` column is still *read* — the external-id rule, the dedupe key
    // and the derived fields may all name it — it simply emits nothing.
    mappedByColumn.set(columnId, values);
    if (column.skip) continue;
    const header = plan.matches[index]?.header ?? columnId;
    for (const value of values) {
      if (column.custom_key !== undefined) {
        budget.text(column.custom_key);
        budget.text(header);
        budget.text(value, 1);
        custom.push({ kind: column.label_kind, key: column.custom_key, value, header });
        continue;
      }
      if (column.field === undefined) continue;
      emit(column.field, value, column.verified);
    }
  }

  for (const derived of stream.derived) {
    // `unless` asks whether the column that would have done this job directly
    // produced anything: a file carrying `full_name` should not also assemble a
    // name out of `first_name` and `last_name`. A kept `NA` country still yields
    // to a country the combined location spells out.
    const overNamibia =
      derived.field === 'location_country' && keptPlaceholders.includes(derived.unless ?? '');
    if (derived.unless !== undefined && mappedByColumn.has(derived.unless) && !overNamibia)
      continue;
    // The join reads the file's *cells*, not other columns' mapped output. A
    // combined `location` maps to the city, and a rule wanting the country out
    // of it would otherwise be handed "Nottingham" and find no country there.
    const cells = derived.join.map((id) => {
      const part = cellFor(row, plan, id);
      budget.text(part, 1);
      return part.trim();
    });
    const parts =
      derived.field === 'name' ? nameParts(cells) : cells.filter((v) => !isEmptyValue(v));
    if (parts.length === 0) continue;
    budget.charge(Buffer.byteLength(derived.separator) * (parts.length - 1));
    const joined = parts.join(derived.separator);
    const value = derived.transform === undefined ? joined : TRANSFORMS[derived.transform](joined);
    if (value === null || value.length === 0) continue;
    if (overNamibia) {
      const kept = fragments.findIndex((f) => f.field === derived.field && f.value === 'NA');
      if (kept >= 0) fragments.splice(kept, 1);
    }
    emit(derived.field, value, derived.verified);
  }

  // Headers no alias claimed. `custom` keeps them; without it a customer's own
  // columns would vanish between the export and the import with nothing said.
  if (stream.unknown_columns === 'custom') {
    for (const match of plan.matches) {
      if (match.columnId !== null) continue;
      const header = match.header.trim();
      if (header.length === 0 || !keepsUnknownColumn(stream, header)) continue;
      const value = (row[match.index] ?? '').trim();
      if (value.length === 0 || isEmptyValue(value)) continue;
      if (stream.kind === 'activity' && !isShortMetadata(header, value)) {
        // Counted, without carrying what the cell said.
        rejected.push({ columnId: header, value: '', index: match.index });
        continue;
      }
      budget.text(header);
      budget.text(value, 1);
      custom.push({ kind: 'custom', key: header, value, header: match.header });
    }
  }

  const keys =
    keyOverrides.size || keptPlaceholders.length
      ? new Map([...mappedByColumn, ...keyOverrides])
      : mappedByColumn;
  // Fallback IDs were made without these values. An activity sent again must keep its ID.
  for (const columnId of keptPlaceholders) keys.delete(columnId);
  const hashParts = [...keys.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .flatMap(([columnId, values]) => [columnId, ...values]);
  // Operator-unmapped cells still distinguish rows with no stable key.
  // Their values are retained as custom data, so omitting them from a role-row
  // hash could collapse two people whose differing names were left unmapped.
  const customParts = plan.matches
    .filter((m) => m.columnId === null)
    .map((m) => [`custom:${m.header}`, row[m.index] ?? ''] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .flat();
  const { externalId, noUsableKey } = externalIdFor(
    keys,
    stream,
    hashParts,
    customParts,
    mapping.source_kind === 'csv',
    budget,
    plan,
  );
  for (const f of fragments) {
    budget.text(externalId ?? '');
    f.externalId = externalId ?? '';
  }

  // A CSV repeats a person once per segment, and two people can share a name
  // with no address between them. So a row repeats another only when every cell
  // does: dropping one that agrees on the key columns alone would lose the
  // second segment, or the second person. A JSON stream's key is its own.
  let dedupeKey: string | null = null;
  let repeatKey: string | null = null;
  if (stream.dedupe_key.length > 0) {
    const key = dedupeHash(keys, stream.dedupe_key, budget);
    if (mapping.format === 'json') dedupeKey = key;
    else {
      dedupeKey = cellsHash(row, plan);
      // Several people can write from one shared mailbox.
      const shared = stream.dedupe_key.some((id) =>
        (mappedByColumn.get(id) ?? []).some((v) => v.includes('@') && isRoleAddress(v)),
      );
      if (!shared) repeatKey = key;
    }
  }

  const activities: ActivityEvent[] = [];
  if (externalId !== null && (stream.kind === 'activity' || stream.occurred_at !== undefined)) {
    const activity = activityFor(mapping, stream, row, plan, ctx, mappedByColumn, custom, budget, {
      keys,
      // An identity row is its own actor: the date column says when *this*
      // person was active, and there is nobody else in the row to attribute it
      // to.
      actor:
        stream.kind === 'identity' || (mapping.source_kind === 'csv' && noUsableKey)
          ? externalId
          : null,
    });
    if (activity !== null) {
      budget.charge(0, 1);
      budget.text(activity.externalId);
      budget.text(activity.identityExternalId);
      budget.text(activity.type);
      budget.text(activity.ref ?? '');
      if (stream.kind === 'activity')
        for (const _fragment of fragments) budget.text(activity.identityExternalId);
      activities.push(activity);
    }
  }

  return {
    externalId,
    roleAddresses: fragments.filter((f) => f.field === 'email' && isRoleAddress(f.value)).length,
    noUsableKey,
    // An `activity` stream's columns describe the actor, and the actor's
    // fragments belong to the actor's identity, which is what `identityExternalId`
    // names — not to the activity row.
    fragments: stream.kind === 'activity' ? withExternalId(fragments, activities) : fragments,
    activities,
    custom,
    dedupeKey,
    repeatKey,
    // A cell another reading of the same column accepted was not lost, so it is
    // not a rejection: an upload keyed on identifiers rather than addresses
    // would otherwise report every one of its rows as a refused email.
    rejected: rejected
      .filter((r) => !accepted.has(r.index))
      .map(({ columnId, value }) => ({ columnId, value })),
  };
}

function withExternalId(
  fragments: readonly IdentityFragment[],
  activities: readonly ActivityEvent[],
): IdentityFragment[] {
  const actor = activities[0]?.identityExternalId;
  if (actor === undefined) return [];
  return fragments.map((f) => ({ ...f, externalId: actor }));
}

/**
 * The activity event for one row of an activity stream.
 *
 * Its external id is a content hash when the export carries no id of its own,
 * which is the normal case: Common Room's activity export has no activity key
 * at all. Hashing the actor, type, timestamp and location makes a re-import of
 * the same file idempotent — the engine's activity insert is keyed on
 * `(connection_id, external_id)` — while two genuinely different activities
 * that happen to share a second keep their own rows only if anything else about
 * them differs. That is the honest limit of an export with no ids, and it is
 * documented rather than papered over.
 */
function activityFor(
  mapping: Mapping,
  stream: StreamMapping,
  row: readonly string[],
  plan: HeaderPlan,
  ctx: ApplyContext,
  mapped: ReadonlyMap<string, string[]>,
  custom: readonly CustomValue[],
  budget: MappingBudget,
  options: { actor: string | null; keys: ReadonlyMap<string, string[]> },
): ActivityEvent | null {
  const raw = (columnId: string | undefined): string => {
    if (columnId === undefined) return '';
    budget.text(columnId, 1);
    const value = cellFor(row, plan, columnId);
    budget.text(value);
    return value.trim();
  };

  let actor: string | null = options.actor;
  for (const columnId of actor === null ? stream.actor_from : []) {
    const column = stream.columns[columnId];
    const cell = raw(columnId);
    if (cell.length === 0) continue;
    const value = column === undefined ? cell : transformed(cell, column);
    if (value === null || value.length === 0) continue;
    if (mapping.source_kind === 'csv' && value.includes('@') && isRoleAddress(value)) continue;
    actor = `${columnId}:${value}`;
    break;
  }
  // An activity with nobody to attribute it to is not an activity we can store:
  // `identityExternalId` is how it reaches a member at all.
  if (actor === null) return null;

  const typeColumn =
    stream.activity_type === undefined ? undefined : stream.columns[stream.activity_type];
  const typeCell = raw(stream.activity_type);
  // A mapped type column translates the source's word; one it does not name
  // has no type at all rather than the default, so it is not stored.
  const type =
    typeColumn?.map !== undefined
      ? typeCell.length === 0
        ? stream.activity_type_default
        : (transformed(typeCell, typeColumn) ?? undefined)
      : typeCell || stream.activity_type_default;
  if (type === undefined || type.length === 0) return null;

  const occurredCell = raw(stream.occurred_at);
  const timeColumn =
    stream.occurred_at === undefined ? undefined : stream.columns[stream.occurred_at];
  const timestamp =
    timeColumn?.transform === 'unix_seconds' ? TRANSFORMS.unix_seconds(occurredCell) : occurredCell;
  if (!timestamp) return null;
  const occurredAt = TRANSFORMS.datetime(timestamp);
  if (occurredAt === null) return null;

  const ref = (() => {
    const cell = raw(stream.activity_ref);
    const column =
      stream.activity_ref === undefined ? undefined : stream.columns[stream.activity_ref];
    if (cell.length === 0 || column === undefined || column.prefix === undefined) return cell;
    return transformed(cell, column) ?? '';
  })();
  let declaredId = raw(stream.activity_id);
  if (stream.activity_key.length > 0) {
    // One fact per person per event: the key's mapped values, who, and what.
    const parts = stream.activity_key.map((id) => options.keys.get(id)?.[0] ?? '');
    if (parts.some((part) => part.length === 0)) return null;
    declaredId = [...parts, actor, type].join(':');
  }
  // An identity row's event is keyed on *who and when* alone. The rest of the
  // row is the person's attributes, not the event: re-uploading the same
  // contact list with a corrected job title must not mint a second "active on
  // 3 March" event for them. An activity file is the other way round — its
  // columns describe the event, and two rows that differ in any of them are
  // two events, which is the only defence an export with no activity ids has
  // against collapsing distinct activity into one row.
  const timeKey = timestampKey(occurredCell, occurredAt);
  const parts =
    stream.kind === 'identity'
      ? [actor, type, timeKey, ref]
      : [
          actor,
          type,
          timeKey,
          ref,
          ...[...options.keys.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).flat(2),
        ];
  const externalId = declaredId.length > 0 ? declaredId : sha256(parts, budget);

  let context: ActivityContext | undefined;
  if (stream.activity_context) {
    const rule = stream.activity_context;
    const value = (id: string | undefined) => (id === undefined ? undefined : mapped.get(id)?.[0]);
    const contentKey = value(rule.content_from);
    const kind = rule.kind ?? value(rule.kind_from);
    // With no content key or kind, a target of `NA` is an unfilled reply, not a broken one.
    const target = (id: string | undefined) => {
      const found = value(id);
      const incomplete = contentKey === undefined || kind === undefined;
      return found !== undefined && incomplete && isEmptyValue(found) ? undefined : found;
    };
    const targetContentKey = target(rule.target_content_from);
    const targetIdentityExternalId = target(rule.target_identity_from);
    if (contentKey)
      context = ActivityContext.parse({
        version: 1,
        contentKey,
        ...(value(rule.visibility_from) ? { visibility: value(rule.visibility_from) } : {}),
        ...(targetContentKey || targetIdentityExternalId
          ? {
              response: {
                kind,
                ...(targetContentKey ? { targetContentKey } : {}),
                ...(targetIdentityExternalId ? { targetIdentityExternalId } : {}),
              },
            }
          : {}),
      });
    else if (targetContentKey || targetIdentityExternalId)
      throw new IngestValidationError('Mapped reply target requires a stable content key');
  }
  const attribution = columnAttribution(stream, mapped);
  return {
    source: mapping.source_kind,
    connectionId: ctx.connectionId,
    externalId,
    identityExternalId: actor,
    ...(context ? { context } : {}),
    ...(attribution ? { attribution } : {}),
    type,
    // Keep milliseconds in the fallback ID hash above so re-imports retain their IDs.
    occurredAt: preciseIsoTimestamp(timestamp, occurredAt),
    ...(ref.length > 0 ? { ref } : {}),
    // The columns the mapping names under a `custom_key` become the activity's
    // payload rather than being reported and dropped: on an activity they are
    // not member attributes waiting for a field, they are what the activity
    // *was*, such as the service it happened on. A header the mapping does not
    // name is left out (`keepsUnknownColumn`).
    //
    // On an identity row they are the opposite — a segment, a renewal quarter,
    // a phone number — and are reported as having nowhere to be stored. Hiding
    // them inside the event payload would make that report untrue and would put
    // a member attribute in a place nothing reads it back from.
    payload:
      stream.kind === 'activity' ? Object.fromEntries(custom.map((c) => [c.key, c.value])) : {},
    ingestRunId: ctx.ingestRunId,
  };
}

/**
 * Source-reported attribution read from the stream's named columns (ADR 0046).
 * A closed list of six; each value is checked on its own and a bad one is
 * dropped rather than refusing the registration it came with, because a
 * vendor's free-text UTM is not a reason to lose the conversion.
 */
function columnAttribution(
  stream: StreamMapping,
  mapped: ReadonlyMap<string, string[]>,
): ActivityAttribution | undefined {
  const rule = stream.activity_attribution;
  if (rule === undefined || rule.object_from !== undefined) return undefined;
  const value = (id: string | undefined) => (id === undefined ? undefined : mapped.get(id)?.[0]);
  return attributionFrom({
    utmSource: value(rule.utm_source_from),
    utmMedium: value(rule.utm_medium_from),
    utmCampaign: value(rule.utm_campaign_from),
    utmContent: value(rule.utm_content_from),
    utmTerm: value(rule.utm_term_from),
    clickToken: value(rule.click_token_from),
  });
}
