import { isDeepStrictEqual } from 'node:util';
import type { InboundPrepare } from './inbound.js';
import { withoutNul } from './without-nul.js';

/** Closed vocabulary: a new connector side effect is single-path until reviewed. */
export function mergeableInbound(
  adapter: string,
  result: Awaited<ReturnType<InboundPrepare>>,
  pieceStore: Record<string, unknown> = {},
): boolean {
  if (adapter === 'manual' || result.discard !== undefined || result.configPatch !== undefined)
    return false;
  const allowed = new Set([
    'fragments',
    'activities',
    'labels',
    'threads',
    'events',
    'stats',
    'providerEventId',
    'response',
    'pieceStore',
  ]);
  if (
    Object.entries(result.page).some(
      ([key, value]) =>
        value !== undefined && !(key === 'nextCursor' && value === null) && !allowed.has(key),
    )
  )
    return false;
  if (result.page.pieceStore && !isDeepStrictEqual(result.page.pieceStore, pieceStore))
    return false;
  return !result.page.activities.some(
    (activity) =>
      (activity.source === 'discourse' && withoutNul(activity.type) === 'like') ||
      // GitHub commit actor repair and Slack alias writes need single-page ordering.
      (activity.source === 'github' && withoutNul(activity.type) === 'commit') ||
      activity.previousExternalIds?.length,
  );
}
