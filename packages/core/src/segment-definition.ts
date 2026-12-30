import { filterInstant } from './filter-instant.js';
import type { SegmentFilter } from './segment-filter.js';
import type { SourceKind } from './types.js';

/**
 * A segment's saved filter.
 *
 * Two vocabularies, and both stay accepted forever. `filter` is the language in
 * `@ocmgr/core`'s `segment-filter.ts`; the four flat keys beside it are what
 * saved searches use. Segments saved by a Common Room import or by
 * `segments create --filter-tag` carry them. A definition holding both means
 * **both**: they are `all`-ed together, because a person who narrows a saved
 * search with a filter means to narrow it.
 *
 * The contract lives in core so persistence, compilation and browser types
 * all name the same language without depending on one another.
 */
export interface SegmentDefinition {
  /** The filter language (ADR 0025). Validated by `parseSegmentFilter`. */
  filter?: SegmentFilter;
  query?: string;
  source?: SourceKind;
  company?: string;
  activeSince?: string;
  /** Member has at least one of these tags (id or name). */
  tags?: string[];
}

/**
 * The other direction: a stored definition, in the spelling the tools take.
 *
 * The engine keeps `activeSince`, and the output schema is the input's strict
 * one, so a definition handed back as stored would fail output validation for
 * every segment saved with a cut-off, including the whole `list_segments` call.
 * `ocmgr segments create --seen-since` stores the flag as typed, so a bare date
 * is widened to the instant it names, as the filter reads it.
 */
export function publicSegmentDefinition(definition: SegmentDefinition | null | undefined) {
  const d = definition ?? {};
  let since = filterInstant(d.activeSince)?.text;
  let filter = d.filter;
  // The CLI and the filter language also admit expanded years; the flat
  // public seen_since field is a four-digit ISO datetime.
  if (since && /^[+-]/.test(since)) {
    const cutoff = { field: 'contact.last_seen', op: 'after', value: since } as const;
    filter = filter ? { all: [filter, cutoff] } : cutoff;
    since = undefined;
  }
  return {
    ...(filter !== undefined ? { filter } : {}),
    ...(d.query !== undefined ? { query: d.query } : {}),
    ...(d.source !== undefined ? { source: d.source } : {}),
    ...(d.company !== undefined ? { company: d.company } : {}),
    ...(since === undefined ? {} : { seen_since: since }),
    ...(d.tags !== undefined ? { tags: d.tags } : {}),
  };
}
