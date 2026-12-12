import { expect, it } from 'vitest';
import { DevConfig } from '../src/config.js';

/**
 * A connection config is data a `write`-scoped caller can change, and this
 * connector sends the workspace's credential to whatever `baseUrl` names. So
 * the schema refuses a base URL that is neither the vendor's nor a loopback
 * fake, at the call that sets it rather than at the ingest that would leak.
 */
const base = { organization: 'ocmgr' };
const at = (baseUrl: string) => DevConfig.safeParse({ ...base, baseUrl }).success;

it('refuses a base URL that would send the credential somewhere else', () => {
  expect(at('https://attacker.example/api')).toBe(false);
  expect(at('http://169.254.169.254/latest/meta-data/')).toBe(false);
  expect(at('file:///etc/passwd')).toBe(false);
  expect(at('http://dev.to/')).toBe(false);
  expect(at('https://dev.to.attacker.example/')).toBe(false);
});

it('refuses embedded credentials and URL parameters in readable configuration', () => {
  expect(at('http://operator:fixture@localhost:5555/api')).toBe(false);
  expect(at('http://localhost:5555/api?key=fixture')).toBe(false);
  expect(at('http://localhost:5555/api#fixture')).toBe(false);
});

it('keeps the vendor endpoint and the loopback fake an integration test needs', () => {
  expect(DevConfig.parse(base).baseUrl).toBe('https://dev.to/api');
  expect(at('https://dev.to/api/')).toBe(true);
  expect(at('http://127.0.0.1:5555')).toBe(true);
  expect(at('http://localhost:5555')).toBe(true);
});
