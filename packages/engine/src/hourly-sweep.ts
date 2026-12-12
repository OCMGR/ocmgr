export const ORGANISATION_SET_SWEEP_MINUTE = 11;
export const SEGMENT_SWEEP_MINUTE = 7;

/** Latest scheduled tick, so an inline evaluation cannot postpone the next sweep. */
export function hourlySweepCutoff(now: Date, minute: number): Date {
  const cutoff = new Date(now);
  cutoff.setUTCMinutes(minute, 0, 0);
  if (cutoff > now) cutoff.setUTCHours(cutoff.getUTCHours() - 1);
  return cutoff;
}
