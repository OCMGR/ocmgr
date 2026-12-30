/**
 * The chart palette, and the Vega-Lite config every surface draws through.
 *
 * One rule, the same one the app obeys: **#FF2D8A is the product's single
 * highlight, and a chart is not an exception.** The first categorical series is
 * the accent, the sequential ramp runs to it, the warm arm of the diverging
 * scale ends at it, and `link` — the colour a one-series chart is drawn in — is
 * it. Nothing here picks a colour because it looked nice beside the last one.
 *
 * The other five series are derived for *function*, and are held to two checks
 * that `test/palette.test.ts` runs against these very arrays:
 *
 *  - **Greyscale.** Adjacent series differ by ≥ 0.15 in relative luminance, so
 *    the palette survives a monochrome print and a screenshot in a dark room.
 *  - **Deuteranopia.** Every pair is > ΔE 20 apart after being put through a
 *    dichromat's eyes (Viénot 1999). This check determines the palette:
 *    a deuteranope sees #FF2D8A as a warm mid grey, which is why the neutral
 *    series is pale on paper (#D3CDCF) and dark on the dark ground (#4A4445).
 *    A mid grey such as #8C8C8C would look nearly the same as the accent to a
 *    deuteranope.
 *
 * `scripts/palette.ts` is the working: it re-derives every hex below from the
 * accent and prints both checks. Change a target luminance there, run it, paste
 * the result here, and the test will tell you whether the result is honest.
 *
 * Order is chosen so a two-series chart gets the two most legible colours
 * (accent, ink) and gold and neutral land fifth and sixth, where a chart that
 * has six categories is already in trouble.
 */
import { appColours, appFonts, appRadii, appText } from './tokens.js';

export { CHART_STYLE_RULES, type ChartStyle, chartStyle } from './style.js';
export { appColours, appFonts, appRadii, appText, rasterFonts } from './tokens.js';
export type ChartTheme = 'light' | 'dark';
export type ChartPalette = 'categorical' | 'sequential' | 'diverging';
// Discrete daily contribution levels from the profile design, zero first.
// Dark mode increases lightness with volume so the busiest days stand out.
export const contributionColours = [
  'light-dark(#EBEBEB, #333333)',
  'light-dark(#FFD3E6, #68334D)',
  'light-dark(#FF9CC9, #A63D6B)',
  'light-dark(#FF63A9, #ED438C)',
  'light-dark(#FF2485, #FF95C6)',
] as const;

/** The team's hatch, a neutral texture and never a series. */
export const TEAM_FILL = '#D4D4D4';
/**
 * What a chart is drawn on and with, named by job and taken from the app's own
 * tokens rather than chosen beside them: the ground a panel sits on, ink, the
 * muted type of an axis, the pencil rule every divider in the app is drawn in,
 * and the accent. The accent is the same pink on both grounds, because the app
 * keeps it the same — lightening it in dark mode would read as a second
 * highlight colour beside the app's own.
 */
const tokensFor = (c: (typeof appColours)[ChartTheme], context: string) => ({
  background: c.ground,
  text: c.ink,
  muted: c.muted,
  grid: c.rule,
  link: c.accent,
  /** A tint of the accent: the sequential ramp's middle step. */
  context,
});
export const chartTokens = {
  light: tokensFor(appColours.light, '#FFB8CF'),
  dark: tokensFor(appColours.dark, '#6A283F'),
};
/** On paper. */
export const palettes = {
  categorical: ['#FF2D8A', '#111111', '#88A5E6', '#0D6F7D', '#FDE69F', '#D3CDCF'],
  sequential: ['#FFFFFF', '#FFDCE7', '#FFB8CF', '#FF92B7', '#FF68A0', '#FF2D8A'],
  diverging: ['#5790AE', '#ABC7D6', '#FFFFFF', '#FFA5C3', '#FF2D8A'],
};
/**
 * On the dark ground, derived by the same rules rather than by inverting.
 *
 * The accent leads unchanged, as it does in the app. The ink becomes the app's
 * dark ink, the violet, teal and gold keep their identity across a theme switch,
 * and the neutral drops to the dark end of the ladder: a deuteranope sees the
 * accent as a warm mid grey, and on this ground the dark end is where they can
 * still tell a grey from it.
 */
