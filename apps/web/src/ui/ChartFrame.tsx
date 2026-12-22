import type { ReactNode } from 'react';
import { Control } from './primitives.js';

/**
 * What a chart shows while there is no chart (DESIGN.md, "Chart states"). A
 * report's image and a chart drawn in the browser (Settings → Usage) both use
 * these, so a chart that is loading, empty or failed looks the same on either.
 */

/** One sentence and what to do about it, in the chart's own space. */
export function ChartMessage({
  title,
  detail,
  onShowSql,
  alert = false,
}: {
  title: ReactNode;
  detail: ReactNode;
  onShowSql?: (() => void) | undefined;
  /** The chart failed, rather than having nothing to draw. */
  alert?: boolean;
}) {
  return (
    <div
      role={alert ? 'alert' : undefined}
      className="flex min-h-[220px] flex-col items-center justify-center gap-1 rounded-sheet border border-rule px-6 py-10 text-center"
    >
      <p className="text-row font-medium text-ink">{title}</p>
      <p className="text-base text-muted">{detail}</p>
      {onShowSql && (
        <Control className="mt-3" onClick={onShowSql}>
          Show SQL
        </Control>
      )}
    </div>
  );
}

/** Four gridlines and the shape of a line chart, until the real one arrives. */
export function ChartLoading() {
  return (
    <div role="img" aria-label="Loading chart" className="relative h-[300px] overflow-hidden">
      {[0, 1, 2, 3].map((line) => (
        <div key={line} className="h-[75px] border-b border-rule" />
      ))}
      <span className="absolute bottom-0 left-[5%] h-[110px] w-[90%] animate-pulse bg-wash [clip-path:polygon(0_70%,15%_50%,30%_65%,50%_20%,65%_35%,82%_0,100%_12%,100%_100%,0_100%)]" />
    </div>
  );
}
