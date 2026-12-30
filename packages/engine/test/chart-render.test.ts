/**
 * What the exported PNG/SVG actually draws, rendered through the same Vega
 * path the report image routes use. No database: the renderer is pure.
 */
import sharp from 'sharp';
import { beforeAll, describe, expect, it } from 'vitest';
import { chartSvgToPng, rasterFontFamilies, renderChart, wrapDescription } from '../src/charts.js';
import { DEFAULT_REPORTS } from '../src/default-reports.js';

const report = (key: string) => {
  const found = DEFAULT_REPORTS.find((d) => d.key === key);
  if (!found) throw new Error(`No default ${key}`);
  return found;
};
const render = (key: string, rows: Record<string, unknown>[], format: 'svg' | 'png' = 'svg') =>
  renderChart({
    chart: report(key).chart as Record<string, unknown>,
    rows,
    name: report(key).name,
    description: report(key).description,
    id: 'abcdefgh-0000',
    theme: 'light',
    palette: 'categorical',
    format,
    now: new Date('2026-09-26T12:00:00Z'),
  });

// Match chart-render-bounds: pay schema compilation, Vega startup and the
// native rasteriser's cold start before the five-second semantic assertions.
beforeAll(async () => {
  await render('new-vs-returning', [], 'png');
}, 30_000);

