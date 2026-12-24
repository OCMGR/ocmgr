import {
  type ChartPalette,
  type ChartTheme,
  TEAM_FILL,
  TEAM_HATCH,
  themedSpec,
} from '@ocmgr/chart-theme';
import { useEffect, useRef, useState } from 'react';
/** The Vega runtime is fetched only when a chart has rows to show. */
export function Chart({
  chart,
  rows,
  title,
  definition,
  loading = false,
  error,
  theme = 'light',
  palette = 'categorical',
  onShowSql,
}: {
  chart: Record<string, unknown> | null;
  rows: Record<string, unknown>[];
  title: string;
  definition: string;
  loading?: boolean;
  error?: string;
  theme?: ChartTheme;
  palette?: ChartPalette;
  onShowSql?: () => void;
}) {
  const element = useRef<HTMLDivElement>(null);
  const [renderError, setRenderError] = useState<string>();
  useEffect(() => {
    const target = element.current;
    if (!target || !chart || loading || error || rows.length === 0) return;
    let canceled = false;
    let finalize: (() => void) | undefined;
    setRenderError(undefined);
    const draw = async () => {
      try {
        const { default: embed } = await import('vega-embed');
        if (canceled) return;
        const spec = themedSpec(
          chart,
          rows,
          theme,
          palette,
          Math.max(240, target.clientWidth),
          300,
        );
        const result = await embed(target, spec, {
          mode: 'vega-lite',
          ast: true,
          renderer: 'svg',
          actions: false,
          // Keep Vega's runtime style tags out of the document under CSP.
          defaultStyle: false,
          tooltip: { disableDefaultStyle: true },
          loader: {
            http: async () => {
              throw new Error('External chart data is disabled');
            },
            file: async () => {
              throw new Error('External chart data is disabled');
            },
            load: async () => {
              throw new Error('External chart data is disabled');
            },
            sanitize: async () => {
              throw new Error('External chart URLs are disabled');
            },
          },
        });
        const svg = target.querySelector('svg');
        if (svg) {
          svg.insertAdjacentHTML('afterbegin', TEAM_HATCH);
          for (const mark of svg.querySelectorAll(`[fill="${TEAM_FILL}" i]`)) {
            if (mark.closest('defs')) continue;
            mark.setAttribute('fill', 'url(#ocmgr-team-hatch)');
          }
        }
        if (canceled) result.finalize();
        else finalize = () => result.finalize();
      } catch (e) {
        if (!canceled) setRenderError(e instanceof Error ? e.message : 'Chart could not be drawn');
      }
    };
    void draw();
    return () => {
      canceled = true;
      finalize?.();
      target.replaceChildren();
    };
  }, [chart, rows, theme, palette, loading, error]);
  const failed = error ?? renderError;
  return (
    <section className="report-chart" aria-label={title} aria-busy={loading}>
      <h3>{title}</h3>
      {definition && <p className="report-definition">{definition}</p>}
      {failed ? (
        <div className="chart-message" role="alert">
          <p className="report-error">{failed}</p>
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
      ) : rows.length === 0 ? (
        <div className="chart-message">
          <p>No activity in this range</p>
          <p>Nothing was recorded for these days.</p>
        </div>
      ) : chart === null ? (
        <div className="chart-message">
          <p>This report is a table</p>
          <p>Its results appear below.</p>
        </div>
      ) : null}
      <div
        ref={element}
        className="chart-canvas"
        hidden={Boolean(failed) || loading || rows.length === 0 || chart === null}
      />
    </section>
  );
}
export function useChartTheme(): ChartTheme {
  const [theme, setTheme] = useState<ChartTheme>(() =>
    globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
  );
  useEffect(() => {
    const media = globalThis.matchMedia?.('(prefers-color-scheme: dark)');
    if (!media) return;
    const changed = () => setTheme(media.matches ? 'dark' : 'light');
    media.addEventListener('change', changed);
    return () => media.removeEventListener('change', changed);
  }, []);
  return theme;
}
