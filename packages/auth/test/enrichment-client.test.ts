import { validateCimdMetadata } from '@better-auth/cimd';
import { expect, it } from 'vitest';
import { mcpClientMetadata } from '../../connectors/oauth/src/mcp.js';

it('publishes enrichment client metadata accepted by the server CIMD validator', () => {
  const document = mcpClientMetadata('https://ocmgr.example');
  const url = 'https://ocmgr.example/connect/enrichment/client-metadata.json';
  expect(document.client_id).toBe(url);
  expect(validateCimdMetadata(url, document, { metadataProfile: 'mcp-2026-07-28' })).toMatchObject({
    valid: true,
  });
  expect(
    validateCimdMetadata(
      url,
      { ...document, client_id: undefined },
      { metadataProfile: 'mcp-2026-07-28' },
    ),
  ).toMatchObject({ valid: false });
});
