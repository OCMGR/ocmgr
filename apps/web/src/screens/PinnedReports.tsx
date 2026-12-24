import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { type Report, type ReportRun, useReportRun, useReports } from '../api/reports.js';
import { useChartTheme } from '../ui/Chart.js';
import { Disclosure } from '../ui/Disclosure.js';
import { LoadError } from '../ui/LoadError.js';
import { Control, cx, textLink } from '../ui/primitives.js';
import { rowCount, SavedReportChart } from '../ui/SavedReportChart.js';
import { SectionHeading } from '../ui/SectionHeading.js';
import { Skeleton } from '../ui/Skeleton.js';
import { Table, TableBody, TableHead, TableMessage, TableRow, Td, Th } from '../ui/Table.js';
import { PinnedOutcome } from './OutcomeTrend.js';

/** Postgres's integer, float and numeric types, by OID, as the run reports them. */
const NUMERIC_TYPES = new Set(['20', '21', '23', '700', '701', '1700']);
const isNumeric = (type: string, value: unknown) =>
  typeof value === 'number' || NUMERIC_TYPES.has(type);
/** A result's columns have no lanes, so each side of a value gets the room. */
const reportCell = 'pl-4 first:pl-4 last:pr-4';

export function ReportTable({ result }: { result: ReportRun }) {
  const [page, setPage] = useState(0);
  const pages = Math.max(1, Math.ceil(result.rows.length / 100));
  const current = Math.min(page, pages - 1);
  const occurrences = new Map<string, number>();
  // Keep keys unique for repeated rows without serializing the other pages.
  const rows = result.rows.slice(current * 100, (current + 1) * 100).map((row) => {
    const signature = JSON.stringify(row);
    const occurrence = occurrences.get(signature) ?? 0;
    occurrences.set(signature, occurrence + 1);
    return { row, key: `${signature}:${occurrence}` };
  });
  return (
    <section className="flex min-w-0 flex-col gap-3" aria-label="Report rows">
      <Table framed columns="content" label="Report rows">
        <TableHead>
          {result.columns.map((c) => (
            <Th
              key={c.name}
              align={isNumeric(c.type, result.rows[0]?.[c.name]) ? 'right' : 'left'}
              className={reportCell}
            >
              {c.name}
            </Th>
          ))}
        </TableHead>
        {!rows.length && (
          <TableMessage colSpan={result.columns.length}>No rows in this result.</TableMessage>
        )}
        <TableBody>
          {rows.map(({ row, key }) => (
            <TableRow key={key} density="compact">
              {result.columns.map((c) => {
                const v = row[c.name];
                const numeric = isNumeric(c.type, v);
                const text =
                  v === null ? '—' : typeof v === 'object' ? JSON.stringify(v) : String(v ?? '');
                return (
                  <Td
                    key={c.name}
                    kind={numeric && Number(v) < 0 ? 'negative' : 'value'}
                    align={numeric ? 'right' : 'left'}
                    // A long value wraps: a cut one can't be read on a touchscreen.
                    wrap={!numeric}
                    className={cx(
                      'max-w-[400px] tabular-nums [overflow-wrap:break-word]',
                      numeric && 'whitespace-nowrap',
                      text.length > 40 && 'min-w-[240px]',
                      reportCell,
                    )}
                  >
                    {text}
                  </Td>
                );
              })}
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {pages > 1 && (
        <div className="flex items-center justify-end gap-3 text-fine text-muted">
          <Control disabled={current === 0} onClick={() => setPage(current - 1)}>
            Previous
          </Control>
          <span>
            Page {current + 1} of {pages}
          </span>
          <Control disabled={current === pages - 1} onClick={() => setPage(current + 1)}>
            Next
          </Control>
        </div>
      )}
    </section>
  );
}
/**
 * A Home pin's exact numbers, a click away. The image has no hover labels or
 * result table, so this lets a reader see a bar's value without opening the
 * report.
 */
function PinnedValues({ result }: { result: ReportRun }) {
  // Keep the page when collapsed, but don't mount hidden tables on Home.
  const [visited, setVisited] = useState(false);
  return (
    <Disclosure
      onToggle={(open) => {
        if (open) setVisited(true);
      }}
      title="Values"
      meta={rowCount(result.rows.length)}
      inset={false}
      className="pt-1"
    >
      {visited && <ReportTable result={result} />}
    </Disclosure>
  );
}
export function PinnedReports() {
  const query = useReports();
  const pinned = (query.data?.reports ?? []).filter((r) => r.pinned);
  if (query.isPending)
    return (
      <div role="status" aria-label="Loading pinned reports">
        <Skeleton className="h-24" />
      </div>
    );
  if (query.isError)
    return (
      <LoadError
        what="pinned reports"
        reason={query.error.message}
        onRetry={() => void query.refetch()}
      />
    );
  if (pinned.length === 0) return null;
  return (
    <section aria-label="Pinned reports" className="flex flex-col gap-3">
      <SectionHeading
        title={
          <>
            <span className="md:hidden">What changed</span>
            <span className="hidden md:inline">Pinned reports</span>
          </>
        }
        action={
          <Link to="/reports" className={textLink}>
            All reports →
          </Link>
        }
      />
      <div className="grid grid-cols-1 gap-8 md:grid-cols-2">
        {pinned.map((report) => (
          <PinnedReport key={`${report.id}:${report.updated_at}`} report={report} />
        ))}
      </div>
    </section>
  );
}
/** One report's chart, small: a Home pin, a starred tile or, as `card`, a phone row. */
export function PinnedReport({ report, card = false }: { report: Report; card?: boolean }) {
  const theme = useChartTheme();
  const run = useReportRun(report.id, report.params, {
    format: report.chart ? 'svg' : 'json',
    theme,
    palette: 'categorical',
    compact: true,
  });
  const description = run.data?.caption ?? report.description;
  // Reports uses the same per-report query and inert renderer as Home, inside its row.
  if (card)
    return (
      <>
        <span className="text-base text-muted">
          {description?.replace(/UTC (day|week|month)/g, '$1') ?? 'Saved report'}
        </span>
        <SavedReportChart
          compact
          card
          hasChart={report.chart !== null}
          svg={run.data?.data}
          rows={run.data?.rows.length ?? 0}
          title={report.name}
          loading={run.isFetching}
          {...(run.error ? { error: run.error.message } : {})}
        />
      </>
    );
  return (
    <article className="min-w-0">
      <Link
        to="/reports"
        search={{ open: report.id }}
        className="mb-2 block text-base font-semibold hover:text-accent-text"
      >
        {report.name}
      </Link>
      {run.data?.outcome && <PinnedOutcome trend={run.data.outcome} />}
      <SavedReportChart
        compact
        hasChart={report.chart !== null}
        svg={run.data?.data}
        rows={run.data?.rows.length ?? 0}
        title={report.name}
        loading={run.isFetching}
        {...(run.error ? { error: run.error.message } : {})}
      />
      {/*
       * Show a chart tile's numbers here; a table tile already says to open
       * the report.
       */}
      {report.chart !== null && run.data && run.data.rows.length > 0 && (
        <PinnedValues result={run.data} />
      )}
    </article>
  );
}