it('keys a bar chart’s series with a filled swatch, not an empty stroke', async () => {
  const svg = await render('new-vs-returning', [
    { month: '2026-08-01', kind: 'new', members: 3 },
    { month: '2026-08-01', kind: 'returning', members: 5 },
    { month: '2026-09-01', kind: 'new', members: 2 },
    { month: '2026-09-01', kind: 'returning', members: 6 },
  ]);
  const symbols = [
    ...svg.matchAll(
      /role-legend-symbol" pointer-events="none"><path [^>]*d="([^"]+)" fill="([^"]+)"/g,
    ),
  ];
  expect(symbols).toHaveLength(2);
  for (const [, d, fill] of symbols) {
    // A closed shape with area, not the zero-height "M-5,0L5,0" a stroke key
    // draws, which a bar series fills with nothing visible.
    expect(d).toMatch(/Z$/);
    expect(fill).toMatch(/^#[0-9A-F]{6}$/i);
  }
});

it('renders a name and rows carrying XML-invalid control characters', async () => {
  // A source title or display name can hold a C0 control; Vega writes row
  // values into aria-labels verbatim, and librsvg refuses unescaped controls.
  for (const [name, label] of [
    ['Weekly\u0001 report', 'plain'],
    ['Weekly report', 'a\u0002b\u001fc'],
  ] as const) {
    const input = {
      chart: report('new-vs-returning').chart as Record<string, unknown>,
      rows: [{ month: '2026-09-01', kind: label, members: 3 }],
      name,
      description: 'd\u0007',
      id: 'abcdefgh-0000',
      theme: 'light' as const,
      palette: 'categorical' as const,
    };
    const svg = await renderChart({ ...input, format: 'svg' });
    expect([...svg].some((c) => c < ' ' && !'\t\n\r'.includes(c))).toBe(false);
    const png = await renderChart({ ...input, format: 'png' });
    expect(Buffer.from(png, 'base64').subarray(1, 4).toString()).toBe('PNG');
  }
});

describe('the header description', () => {
  it('keeps complete characters at the title, word and ellipsis limits', async () => {
    const title = 'a'.repeat(79);
    const word = 'b'.repeat(109);
    const svg = await renderChart({
      chart: report('new-vs-returning').chart as Record<string, unknown>,
      rows: [],
      name: `${title}🎉`,
      description: `${word}📈`,
      id: 'abcdefgh-0000',
      theme: 'light',
      palette: 'categorical',
      format: 'svg',
    });
    expect(svg).toContain(`>${title}</text>`);
    expect(svg).toContain(`>${word}</text>`);
    expect(wrapDescription('abc📈 more', 5, 1)).toEqual(['abc…']);
    expect(wrapDescription('abc📈', 5, 1)).toEqual(['abc📈']);
  });

  it('wraps between words, two lines at most, and loses no word of any default', () => {
    for (const { description } of DEFAULT_REPORTS) {
      const lines = wrapDescription(description);
      expect(lines.length).toBeLessThanOrEqual(2);
      for (const line of lines) expect(line.length).toBeLessThanOrEqual(100);
      // Nothing cut: the lines are the description, re-joined at spaces.
      expect(lines.join(' ')).toBe(description);
    }
  });

  it('ellipsizes at a word boundary when two lines are not enough', () => {
    const words = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ');
    const lines = wrapDescription(words, 30, 2);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe('word0 word1 word2 word3 word4');
    expect(lines[1]).toMatch(/^word5 word6 word7 word8 word9…$/);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(30);
    // Trailing punctuation does not sit against the ellipsis.
    expect(wrapDescription('alpha beta, gamma delta epsilon', 12, 1)).toEqual(['alpha beta…']);
    // A single word longer than a line is the only thing ever cut.
    expect(wrapDescription('x'.repeat(40), 10, 2)).toEqual(['x'.repeat(10)]);
    expect(wrapDescription('', 10, 2)).toEqual([]);
  });

  it.each(['responsiveness', 'retention-cohorts'])(
    'draws the whole %s default description in the image header',
    async (key) => {
      const r = report(key);
      expect(r.description.length).toBeGreaterThan(100);
      const svg = await render(key, []);
      const header = [...svg.matchAll(/<text x="32" y="(?:66|84)"[^>]*>([^<]*)<\/text>/g)].map(
        (m) => m[1],
      );
      expect(header.join(' ').replaceAll('&apos;', "'")).toBe(
        r.description.replaceAll('&', '&amp;'),
      );
    },
  );
});

it('renders compact previews at 552 × 224 with scales and a legend', async () => {
  const svg = await renderChart({
    chart: report('new-vs-returning').chart as Record<string, unknown>,
    rows: [
      { month: '2026-08-01', kind: 'new', members: 3 },
      { month: '2026-08-01', kind: 'returning', members: 5 },
    ],
    name: 'Preview',
    description: 'Export description',
    id: 'preview',
    theme: 'light',
    palette: 'categorical',
    format: 'svg',
    compact: true,
  });
  expect(svg).toContain('width="552" height="224"');
  expect(svg).toContain('role-axis');
  expect(svg).toContain('role-legend');
  expect(svg).toContain('members');
  expect(svg).not.toMatch(/Generated|Export description/);
  expect(svg).toContain('role-mark');
  expect(svg).not.toContain('preserveAspectRatio="none"');
});

describe('the export frame is one of the app’s panels', () => {
  it('draws the panel border, radius and type from the app tokens', async () => {
    const { appColours, appFonts, appRadii } = await import('@ocmgr/chart-theme');
    for (const theme of ['light', 'dark'] as const) {
      const svg = await renderChart({
        chart: report('active-weekly').chart as Record<string, unknown>,
        rows: [{ week: '2026-09-07', members: 4 }],
        name: 'Frame',
        description: 'd',
        id: 'abcdefgh-0000',
        theme,
        palette: 'categorical',
        format: 'svg',
      });
      expect(svg).toContain(
        `rx="${appRadii.panel}" fill="${appColours[theme].ground}" stroke="${appColours[theme].rule}"`,
      );
      expect(svg).toContain(`font-family="${appFonts.sans.replaceAll('"', '&quot;')}"`);
      expect(svg).toContain(`font-size="15" font-weight="600">Frame</text>`);
    }
  });

  it('hands the rasteriser installed faces, and keeps the app stack in the SVG', () => {
    const svg = `<text font-family="system-ui, -apple-system, &quot;Segoe UI&quot;, sans-serif">a</text><text font-family="&quot;JetBrains Mono&quot;, monospace">1</text>`;
    const raster = rasterFontFamilies(svg);
    expect(raster).toContain('font-family="Inter, &quot;DejaVu Sans&quot;, sans-serif"');
    expect(raster).toContain(
      'font-family="&quot;JetBrains Mono&quot;, &quot;DejaVu Sans Mono&quot;, monospace"',
    );
    expect(raster).not.toContain('system-ui');
  });
});

describe('saved chart exports', () => {
  const data = { name: 'rows' };
  const x = { field: 'period', type: 'quantitative' };
  const y = { field: 'n', type: 'quantitative' };
  const series = { field: 'series', type: 'nominal' };
  const line = (encoding: object = {}, transform: object[] = []) => ({
    data,
    mark: { type: 'line', point: true },
    encoding: { x, y, ...encoding },
    transform,
  });
  const input = {
    name: 'Activity',
    description: null,
    id: 'activity',
    theme: 'light' as const,
    palette: 'categorical' as const,
    format: 'svg' as const,
  };
  const rows = [
    { period: 1, n: 15 },
    { period: 2, n: 27 },
    { period: 3, n: 32 },
  ];
  const labels = (svg: string) =>
    Array.from(
      svg.matchAll(/<text [^>]*aria-roledescription="text mark"[^>]*>([^<]+)<\/text>/g),
      (m) => m[1],
    ).sort();
  it('labels the aggregate even when the last two inputs swap', async () => {
    const chart = line({ y: { ...y, aggregate: 'sum' } });
    const values = [...rows, { period: 3, n: 5 }];
    for (const order of [values, [...values].reverse()]) {
      const svg = await renderChart({ ...input, chart, rows: order });
      expect(svg).toContain('period: 3; Sum of n: 37');
      expect(labels(svg)).toEqual(['37']);
    }
  });
  it('uses only the points left by the filter', async () => {
    const chart = line({}, [{ filter: { field: 'period', lt: 3 } }]);
    const svg = await renderChart({ ...input, chart, rows });
    expect(labels(svg)).toEqual(['27']);
    expect(svg).not.toContain('period: 3;');
  });
  it('follows the category order even when the rows arrive in another order', async () => {
    const chart = line({ x: { ...x, type: 'ordinal', sort: ['First', 'Middle', 'Last'] } });
    const svg = await renderChart({
      ...input,
      chart,
      rows: [
        { period: 'Middle', n: 10 },
        { period: 'Last', n: 0 },
        { period: 'First', n: 15 },
      ],
    });
    expect(labels(svg)).toEqual(['0']);
  });
  it('leaves space for a long value on a line without point markers', async () => {
    const svg = await render('active-weekly', [
      { week: '2026-06-01', members: 1 },
      { week: '2026-06-08', members: 1234567 },
    ]);
    expect(labels(svg)).toEqual(['1234567']);
    // The export keeps its size and the plot gives up the room the text needs.
    expect(svg).toContain('viewBox="0 0 736 296"');
    const left = Number(svg.match(/fill="none"[^>]*translate\(([\d.]+),/)?.[1]);
    const at = Number(svg.match(/translate\(([\d.]+),[\d.]+\)"[^>]*>1234567</)?.[1]);
    expect(at).toBeGreaterThan(500);
    // Seven monospaced digits at 11px, each 0.6em wide.
    expect(left + at + 7 * 6.6).toBeLessThanOrEqual(736);
  });
  it('rounds a fractional label', async () => {
    const chart = line({ y: { ...y, aggregate: 'mean' } });
    const at = async (...n: number[]) =>
      labels(await renderChart({ ...input, chart, rows: n.map((v) => ({ period: 1, n: v })) }));
    expect(await at(1, 1, 2)).toEqual(['1.33']);
    expect(await at(0.1 + 0.2)).toEqual(['0.3']);
    expect(await at(0.012345)).toEqual(['0.0123']);
  });
  it('labels a stacked line with its own value, not the running total', async () => {
    const svg = await renderChart({
      ...input,
      chart: line({ color: series, y: { ...y, stack: 'zero' } }),
      rows: rows.flatMap((r) => [
        { ...r, series: 'A' },
        { ...r, series: 'B', n: r.n + 13 },
      ]),
    });
    expect(labels(svg)).toEqual(['32', '45']);
  });
  it('keeps the chart at full size beside a legend wider than the export', async () => {
    const svg = await renderChart({
      ...input,
      chart: line({ color: series }),
      rows: Array.from({ length: 24 }, (_, i) => ({
        period: i % 2,
        n: i,
        series: `community-channel-${Math.floor(i / 2)}`,
      })),
    });
    expect(svg).toContain('viewBox="0 0 736 296"');
    expect(labels(svg)).toHaveLength(12);
  });
  it('draws a layer whose neighbour is zero in every row', async () => {
    const layered = await renderChart({
      ...input,
      chart: {
        data,
        encoding: { x: { ...x, type: 'ordinal' } },
        layer: [
          { mark: 'line', encoding: { y: { ...y, field: 'none' } } },
          { mark: 'bar', encoding: { y } },
        ],
      },
      rows: rows.map((r) => ({ ...r, none: 0 })),
    });
    // The value axis runs to the bars' 32, not to 1.
    expect(layered).toMatch(/linear scale with values from 0 to 3[25]/);
  });
  it('does not label a series with no measured points', async () => {
    const svg = await render('responsiveness', [{ week: '2026-06-01', median_hours: null }]);
    expect(labels(svg)).toEqual([]);
  });
  it('labels the last answered week through a trailing gap', async () => {
    const svg = await render('responsiveness', [
      { week: '2026-06-01', median_hours: 5 },
      { week: '2026-06-08', median_hours: 2 },
      { week: '2026-06-15', median_hours: null },
    ]);
    expect(labels(svg)).toEqual(['2']);
  });
  it.each(['color', 'detail'])('labels every line grouped by %s', async (channel) => {
    const svg = await renderChart({
      ...input,
      chart: line({ [channel]: series }),
      rows: rows.flatMap((r) => [
        { ...r, series: 'A' },
        { ...r, series: 'B', n: r.n + 13 },
      ]),
    });
    expect(labels(svg)).toEqual(['32', '45']);
  });
  it('labels both measures after a fold', async () => {
    const chart = line({ color: { ...series, field: 'key' }, y: { ...y, field: 'value' } }, [
      { fold: ['n', 'other'] },
    ]);
    const svg = await renderChart({
      ...input,
      chart,
      rows: rows.map((r) => ({ ...r, other: r.n + 13 })),
    });
    expect(labels(svg)).toEqual(['32', '45']);
  });
  it('fits the whole facet into one thumbnail while keeping the team hatch', async () => {
    const chart = {
      data,
      facet: { column: { field: 'panel', type: 'nominal' } },
      spec: {
        mark: 'bar',
        encoding: { x: { ...x, type: 'ordinal' }, y, color: { field: 'is_team', type: 'nominal' } },
      },
    };
    const svg = await renderChart({
      ...input,
      chart,
      compact: true,
      rows: rows.map((r) => ({
        ...r,
        panel: r.period === 1 ? 'East' : 'West',
        is_team: r.period === 2,
      })),
    });
    expect(svg).toMatch(/^<svg[^>]*width="552" height="224" viewBox="0 0 /);
    expect(svg).toMatch(/<path [^>]*is_team: true[^>]*fill="url\(#ocmgr-team-hatch\)"/);
    expect(svg).toContain('East');
    expect(svg).toContain('West');
    const png = await chartSvgToPng(svg);
    expect(await sharp(Buffer.from(png, 'base64')).metadata()).toMatchObject({
      width: 552,
      height: 224,
    });
  });
  it('reports the returned row count on a truncated export', async () => {
    const svg = await renderChart({ ...input, chart: line(), rows, truncated: true });
    expect(svg).toContain('Result truncated · 3 rows returned');
    expect(svg).not.toContain('10,000');
  });
});
