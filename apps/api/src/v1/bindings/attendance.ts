import { TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { bindTool, int, only, str } from './shared.js';
export const bindingAttendance = bindTool(TOOL_DEFINITIONS.list_event_attendance, {
  method: 'GET',
  path: '/event-attendance',
  input: (c) =>
    only({
      member_id: str(c, 'member_id'),
      connection: str(c, 'connection'),
      event_id: str(c, 'event_id'),
      limit: int(c, 'limit'),
      cursor: str(c, 'cursor'),
    }),
});

export const bindingExportAttendance = bindTool(TOOL_DEFINITIONS.export_event_attendance, {
  method: 'GET',
  path: '/export/event-attendance',
  scope: 'admin',
  csvAttachment: 'attendance.csv',
  input: (c) =>
    only({
      member_id: str(c, 'member_id'),
      connection: str(c, 'connection'),
      event_id: str(c, 'event_id'),
      format: str(c, 'format'),
    }),
});
