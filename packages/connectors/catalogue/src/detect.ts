import { ProposedColumn } from '@ocmgr/core';
/** Pure proposal scoring, also used by the browser. Never applies a proposal. */
import { z } from 'zod';
import { foldHeader, planHeaders } from './headers.js';
import type { Mapping, StreamMapping } from './schema.js';

export { ProposedColumn } from '@ocmgr/core';
export const ColumnProposal = z.object({
  mapping: z.string().nullable(),
  stream: z.string().nullable(),
  confidence: z.number().min(0).max(1),
  columns: z.array(ProposedColumn),
  fields: z.array(z.string()),
  hint: z.string(),
});
export type ColumnProposal = z.infer<typeof ColumnProposal>;
export const CONFIDENCE_FLOOR = 0.6;
export const TRIGRAM_THRESHOLD = 0.65;
const SYNONYMS = [
  ['email', 'e mail', 'email address', 'mail'],
  ['name', 'full name'],
  ['company', 'organisation', 'organization', 'employer'],
  ['handle', 'username', 'login'],
  ['linkedin', 'linkedin url'],
  ['joined at', 'joined', 'created', 'signup date'],
];
const canonical = (s: string): string => {
  const folded = foldHeader(s);
  return SYNONYMS.find((group) => group.includes(folded))?.[0] ?? folded;
};
function trigrams(value: string): Set<string> {
  const padded = `  ${value} `;
  return new Set(
    Array.from({ length: Math.max(0, padded.length - 2) }, (_, i) => padded.slice(i, i + 3)),
  );
}
function similarity(a: string, b: string): number {
  const x = trigrams(a);
  const y = trigrams(b);
  return (2 * [...x].filter((gram) => y.has(gram)).length) / (x.size + y.size || 1);
}

const words = (s: string): Set<string> =>
  new Set(
    foldHeader(s)
      .split(' ')
      .filter((w) => w.length > 0),
  );

/**
 * `Company Size` is not `Company Name` misspelled: it is a different column
 * whose name happens to contain one, and trigram similarity cannot tell the two
 * apart — it scores `Company Size` against `Company Name` *higher* (0.76) than
 * `Full Nme` against `Full Name` (0.74), because the shared prefix is longer.
 *
 * So `headers.ts`'s rule stands where the fold left off: a header that holds
 * every word of an alias and at least one more is a *narrowing* of it, not a
 * spelling of it, and guessing between `Email` and `Work Email` is how an
 * importer puts one person's address in another's slot. Such a header is left
 * unmapped — its cells are still kept as custom values — until an operator
 * assigns it.
 *
 * It only ever withholds a guess: no header gains a field because of this, so
 * an accepted plan can never be widened by it.
 */
function narrows(header: string, alias: string): boolean {
  const h = words(header);
  const a = words(alias);
  return a.size > 0 && h.size > a.size && [...a].every((w) => h.has(w));
}

/**
 * Two headers proposing the same catalogue column is an ambiguity, and the
 * later one is a guess made where an answer already exists — a file carrying
 * both `Email` and `Emails` must not have its key column decided by which of
 * them the scorer liked. The stronger evidence keeps the field (exact over
 * synonym over fuzzy, then score, then file order) and the rest are unmapped,
 * so `mapping: auto` proposes a plan that `savedPlan` will accept rather than
 * one it refuses.
 */
const EVIDENCE: Record<ProposedColumn['how'], number> = {
  exact: 3,
  synonym: 2,
  fuzzy: 1,
  unmapped: 0,
};
function withoutDuplicateTargets(columns: ProposedColumn[]): ProposedColumn[] {
  const winner = new Map<string, number>();
  columns.forEach((column, index) => {
    if (column.field === null) return;
    const held = winner.get(column.field);
    const better =
      held === undefined ||
      EVIDENCE[column.how] > EVIDENCE[columns[held]?.how ?? 'unmapped'] ||
      (EVIDENCE[column.how] === EVIDENCE[columns[held]?.how ?? 'unmapped'] &&
        column.score > (columns[held]?.score ?? 0));
    if (better) winner.set(column.field, index);
  });
  return columns.map((column, index) =>
    column.field !== null && winner.get(column.field) !== index
      ? { ...column, field: null, how: 'unmapped' as const, score: 0 }
      : column,
  );
}

