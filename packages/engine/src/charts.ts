import { createRequire } from 'node:module';
import {
  appColours,
  appFonts,
  appRadii,
  appText,
  type ChartPalette,
  type ChartTheme,
  chartTokens,
  hatchTeamSvg,
  rasterFonts,
  themedSpec,
} from '@ocmgr/chart-theme';
import { textPrefix } from '@ocmgr/core';
import { Ajv, type ValidateFunction } from 'ajv';
import sharp from 'sharp';
import { z } from 'zod';
import {
  ChartRendererBusyError,
  MAX_CHART_INPUT_BYTES,
  MAX_CHART_SVG_BYTES,
  renderChartSvg,
} from './chart-worker.js';
import { AnalyticsQueryError, CHART_HINT } from './errors.js';

const require = createRequire(import.meta.url);
/**
 * The app's chart style for a client that draws its own chart from rows
 * (`@ocmgr/chart-theme`'s `chartStyle`): the same tokens the app's screens and
 * this renderer use, so a chart Claude builds from `get_metric` looks like one
 * of the app's rather than like the client's defaults.
 */
export const ChartStyleOutput = z
  .record(z.string(), z.unknown())
  .describe(
    "The Datum app's chart style (rules, light/dark colours, fonts, sizes); use it, not client defaults.",
  );
let validator: ValidateFunction | undefined;
function chartValidator(): ValidateFunction {
  if (!validator) {
    const ajv = new Ajv({ strict: false, allErrors: false });
    require('ajv-formats')(ajv);
    ajv.addFormat('color-hex', /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i);
    validator = ajv.compile(require('vega-lite/vega-lite-schema.json'));
  }
  return validator;
}
export const MAX_CHART_BYTES = 64000;
/**
 * Vega sizes its dataflow from numbers in the spec, not from the rows it is
 * given, so a chart that satisfies every other rule here can still ask for ten
 * million axis ticks or a bin step of 0.00001 and take the process down with
 * it — `view.runAsync()` allocating past the heap limit is a fatal error, not
 * one a `try` catches, and this process is shared by every workspace and, on
 * the compose stack, is also the worker. So every knob that multiplies work
 * carries a ceiling, and `bin` is a closed vocabulary rather than an open
 * object: `maxbins` bounds the bin count, `step` does not.
 */
export const CHART_CEILINGS: Record<string, number> = {
  maxbins: 1000,
  bins: 1000,
  tickCount: 200,
  columns: 20,
  spacing: 500,
  width: 4000,
  height: 4000,
  steps: 1000,
  minsteps: 1000,
  maxsteps: 1000,
};
const BIN_KEYS = new Set(['maxbins', 'base', 'anchor', 'nice', 'extent', 'binned', 'span']);

/**
 * What the renderer may hand to `sharp`. A 10,000-row point chart is about a
 * megabyte; anything an order of magnitude past that is a spec asking for more
 * marks than a 800×450 export can show anyone.
 */
