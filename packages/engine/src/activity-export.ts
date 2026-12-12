import type { ExportRun } from './exports.js';
import { type ActivityView, type ListActivityOptions, listActivity } from './query.js';
import { csvCell } from './stats.js';

export type ActivityExportOptions = Omit<ListActivityOptions, 'limit' | 'cursor' | 'include'>;

/** Rows per page of an activity export: one committed transaction each. */
export const ACTIVITY_EXPORT_PAGE = 200;

/**
 * Every matching row, a page at a time, using the feed's metadata-only
 * projection. Each page is its own tenant transaction, committed before it is
 * yielded, so a served export holds neither the whole feed in memory nor one
 * transaction open across it, as `exportMemberPages` does for members.
 */
export async function* exportActivityPages(
  run: ExportRun,
  options: ActivityExportOptions = {},
): AsyncGenerator<ActivityView[]> {
  let cursor: string | undefined;
  do {
    const after = cursor;
    const page = await run((tx) =>
      listActivity(tx, {
        ...options,
        include: ['actor', 'status'],
        limit: ACTIVITY_EXPORT_PAGE,
        ...(after === undefined ? {} : { cursor: after }),
      }),
    );
    if (page.events.length > 0) yield page.events;
    cursor = page.nextCursor;
  } while (cursor !== undefined);
}

const COLUMNS = [
  'id',
  'memberId',
  'identityId',
  'actor',
  'actorName',
  'source',
  'type',
  'occurredAt',
  'ref',
  'url',
  'title',
  'threadRef',
  'actorTitle',
  'actorOrganisation',
  'actorTags',
  'tags',
  'team',
  'pendingReview',
  'needsReply',
  'firstContribution',
  'tone',
  'toneConfidence',
] as const;
export function activityToCsv(events: readonly ActivityView[]): string {
  return `${[COLUMNS.join(','), ...events.map((event) => COLUMNS.map((key) => csvCell(key === 'tone' ? (event.tone?.label ?? '') : key === 'toneConfidence' ? (event.tone?.confidence ?? '') : event[key])).join(','))].join('\n')}\n`;
}