export const darkPalettes = {
  categorical: ['#FF2D8A', '#EDEDED', '#88A5E6', '#0D6F7D', '#FDE69F', '#4A4445'],
  sequential: ['#141414', '#3E1F29', '#6A283F', '#992D57', '#CB2F70', '#FF2D8A'],
  diverging: ['#3292BE', '#284F62', '#141414', '#812B4B', '#FF2D8A'],
};
const byTheme = { light: palettes, dark: darkPalettes };
/**
 * The Vega-Lite config every chart is drawn through, written to look like the
 * charts the app draws by hand (Presence, the activity strip, the pulse
 * histogram): accent fills with 2px rounded ends, one solid pencil rule under
 * the bars, muted 12px type, no tick marks, and nothing bold but a title.
 * A value axis keeps solid rule gridlines, because an exported image has no
 * hover to read a height from.
 *
 * `fonts` is the stack to name. The browser, and an SVG a browser opens, use
 * the app's; the server's rasteriser passes `rasterFonts`, faces that exist
 * where the PNG is drawn.
 */
export function chartConfig(
  theme: ChartTheme = 'light',
  palette: ChartPalette = 'categorical',
  fonts: { sans: string; mono: string } = appFonts,
) {
  const t = chartTokens[theme];
  const colors = [...byTheme[theme][palette]];
  return {
    background: t.background,
    font: fonts.sans,
    view: { stroke: null },
    title: {
      font: fonts.sans,
      fontSize: appText.title,
      fontWeight: 600,
      color: t.text,
      subtitleColor: t.muted,
      subtitleFontSize: appText.base,
      anchor: 'start',
    },
    axis: {
      domain: false,
      ticks: false,
      grid: false,
      labelFont: fonts.sans,
      labelFontSize: appText.fine,
      labelColor: t.muted,
      labelPadding: 6,
      titleFont: fonts.sans,
      titleColor: t.muted,
      titleFontSize: appText.fine,
      titleFontWeight: 'normal',
      titlePadding: 8,
      labelAngle: 0,
      labelLimit: 100,
      labelExpr: "length(datum.label) > 14 ? substring(datum.label, 0, 13) + '…' : datum.label",
      gridColor: t.grid,
      gridWidth: 1,
    },
    /*
     * The app's charts stand on one rule (`border-b border-rule`), and a value
     * axis is read off solid rules of the same colour. A heatmap's band axes
     * need no gridlines through their cells.
     */
    axisX: { domain: true, domainColor: t.grid, domainWidth: 1 },
    axisQuantitative: { grid: true },
    legend: {
      orient: 'top',
      direction: 'horizontal',
      anchor: 'end',
      title: null,
      labelFont: fonts.sans,
      labelFontSize: appText.fine,
      labelColor: t.muted,
      symbolType: 'stroke',
      symbolSize: 120,
      symbolStrokeWidth: 2,
    },
    /*
     * A quantity is read along one ramp. Under the categorical palette the
     * six series hues are not an order — a heatmap interpolated through
     * pink, ink, violet, teal and gold says 0% and 70% are neighbours — so
     * continuous colour takes the sequential ramp unless diverging was asked for.
     */
    range: {
      category: colors,
      heatmap: palette === 'diverging' ? colors : [...byTheme[theme].sequential],
      ramp: palette === 'diverging' ? colors : [...byTheme[theme].sequential],
      diverging: byTheme[theme].diverging,
    },
    mark: { color: t.link },
    line: { strokeWidth: 1.5, strokeCap: 'round', strokeJoin: 'round' },
    point: { filled: true, size: 30 },
    bar: { cornerRadiusEnd: appRadii.xs },
    rect: { cornerRadius: appRadii.xs },
    // Vega draws rules in black, which vanishes on the dark theme.
    rule: { color: t.text },
    text: { font: fonts.mono, fontSize: appText.fine, color: t.text },
  };
}
/** Marks whose colour is a fill, so a line-shaped legend key has nothing to draw. */
const FILLED_MARKS = new Set(['bar', 'rect', 'area', 'arc']);
const markType = (mark: unknown): string | undefined =>
  typeof mark === 'string'
    ? mark
    : mark && typeof mark === 'object' && 'type' in mark && typeof mark.type === 'string'
      ? mark.type
      : undefined;
