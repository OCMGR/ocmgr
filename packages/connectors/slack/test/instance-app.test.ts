import { describe, expect, it } from 'vitest';
import {
  SlackInstanceAppError,
  slackAppCredentials,
  slackInstanceApp,
  slackInstanceGrant,
} from '../src/instance-app.js';

const env = {
  OCMGR_SLACK_APP_ID: 'A0TESTAPP',
  OCMGR_SLACK_APP_CLIENT_ID: 'instance-client',
  OCMGR_SLACK_APP_CLIENT_SECRET: 'instance-client-secret',
  OCMGR_SLACK_APP_SIGNING_SECRET: 'instance-signing-secret',
  OCMGR_AUTH_SECRET: 'x'.repeat(40),
};
const connection = '7f1c3a52-6a3e-4c42-9a51-1d5d0e1f2a3b';

describe('the instance Slack app', () => {
  it('is configured only when every variable is present and well formed', () => {
    expect(slackInstanceApp(env)).toMatchObject({
      appId: 'A0TESTAPP',
      clientId: 'instance-client',
      signingSecret: 'instance-signing-secret',
    });
    for (const name of Object.keys(env))
      expect(slackInstanceApp({ ...env, [name]: '' }), name).toBeUndefined();
    expect(slackInstanceApp({ ...env, OCMGR_AUTH_SECRET: 'short' })).toBeUndefined();
    expect(slackInstanceApp({ ...env, OCMGR_SLACK_APP_ID: 'T0TEAM' })).toBeUndefined();
  });

  it('binds a grant to the app, the connection, the team and the instance secret', () => {
    const app = slackInstanceApp(env);
    if (!app) throw new Error('unconfigured');
    const grant = slackInstanceGrant(app, connection, 'T1');
    expect(slackInstanceGrant(app, connection.toUpperCase(), 'T1')).toBe(grant);
    expect(slackInstanceGrant(app, connection, 'T2')).not.toBe(grant);
    expect(slackInstanceGrant(app, 'another-connection', 'T1')).not.toBe(grant);
    expect(slackInstanceGrant({ ...app, appId: 'A0OTHER' }, connection, 'T1')).not.toBe(grant);
    const other = slackInstanceApp({ ...env, OCMGR_AUTH_SECRET: 'y'.repeat(40) });
    if (!other) throw new Error('unconfigured');
    expect(slackInstanceGrant(other, connection, 'T1')).not.toBe(grant);
  });

  it('leaves a customer-owned connection’s credentials untouched', () => {
    const stored = { clientId: 'c', clientSecret: 's', signingSecret: 'customer' };
    expect(slackAppCredentials(stored, connection, 'T1', env)).toBe(stored);
    expect(slackAppCredentials(stored, connection, 'T1', {})).toBe(stored);
  });

  it('supplies the instance app only while the grant holds', () => {
    const app = slackInstanceApp(env);
    if (!app) throw new Error('unconfigured');
    const stored = {
      app_owner: 'instance',
      instance_grant: slackInstanceGrant(app, connection, 'T1'),
      access_token: 'xoxb-kept',
      // Written through update_connection by a tenant admin: never used.
      signingSecret: 'planted',
    };
    expect(slackAppCredentials(stored, connection, 'T1', env)).toMatchObject({
      access_token: 'xoxb-kept',
      clientId: 'instance-client',
      clientSecret: 'instance-client-secret',
      signingSecret: 'instance-signing-secret',
    });
    for (const [creds, id, team, e] of [
      [stored, connection, 'T2', env],
      [stored, 'another-connection', 'T1', env],
      [stored, connection, undefined, env],
      [{ ...stored, instance_grant: '' }, connection, 'T1', env],
      [{ ...stored, instance_grant: 'x'.repeat(43) }, connection, 'T1', env],
      [stored, connection, 'T1', {}],
    ] as const)
      expect(() => slackAppCredentials(creds, id, team, e)).toThrow(SlackInstanceAppError);
  });
});
