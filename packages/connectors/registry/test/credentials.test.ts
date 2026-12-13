import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  checkRoutingDestination,
  credentialsFor,
  lookupConnector,
  posterFor,
  servedCredentialEnv,
} from '../src/index.js';

afterEach(() => vi.unstubAllEnvs());
describe('served credential environment', () => {
  it.each([undefined, '0', 'true', ''])('is empty without the exact opt-in: %s', (flag) => {
    vi.stubEnv('OCMGR_ENV_CREDENTIALS', flag);
    vi.stubEnv('DISCOURSE_API_KEY', 'instance-key');
    vi.stubEnv('OCMGR_MASTER_KEYS', 'instance-master');
    expect(servedCredentialEnv()).toEqual({});
  });
  it('returns the operator environment only with explicit opt-in', () => {
    const env = { OCMGR_ENV_CREDENTIALS: '1', DISCOURSE_API_KEY: 'instance-key' };
    expect(servedCredentialEnv(env)).toBe(env);
  });
  it('uses stored secrets only with an empty environment and preserves vault precedence', () => {
    const connector = lookupConnector('discourse');
    if (!connector) throw new Error('Discourse is missing');
    vi.stubEnv('DISCOURSE_API_KEY', 'instance-key');
    vi.stubEnv('DISCOURSE_API_USERNAME', 'instance-user');
    expect(credentialsFor(connector, {})).toEqual({});
    expect(credentialsFor(connector, {}, { apiKey: 'vault-key' })).toEqual({ apiKey: 'vault-key' });
    expect(credentialsFor(connector, process.env, { apiKey: 'vault-key' })).toMatchObject({
      apiKey: 'vault-key',
      apiUsername: 'instance-user',
    });
  });
});

describe('a Slack connection with no usable bot token', () => {
  const row = { id: 'conn-1', kind: 'slack', config: { connector: 'slack' } };
  it('requests stored credentials without disclosing the ignored server environment', async () => {
    vi.stubEnv('OCMGR_ENV_CREDENTIALS', undefined);
    vi.stubEnv('SLACK_BOT_TOKEN', 'xoxb-instance');
    const result = posterFor(row, servedCredentialEnv());
    expect(result).toEqual({
      skip: expect.stringContaining('No bot token is stored on connection conn-1'),
    });
    expect('skip' in result && result.skip).not.toMatch(/SLACK_BOT_TOKEN is not set/);
    expect('skip' in result && result.skip).toContain('update_connection credentials.token');
    const check = await checkRoutingDestination(row, servedCredentialEnv());
    // Not a scope problem: the engine refuses it as a missing token.
    expect(check.tokenMissing).toBe(true);
    expect(check.detail).toContain('update_connection credentials.token');
    expect(check.detail).not.toContain('OCMGR_ENV_CREDENTIALS');
  });
  it('says the token is missing when the process has none either', () => {
    vi.stubEnv('SLACK_BOT_TOKEN', undefined);
    const result = posterFor(row, process.env);
    expect(result).toEqual({
      skip: expect.stringContaining('No bot token is stored on connection conn-1'),
    });
    expect('skip' in result && result.skip).toContain('update_connection credentials.token');
  });
});
