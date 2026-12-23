import {
  type ChartPalette,
  type ChartTheme,
  TEAM_FILL,
  TEAM_HATCH,
  themedSpec,
} from '@ocmgr/chart-theme';
import { useEffect, useRef, useState } from 'react';
import { ChartLoading, ChartMessage } from './ChartFrame.js';
import { SectionHeading } from './SectionHeading.js';

/** The Vega runtime is fetched only when a chart has rows to show. */
export function Chart({
  chart,
  rows,
  title,
  definition,
  hideHeading = false,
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
  hideHeading?: boolean;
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
    <section className="flex min-w-0 flex-col gap-4" aria-label={title} aria-busy={loading}>
      {!hideHeading && (
        <SectionHeading
          as="h3"
          title={title}
          {...(definition ? { description: definition } : {})}
        />
      )}
      {failed ? (
        <ChartMessage
          alert
          title={failed}
          detail="Narrow the range or review the report definition."
          onShowSql={onShowSql}
        />
      ) : loading ? (
        <ChartLoading />
      ) : rows.length === 0 ? (
        <ChartMessage
          title="No activity in this range"
          detail="Nothing was recorded for these days."
        />
      ) : chart === null ? (
        <ChartMessage title="This report is a table" detail="Its results appear below." />
      ) : null}
      <div
        ref={element}
        className="min-h-[300px] w-full overflow-hidden [&_svg]:h-auto [&_svg]:max-w-full"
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
