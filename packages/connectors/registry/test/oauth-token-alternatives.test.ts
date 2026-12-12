import { expect, it } from 'vitest';
import { describeConnector } from '../src/index.js';

const pair = (kind: string) =>
  describeConnector(kind, 'https://ocmgr.example')?.inputs.filter((input) =>
    ['clientId', 'clientSecret'].includes(input.name),
  );

// Requiring an OAuth client pair would block Slack's configuration or bot token
// and Meetup's access token as alternative credentials.
it('makes the OAuth client pair optional where a token can stand in for it', () => {
  for (const kind of ['slack', 'meetup']) {
    const inputs = pair(kind);
    expect(inputs).toHaveLength(2);
    for (const input of inputs ?? []) {
      expect(input.required).toBe(false);
      expect(input.description).toMatch(/^Enter together with OAuth client (ID|secret)\./);
    }
  }
  expect(pair('slack')?.[0]?.description).toContain(
    'App configuration token or Bot User OAuth Token',
  );
  expect(pair('meetup')?.[0]?.description).toContain('Access token');
});

it('keeps the pair required where it is the only way in', () => {
  for (const kind of ['piece:typeform', 'piece:youtube', 'piece:reddit', 'piece:zoom']) {
    const inputs = pair(kind);
    expect(inputs, kind).toHaveLength(2);
    for (const input of inputs ?? []) expect(input.required, kind).toBe(true);
  }
});
