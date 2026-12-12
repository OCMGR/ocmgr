import type { Outpost } from '@hookdeck/outpost-sdk';
import { type SQLWrapper, sql } from 'drizzle-orm';
import type { PublishInput } from './outpost.js';

/** Read text before the driver can truncate PostgreSQL's microseconds to a Date. */
export const publicationTimestamp = (column: SQLWrapper) =>
  sql<string>`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** Fixed-width UTC strings compare in exactly the same order as their instants. */
export function fixedPublicationTimestamp(value: string): string {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?Z$/.exec(value);
  if (!match || !Number.isFinite(Date.parse(value)))
    throw new Error('Publication timestamp must be UTC with at most six fractional digits');
  return `${match[1]}.${(match[2] ?? '').padEnd(6, '0')}Z`;
}

/** The sole SDK publish boundary, including targeted, replay and test events. */
export function publishStamped(sdk: Pick<Outpost, 'publish'>, input: PublishInput) {
  return sdk.publish({
    id: input.id,
    tenantId: input.workspaceId,
    destinationId: input.destinationId,
    topic: input.topic,
    eligibleForRetry: true,
    time: input.occurredAt,
    data: input.data,
    metadata: { datum_created_at: fixedPublicationTimestamp(input.createdAt) },
  });
}

type Filter = Record<string, unknown>;
const isObject = (value: unknown): value is Filter =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const exactKeys = (value: unknown, keys: string[]): value is Filter =>
  isObject(value) && Object.keys(value).length === keys.length && keys.every((key) => key in value);

/**
 * Datum's fence term carries an ownership marker: `datum_fence` must not exist
 * in event metadata, which Datum never sends, so the marker matches every event
 * and changes nothing. Only a term with exactly this shape is Datum's.
 */
const fenceTerm = (at: string) => ({
  metadata: { datum_created_at: { $gte: at }, datum_fence: { $exist: false } },
});
/**
 * `owned` holds this destination's own earlier skip decision times. PR 564
 * builds wrote an unmarked `{ metadata: { datum_created_at: { $gte } } }`
 * filter; one whose timestamp is exactly one of those decisions, to the
 * microsecond, is Datum's too. Any other unmarked term is the customer's.
 */
function fenceAt(term: unknown, owned?: ReadonlySet<string>): string | undefined {
  if (!exactKeys(term, ['metadata'])) return undefined;
  const metadata = term.metadata;
  if (owned?.size && exactKeys(metadata, ['datum_created_at'])) {
    const legacy = metadata.datum_created_at;
    if (exactKeys(legacy, ['$gte']) && typeof legacy.$gte === 'string' && owned.has(legacy.$gte)) {
      return legacy.$gte;
    }
    return undefined;
  }
  if (!exactKeys(metadata, ['datum_created_at', 'datum_fence'])) return undefined;
  const marker = metadata.datum_fence;
  if (!exactKeys(marker, ['$exist']) || marker.$exist !== false) return undefined;
  const condition = metadata.datum_created_at;
  if (!exactKeys(condition, ['$gte']) || typeof condition.$gte !== 'string') return undefined;
  return condition.$gte;
}

/**
 * Remove every Datum fence term from a filter, wherever a customer edit has
 * moved it inside nested `$and` lists, and report the latest fence removed.
 * Nothing else is edited. A list Datum created that is left with one term is
 * unwrapped, so skip then deliver restores the customer's filter exactly.
 */
function stripFence(
  filter: unknown,
  owned?: ReadonlySet<string>,
): { rest: unknown; fence?: string | undefined } {
  const own = fenceAt(filter, owned);
  if (own !== undefined) return { rest: undefined, fence: own };
  if (!isObject(filter) || !Array.isArray(filter.$and)) return { rest: filter };
  let fence: string | undefined;
  let changed = false;
  const terms: unknown[] = [];
  for (const term of filter.$and) {
    const inner = stripFence(term, owned);
    if (inner.fence !== undefined) {
      changed = true;
      const at = fixedPublicationTimestamp(inner.fence);
      if (fence === undefined || at > fence) fence = at;
    }
    if (inner.rest !== undefined) terms.push(inner.rest);
  }
  if (!changed) return { rest: filter };
  // Keys beside `$and` (a customer's `topic`, say) are kept as they are.
  const { $and: _removed, ...siblings } = filter;
  if (Object.keys(siblings).length) {
    return { rest: terms.length ? { ...siblings, $and: terms } : siblings, fence };
  }
  if (!terms.length) return { rest: undefined, fence };
  return { rest: terms.length === 1 ? terms[0] : { $and: terms }, fence };
}

/** A later skip, including a retried decision, can never weaken a live fence. */
export function skipFilter(
  decidedAt: string,
  current: Filter | null | undefined,
  owned?: ReadonlySet<string>,
): Filter {
  const { rest, fence } = stripFence(current ?? undefined, owned);
  const next = fixedPublicationTimestamp(decidedAt);
  const term = fenceTerm(fence !== undefined && fence > next ? fence : next);
  // AND with the customer's predicate, which stays exactly as they wrote it.
  return { $and: isObject(rest) ? [rest, term] : [term] };
}

/** Deliver removes only Datum's own fence terms; anything else is left as it is. */
export function withoutSkipFence(
  current: Filter | null | undefined,
  owned?: ReadonlySet<string>,
): Filter | null {
  if (!current) return null;
  const { rest, fence } = stripFence(current, owned);
  if (fence === undefined) return current;
  return isObject(rest) ? rest : null;
}
