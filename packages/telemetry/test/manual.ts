import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MetricReader,
} from '@opentelemetry/sdk-metrics';
import { createTelemetryProvider } from '../src/sdk.js';

class ManualReader extends MetricReader {
  readonly exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  protected async onShutdown() {
    await this.exporter.shutdown();
  }
  protected async onForceFlush() {
    const { resourceMetrics, errors } = await this.collect();
    if (errors.length) throw errors[0];
    await new Promise<void>((resolve, reject) =>
      this.exporter.export(resourceMetrics, (result) =>
        result.code === 0 ? resolve() : reject(result.error),
      ),
    );
  }
}
export function memoryMetrics() {
  const reader = new ManualReader();
  const { provider, reset } = createTelemetryProvider([reader], { 'service.name': 'ocmgr-api' });
  return {
    provider,
    async collect() {
      await reader.forceFlush();
      return reader.exporter.getMetrics();
    },
    async shutdown() {
      reset();
      await provider.shutdown();
    },
  };
}
