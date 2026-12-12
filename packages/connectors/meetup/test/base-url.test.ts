import { expect, it } from 'vitest';
import { MeetupConfig } from '../src/config.js';

/**
 * A connection config is data a `write`-scoped caller can change, and this
 * connector sends the workspace's credential to whatever `baseUrl` names. So
 * the schema refuses a base URL that is neither the vendor's nor a loopback
 * fake, at configuration time rather than at the ingest that would leak.
 */
const base = { urlname: 'g' };
const at = (baseUrl: string) => MeetupConfig.safeParse({ ...base, baseUrl }).success;

it('refuses a base URL that would send the credential somewhere else', () => {
  expect(at('https://attacker.example/api')).toBe(false);
  expect(at('http://169.254.169.254/latest/meta-data/')).toBe(false);
  expect(at('file:///etc/passwd')).toBe(false);
  expect(at('http://meetup.com/')).toBe(false);
  expect(at('https://meetup.com.attacker.example/')).toBe(false);
});

it('refuses embedded credentials and URL parameters in readable configuration', () => {
  expect(at('http://operator:fixture@localhost:5555/api')).toBe(false);
  expect(at('http://localhost:5555/api?key=fixture')).toBe(false);
  expect(at('http://localhost:5555/api#fixture')).toBe(false);
});

it('keeps the vendor endpoint and the loopback fake an integration test needs', () => {
  expect(MeetupConfig.parse(base).baseUrl).toBe('https://api.meetup.com/gql-ext');
  expect(at('https://api.meetup.com/gql-ext/')).toBe(true);
  expect(at('http://127.0.0.1:5555')).toBe(true);
  expect(at('http://localhost:5555')).toBe(true);
});
