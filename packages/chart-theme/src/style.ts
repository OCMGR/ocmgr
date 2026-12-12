/**
 * The app's chart style, as data an MCP client can draw with.
 *
 * `get_metric` and `run_report` (format `vega`) return rows, and the client —
 * Claude building an artifact, a dashboard tool, a notebook — draws the chart
 * itself, in its own default colours unless it is told otherwise. This is the
 * telling: the same tokens the app's screens and the server's renderer use,
 * the few rules that make a chart look like one of the app's, and a Vega-Lite
 * config for clients that render Vega. Nothing here is a second copy; every
 * value is read from `tokens.ts` and the palettes in `index.ts`.
 */
import {
  type ChartTheme,
  chartConfig,
  chartTokens,
  darkPalettes,
  palettes,
  TEAM_FILL,
} from './index.js';
import { appColours, appFonts, appRadii, appText } from './tokens.js';

const colours = (theme: ChartTheme) => {
  const p = theme === 'light' ? palettes : darkPalettes;
  const c = appColours[theme];
  return {
    background: chartTokens[theme].background,
    text: c.ink,
    muted: c.muted,
    rule: c.rule,
    accent: c.accent,
    accent_text: c.accentText,
    accent_tint: c.accentTint,
    series: [...p.categorical],
    sequential: [...p.sequential],
    diverging: [...p.diverging],
    team: TEAM_FILL,
  };
};

export const CHART_STYLE_RULES = [
  'Draw a single series in accent; give further series the series colours in order, never other hues.',
  'In a single-series column chart over time, past periods are accent_tint and only the current period is accent.',
  'Bars have 2px rounded ends and stand on one solid 1px line in rule; value gridlines are solid rule lines, with no tick marks and no other axis lines.',
  'Lines are 1.5px with round joins and no fill.',
  'Axis labels, axis titles and legends are 12px in muted, never bold; numbers shown as text use the mono font.',
  'A chart panel is background with a 1px rule border, 8px radius and 16px padding; its title is 15px semibold text and its description 13px muted.',
  'Quantities on a continuous scale use the sequential ramp, or diverging around a midpoint; follow prefers-color-scheme with the light and dark sets.',
] as const;

/**
 * `vega` adds the Vega-Lite config for both themes, about 4KB: worth it where
 * a client renders Vega, and left out of every `get_metric` answer.
 */
export function chartStyle(options: { vega?: boolean } = {}) {
  return {
    rules: [...CHART_STYLE_RULES],
    light: colours('light'),
    dark: colours('dark'),
    fonts: { sans: appFonts.sans, mono: appFonts.mono },
    radius: { bar: appRadii.xs, panel: appRadii.panel },
    text: { title: appText.title, description: appText.base, label: appText.fine },
    ...(options.vega
      ? { vega_lite_config: { light: chartConfig('light'), dark: chartConfig('dark') } }
      : {}),
  };
}
export type ChartStyle = ReturnType<typeof chartStyle>;
