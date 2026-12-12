import { ExportAttendanceInput } from '@ocmgr/core';
import type { z } from 'zod';
import { listAttendance } from './attendance.js';
import { type ExportRun, renderExport } from './exports.js';
import { csvCell } from './stats.js';

/** Each page commits before output; never truncate to the first event or page.
 * Ownership and erasure are checked again per page, like the activity export.
 * This is a live keyset walk, not a snapshot across concurrent graph changes.
 */
export async function* exportAttendancePages(
  run: ExportRun,
  raw: z.input<typeof ExportAttendanceInput>,
) {
  const { format: _format, ...filters } = ExportAttendanceInput.parse(raw);
  let cursor: string | undefined;
  do {
    const after = cursor;
    const page = await run((tx) =>
      listAttendance(tx, {
        ...filters,
        limit: 200,
        ...(after ? { cursor: after } : {}),
      }),
    );
    if (page.records.length) yield page.records;
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
}
const columns = [
  'id',
  'memberId',
  'identityId',
  'connectionId',
  'name',
  'eventId',
  'spaceId',
  'observedAt',
  'occurredAt',
  'basis',
] as const;
type Row = Awaited<ReturnType<typeof listAttendance>>['records'][number];
export function attendanceToCsv(rows: readonly Row[]) {
  return `${[columns.join(','), ...rows.map((row) => columns.map((key) => csvCell(row[key])).join(','))].join('\n')}\n`;
}
export function attendanceExportChunks(
  run: ExportRun,
  raw: z.input<typeof ExportAttendanceInput>,
  workspaceId: string,
) {
  const input = ExportAttendanceInput.parse(raw);
  return renderExport(exportAttendancePages(run, input), {
    format: input.format,
    workspaceId,
    subject: 'attendance',
    key: 'records',
    csv: attendanceToCsv,
  });
}