export { ChartRendererBusyError, MAX_CHART_SVG_BYTES } from './chart-worker.js';
/** No external data, expressions, image marks or author styling. Fail at save. */
export function validateChart(chart: Record<string, unknown>): void {
  if (Buffer.byteLength(JSON.stringify(chart)) > MAX_CHART_BYTES)
    throw new TypeError('Chart exceeds 64,000 bytes');
  const validate = chartValidator();
  if (!validate(chart))
    throw new TypeError(
      `Invalid Vega-Lite chart: ${validate.errors?.[0]?.message ?? 'schema mismatch'}`,
    );
  const denied = new Set([
    'url',
    'href',
    'datasets',
    'values',
    'expr',
    'signal',
    'params',
    'calculate',
    'config',
    'usermeta',
    'projection',
    'range',
    'scheme',
    'fill',
    'stroke',
    'font',
    'fontSize',
    'style',
    'background',
  ]);
  let marks = 0;
  const walk = (v: unknown, depth = 0): void => {
    if (depth > 24) throw new TypeError('Chart nesting exceeds 24 levels');
    if (!v || typeof v !== 'object') return;
    if (Array.isArray(v)) {
      if (v.length > 100) throw new TypeError('Chart arrays are capped at 100 entries');
      for (const item of v) walk(item, depth + 1);
      return;
    }
    // Quantile's step is a reciprocal sample count. A tiny positive step
    // allocates its probability array before any output-size check can run.
    if (
      'quantile' in v &&
      'step' in v &&
      (typeof v.step !== 'number' || v.step < 0.001 || v.step > 1)
    )
      throw new TypeError('Chart quantile.step must be between 0.001 and 1');
    for (const [key, value] of Object.entries(v)) {
      if (key === 'mark' && ++marks > 12) throw new TypeError('Charts are capped at twelve marks');
      if (key === 'test' && typeof value === 'string')
        throw new TypeError('Use structured conditions');
      if (denied.has(key) || key.endsWith('Expr') || key.endsWith('Color'))
        throw new TypeError(`Chart ${key} is not allowed; use report rows and the shared theme`);
      if (key === 'data' && JSON.stringify(value) !== JSON.stringify({ name: 'rows' }))
        throw new TypeError('Chart data must be {name:"rows"}');
      if (
        key === 'mark' &&
        (value === 'image' ||
          (value && typeof value === 'object' && 'type' in value && value.type === 'image'))
      )
        throw new TypeError('Image marks are not allowed');
      if (
        key === 'color' &&
        (typeof value === 'string' ||
          (value && typeof value === 'object' && ('value' in value || 'condition' in value)))
      )
        throw new TypeError('Choose a named palette, not a series colour');
      if (key === 'filter' && typeof value === 'string')
        throw new TypeError('Use structured filter predicates');
      const ceiling = CHART_CEILINGS[key];
      if (ceiling !== undefined && typeof value === 'number' && !(value >= 0 && value <= ceiling))
        throw new TypeError(`Chart ${key} must be a number between 0 and ${ceiling}`);
      // An interval tick count is unbounded in the time domain supplied by
      // the query (a millisecond over a year is billions of ticks). Likewise
      // generated bins/keyvals sequences allocate before SVG limits apply.
      if (key === 'tickCount' && typeof value !== 'number')
        throw new TypeError('Chart tickCount must be a bounded numeric count');
      if (
        (key === 'bins' || key === 'keyvals') &&
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value)
      )
        throw new TypeError(`Chart ${key} must use a bounded array, not a generated sequence`);
      if (key === 'bin' && value !== null && typeof value === 'object' && !Array.isArray(value))
        for (const inner of Object.keys(value))
          if (!BIN_KEYS.has(inner))
            throw new TypeError(`Chart bin.${inner} is not allowed; bin with maxbins or timeUnit`);
      walk(value, depth + 1);
    }
  };
  walk(chart);
  if (JSON.stringify(chart.data) !== JSON.stringify({ name: 'rows' }))
    throw new TypeError('Chart must use data: {name:"rows"}');
}
/**
 * Characters XML 1.0 cannot carry at all, escaped or not: the C0 controls
 * other than tab, newline and return, and U+FFFE/U+FFFF. A report's name and
 * its rows are free text — a source title, a display name — and Vega writes
 * row values into `aria-label`s verbatim, so one such character would make the
 * SVG malformed and its PNG a librsvg parse failure reported as INTERNAL.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching them is the point.
const XML_INVALID = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;
const xmlEscape = (s: string) =>
  s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
/**
 * The header's description, as at most `lines` lines of at most `width`
 * characters, broken between words. What still does not fit ends the last
 * line with an ellipsis at a word boundary, never mid-word.
 */
