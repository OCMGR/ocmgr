import { z } from 'zod';

/** Attendance reported without an occurrence clock. Never contribution activity. */
export const AttendanceObservation = z.strictObject({
  externalId: z.string().min(1).max(512),
  eventId: z.string().min(1).max(128),
  spaceId: z.string().min(1).max(128),
  observedAt: z.iso.datetime({ offset: true }),
  occurredAt: z.null(),
  basis: z.literal('circle_attended_live_event_workflow'),
});
export type AttendanceObservation = z.infer<typeof AttendanceObservation>;

export const AttendanceRecord = AttendanceObservation.omit({ externalId: true }).extend({
  id: z.uuid(),
  memberId: z.uuid(),
  identityId: z.uuid(),
  connectionId: z.uuid(),
  name: z.string().nullable(),
});
const AttendanceFilters = z.strictObject({
  member_id: z
    .uuid()
    .optional()
    .describe(
      'Current member UUID; follows merges and includes all current accounts unless narrowed.',
    ),
  connection: z.uuid().optional().describe('Optional source connection; required with event_id.'),
  event_id: z
    .string()
    .min(1)
    .max(128)
    .refine((id) => id.trim() !== '', 'Provide a non-blank event ID.')
    .optional()
    .describe('Provider event ID within the selected connection.'),
});
const attendanceScopeValid = (input: z.infer<typeof AttendanceFilters>) =>
  Boolean(input.member_id || (input.connection && input.event_id)) &&
  (!input.event_id || Boolean(input.connection));
const ATTENDANCE_SCOPE_ERROR =
  'Choose a member, or both a connection and event. An event filter always needs its connection.';
export const ListAttendanceInput = AttendanceFilters.extend({
  limit: z.number().int().min(1).max(200).default(50),
  cursor: z.uuid().optional(),
}).refine(attendanceScopeValid, ATTENDANCE_SCOPE_ERROR);
export const ExportAttendanceInput = AttendanceFilters.extend({
  format: z.enum(['csv', 'json']).default('csv'),
}).refine(attendanceScopeValid, ATTENDANCE_SCOPE_ERROR);
export type ExportAttendanceInput = z.infer<typeof ExportAttendanceInput>;
export const ExportAttendanceOutput = z.strictObject({
  format: z.enum(['csv', 'json']),
  records: z.int().nonnegative(),
  bytes: z.int().nonnegative(),
  content: z.string().optional(),
  path: z.string().optional(),
  truncated: z
    .boolean()
    .describe('True means the complete export is in a private server file instead of inline.'),
});
export type ListAttendanceInput = z.infer<typeof ListAttendanceInput>;
export const ListAttendanceOutput = z.strictObject({
  records: z.array(AttendanceRecord).max(200),
  nextCursor: z.uuid().nullable(),
  coverage: z.literal('Configured Circle live-event workflows only; occurrence time unavailable.'),
});
export type ListAttendanceOutput = z.infer<typeof ListAttendanceOutput>;

const CircleId = z.number().int().positive().refine(Number.isSafeInteger);
/** Retained transport allowlist; Circle's untrusted event_name and other fields are discarded. */
export const CircleAttendanceWebhook = z.object({
  type: z.literal('live_event_ended'),
  data: z.object({
    event_id: CircleId,
    space_id: CircleId,
    community_id: CircleId,
    community_member_id: CircleId,
  }),
});

/** The configured event/space pairs belong to one Circle community. Its synthetic
 * workflow setup probe is scoped separately to the configured Headless admin. */
export function circleAttendanceSelected(
  config: Record<string, unknown>,
  data: z.infer<typeof CircleAttendanceWebhook>['data'],
) {
  const selected = config.attendanceEvents;
  if (
    String(data.community_id) !== config.communityId ||
    config.events === false ||
    !Array.isArray(selected) ||
    selected.length === 0
  )
    return false;
  if (data.event_id === 1 && data.space_id === 1)
    return String(data.community_member_id) === config.headlessMemberId;
  return selected.some(
    (event) => event?.eventId === String(data.event_id) && event?.spaceId === String(data.space_id),
  );
}