const filledOnly = (marks: string[]) => marks.length > 0 && marks.every((m) => FILLED_MARKS.has(m));
/** A node's own mark, or every mark its layers draw with the encoding it shares. */
function marksOf(node: Record<string, unknown>): string[] {
  const own = markType(node.mark);
  if (own !== undefined) return [own];
  if (!Array.isArray(node.layer)) return [];
  return node.layer.flatMap((child) =>
    child && typeof child === 'object' ? marksOf(child as Record<string, unknown>) : [],
  );
}
// A layer can transform a field it inherits from the shared encoding.
function transformsRows(node: Record<string, unknown>): boolean {
  return (
    (Array.isArray(node.transform) && node.transform.some((step) => !step.filter)) ||
    (Array.isArray(node.layer) && node.layer.some(transformsRows))
  );
}
/**
 * A measure that is zero in every row gives Vega an axis from 0 to 0, whose one
 * label reads `0.000000`. Such an axis runs from 0 to 1 instead.
 */
function openZeroAxis(
  channel: Record<string, unknown> | undefined,
  rows: Record<string, unknown>[],
): void {
  if (channel?.type !== 'quantitative' || typeof channel.field !== 'string') return;
  if (channel.aggregate || channel.bin || channel.timeUnit || channel.stack) return;
  const field = channel.field;
  const scale = channel.scale as Record<string, unknown> | null | undefined;
  if (scale === null || scale?.domain !== undefined || scale?.domainMax !== undefined) return;
  const values = rows.map((r) => r[field]).filter((v) => v !== null && v !== undefined);
  if (values.length === 0 || values.some((v) => Number(v) !== 0)) return;
  channel.scale = { ...scale, domainMax: 1 };
  if (channel.axis !== null) channel.axis = { ...((channel.axis as object) ?? {}), tickCount: 1 };
}
/**
 * Whether every measure drawn on an axis is zero in every row. Layers share one
 * scale and a range has two ends, so any of them can need more than 0 to 1.
 */