/** Every match, near spellings included: evidence of which stream a file is. */
function matchColumns(stream: StreamMapping, headers: readonly string[]): ProposedColumn[] {
  const exact = planHeaders(headers, stream.columns);
  const proposed = headers.map((header, index): ProposedColumn => {
    const direct = exact.matches[index]?.columnId;
    // Use the same alias preference as an exact import. A second exact
    // alias must not compete for another field via fuzzy matching.
    if (direct) {
      return exact.byColumnId.get(direct) === index
        ? { header, field: direct, how: 'exact', score: 1 }
        : { header, field: null, how: 'unmapped', score: 0 };
    }
    const candidates = Object.entries(stream.columns)
      .map(([field, column]) => {
        const aliases = [field, ...column.aliases];
        const synonym = aliases.some((alias) => canonical(alias) === canonical(header));
        const score = synonym
          ? 0.95
          : Math.max(
              0,
              ...aliases
                .filter((alias) => !narrows(header, alias))
                .map((alias) => similarity(foldHeader(header), foldHeader(alias))),
            );
        return { field, score, how: synonym ? ('synonym' as const) : ('fuzzy' as const) };
      })
      .sort((a, b) => b.score - a.score || a.field.localeCompare(b.field));
    const best = candidates[0];
    // A tie is an ambiguity, not permission to take the first field alphabetically.
    if (!best || best.score < TRIGRAM_THRESHOLD || best.score === candidates[1]?.score)
      return { header, field: null, how: 'unmapped', score: 0 };
    return { header, ...best };
  });
  return withoutDuplicateTargets(proposed);
}

/**
 * The matches an operator may accept. On an activity stream a near spelling is
 * offered for the timestamp only: `activity_body` resembles `activity_id`, and
 * accepting that guess would store a message as the activity's ID, where text
 * under the timestamp is no date and stores nothing.
 */
function offered(stream: StreamMapping, columns: ProposedColumn[]): ProposedColumn[] {
  if (stream.kind !== 'activity') return columns;
  return columns.map((column) =>
    column.how === 'fuzzy' && column.field !== stream.occurred_at
      ? { ...column, field: null, how: 'unmapped' as const, score: 0 }
      : column,
  );
}

export function proposeColumns(
  stream: StreamMapping,
  headers: readonly string[],
): ProposedColumn[] {
  return offered(stream, matchColumns(stream, headers));
}

/** Every activity stream a CSV file could be read with. */
export function csvActivityStreams(mappings: Iterable<Mapping>): StreamMapping[] {
  return [...mappings]
    .filter((mapping) => mapping.format === 'csv')
    .flatMap((mapping) => Object.values(mapping.streams))
    .filter((stream) => stream.kind === 'activity');
}

/** `activity_timestmp` passes; `Activity Name` against `activity_time` does not. */
const TIMESTAMP_SIMILARITY = 0.8;

/**
 * Whether these headers are a list of events, however many person columns stand
 * beside them: a timestamp, misspelt or not, and a header such as
 * `activity_type` that an activity stream names. Read as people, such a file
 * would keep an unrecognised message column on the member. Either header alone
 * proves nothing, because a contacts file can have a custom one. Every header
 * is asked, not the one that won its column, because `id` beside `activity_id`
 * would hide the evidence.
 */
