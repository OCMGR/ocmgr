import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';

const require = createRequire(import.meta.url);
export const CHART_RENDER_TIMEOUT_MS = 10000;
export const MAX_CHART_INPUT_BYTES = 4_000_000;
export const MAX_CHART_SVG_BYTES = 4_000_000;
export const MAX_CHART_RENDERERS = 2;
let active = 0;
export class ChartRenderError extends Error {}
/**
 * Both render slots are taken. Not the caller's mistake and not the chart's:
 * worth retrying in a moment, so it is classified apart from every other
 * render failure and reaches HTTP callers as a 429 with `Retry-After`.
 */
export class ChartRendererBusyError extends ChartRenderError {
  readonly retryAfterSeconds = 1;
  constructor() {
    super('Chart rendering is busy; retry shortly');
    this.name = 'ChartRendererBusyError';
  }
}

// Static trusted code, never user expressions. Eval here avoids a second file
// loader/build contract: this works from both TypeScript tests and shipped JS.
const source = `
const { parentPort, workerData } = require('node:worker_threads');
(async () => {
  const [{ parse, View }, { compile }, { expressionInterpreter }] = await Promise.all(
    workerData.modules.map(path => import(path))
  );
  globalThis.Function = function () { throw new Error('Runtime code generation is disabled'); };
  const compiled = compile(workerData.spec).spec;
  const style = workerData.lineLabels;
  // Use Vega's compiled measure (including aggregates) and its actual line
  // groups. A raw row cannot tell us which points survived the transforms.
  const line = style && compiled.marks.flatMap(m => m.marks ?? [m]).find(m => m.type === 'line');
  // A stacked line sits at its running total; its label is its own measure.
  const plotted = line?.encode?.update?.y?.field;
  const field = style?.stacked && typeof plotted === 'string'
    ? plotted.replace(/_end$/, '') : plotted;
  if (typeof field === 'string') {
    line.encode.update.labelValue = { field };
    compiled.data.push({ name: 'line_endpoints', values: [] });
    compiled.marks.push({
      type: 'text', from: { data: 'line_endpoints' },
      encode: { update: {
        x: { field: 'x', offset: 7 }, y: { field: 'y' },
        text: { field: 'label' }, description: { field: 'description' },
        fill: { field: 'fill' }, font: { value: style.font },
        fontSize: { value: style.size }, baseline: { value: 'middle' }
      }}
    });
  }
  // Floating point noise must not reach the label or take room from the plot.
  const labelText = value => {
    const n = Number(value);
    if (!Number.isFinite(n)) return String(value);
    return String(Number.isInteger(n) ? n
      : Number(Math.abs(n) >= 1 ? n.toFixed(2) : n.toPrecision(3)));
  };
  const runtime = parse(compiled, undefined, { ast: true });
  const blocked = async () => { throw new Error('External chart data is disabled'); };
  const view = new View(runtime, {
    expr: expressionInterpreter, renderer: 'none',
    loader: { http: blocked, file: blocked, load: blocked, sanitize: blocked }
  });
  try {
    await view.runAsync();
    if (typeof field === 'string') {
      let labels = [];
      function visit(node) {
        if (node.marktype === 'line' && node.role === 'mark') {
          // Scene items follow the line's plotted order, including ordinal
          // sorts. A trailing gap is not an observation.
          const point = node.items.findLast(p => p.defined !== false &&
            Number.isFinite(p.x) && Number.isFinite(p.y) && p.labelValue != null);
          if (point) labels.push({
            x: point.x, y: point.y, label: labelText(point.labelValue),
            description: point.description || labelText(point.labelValue),
            fill: line.encode.update.stroke?.scale ? point.stroke : style.fill
          });
        } else if (node.items) node.items.forEach(visit);
      }
      visit(view.scenegraph().root);
      if (labels.length) {
        // Keep the export's size and give the labels room on the right. The
        // plot narrows to make it, so the end points are read again after.
        const longest = Math.max(...labels.map(l => l.label.length));
        const right = Math.max(35, Math.ceil(7 + longest * style.size * 0.62 + 4));
        view.padding({ left: 0, top: 0, right, bottom: 0 }).resize();
        await view.runAsync();
        labels = [];
        visit(view.scenegraph().root);
        view.data('line_endpoints', labels);
      }
    }
    const svg = await view.toSVG();
    if (Buffer.byteLength(svg) > workerData.maxOutput) throw new Error('Chart output exceeds budget');
    parentPort.postMessage({ svg });
  } finally { view.finalize(); }
})().catch(() => parentPort.postMessage({ failed: true }));
`;

/** User-controlled transforms run on a terminable, heap-limited isolate. */
export async function renderChartSvg(
  spec: Record<string, unknown>,
  deadlineMs = CHART_RENDER_TIMEOUT_MS,
  lineLabels?: { font: string; size: number; fill: string; stacked: boolean },
): Promise<string> {
  if (active >= MAX_CHART_RENDERERS) throw new ChartRendererBusyError();
  if (Buffer.byteLength(JSON.stringify(spec)) > MAX_CHART_INPUT_BYTES)
    throw new ChartRenderError('Chart data exceeds the rendering budget; aggregate the rows');
  active++;
  let worker: Worker | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    worker = new Worker(source, {
      eval: true,
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
      workerData: {
        spec,
        lineLabels,
        modules: ['vega', 'vega-lite', 'vega-interpreter'].map((name) => require.resolve(name)),
        maxOutput: MAX_CHART_SVG_BYTES,
      },
      // Caller-controlled titles/fields must not be echoed by Vega warnings.
      stdout: true,
      stderr: true,
    });
    worker.stdout.resume();
    worker.stderr.resume();
    return await new Promise<string>((resolve, reject) => {
      const fail = () =>
        reject(
          new ChartRenderError(
            'Chart exceeded its rendering budget or could not be rendered; simplify it or aggregate the rows',
          ),
        );
      timer = setTimeout(fail, Math.min(CHART_RENDER_TIMEOUT_MS, deadlineMs));
      worker?.once('error', fail);
      worker?.once('exit', fail);
      worker?.once('message', (message: { svg?: unknown }) => {
        if (
          typeof message.svg === 'string' &&
          Buffer.byteLength(message.svg) <= MAX_CHART_SVG_BYTES
        )
          resolve(message.svg);
        else fail();
      });
    });
  } finally {
    if (timer) clearTimeout(timer);
    await worker?.terminate();
    active--;
  }
}
