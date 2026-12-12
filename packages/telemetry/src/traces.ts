/** Lazily loaded manual tracing; no global instrumentation or context registration. */
import { randomUUID } from 'node:crypto';
import { type Context, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  AlwaysOnSampler,
  BasicTracerProvider,
  type ReadableSpan,
  type Span as SdkSpan,
  type SpanExporter,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import {
  errorClass,
  filterSpanAttributes,
  OPERATION_SPAN_NAMES,
  RESOURCE_KEYS,
  type SpanAttributes,
} from './attributes.js';
import { traceSettings } from './config.js';
import { cleanupIdlePools, recordMetric } from './index.js';
import { type SpanKind as FacadeKind, installTracing, linkFrom, type Span } from './spans.js';

type Settings = ReturnType<typeof traceSettings>;
export function keepTrace(
  id: string,
  error: boolean,
  durationMs: number,
  settings: Settings,
): boolean {
  if (error || durationMs >= settings.slowMs) return true;
  if (settings.sampler === 'always_on') return true;
  if (settings.sampler === 'always_off') return false;
  return Number.parseInt(id.slice(-8), 16) / 0x100000000 < settings.ratio;
}
interface PendingTrace {
  root: string;
  spans: ReadableSpan[];
  error: boolean;
}
/** Local tail buffer followed by a bounded, serial batch export queue. */
export class TailSpanProcessor implements SpanProcessor {
  private readonly traces = new Map<string, PendingTrace>();
  private readonly queue: ReadableSpan[] = [];
  private readonly timer: ReturnType<typeof setInterval>;
  private flushing: Promise<void> | undefined;
  private closed = false;
  constructor(
    private readonly exporter: SpanExporter,
    private readonly settings: Settings,
    private readonly limits = { traces: 1000, spans: 256, queue: 2048 },
    private readonly dropped: (count: number) => void = (count) =>
      recordMetric('datum.telemetry.spans_dropped', count),
  ) {
    this.timer = setInterval(() => void this.forceFlush(), 1000);
    this.timer.unref();
  }
  onStart(span: SdkSpan, _parent: Context): void {
    if (this.closed || span.parentSpanContext) return;
    if (this.traces.size >= this.limits.traces) {
      const first = this.traces.entries().next().value;
      if (first) {
        this.traces.delete(first[0]);
        this.dropped(first[1].spans.length);
      }
    }
    this.traces.set(span.spanContext().traceId, {
      root: span.spanContext().spanId,
      spans: [],
      error: false,
    });
  }
  onEnd(span: ReadableSpan): void {
    const id = span.spanContext().traceId;
    const pending = this.traces.get(id);
    if (!pending || this.closed) {
      this.dropped(1);
      return;
    }
    pending.error ||= span.status.code === SpanStatusCode.ERROR;
    const root = pending.root === span.spanContext().spanId;
    if (pending.spans.length < this.limits.spans) pending.spans.push(span);
    else {
      this.dropped(1);
      if (root) pending.spans[pending.spans.length - 1] = span;
    }
    if (!root) return;
    this.traces.delete(id);
    if (
      !keepTrace(id, pending.error, span.duration[0] * 1000 + span.duration[1] / 1e6, this.settings)
    )
      return;
    const room = Math.max(0, this.limits.queue - this.queue.length);
    // Admit a trace atomically: overflow must not export children without their root.
    if (room < pending.spans.length) this.dropped(pending.spans.length);
    else this.queue.push(...pending.spans);
  }
  forceFlush(): Promise<void> {
    if (this.flushing)
      return this.flushing.then(() => (this.queue.length ? this.forceFlush() : undefined));
    this.flushing = this.drain().finally(() => {
      this.flushing = undefined;
    });
    return this.flushing;
  }
  private async drain(): Promise<void> {
    // A snapshot bounds each flush even under continuous load.
    let remaining = this.queue.length;
    while (remaining > 0) {
      const batch = this.queue.splice(0, Math.min(512, remaining));
      remaining -= batch.length;
      await new Promise<void>((resolve) => {
        let finished = false;
        const finish = (failed: boolean) => {
          if (finished) return;
          finished = true;
          clearTimeout(timeout);
          if (failed) this.dropped(batch.length);
          resolve();
        };
        const timeout = setTimeout(() => finish(true), 1000);
        try {
          this.exporter.export(batch, (result) => finish(result.code !== 0));
        } catch {
          finish(true);
        }
      });
    }
  }
  async shutdown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    for (const pending of this.traces.values()) this.dropped(pending.spans.length);
    this.traces.clear();
    await this.flushing;
    await this.forceFlush();
    await this.exporter.shutdown();
  }
}
function spanName(name: string, kind: FacadeKind, attributes: SpanAttributes): string {
  if ((OPERATION_SPAN_NAMES as readonly string[]).includes(name)) return name;
  // Names come exclusively from instrumentation vocabulary, never the caller's name string.
  if (kind === 'SERVER')
    return `${attributes['http.request.method'] ?? 'OTHER'} ${attributes['http.route'] ?? 'unmatched'}`;
  if (attributes['outpost.phase']) return `outpost.${attributes['outpost.phase']}`;
  if (kind === 'CONSUMER') return `job ${attributes.queue ?? 'other'}`;
  if (attributes['match.operation']) return `match.${attributes['match.operation']}`;
  if (attributes.tool) return `tool ${attributes.tool}`;
  if (attributes['db.operation.name']) return `db ${attributes['db.operation.name']}`;
  return `egress ${attributes['connector.kind'] ?? 'other'}`;
}
export function createTracingProvider(
  exporter: SpanExporter,
  env: NodeJS.ProcessEnv = {},
  attributes: Record<string, string> = {},
  instanceId = randomUUID(),
) {
  const processor = new TailSpanProcessor(exporter, traceSettings(env));
  const provider = new BasicTracerProvider({
    resource: resourceFromAttributes({
      ...Object.fromEntries(
        Object.entries(attributes).filter(([key]) =>
          (RESOURCE_KEYS as readonly string[]).includes(key),
        ),
      ),
      'service.instance.id': instanceId,
    }),
    sampler: new AlwaysOnSampler(),
    spanLimits: { linkCountLimit: 256 },
    spanProcessors: [processor],
  });
  const manager = new AsyncLocalStorageContextManager().enable();
  const tracer = provider.getTracer('@ocmgr/telemetry');
  const active = () => trace.getSpan(manager.active())?.spanContext();
  const reset = installTracing({
    withSpanSync(name, kind, input, fn) {
      const attributes = filterSpanAttributes(input, env.OCMGR_TELEMETRY_SQL === 'on');
      const parent = manager.active();
      const span = tracer.startSpan(
        spanName(name, kind, attributes),
        { kind: SpanKind[kind], attributes },
        parent,
      );
      return manager.with(trace.setSpan(parent, span), () => {
        try {
          return fn();
        } catch (error) {
          span.setStatus({ code: SpanStatusCode.ERROR });
          span.addEvent('exception', {
            'exception.type': errorClass(error instanceof Error ? error.name : 'Error'),
          });
          throw error;
        } finally {
          span.end();
        }
      });
    },
    activeTraceId: () => active()?.traceId,
    injectTraceContext: () => {
      const current = active();
      return current ? `00-${current.traceId}-${current.spanId}-01` : undefined;
    },
    async withSpan(name, kind, input, fn, options) {
      const attributes = filterSpanAttributes(input, env.OCMGR_TELEMETRY_SQL === 'on');
      const links = (options?.links ?? []).flatMap((link) => {
        if (!linkFrom(link.traceparent)) return [];
        const [, traceId, spanId, flags] = link.traceparent.split('-');
        return [
          {
            context: {
              traceId: traceId as string,
              spanId: spanId as string,
              traceFlags: Number.parseInt(flags as string, 16),
              isRemote: true,
            },
            attributes: {},
          },
        ];
      });
      const parent = options?.root ? ROOT_CONTEXT : manager.active();
      const span = tracer.startSpan(
        spanName(name, kind, attributes),
        { kind: SpanKind[kind], attributes, links },
        parent,
      );
      let clientError = false;
      const facade: Span = {
        setAttribute(key, value) {
          const filtered = filterSpanAttributes({ [key]: value }, env.OCMGR_TELEMETRY_SQL === 'on');
          Object.assign(attributes, filtered);
          span.setAttributes(filtered);
        },
        recordErrorClass(name) {
          span.setStatus({ code: SpanStatusCode.ERROR });
          span.addEvent('exception', { 'exception.type': errorClass(name) });
        },
        markClientError() {
          clientError = true;
        },
      };
      return manager.with(trace.setSpan(parent, span), async () => {
        try {
          return await fn(facade);
        } catch (error) {
          if (!clientError) facade.recordErrorClass(error instanceof Error ? error.name : 'Error');
          throw error;
        } finally {
          span.updateName(spanName(name, kind, attributes));
          span.end();
        }
      });
    },
  });
  return {
    provider,
    processor,
    async shutdown() {
      reset();
      cleanupIdlePools();
      try {
        await provider.shutdown();
      } finally {
        manager.disable();
      }
    },
  };
}