export function describesActivities(
  activities: readonly StreamMapping[],
  headers: readonly string[],
): boolean {
  const folded = headers.map(foldHeader);
  return activities.some((stream) => {
    const names = (field: string | undefined): string[] =>
      field === undefined ? [] : [field, ...(stream.columns[field]?.aliases ?? [])].map(foldHeader);
    const times = names(stream.occurred_at);
    const events = [stream.activity_id, stream.activity_type, stream.activity_ref]
      .flatMap(names)
      .filter((name) => words(name).has('activity'));
    return (
      folded.some((header) => events.includes(header)) &&
      folded.some((header) =>
        times.some((name) => name === header || similarity(name, header) >= TIMESTAMP_SIMILARITY),
      )
    );
  });
}

export interface MappingDetection {
  mapping: Mapping;
  name: string;
  stream: StreamMapping;
  anchored: boolean;
  matched: number;
  confidence: number;
  columns: ProposedColumn[];
}

/** Scores every CSV stream; exclusions and a usable key remain hard requirements. */
function rankMappings(
  mappings: Iterable<Mapping>,
  headers: readonly string[],
  floor = 0,
): MappingDetection | null {
  const folded = new Set(headers.map(foldHeader));
  const candidates: MappingDetection[] = [];
  const all = [...mappings];
  const events = describesActivities(csvActivityStreams(all), headers);
  for (const mapping of all) {
    if (mapping.format !== 'csv' || mapping.source_kind !== 'csv') continue;
    for (const [name, stream] of Object.entries(mapping.streams)) {
      if (events && stream.kind !== 'activity') continue;
      if (stream.detect.excludes.some((header) => folded.has(foldHeader(header)))) continue;
      const columns = matchColumns(stream, headers);
      const ids = new Set(
        columns.flatMap((column) => (column.field === null ? [] : [column.field])),
      );
      const anchored = stream.detect.requires_one_of.some((id) => ids.has(id));
      if (stream.detect.requires_one_of.length && !anchored) continue;
      const keys = stream.kind === 'activity' ? stream.actor_from : stream.external_id.from;
      if (!keys.some((id) => ids.has(id))) continue;
      if (stream.kind === 'activity' && (!stream.occurred_at || !ids.has(stream.occurred_at)))
        continue;
      const matched = stream.detect.columns.filter((id) => ids.has(id)).length;
      if (matched < stream.detect.min_matches) continue;
      const confidence = columns.reduce((sum, c) => sum + c.score, 0) / (columns.length || 1);
      if (confidence < floor) continue;
      candidates.push({
        mapping,
        name,
        stream,
        anchored,
        matched,
        confidence,
        columns: offered(stream, columns),
      });
    }
  }
  return (
    candidates.sort(
      (a, b) =>
        Number(b.anchored) - Number(a.anchored) ||
        b.matched - a.matched ||
        b.confidence - a.confidence ||
        a.mapping.id.localeCompare(b.mapping.id) ||
        a.name.localeCompare(b.name),
    )[0] ?? null
  );
}

export function detectMapping(
  mappings: Iterable<Mapping>,
  headers: readonly string[],
): MappingDetection | null {
  return rankMappings(mappings, headers, CONFIDENCE_FLOOR);
}

export function proposalFor(
  mappings: Iterable<Mapping>,
  headers: readonly string[],
): ColumnProposal {
  const all = [...mappings];
  const found = detectMapping(all, headers) ?? rankMappings(all, headers);
  const chosen = found !== null && found.confidence >= CONFIDENCE_FLOOR;
  return chosen && found
    ? {
        mapping: found.mapping.id,
        stream: found.name,
        confidence: found.confidence,
        columns: found.columns,
        fields: Object.keys(found.stream.columns),
        hint: 'Review every column, then accept with mapping: auto or an explicit columns plan.',
      }
    : {
        mapping: null,
        stream: null,
        confidence: found?.confidence ?? 0,
        fields: [],
        columns:
          found?.columns ??
          headers.map((header) => ({ header, field: null, how: 'unmapped', score: 0 })),
        hint: 'No confident mapping with a usable key. Supply a mapping and stream with an explicit columns plan; unplaced headers are listed.',
      };
}
