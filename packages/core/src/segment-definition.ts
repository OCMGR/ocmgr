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
