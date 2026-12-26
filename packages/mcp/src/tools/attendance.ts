import {
  ExportAttendanceInput,
  ExportAttendanceOutput,
  ListAttendanceInput,
  ListAttendanceOutput,
} from '@ocmgr/core';
import { attendanceExportChunks, listAttendance } from '@ocmgr/engine';
import { ToolAccessError } from '../context.js';
import { TOOL_PRIVACY } from '../tool-privacy.js';
import { collectToolExport, DEFAULT_INLINE_EXPORT_BYTES, defineTool, READ } from './shared.js';

export const list_event_attendance = defineTool({
  name: 'list_event_attendance',
  privacy: TOOL_PRIVACY.list_event_attendance,
  title: 'List observed event attendance',
  description:
    'Bounded attendance confirmations for one member across events, or one configured Circle event. Use member_id without a connection/event to include all current accounts. These are workflow observations, not timed activity or a complete historical roster. occurredAt is null; observedAt is the original receipt time, unchanged by replay. Members follow current merges/splits. No emails, source member IDs or contribution counts. Page with nextCursor to read all available records; export_event_attendance writes the complete CSV/JSON.',
  input: ListAttendanceInput,
  output: ListAttendanceOutput,
  annotations: READ('Observed event attendance'),
  write: false,
  cli: 'ocmgr attendance list',
  route: 'GET /v1/event-attendance',
  handler: (ctx, input) => ctx.run((tx) => listAttendance(tx, input)),
});

export const export_event_attendance = defineTool({
  name: 'export_event_attendance',
  privacy: TOOL_PRIVACY.export_event_attendance,
  title: 'Export observed event attendance',
  description:
    'Export every observed attendance confirmation for a member across events and connections, or one connection/event roster, as CSV or JSON. Current identity ownership and erasure are checked on each committed page; this is a live walk, not a snapshot across concurrent merges/splits. observedAt is receipt time and occurredAt remains null. No email or provider member IDs. Admin gates bulk export only: list_event_attendance returns the same names a page at a time at read scope. REST attachments stream the whole export, and the CLI writes it to a file. Local MCP has no admin access, so it refuses this tool. Hosted MCP refuses an oversized envelope.',
  input: ExportAttendanceInput,
  output: ExportAttendanceOutput,
  annotations: READ('Export observed event attendance'),
  write: false,
  adminOnly: true,
  cli: 'ocmgr attendance export',
  route: 'GET /v1/export/event-attendance',
  handler: async (ctx, input) => {
    if (!ctx.adminEnabled)
      throw new ToolAccessError(
        'FORBIDDEN',
        'export_event_attendance needs the admin scope for bulk export. list_event_attendance reads the same records a page at a time at read scope.',
      );
    const { rows, ...result } = await collectToolExport(
      ctx,
      attendanceExportChunks(ctx.run, input, ctx.workspaceId),
      {
        format: input.format,
        subject: 'attendance',
        inlineBytes: ctx.inlineExportBytes ?? DEFAULT_INLINE_EXPORT_BYTES,
        ...(ctx.exportDir === undefined ? {} : { dir: ctx.exportDir }),
      },
    );
    return { format: input.format, records: rows, ...result };
  },
});
