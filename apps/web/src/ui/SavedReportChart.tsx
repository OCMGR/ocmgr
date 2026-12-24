import { useEffect, useState } from 'react';
import { ChartLoading, ChartMessage } from './ChartFrame.js';
import { Skeleton } from './Skeleton.js';

export const rowCount = (n: number) => `${n.toLocaleString()} ${n === 1 ? 'row' : 'rows'}`;

/** Saved specs are untrusted. Only the server's bounded renderer executes them. */
export function SavedReportChart({
  hasChart,
  svg,
  rows,
  title,
  loading,
  error,
  onShowSql,
  compact = false,
  card = false,
}: {
  compact?: boolean;
  /** Compact chart inside a bordered card, without a second border. */
  card?: boolean;
  hasChart: boolean;
  svg?: string | undefined;
  rows: number;
  title: string;
  loading: boolean;
  error?: string;
  onShowSql?: () => void;
}) {
  const [source, setSource] = useState<string>();
  useEffect(() => {
    if (!hasChart || !svg || loading || error || rows === 0) {
      setSource(undefined);
      return;
    }
    const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
    setSource(url);
    return () => URL.revokeObjectURL(url);
  }, [hasChart, svg, loading, error, rows]);
  if (compact)
    return (
      <div
        className={
          card ? 'flex min-h-16 w-full items-center' : 'flex h-56 items-center border-b border-rule'
        }
        aria-busy={loading}
      >
        {error ? (
          <p role="alert" className="text-fine text-ink">
            {error}
          </p>
        ) : loading ? (
          <div
            role="status"
            aria-label="Loading chart"
            className={card ? 'h-16 w-full' : 'size-full'}
          >
            <Skeleton className="size-full" />
          </div>
        ) : rows === 0 ? (
          <p className="text-fine text-muted">No rows for this range</p>
        ) : !hasChart ? (
          <p className="text-fine text-muted">
            {rowCount(rows)}
            {card ? ' · Table' : ' · Open report →'}
          </p>
        ) : source ? (
          <img
            src={source}
            alt={title}
            className={card ? 'h-auto w-full object-contain' : 'h-full w-full object-contain'}
          />
        ) : null}
      </div>
    );
  // A table report has its rows right below, so there is nothing to say here.
  if (!hasChart && rows > 0 && !loading && !error) return null;
  // The server's image includes the title, definition and generated stamp, and
  // the report's own heading is above it, so no state needs a heading here.
  return (
    <section className="min-w-0" aria-label={title} aria-busy={loading}>
      {error ? (
        <ChartMessage
          alert
          title={error}
          detail="Narrow the range or review the report definition."
          onShowSql={onShowSql}
        />
      ) : loading ? (
        <ChartLoading />
      ) : rows === 0 ? (
        <ChartMessage
          title="No rows for this range"
          detail="The query returned nothing for these dates. Widen the window or check the definition."
        />
      ) : source ? (
        // An image is an inert document: SVG scripts/links never join our DOM.
        <img src={source} alt={title} className="h-auto w-full" />
      ) : null}
    </section>
  );
}
