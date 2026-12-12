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
  const runtime = parse(compile(workerData.spec).spec, undefined, { ast: true });
  const blocked = async () => { throw new Error('External chart data is disabled'); };
  const view = new View(runtime, {
    expr: expressionInterpreter, renderer: 'none',
    loader: { http: blocked, file: blocked, load: blocked, sanitize: blocked }
  });
  try {
    await view.runAsync();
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
