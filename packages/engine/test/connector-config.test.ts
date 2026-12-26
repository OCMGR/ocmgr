import { expect, it } from 'vitest';
import { enrichmentConnector } from '../../connectors/registry/src/enrichment.js';
import { storedConnectorSettings } from '../src/connector-config.js';
import { editEnrichmentCredentials } from '../src/enrichment-credentials.js';
import { missingSetupInputs } from '../src/setup-inputs.js';

it('copies stored settings, removing only engine bookkeeping', () => {
  const source = Object.freeze({
    connector: 'dev',
    _reauthPriorStatus: 'paused',
    organization: 'org',
    baseURL: 'typo',
    nested: { connector: 'user-value' },
  });
  expect(storedConnectorSettings(source)).toEqual({
    organization: 'org',
    baseURL: 'typo',
    nested: { connector: 'user-value' },
  });
  expect(source.connector).toBe('dev');
  expect(source._reauthPriorStatus).toBe('paused');
  const legacy = Object.freeze({ organization: 'org' });
  expect(storedConnectorSettings(legacy)).toEqual(legacy);
  expect(storedConnectorSettings(legacy)).not.toBe(legacy);
});

it.each([undefined, 'broken'])(
  'repairs an unreadable MCP address (%s) without carrying secrets or guessing a grant server',
  (url) => {
    const after = { provider: 'mcp', auth: 'oauth2', url: 'https://new.example/mcp' };
    const before = { ...after, url };
    const stored = {
      apiKey: 'old-key',
      clientId: 'client',
      clientSecret: 'old-secret',
      mcp_tokens: 'legacy',
    };
    expect(() => editEnrichmentCredentials(before, after, stored, {})).toThrow(
      /stored OAuth client secret/,
    );
    expect(() =>
      editEnrichmentCredentials(before, { ...after, auth: 'secret' }, stored, {}),
    ).toThrow(/stored API key/);
    expect(
      editEnrichmentCredentials(before, after, stored, { clientSecret: 'replacement' }),
    ).toEqual({
      next: { clientId: 'client', clientSecret: 'replacement' },
    });
    expect(
      editEnrichmentCredentials(
        before,
        after,
        { mcp_tokens: 'bound', mcp_server_url: after.url },
        {},
      ),
    ).toEqual({
      next: { mcp_tokens: 'bound', mcp_server_url: after.url },
    });
  },
);

it('allows only enrichment verification to probe through a reauth status', () => {
  const row = {
    name: 'Provider',
    kind: 'enrichment',
    status: 'needs_reauth',
    config: { provider: 'mcp' },
  };
  expect(missingSetupInputs(row, enrichmentConnector, {})).toEqual(['authorization']);
  expect(missingSetupInputs(row, enrichmentConnector, {}, { verifying: true })).toEqual([]);
  expect(
    missingSetupInputs({ ...row, config: {} }, enrichmentConnector, {}, { verifying: true }),
  ).toEqual(['provider']);
});
