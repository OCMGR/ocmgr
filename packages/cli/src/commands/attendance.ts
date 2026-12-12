import { ExportAttendanceInput, ListAttendanceInput } from '@ocmgr/core';
import { attendanceExportChunks, listAttendance } from '@ocmgr/engine';
import type { Command } from 'commander';
import { openHandles, requireWorkspace } from '../context.js';
import { writeExportOutput } from './export-output.js';
import { type GlobalOptions, withOutput } from './shared.js';

type AttendanceOptions = GlobalOptions & {
  member?: string;
  connection?: string;
  event?: string;
  limit?: string;
  cursor?: string;
  format?: string;
  out?: string;
};
const filters = (opts: AttendanceOptions) => ({
  member_id: opts.member,
  connection: opts.connection,
  event_id: opts.event,
});
export function registerAttendance(program: Command) {
  const attendance = program
    .command('attendance')
    .description('Observed event attendance, separate from contribution activity');
  const scope = (command: Command) =>
    command
      .option(
        '--member <id>',
        'Member UUID; includes all current accounts and events unless narrowed',
      )
      .option('--connection <id>', 'Circle connection UUID')
      .option('--event <id>', 'Provider event ID; requires --connection');
  scope(attendance.command('list'))
    .description('Page observed attendance for a member, or one connection/event roster')
    .option('--limit <n>', 'Page size, up to 200')
    .option('--cursor <id>', 'Next page cursor')
    .action(
      withOutput(async (out, opts: AttendanceOptions) => {
        const input = ListAttendanceInput.parse({
          ...filters(opts),
          limit: opts.limit === undefined ? undefined : Number(opts.limit),
          cursor: opts.cursor,
        });
        const h = openHandles();
        try {
          out.result(
            await h.db.tenant(requireWorkspace(opts.workspace), (tx) => listAttendance(tx, input)),
          );
        } finally {
          await h.close();
        }
      }),
    );
  scope(attendance.command('export'))
    .description(
      'Export all observed attendance pages as CSV or JSON; occurrence time stays unknown',
    )
    .option('--format <format>', 'csv or json', 'csv')
    .option('--out <file>', 'Write the complete export to a new private file')
    .action(
      withOutput(async (out, opts: AttendanceOptions) => {
        const input = ExportAttendanceInput.parse({ ...filters(opts), format: opts.format });
        const ws = requireWorkspace(opts.workspace);
        const h = openHandles();
        try {
          const result = await writeExportOutput(
            attendanceExportChunks((fn) => h.db.tenant(ws, fn), input, ws),
            out,
            { ...(opts.out === undefined ? {} : { file: opts.out }), dryRun: opts.dryRun === true },
          );
          if (opts.out !== undefined)
            out.result({
              format: input.format,
              records: result.rows,
              bytes: result.bytes,
              file: opts.out,
              dryRun: opts.dryRun === true,
            });
        } finally {
          await h.close();
        }
      }),
    );
}