export function wrapDescription(text: string, width = 100, lines = 2): string[] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  const out: string[] = [];
  let line = '';
  let i = 0;
  for (; i < words.length && out.length < lines; i++) {
    // A single word wider than a line is cut; nothing else ever is.
    const word = textPrefix(words[i] as string, width);
    if (line === '') line = word;
    else if (line.length + 1 + word.length <= width) line = `${line} ${word}`;
    else {
      out.push(line);
      line = out.length < lines ? word : '';
      if (line === '') break;
    }
  }
  if (line !== '' && out.length < lines) out.push(line);
  if (i >= words.length) return out;
  // Words are left over: the last line gives up whole words until the
  // ellipsis fits beside it.
  const last = (out.pop() ?? '').split(' ');
  while (last.length > 1 && last.join(' ').length + 1 > width) last.pop();
  const kept = last.join(' ').replace(/[\s,;:.]+$/, '');
  out.push(kept.length + 1 > width ? `${textPrefix(kept, width - 1)}…` : `${kept}…`);
  return out;
}
export async function renderChart(input: {
  chart: Record<string, unknown>;
  rows: Record<string, unknown>[];
  name: string;
  description: string | null;
  id: string;
  theme: ChartTheme;
  palette: ChartPalette;
  format: 'svg' | 'png';
  compact?: boolean;
  now?: Date;
  truncated?: boolean;
}): Promise<string> {
  /*
   * A spec is validated at save, and again here: a report saved before a
   * ceiling existed must fail as the caller's bad request rather than as an
   * engine bug, so the refusal wears the analytics code.
   */
  try {
    validateChart(input.chart);
  } catch (e) {
    throw new AnalyticsQueryError(e instanceof Error ? e.message : 'Invalid chart', CHART_HINT);
  }
  if (Buffer.byteLength(JSON.stringify(input.rows)) > MAX_CHART_INPUT_BYTES)
    throw new AnalyticsQueryError(
      'Chart data exceeds the rendering budget; aggregate the rows',
      CHART_HINT,
    );
  const t = chartTokens[input.theme];
  const spec = themedSpec(
    input.chart,
    input.rows,
    input.theme,
    input.palette,
    input.compact ? 552 : PLOT.width,
    input.compact ? 224 : PLOT.height,
  );
  if (input.compact) compactSpec(spec);
  const mark =
    typeof input.chart.mark === 'string'
      ? input.chart.mark
      : (input.chart.mark as { type?: string } | undefined)?.type;
  const encoding = spec.encoding as Record<string, Record<string, unknown>> | undefined;
  if (
    !input.compact &&
    mark === 'line' &&
    typeof encoding?.x?.field === 'string' &&
    typeof encoding.y?.field === 'string'
  ) {
    // PNGs have no hover: label the last observed value of each series.
    const xField = encoding.x.field;
    const yField = encoding.y.field;
    const colorField = encoding.color?.field;
    const last = new Map<string, Record<string, unknown>>();
    const position = (row: Record<string, unknown>) =>
      encoding.x?.type === 'temporal' ? Date.parse(String(row[xField])) : Number(row[xField]);
    for (const row of input.rows) {
      const key = typeof colorField === 'string' ? String(row[colorField]) : '';
      const before = last.get(key);
      if (!before || position(row) >= position(before)) last.set(key, row);
    }
    spec.layer = [
      { mark: spec.mark, encoding },
      {
        data: { values: [...last.values()].map((row) => ({ ...row })) },
        mark: { type: 'text', align: 'left', dx: 7, fontSize: appText.cap, color: t.text },
        encoding: { ...encoding, text: { field: yField, type: 'quantitative' } },
      },
    ];
    delete spec.mark;
    delete spec.encoding;
    spec.padding = { left: 0, top: 0, right: 35, bottom: 0 };
  }
  let inner = hatchTeamSvg(
    await renderChartSvg(spec).catch((error: unknown) => {
      if (error instanceof ChartRendererBusyError) throw error;
      throw new AnalyticsQueryError(
        error instanceof Error ? error.message : 'Chart rendering failed',
        CHART_HINT,
      );
    }),
  );
  // The last bound, for whatever the ceilings above have not thought of.
  if (Buffer.byteLength(inner) > MAX_CHART_SVG_BYTES)
    throw new AnalyticsQueryError(
      'This chart draws more marks than an export can show; aggregate the rows or narrow the range',
      CHART_HINT,
    );
  if (input.compact) return output(inner.replace(XML_INVALID, ''), input.format);
  const instant = (input.now ?? new Date()).toISOString();
  const stamp = `${instant.slice(0, 10)} · ${instant.slice(11, 19)}`;
  const open = inner.match(/^<svg[^>]*>/)?.[0] ?? '';
  const w = open.match(/width="([\d.]+)"/)?.[1] ?? String(PLOT.width);
  const h = open.match(/height="([\d.]+)"/)?.[1] ?? String(PLOT.height);
  const { x, y, width, height } = PLOT;
  inner = inner.replace(
    /^<svg[^>]*>/,
    `<svg x="${x}" y="${y}" width="${width}" height="${height}" viewBox="0 0 ${w} ${h}" preserveAspectRatio="xMidYMid meet">`,
  );
  const c = appColours[input.theme];
  const empty =
    input.rows.length === 0
      ? `<text x="${x}" y="${y + 110}" fill="${t.text}" font-size="${appText.title}">No activity in this range</text><text x="${x}" y="${y + 134}" fill="${t.muted}" font-size="${appText.base}">Widen the window or pick another source</text>`
      : inner;
  const right = x + width;
  const truncation = input.truncated
    ? `<path d="M${x} ${y + height + 1}H${right}" stroke="${c.rule}" stroke-dasharray="4 4"/><text x="${right}" y="${y + height + 14}" text-anchor="end" fill="${t.muted}" font-size="${appText.cap}">Truncated at 10,000 rows</text>`
    : '';
  /*
   * The frame is one of the app's panels: the ground, a 1px pencil rule and
   * the panel radius, a 15px semibold title and a 13px muted definition, as
   * the Reports screen sets them, in the app's own font stack.
   * The mark beside "Datum" is the favicon, OCMGR's First tile: an ink tile,
   * a ring in the ground colour and a pink dot, about 7px from the word
   * (14px tile + 7px gap + roughly 40px of 12px semibold text with .48px tracking).
   */
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${FRAME.width}" height="${FRAME.height}" viewBox="0 0 ${FRAME.width} ${FRAME.height}"><rect x="0.5" y="0.5" width="${FRAME.width - 1}" height="${FRAME.height - 1}" rx="${appRadii.panel}" fill="${t.background}" stroke="${c.rule}"/><g font-family="${xmlEscape(appFonts.sans)}"><text x="${x}" y="44" fill="${t.text}" font-size="${appText.title}" font-weight="600">${xmlEscape(textPrefix(input.name, 80))}</text>${wrapDescription(
      (input.description ?? '').replace(/UTC (day|week|month)/g, '$1'),
      110,
    )
      .map(
        (line, n) =>
          `<text x="${x}" y="${66 + n * 18}" fill="${t.muted}" font-size="${appText.base}">${xmlEscape(line)}</text>`,
      )
      .join(
        '',
      )}${empty}${truncation}<text x="${x}" y="${FRAME.height - 22}" fill="${t.muted}" font-size="${appText.cap}">Generated ${xmlEscape(stamp)} UTC · <tspan font-family="${xmlEscape(appFonts.mono)}">report/${xmlEscape(input.id.slice(0, 8))}</tspan></text><svg x="${right - 61}" y="${FRAME.height - 33}" width="14" height="14" viewBox="0 0 100 100"><rect width="100" height="100" rx="22" fill="${c.ink}"/><circle cx="50" cy="50" r="25" fill="none" stroke="${t.background}" stroke-width="14"/><circle cx="50" cy="50" r="8" fill="${c.accent}"/></svg><text x="${right}" y="${FRAME.height - 22}" text-anchor="end" fill="${t.text}" font-size="${appText.fine}" font-weight="600" letter-spacing=".48">Datum</text></g></svg>`.replace(
      XML_INVALID,
      '',
    );
  return output(svg, input.format);
}

/** The 800 by 450 export, and where the plot sits inside it. */
const FRAME = { width: 800, height: 450 };
const PLOT = { x: 32, y: 104, width: 736, height: 296 };

/**
 * An SVG names the app's fonts, which is right wherever a browser opens it.
 * A PNG is drawn here, where none of those platform faces exist, so the
 * rasteriser is handed the faces the runtime image installs instead.
 */
export function rasterFontFamilies(svg: string): string {
  return svg.replace(/font-family="([^"]*)"/g, (_all, family: string) =>
    /JetBrains Mono/i.test(family)
      ? `font-family="${xmlEscape(rasterFonts.mono)}"`
      : `font-family="${xmlEscape(rasterFonts.sans)}"`,
  );
}
async function output(svg: string, format: 'svg' | 'png'): Promise<string> {
  return format === 'svg' ? svg : chartSvgToPng(svg);
}

/** Encode an existing Datum render without compiling the report or querying its rows again. */
export async function chartSvgToPng(svg: string): Promise<string> {
  return (
    await sharp(Buffer.from(rasterFontFamilies(svg)))
      .png()
      .toBuffer()
  ).toString('base64');
}

/** Home previews retain scales and labels without the export frame. */
function compactSpec(node: Record<string, unknown>): void {
  delete node.title;
  node.width = 552;
  node.height = 224;
  node.padding = 8;
  for (const key of ['layer', 'hconcat', 'vconcat', 'concat'])
    if (Array.isArray(node[key]))
      for (const child of node[key])
        if (child && typeof child === 'object') compactSpec(child as Record<string, unknown>);
  if (node.spec && typeof node.spec === 'object') compactSpec(node.spec as Record<string, unknown>);
}
