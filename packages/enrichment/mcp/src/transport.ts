import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { EnrichmentError, type ProviderOptions } from '@ocmgr/enrichment-core';
import { BoundedMcpError, withBoundedMcpClient } from './bounded-client.js';
import type { McpConfig } from './config.js';

/** Keep enrichment's reservation/error contract over the shared bounded client. */
export async function withMcpClient<T>(
  config: McpConfig,
  token: string,
  options: ProviderOptions,
  operation: (client: Client, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  try {
    return await withBoundedMcpClient(config, token, options, async (client, signal) => {
      try {
        return await operation(client, signal);
      } catch (error) {
        if (error instanceof EnrichmentError)
          throw new BoundedMcpError(
            error.kind,
            error.status,
            error.retryAfterSeconds,
            error.beforeLookup,
          );
        throw error;
      }
    });
  } catch (error) {
    if (error instanceof BoundedMcpError)
      throw new EnrichmentError(
        error.kind,
        error.status,
        error.retryAfterSeconds,
        error.beforeLookup,
      );
    throw error;
  }
}
