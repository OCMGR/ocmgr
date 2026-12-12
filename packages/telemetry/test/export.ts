import type { IncomingMessage, ServerResponse } from 'node:http';
import { PrometheusExporter } from '@opentelemetry/exporter-prometheus';
import { createTelemetryProvider } from '../src/sdk.js';
/** Exercise the real collect/serialise handler without a listener for restricted runners. */
export function exporterHarness() {
  const reader = new PrometheusExporter({ preventServerStart: true, withoutScopeInfo: true });
  const { provider, reset } = createTelemetryProvider([reader]);
  return {
    scrape: () =>
      new Promise<string>((resolve) =>
        reader.getMetricsRequestHandler(
          {} as IncomingMessage,
          {
            setHeader() {},
            end: resolve,
          } as unknown as ServerResponse,
        ),
      ),
    shutdown: async () => {
      reset();
      await provider.shutdown();
    },
  };
}
