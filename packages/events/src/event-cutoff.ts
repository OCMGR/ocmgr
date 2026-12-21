import { postgresMicrosecondBound, preciseIsoTimestamp } from '@ocmgr/core';

/** For stored timestamps, >= and < both need the ceiling of a finer bound. */
export function eventCutoff(value: string, rounding: 'ceil' | 'floor'): string {
  return postgresMicrosecondBound(
    preciseIsoTimestamp(value, new Date(value).toISOString()),
    rounding,
  );
}
