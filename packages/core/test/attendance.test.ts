import { describe, expect, it } from 'vitest';
import { ExportAttendanceInput, ListAttendanceInput } from '../src/attendance.js';

const member = '00000000-0000-4000-8000-000000000001';
const connection = '00000000-0000-4000-8000-000000000002';
describe('attendance filter scope', () => {
  it('accepts member histories and explicitly scoped event rosters on both surfaces', () => {
    for (const schema of [ListAttendanceInput, ExportAttendanceInput]) {
      for (const input of [
        { member_id: member },
        { member_id: member, connection },
        { connection, event_id: '30' },
        { member_id: member, connection, event_id: '30' },
      ]) {
        expect(schema.safeParse(input).success).toBe(true);
      }
    }
    expect(ListAttendanceInput.parse({ member_id: member }).limit).toBe(50);
    expect(ExportAttendanceInput.parse({ member_id: member }).format).toBe('csv');
  });
  it('rejects accidental workspace-wide reads and ambiguous provider event IDs', () => {
    for (const schema of [ListAttendanceInput, ExportAttendanceInput]) {
      for (const input of [
        {},
        { connection },
        { event_id: '30' },
        { member_id: member, event_id: '30' },
        { member_id: member, unknown: true },
      ]) {
        expect(schema.safeParse(input).success).toBe(false);
      }
    }
    for (const limit of [0, 201, 1.5])
      expect(ListAttendanceInput.safeParse({ member_id: member, limit }).success).toBe(false);
    expect(ListAttendanceInput.safeParse({ member_id: member, cursor: 'not-a-uuid' }).success).toBe(
      false,
    );
  });
});
