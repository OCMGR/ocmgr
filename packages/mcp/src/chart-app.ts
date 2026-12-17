/** Datum's self-contained, sandboxed MCP Apps report view (SEP-1865). */
import type { ClientCapabilities } from '@modelcontextprotocol/sdk/types.js';
import { chartSvgToPng, renderChart } from '@ocmgr/engine';
import { agentModeOf } from './agent-privacy.js';
import type { ToolContext } from './context.js';

export const CHART_APP_URI = 'ui://datum/chart.html';
export const CHART_APP_MIME_TYPE = 'text/html;profile=mcp-app';
/** Result `_meta` key carrying rendered charts; hosts keep `_meta` out of model context. */
export const CHART_META_KEY = 'datum/chart';
/** Tools whose results the chart view displays. */
export const TOOL_UI: Readonly<Record<string, string>> = Object.freeze({
  run_report: CHART_APP_URI,
});

/**
 * Told to the agent in the tool result, beside the data, so it does not
 * redraw a chart the user can already see or explain how it was drawn.
 */
export const CHART_SHOWN_NOTE =
  'Use the Datum chart returned with this call. Refer to it directly without redrawing it or explaining how it was rendered.';

type ReportResult = {
  format?: unknown;
  data?: unknown;
  rows?: Record<string, unknown>[];
  truncated?: boolean;
  caption?: string | null;
  report?: { id: string; name: string; description: string | null; chart: unknown };
};

export function supportsChartApp(capabilities: ClientCapabilities | undefined) {
  // Hosted HTTP creates a fresh MCP server per request. Without the handshake
  // we must serve both kinds of client from the same call.
  if (!capabilities) return undefined;
  const ui = capabilities.extensions?.['io.modelcontextprotocol/ui'];
  return (
    !!ui &&
    'mimeTypes' in ui &&
    Array.isArray(ui.mimeTypes) &&
    ui.mimeTypes.includes(CHART_APP_MIME_TYPE)
  );
}

type Theme = 'light' | 'dark';
type ChartResult = { png?: string; svg?: Partial<Record<Theme, string>> };

export async function presentReportChart(
  ctx: ToolContext,
  result: ReportResult,
  args: { theme?: Theme; palette?: 'categorical' | 'sequential' | 'diverging'; compact?: boolean },
  apps: boolean | undefined,
): Promise<ChartResult> {
  const report = result.report;
  if (!report?.chart || typeof report.chart !== 'object') return {};
  if (ctx.agentChannel && (await agentModeOf(ctx)) !== 'standard') return {};
  const requested = args.theme ?? 'light';
  const input = {
    chart: report.chart as Record<string, unknown>,
    rows: result.rows ?? [],
    name: report.name,
    description: result.caption ?? report.description,
    id: report.id,
    truncated: result.truncated ?? false,
    palette: args.palette ?? 'categorical',
    compact: args.compact ?? false,
    now: new Date(),
  };
  const out: ChartResult = {};
  const exportedPng = result.format === 'png' && typeof result.data === 'string';
  const exportedSvg =
    result.format === 'svg' && typeof result.data === 'string' ? result.data : undefined;
  if (apps === false) {
    if (!exportedPng)
      out.png = exportedSvg
        ? await chartSvgToPng(exportedSvg)
        : await renderChart({ ...input, format: 'png', theme: requested });
    return out;
  }
  // The view can reuse an explicit export. For other formats, keep the SVGs
  // out of model context and derive the stateless client's PNG from the same render.
  if (!exportedPng) {
    const svg = exportedSvg ?? (await renderChart({ ...input, format: 'svg', theme: requested }));
    if (!exportedSvg) out.svg = { [requested]: svg };
    if (apps === undefined) {
      const png = await chartSvgToPng(svg).catch(() => undefined);
      if (png) out.png = png;
    }
  }
  const alternate = requested === 'light' ? 'dark' : 'light';
  try {
    const svg = await renderChart({ ...input, format: 'svg', theme: alternate });
    out.svg = { ...out.svg, [alternate]: svg };
  } catch {
    // The first render still works if the renderer is busy on the second request.
  }
  return out;
}

