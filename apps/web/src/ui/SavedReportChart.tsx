import { useEffect, useState } from 'react';

export const rowCount = (n: number) => `${n.toLocaleString()} ${n === 1 ? 'row' : 'rows'}`;

/** Saved specs are untrusted. Only the server's bounded renderer executes them. */
export function SavedReportChart({
  hasChart,
  svg,
  rows,
  title,
  definition,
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
  definition: string;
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
          <p role="alert" className="text-fine text-danger">
            {error}
          </p>
        ) : loading ? (
          <div
            role="status"
            aria-label="Loading chart"
            className={
              card ? 'h-16 w-full animate-pulse bg-wash' : 'h-full w-full animate-pulse bg-wash'
            }
          />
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
  // The server's image includes the title, definition and generated stamp,
  // so a separate heading belongs only to states that draw no image.
  const drawn = source !== undefined;
  return (
    <section className="report-chart" aria-label={title} aria-busy={loading}>
      {!drawn && <h3>{title}</h3>}
      {!drawn && definition && <p className="report-definition">{definition}</p>}
      {error ? (
        <div className="chart-message" role="alert">
          <p className="report-error">{error}</p>
          <p>Narrow the range or review the report definition.</p>
          {onShowSql && (
            <button type="button" onClick={onShowSql}>
              Show SQL
            </button>
          )}
        </div>
      ) : loading ? (
        <div className="chart-ghost" role="img" aria-label="Loading chart">
          <div />
          <div />
          <div />
          <span />
        </div>
      ) : rows === 0 ? (
        <div className="chart-message">
          <p>No rows for this range</p>
          <p>
            The query returned nothing for these dates. Widen the window or check the definition.
          </p>
        </div>
      ) : !hasChart ? (
        <div className="chart-message">
          <p>This report is a table</p>
          <p>Its results appear below.</p>
        </div>
      ) : source ? (
        // An image is an inert document: SVG scripts/links never join our DOM.
        <img src={source} alt={title} style={{ width: '100%', height: 'auto' }} />
      ) : null}
    </section>
  );
}
