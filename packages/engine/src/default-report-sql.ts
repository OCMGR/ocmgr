import { HOME_METRICS, metricReportSql } from './metrics/reports.js';

/** Current compiled texts for the exact-text/default-key cost budget, without query execution. */
export const DEFAULT_REPORT_SQL = Object.fromEntries(
  Object.entries(HOME_METRICS).map(([key, metric]) => [key, metricReportSql(metric)]),
) as Record<DefaultReportKey, string>;
export type DefaultReportKey = keyof typeof HOME_METRICS;

/** Only a server-owned default key together with its exact current text is trusted. */
export function currentDefaultReport(text: string, key?: string | null) {
  const shipped = DEFAULT_REPORT_SQL as Readonly<Record<string, string>>;
  if (key && Object.hasOwn(shipped, key) && shipped[key] === text)
    return HOME_METRICS[key as DefaultReportKey];
  return undefined;
}

export function isCurrentDefaultReport(text: string, key?: string | null): boolean {
  return currentDefaultReport(text, key) !== undefined;
}