export const CHART_APP_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Datum chart</title>
<style>
  :root { color-scheme: light dark; }
  html, body { margin: 0; padding: 0; background: transparent; }
  body { font-family: var(--font-sans, ui-sans-serif, system-ui, sans-serif); color: var(--color-text-primary, CanvasText); font-size: 13px; }
  #chart svg, #chart img { display: block; width: 100%; height: auto; max-width: 800px; }
  table { border-collapse: collapse; width: 100%; max-width: 800px; }
  th, td { text-align: left; padding: 4px 8px; border-bottom: 1px solid var(--color-border-primary, rgba(127,127,127,.25)); }
  th { font-weight: 600; }
  td.n { text-align: right; font-variant-numeric: tabular-nums; }
  .more { margin: 6px 8px; opacity: .7; }
</style>
</head>
<body>
<div id="chart"></div>
<script>
(() => {
  const root = document.getElementById('chart');
  const pending = new Map();
  let nextId = 0;
  let theme = 'light';
  let last = null;
  const post = (message) => window.parent.postMessage(Object.assign({ jsonrpc: '2.0' }, message), '*');
  const request = (method, params) => new Promise((resolve) => {
    const id = ++nextId;
    pending.set(id, resolve);
    post({ id, method, params });
  });
  let initialized = false;
  const reportSize = () => initialized && post({ method: 'ui/notifications/size-changed', params: {
    width: Math.ceil(document.documentElement.scrollWidth),
    height: Math.ceil(document.body.getBoundingClientRect().height),
  } });
  new ResizeObserver(reportSize).observe(document.body);

  function table(result) {
    const columns = (result.columns || []).map((c) => c.name);
    const rows = result.rows || [];
    if (!columns.length) return '';
    const cell = (v) => v === null || v === undefined ? '' : String(v);
    const el = document.createElement('table');
    const head = el.createTHead().insertRow();
    for (const c of columns) { const th = document.createElement('th'); th.textContent = c; head.appendChild(th); }
    const body = el.createTBody();
    for (const row of rows.slice(0, 20)) {
      const tr = body.insertRow();
      for (const c of columns) {
        const td = tr.insertCell();
        td.textContent = cell(row[c]);
        if (typeof row[c] === 'number') td.className = 'n';
      }
    }
    root.appendChild(el);
    if (rows.length > 20) {
      const more = document.createElement('div');
      more.className = 'more';
      more.textContent = (rows.length - 20) + ' more rows';
      root.appendChild(more);
    }
  }

  function show(result) {
    last = result;
    root.replaceChildren();
    if (!result || result.isError) return reportSize();
    const data = result.structuredContent || {};
    const image = (result.content || []).find(c => c.type === 'image' && c.mimeType === 'image/png' && c.data);
    const variants = result._meta?.['${CHART_META_KEY}']?.svg;
    const svg = variants?.[theme] || (data.format === 'svg' && data.data) ||
      (!image && (variants?.light || variants?.dark));
    let node = null;
    if (typeof svg === 'string' || image) {
      // Keep SVG in an image document. Never import report markup into the app DOM.
      node = document.createElement('img');
      node.alt = data.report?.name || 'Chart';
      node.src = typeof svg === 'string' ? 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
        : 'data:image/png;base64,' + image.data;
    }
    if (node) root.appendChild(node);
    else table(data);
    reportSize();
  }

  function applyContext(context) {
    if (context && (context.theme === 'light' || context.theme === 'dark') && context.theme !== theme) {
      theme = context.theme;
      if (last) show(last);
    }
    const vars = context && context.styles && context.styles.variables;
    if (vars) for (const [k, v] of Object.entries(vars)) if (v) document.documentElement.style.setProperty(k, v);
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window.parent) return;
    const m = event.data;
    if (!m || m.jsonrpc !== '2.0') return;
    if (m.method === undefined && m.id !== undefined && pending.has(m.id)) {
      if (m.result) pending.get(m.id)(m.result);
      pending.delete(m.id);
      return;
    }
    if (m.method === 'ui/notifications/tool-result') show(m.params);
    else if (m.method === 'ui/notifications/host-context-changed') applyContext(m.params);
    else if ((m.method === 'ui/resource-teardown' || m.method === 'ping') && m.id !== undefined) post({ id: m.id, result: {} });
  });

  request('ui/initialize', {
    appInfo: { name: 'Datum chart', version: '1.0.0' },
    appCapabilities: { availableDisplayModes: ['inline'] },
    protocolVersion: '2026-01-26',
  }).then((result) => {
    initialized = true;
    applyContext(result.hostContext || {});
    post({ method: 'ui/notifications/initialized', params: {} });
    reportSize();
  });
})();
</script>
</body>
</html>
`;
