import { z } from 'zod';
import { type DefaultReportKey, isCurrentDefaultReport } from './default-report-sql.js';
import { SUPERSEDED, VERBOSE_HOME_DESCRIPTIONS } from './default-report-versions.js';

export const REPORT_DESCRIPTIONS = {
  'active-weekly': {
    rolling:
      'Distinct non-team people with at least one contribution per week; last 12 weeks, including partial boundary weeks. Weeks without contributions are 0; staff and classified bots are excluded.',
    selected: 'Distinct non-team contributors per week. Weeks without contributions count as zero.',
  },
  'new-vs-returning': {
    rolling:
      'Active non-team people, new when first seen in that month and returning otherwise; last six calendar months, current month in progress.',
    selected:
      'Active non-team people first seen in the selected part of each month are new. Earlier arrivals are returning.',
  },
  'retention-cohorts': {
    rolling:
      'Cohorts starting in the last six calendar months; whole cohorts include inactive members, excluding staff and bots. Current month is in progress; future cells are blank.',
    selected:
      'First-seen cohorts include inactive people. Activity counts only within the selected dates. Future cells stay blank.',
  },
  responsiveness: {
    rolling:
      'Median hours from each known thread’s first non-team event to its first later team reply; weekly over 12 weeks, with known and answered coverage. No answer means null.',
    selected:
      'Weekly median hours to the first team reply in known threads. Unanswered threads have no response time.',
  },
  'source-mix': {
    rolling:
      'Distinct active non-team people per source over 90 days; people on multiple sources count in each, so counts are not additive.',
    selected:
      'Distinct active non-team people per source. People active on multiple sources count in each.',
  },
  'contributor-funnel': {
    rolling:
      'Non-team contributors with at least one event, two events, or three distinct active weeks over 90 days; sustained means three weeks.',
    selected:
      'Non-team people with at least one contribution, at least two, or contributions in three or more distinct weeks.',
  },
} satisfies Record<DefaultReportKey, { rolling: string; selected: string }>;

const isoBound = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);

// Postgres accepts more date spellings than JavaScript. Only show unambiguous
// bounds, never reinterpret relative dates or echo arbitrary parameter text.
function boundLabel(value: unknown, fallback: string) {
  if (value == null) return fallback;
  const parsed = isoBound.safeParse(value);
  if (!parsed.success) return null;
  if (parsed.data.length === 10) return parsed.data;
  // Date would silently truncate a PostgreSQL microsecond boundary.
  if (/\.\d{4}/.test(parsed.data)) return null;
  const instant = new Date(parsed.data);
  return Number.isFinite(instant.getTime()) ? instant.toISOString() : null;
}

/** Only replace shipped captions on known SQL. Keep the stored definition intact. */
export function runDescription(
  report: { default_key: string | null; sql: string; description: string | null },
  params: Record<string, unknown>,
): string | null {
  const { default_key: key, description, sql } = report;
  // The two shipped parameters are date bounds. A cleared input uses the SQL fallback.
  const from = params[1] === '' ? null : params[1];
  const to = params[2] === '' ? null : params[2];
  if (!key || !Object.hasOwn(REPORT_DESCRIPTIONS, key) || (from == null && to == null))
    return description;
  const text = REPORT_DESCRIPTIONS[key as DefaultReportKey];
  const previous = SUPERSEDED[key]?.find((v) => v.sql === sql);
  if (!previous && !isCurrentDefaultReport(sql, key)) return description;
  if (
    description !== text.rolling &&
    description !== text.selected &&
    description !== previous?.description &&
    description !== VERBOSE_HOME_DESCRIPTIONS[key]
  )
    return description;
  const start = boundLabel(from, 'rolling start');
  const end = boundLabel(to, 'now');
  const range = start && end ? `${start} to ${end} (exclusive), UTC` : 'Selected period';
  // Earlier versions may classify a partial month or a cohort differently.
  // Don't describe them with the current metric's rules before upgrade.
  return previous
    ? `${range}. Earlier report definition. Restore defaults to use the current metric rules.`
    : `${range}. ${text.selected}`;
}
