import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { createTracingProvider } from '../src/traces.js';
export function memorySpans(env: NodeJS.ProcessEnv = {}) {
  const exporter = new InMemorySpanExporter();
  const tracing = createTracingProvider(
    exporter,
    { OTEL_TRACES_SAMPLER: 'always_on', ...env },
    { 'service.name': 'ocmgr-api' },
  );
  return {
    ...tracing,
    async collect() {
      await tracing.processor.forceFlush();
      return exporter.getFinishedSpans().map((span) => ({
        name: span.name,
        kind: span.kind,
        spanContext: () => span.spanContext(),
        context: span.spanContext(),
        parentSpanContext: span.parentSpanContext,
        startTime: span.startTime,
        endTime: span.endTime,
        duration: span.duration,
        status: span.status,
        attributes: span.attributes,
        events: span.events,
        links: span.links,
        resource: { attributes: span.resource.attributes },
        instrumentationScope: span.instrumentationScope,
        ended: span.ended,
        droppedAttributesCount: span.droppedAttributesCount,
        droppedEventsCount: span.droppedEventsCount,
        droppedLinksCount: span.droppedLinksCount,
      }));
    },
  };
}
