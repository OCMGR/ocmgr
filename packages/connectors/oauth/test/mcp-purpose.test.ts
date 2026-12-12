import { describe, expect, it } from 'vitest';
import { mcpClientMetadata, mcpOAuthProvider } from '../src/mcp.js';

describe('MCP client purpose', () => {
  it('preserves enrichment metadata byte for byte and gives gateway its own metadata and callback', () => {
    const before = {
      client_id: 'https://datum.example/connect/enrichment/client-metadata.json',
      client_name: 'Datum enrichment',
      redirect_uris: ['https://datum.example/connect/enrichment/callback'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
    expect(JSON.stringify(mcpClientMetadata('https://datum.example'))).toBe(JSON.stringify(before));
    expect(mcpClientMetadata('https://datum.example', 'enrichment')).toEqual(before);
    expect(mcpClientMetadata('https://datum.example', 'gateway')).toEqual({
      ...before,
      client_id: 'https://datum.example/connect/gateway/client-metadata.json',
      client_name: 'Datum gateway',
      redirect_uris: ['https://datum.example/connect/gateway/callback'],
    });
    const provider = mcpOAuthProvider({
      purpose: 'gateway',
      publicUrl: 'https://datum.example',
      url: 'https://vendor.example/mcp',
      mode: 'cimd',
      read: async () => ({}),
      write: async () => {},
      saveVerifier: async () => {},
    });
    expect(provider.clientMetadataUrl).toBe(
      'https://datum.example/connect/gateway/client-metadata.json',
    );
    expect(provider.redirectUrl).toBe('https://datum.example/connect/gateway/callback');
  });
});
