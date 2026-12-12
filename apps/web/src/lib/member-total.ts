import { grouped } from '../ui/Shell.js';

export interface MemberTotal {
  total: number;
  totalCapped: boolean;
  estimatedTotal?: number;
  estimatedAt?: string;
}

/** Hourly counts are as-of aggregates, never exact live list totals. Times are UTC. */
export function memberTotalLabel(page: MemberTotal, estimate = true, withTime = true): string {
  if (estimate && page.estimatedTotal !== undefined && page.estimatedAt !== undefined)
    return withTime
      ? `About ${grouped(page.estimatedTotal)} · ${memberTotalAsOf(page)}`
      : `About ${grouped(page.estimatedTotal)}`;
  return `${grouped(page.total)}${page.totalCapped ? '+' : ''}`;
}

/** "as of 20:00" for an hourly size, or undefined when the total is live. */
export function memberTotalAsOf(page: MemberTotal): string | undefined {
  if (page.estimatedTotal === undefined || page.estimatedAt === undefined) return undefined;
  return `as of ${new Date(page.estimatedAt).toISOString().slice(11, 16)}`;
}
