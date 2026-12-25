import { z } from 'zod';

/** ISO year zero has no counterpart in a PostgreSQL date literal. */
export const CalendarDay = z.iso.date().refine((day) => !day.startsWith('0000-'), {
  message: 'Use a year from 0001 to 9999.',
});