function zeroAxis(
  node: Record<string, unknown>,
  axis: 'x' | 'y',
  rows: Record<string, unknown>[],
): boolean {
  const encoding = node.encoding as Record<string, Record<string, unknown>> | undefined;
  for (const channel of [encoding?.[axis], encoding?.[`${axis}2`]]) {
    if (!channel) continue;
    if (channel.aggregate || channel.bin || channel.timeUnit) return false;
    const { field, datum } = channel;
    if (field !== undefined && typeof field !== 'string') return false;
    const values = typeof field === 'string' ? rows.map((r) => r[field]) : [datum];
    if (values.some((v) => v !== null && v !== undefined && Number(v) !== 0)) return false;
  }
  return (
    !Array.isArray(node.layer) ||
    node.layer.every((child) => zeroAxis(child as Record<string, unknown>, axis, rows))
  );
}
export function themedSpec(
  chart: Record<string, unknown>,
  rows: Record<string, unknown>[],
  theme: ChartTheme = 'light',
  palette: ChartPalette = 'categorical',
  width = 728,
  height = 300,
  fonts: { sans: string; mono: string } = appFonts,
): Record<string, unknown> {
  const styled = structuredClone(chart);
  const decorate = (
    node: Record<string, unknown>,
    transformed = false,
    zero = { x: zeroAxis(node, 'x', rows), y: zeroAxis(node, 'y', rows) },
  ) => {
    transformed ||= transformsRows(node);
    const encoding = node.encoding as Record<string, Record<string, unknown>> | undefined;
    const x = encoding?.x;
    if (x?.type === 'temporal' && typeof x.field === 'string') {
      const field = x.field;
      const tickDate = (d: number) => {
        const date = new Date(d);
        return {
          year: date.getUTCFullYear(),
          month: date.getUTCMonth() + 1,
          date: date.getUTCDate(),
          utc: true,
        };
      };
      x.scale = { ...((x.scale as object) ?? {}), type: 'utc' };
      const dates = [
        ...new Set(rows.map((r) => Date.parse(String(r[field]))).filter(Number.isFinite)),
      ].sort((a, b) => a - b);
      const gaps = dates
        .slice(1)
        .map((d, i) => (d - (dates[i] ?? d)) / 86400000)
        .sort((a, b) => a - b);
      const grain = gaps[Math.floor(gaps.length / 2)] ?? 0;
      if (x.axis !== null && grain >= 6 && grain <= 8) {
        const months = new Set<string>();
        const ticks = dates.filter((d) => {
          const month = new Date(d).toISOString().slice(0, 7);
          if (months.has(month)) return false;
          months.add(month);
          return true;
        });
        x.axis = {
          ...((x.axis as object) ?? {}),
          values: ticks.map(tickDate),
          format: '%b',
          labelExpr: undefined,
        };
      } else if (x.axis !== null && grain >= 25 && grain <= 35) {
        x.axis = {
          ...((x.axis as object) ?? {}),
          values: dates.filter((_d, i) => i % 3 === 0).map(tickDate),
          format: '%b %Y',
          labelExpr: undefined,
        };
      }
    }
    if (!transformed) {
      if (zero.x) openZeroAxis(encoding?.x, rows);
      if (zero.y) openZeroAxis(encoding?.y, rows);
    }
    const color = encoding?.color;
    if (color && typeof color.field === 'string') {
      const field = color.field;
      // Only a field the rows carry can be counted here. One a transform makes
      // (a `fold`'s `key`, a `pivot`) is absent from every row, so it would
      // count as one series and lose the legend that names its lines.
      const present = rows.filter((r) => Object.hasOwn(r, field));
      const values = new Set(present.map((r) => r[field]));
      if (present.length > 0 && values.size < 2) color.legend = null;
      // The config's `stroke` symbol is a line's key, drawn in the series'
      // stroke; a bar has none, so that symbol would draw an empty key. A filled
      // mark keys with a filled swatch instead.
      else if (color.legend !== null && filledOnly(marksOf(node)))
        color.legend = { symbolType: 'square', ...((color.legend as object) ?? {}) };
      if (color.field === 'is_team')
        color.scale = { domain: [false, true], range: [chartTokens[theme].link, TEAM_FILL] };
    }
    if (node.spec && typeof node.spec === 'object')
      decorate(node.spec as Record<string, unknown>, transformed);
    for (const key of ['layer', 'hconcat', 'vconcat', 'concat'])
      if (Array.isArray(node[key]))
        for (const child of node[key])
          if (child && typeof child === 'object')
            decorate(
              child as Record<string, unknown>,
              transformed,
              key === 'layer' ? zero : undefined,
            );
  };
  decorate(styled);
  return {
    ...styled,
    width,
    height,
    autosize: { type: 'fit', contains: 'padding' },
    data: { name: 'rows' },
    datasets: { rows: structuredClone(rows) },
    config: chartConfig(theme, palette, fonts),
  };
}
/** Fixed pattern: the team is a neutral texture on every SVG surface. */
export const TEAM_HATCH = `<defs><pattern id="ocmgr-team-hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="6" height="6" fill="white"/><rect width="3" height="6" fill="${TEAM_FILL}"/></pattern></defs>`;
export function hatchTeamSvg(svg: string): string {
  return svg
    .replace(new RegExp(`fill="${TEAM_FILL}"`, 'gi'), 'fill="url(#ocmgr-team-hatch)"')
    .replace(/(<svg[^>]*>)/, `$1${TEAM_HATCH}`);
}
export { outcomeChart } from './outcome.js';
