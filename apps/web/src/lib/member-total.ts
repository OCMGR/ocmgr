import { grouped } from '../ui/Shell.js';
import { localHourMinute } from './since.js';

export interface MemberTotal {
  total: number;
  totalCapped: boolean;
  estimatedTotal?: number;
  estimatedAt?: string;
}

/** Hourly counts are as-of aggregates, never exact live list totals. */
export function memberTotalLabel(page: MemberTotal, estimate = true, withTime = true): string {
  if (estimate && page.estimatedTotal !== undefined && page.estimatedAt !== undefined)
    return withTime
      ? `About ${grouped(page.estimatedTotal)} · ${memberTotalAsOf(page)}`
      : `About ${grouped(page.estimatedTotal)}`;
  return `${grouped(page.total)}${page.totalCapped ? '+' : ''}`;
}

/** The count inside a sentence, "25 of about 18,402 loaded": the header says when it was counted. */
export function memberTotalInText(page: MemberTotal): string {
  return memberTotalLabel(page, true, false).replace(/^About/, 'about');
}

/** "as of 20:00", on the reader's clock, for an hourly size, or undefined when the total is live. */
export function memberTotalAsOf(page: MemberTotal): string | undefined {
  if (page.estimatedTotal === undefined || page.estimatedAt === undefined) return undefined;
  return `as of ${localHourMinute(new Date(page.estimatedAt))}`;
}
