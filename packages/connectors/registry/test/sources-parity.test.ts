import { describe, expect, it, vi } from 'vitest';
import { classifyError } from '../../../engine/src/errors.js';
import { connectionHumanStep } from '../../../engine/src/oauth.js';
import { missingSetupInputs } from '../../../engine/src/setup-inputs.js';
import { describeConnector, lookupConnector } from '../src/index.js';

function connector(kind: string) {
  const found = lookupConnector(kind);
  if (!found) throw new Error(`Missing ${kind}`);
  return found;
}

describe('agent source setup', () => {
  it('accepts app selection on the Google Sheets connection, but not arbitrary sink settings', () => {
    const sheets = connector('piece:google-sheets');
    for (const app of ['instance', 'customer'])
      expect(sheets.configSchema.parse({ app })).toMatchObject({ app });
    for (const config of [
      { app: 'other' },
      { app_owner: 'instance' },
      { instance_grant: 'forged' },
      { clientId: 'client' },
      { clientSecret: 'secret' },
    ])
      expect(sheets.configSchema.safeParse(config).success).toBe(false);
    expect(connector('piece:s3').configSchema.safeParse({ app: 'instance' }).success).toBe(false);
    expect(connector('piece:youtube').configSchema.safeParse({ app: 'instance' }).success).toBe(
      false,
    );
  });
  it.each(['csv', 'slack-export'])('describes %s upload without a server path', (kind) => {
    const description = describeConnector(kind, 'https://ocmgr.test');
    expect(description?.inputs.find((i) => i.name === 'browserUpload')).toMatchObject({
      kind: 'boolean',
      required: false,
    });
    expect(description?.inputs.find((i) => i.name === 'path')?.required).toBe(false);
  });
  it('exposes CSV plans and the inline JSON mapping vocabulary', () => {
    expect(
      describeConnector('csv', 'https://ocmgr.test')?.inputs.find((i) => i.name === 'columns')
        ?.description,
    ).toContain('propose_csv_mapping');
    expect(
      JSON.stringify(describeConnector('generic', 'https://ocmgr.test')?.configSchema),
    ).toContain('external_id');
  });
  it('requires GitHub authorization or a token or complete app', () => {
    const row = { kind: 'github', name: 'GitHub', config: { org: 'test' }, status: 'active' };
    expect(missingSetupInputs(row, connector('github'), {})).toContain('authorization');
    expect(missingSetupInputs(row, connector('github'), { token: 'test' })).toEqual([]);
    expect(missingSetupInputs(row, connector('github'), { app_id: '1', pem: 'test' })).toEqual([]);
  });
  it.each([
    'slack',
    'meetup',
    'piece:hubspot',
    'piece:zoom',
    'piece:typeform',
    'piece:reddit',
    'piece:youtube',
  ])('requires the OAuth app before offering %s authorization', (kind) => {
    expect(() => connectionHumanStep('id', connector(kind), 'https://ocmgr.test')).toThrow(
      kind === 'slack' ? 'configToken' : 'clientId, clientSecret',
    );
    const ready = connectionHumanStep('id', connector(kind), 'https://ocmgr.test', {}, undefined, {
      clientId: 'id',
      clientSecret: 'secret',
    });
    expect(ready.what_to_say).toContain('verify_connection');
    expect(ready.what_to_say).not.toContain('secret');
  });
  it('accepts the Slack configuration-token authorization alternative', () => {
    expect(
      connectionHumanStep('id', connector('slack'), 'https://ocmgr.test', {}, undefined, {
        configToken: 'secret',
      }).human_url,
    ).toContain('/connect/slack/start');
    expect(
      connectionHumanStep('id', connector('slack'), 'https://ocmgr.test', {}, undefined, {
        configToken: 'secret',
      }).what_to_say,
    ).toContain('manifest');
  });
  it('names nested unknown mapping keys and the YouTube playlist format', () => {
    const mapping = {
      id: 'custom',
      version: 1,
      title: 'Custom',
      format: 'json',
      source_kind: 'generic',
      streams: {},
      typo: true,
    };
    const parsed = connector('generic').configSchema.safeParse({ mapping });
    if (parsed.success) throw new Error('Expected invalid mapping');
    expect(classifyError(parsed.error).message).toContain('mapping');
    expect(classifyError(parsed.error).message).toContain('typo');
    const youtube = connector('piece:youtube').configSchema.safeParse({
      uploads_playlist: 'wrong',
    });
    if (youtube.success) throw new Error('Expected invalid playlist');
    expect(classifyError(youtube.error).message).toContain('UU');
  });
});

it('keeps customer-app and CIMD human steps identical when relay settings are enabled', () => {
  const credentials = { clientId: 'customer', clientSecret: 'secret' };
  const kinds = ['piece:hubspot', 'piece:typeform', 'piece:posthog', 'slack'];
  const step = (kind: string) =>
    connectionHumanStep(
      'id',
      connector(kind),
      'https://acme.ocmgr.com',
      {},
      undefined,
      kind === 'piece:posthog' ? {} : credentials,
    );
  vi.stubEnv('OCMGR_OAUTH_RELAY_URL', '');
  vi.stubEnv('OCMGR_CELL_SLUG', '');
  try {
    const before = kinds.map(step);
    vi.stubEnv('OCMGR_OAUTH_RELAY_URL', 'https://login.ocmgr.com');
    vi.stubEnv('OCMGR_CELL_SLUG', 'acme');
    expect(kinds.map(step)).toEqual(before);
    expect(before[0]?.what_to_say).toContain(
      'https://acme.ocmgr.com/connect/piece%3Ahubspot/callback',
    );
  } finally {
    vi.unstubAllEnvs();
  }
});
