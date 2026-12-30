import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createTokenClient } from '../src/client.js';
import {
  calendlyAccountGrant,
  hubSpotSignedUri,
  OAuthInstanceAppError,
  oauthAppCredentials,
  oauthInstanceApp,
  oauthInstanceGrant,
  usesOAuthInstanceApp,
  verifyHubSpotSignatureV3,
  withoutOAuthAppCredentials,
} from '../src/index.js';

const env = {
  OCMGR_HUBSPOT_APP_ID: '123456',
  OCMGR_HUBSPOT_APP_CLIENT_ID: 'instance-client',
  OCMGR_HUBSPOT_APP_CLIENT_SECRET: 'instance-client-secret',
  OCMGR_AUTH_SECRET: 'x'.repeat(40),
};
const connection = '7f1c3a52-6a3e-4c42-9a51-1d5d0e1f2a3b';
const kind = 'piece:hubspot';

describe('the instance HubSpot app', () => {
  it('is configured only when every variable is present and well formed', () => {
    expect(oauthInstanceApp(kind, env)).toMatchObject({
      appId: '123456',
      clientId: 'instance-client',
    });
    for (const name of Object.keys(env))
      expect(oauthInstanceApp(kind, { ...env, [name]: '' }), name).toBeUndefined();
    expect(oauthInstanceApp(kind, { ...env, OCMGR_AUTH_SECRET: 'short' })).toBeUndefined();
    expect(oauthInstanceApp(kind, { ...env, OCMGR_HUBSPOT_APP_ID: 'abc' })).toBeUndefined();
    expect(oauthInstanceApp('piece:salesforce', env)).toBeUndefined();
  });

  it('binds a grant to the app, the connection, the portal and the instance secret', () => {
    const app = oauthInstanceApp(kind, env);
    if (!app) throw new Error('unconfigured');
    const grant = oauthInstanceGrant(app, connection, '42');
    expect(oauthInstanceGrant(app, connection.toUpperCase(), '42')).toBe(grant);
    expect(oauthInstanceGrant(app, connection, '43')).not.toBe(grant);
    expect(oauthInstanceGrant(app, 'another-connection', '42')).not.toBe(grant);
    expect(oauthInstanceGrant({ ...app, appId: '9' }, connection, '42')).not.toBe(grant);
    const other = oauthInstanceApp(kind, { ...env, OCMGR_AUTH_SECRET: 'y'.repeat(40) });
    if (!other) throw new Error('unconfigured');
    expect(oauthInstanceGrant(other, connection, '42')).not.toBe(grant);
  });

  it('allows a separate worker to refresh only a matching HubSpot installation', () => {
    const app = oauthInstanceApp(kind, env);
    if (!app) throw new Error('unconfigured');
    const stored = {
      app_owner: 'instance',
      instance_grant: oauthInstanceGrant(app, connection, '42'),
    };
    const config = { hubspotPortalId: '42' };
    const { OCMGR_AUTH_SECRET: secret, ...client } = env;
    const key = createHmac('sha256', secret).update('ocmgr hubspot grant v1').digest('hex');
    const worker = { ...client, OCMGR_HUBSPOT_APP_GRANT_KEY: key };
    expect(oauthInstanceApp(kind, worker)).toBeUndefined();
    expect(usesOAuthInstanceApp(kind, config, stored, worker)).toBe(false);
    expect(oauthAppCredentials(kind, stored, connection, config, worker)).toMatchObject({
      clientId: client.OCMGR_HUBSPOT_APP_CLIENT_ID,
      clientSecret: client.OCMGR_HUBSPOT_APP_CLIENT_SECRET,
    });
    for (const settings of [
      client,
      { ...client, OCMGR_GOOGLE_SHEETS_APP_GRANT_KEY: key },
      { ...worker, OCMGR_AUTH_SECRET: 'short' },
      { ...worker, OCMGR_HUBSPOT_APP_GRANT_KEY: 'bad' },
      { ...worker, OCMGR_HUBSPOT_APP_GRANT_KEY: 'f'.repeat(64) },
      { ...worker, OCMGR_HUBSPOT_APP_ID: '9' },
    ])
      expect(() => oauthAppCredentials(kind, stored, connection, config, settings)).toThrow(
        OAuthInstanceAppError,
      );
    for (const [id, portal] of [
      [connection, '43'],
      ['other', '42'],
    ] as const)
      expect(() =>
        oauthAppCredentials(kind, stored, id, { hubspotPortalId: portal }, worker),
      ).toThrow(OAuthInstanceAppError);
  });

  it('keeps older grants bound to the original app, connection and portal on the session host', () => {
    const grantKey = createHmac('sha256', env.OCMGR_AUTH_SECRET)
      .update('ocmgr instance app grant v1')
      .digest();
    const stored = {
      app_owner: 'instance',
      instance_grant: oauthInstanceGrant(
        { kind, appId: env.OCMGR_HUBSPOT_APP_ID, grantKey },
        connection,
        '42',
      ),
    };
    const app = oauthInstanceApp(kind, env);
    if (!app) throw new Error('unconfigured');
    expect(app.grantKey).not.toEqual(grantKey);
    const config = { hubspotPortalId: '42' };
    expect(oauthAppCredentials(kind, stored, connection, config, env).clientId).toBe(
      'instance-client',
    );
    for (const [id, portal] of [
      [connection, '43'],
      ['other', '42'],
    ] as const)
      expect(() => oauthAppCredentials(kind, stored, id, { hubspotPortalId: portal }, env)).toThrow(
        OAuthInstanceAppError,
      );
    expect(() =>
      oauthAppCredentials(kind, stored, connection, config, {
        ...env,
        OCMGR_AUTH_SECRET: undefined,
        OCMGR_HUBSPOT_APP_GRANT_KEY: app.grantKey.toString('hex'),
      }),
    ).toThrow(OAuthInstanceAppError);
  });

  it('is used only for a connection with no app of its own, unless told otherwise', () => {
    expect(usesOAuthInstanceApp(kind, {}, {}, env)).toBe(true);
    expect(usesOAuthInstanceApp(kind, {}, { clientId: 'c', clientSecret: 's' }, env)).toBe(false);
    expect(usesOAuthInstanceApp(kind, { app: 'customer' }, {}, env)).toBe(false);
    expect(
      usesOAuthInstanceApp(kind, { app: 'instance' }, { clientId: 'c', clientSecret: 's' }, env),
    ).toBe(true);
    expect(usesOAuthInstanceApp(kind, {}, {}, {})).toBe(false);
  });

  it('supplies the client credentials only while the grant holds, and never stores them', () => {
    const app = oauthInstanceApp(kind, env);
    if (!app) throw new Error('unconfigured');
    const customer = { clientId: 'c', clientSecret: 's', refresh_token: 'r' };
    expect(oauthAppCredentials(kind, customer, connection, {}, env)).toBe(customer);
    const stored = {
      app_owner: 'instance',
      instance_grant: oauthInstanceGrant(app, connection, '42'),
      refresh_token: 'r',
    };
    const config = { hubspotPortalId: '42' };
    const effective = oauthAppCredentials(kind, stored, connection, config, env);
    expect(effective).toMatchObject({
      refresh_token: 'r',
      clientId: 'instance-client',
      clientSecret: 'instance-client-secret',
    });
    expect(withoutOAuthAppCredentials(effective)).toEqual(stored);
    expect(withoutOAuthAppCredentials(customer)).toEqual(customer);
    for (const [creds, id, conf, e] of [
      [stored, connection, { hubspotPortalId: '43' }, env],
      [stored, connection, {}, env],
      [stored, 'another-connection', config, env],
      [{ ...stored, instance_grant: '' }, connection, config, env],
      [{ ...stored, instance_grant: 'x'.repeat(43) }, connection, config, env],
      [stored, connection, config, {}],
    ] as const)
      expect(() => oauthAppCredentials(kind, creds, id, conf, e)).toThrow(OAuthInstanceAppError);
  });
});

describe("HubSpot's v3 signature", () => {
  const secret = 'instance-client-secret';
  const uri = 'https://ocmgr.example/webhooks/hubspot/app';
  const body = '[{"portalId":42}]';
  const now = 1_800_000_000_000;
  const sign = (u: string, b: string, ts: number) =>
    createHmac('sha256', secret).update(`POST${u}${b}${ts}`).digest('base64');
  const check = (over: Partial<Parameters<typeof verifyHubSpotSignatureV3>[0]>) =>
    verifyHubSpotSignatureV3({
      method: 'POST',
      uri,
      rawBody: body,
      signature: sign(uri, body, now),
      timestamp: String(now),
      clientSecret: secret,
      nowMs: now,
      ...over,
    });

  it('accepts a fresh signature over method, URI, body and timestamp', () => {
    expect(check({})).toBe(true);
    expect(check({ nowMs: now + 299_000 })).toBe(true);
  });

  it('refuses a stale timestamp, another body, another secret or a missing header', () => {
    expect(check({ nowMs: now + 301_000 })).toBe(false);
    expect(check({ rawBody: '[{"portalId":43}]' })).toBe(false);
    expect(check({ clientSecret: 'other' })).toBe(false);
    expect(check({ signature: undefined })).toBe(false);
    expect(check({ timestamp: undefined })).toBe(false);
    expect(check({ timestamp: 'soon' })).toBe(false);
  });

  it('decodes only the escapes HubSpot decodes before signing', () => {
    expect(hubSpotSignedUri('https://h/p?a=%3A%2f%40%20')).toBe('https://h/p?a=:/@%20');
  });
});

describe('the tenantless instance Typeform app', () => {
  const kind = 'piece:typeform';
  const env = {
    OCMGR_TYPEFORM_APP_CLIENT_ID: 'typeform-client-uuid',
    OCMGR_TYPEFORM_APP_CLIENT_SECRET: 'typeform-instance-secret',
    OCMGR_AUTH_SECRET: 's'.repeat(32),
  };

  it('uses the nonnumeric client ID as app ID and requires every variable', () => {
    expect(oauthInstanceApp(kind, env)).toMatchObject({
      appId: env.OCMGR_TYPEFORM_APP_CLIENT_ID,
      clientId: env.OCMGR_TYPEFORM_APP_CLIENT_ID,
      clientSecret: env.OCMGR_TYPEFORM_APP_CLIENT_SECRET,
    });
    for (const name of Object.keys(env))
      expect(oauthInstanceApp(kind, { ...env, [name]: ' ' }), name).toBeUndefined();
    expect(oauthInstanceApp(kind, { ...env, OCMGR_AUTH_SECRET: 's'.repeat(31) })).toBeUndefined();
  });

  it('signs exactly kind, app ID and connection ID without a tenant suffix', () => {
    const app = oauthInstanceApp(kind, env);
    if (!app) throw new Error('unconfigured');
    const grant = oauthInstanceGrant(app, connection);
    expect(grant).toBe(
      createHmac('sha256', app.grantKey)
        .update(`${kind}\0${app.appId}\0${connection}`)
        .digest('base64url'),
    );
    expect(oauthInstanceGrant(app, connection.toUpperCase())).toBe(grant);
    expect(oauthInstanceGrant(app, 'another-connection')).not.toBe(grant);
    expect(oauthInstanceGrant({ ...app, appId: 'another-app' }, connection)).not.toBe(grant);
    expect(oauthInstanceGrant({ ...app, kind: 'piece:hubspot' }, connection, '42')).not.toBe(grant);
    const other = oauthInstanceApp(kind, { ...env, OCMGR_AUTH_SECRET: 't'.repeat(32) });
    if (!other) throw new Error('unconfigured');
    expect(oauthInstanceGrant(other, connection)).not.toBe(grant);
  });

  it('injects credentials without a tenant and refuses a copied or tampered grant', () => {
    const app = oauthInstanceApp(kind, env);
    if (!app) throw new Error('unconfigured');
    const stored = {
      app_owner: 'instance',
      instance_grant: oauthInstanceGrant(app, connection),
      refresh_token: 'rotating-token',
    };
    const effective = oauthAppCredentials(kind, stored, connection, {}, env);
    expect(effective.clientSecret).toBe(env.OCMGR_TYPEFORM_APP_CLIENT_SECRET);
    expect(withoutOAuthAppCredentials(effective)).toEqual(stored);
    expect(oauthAppCredentials(kind, stored, connection, { form_id: 'AbCd12' }, env)).toEqual(
      effective,
    );
    for (const [credentials, id, appEnv] of [
      [stored, 'other-connection', env],
      [{ ...stored, instance_grant: 'x'.repeat(43) }, connection, env],
      [{ ...stored, instance_grant: '' }, connection, env],
      [{ ...stored, instance_grant: 'é'.repeat(43) }, connection, env],
      [stored, connection, {}],
      [stored, connection, { ...env, OCMGR_TYPEFORM_APP_CLIENT_ID: 'new-client' }],
    ] as const)
      expect(() => oauthAppCredentials(kind, credentials, id, {}, appEnv)).toThrow(
        OAuthInstanceAppError,
      );
  });

  it('keeps customer credentials and explicit customer mode on their existing path', () => {
    expect(usesOAuthInstanceApp(kind, {}, {}, env)).toBe(true);
    expect(usesOAuthInstanceApp(kind, {}, { clientId: 'own' }, env)).toBe(false);
    expect(usesOAuthInstanceApp(kind, {}, { clientSecret: 'own' }, env)).toBe(false);
    expect(usesOAuthInstanceApp(kind, { app: 'customer' }, {}, env)).toBe(false);
    const customer = { clientId: 'own', clientSecret: 'own-secret' };
    expect(oauthAppCredentials(kind, customer, connection, {}, env)).toBe(customer);
  });
});

describe('the Calendly instance app', () => {
  const kind = 'piece:calendly';
  const env = {
    OCMGR_CALENDLY_APP_CLIENT_ID: 'calendly-client-uuid',
    OCMGR_CALENDLY_APP_CLIENT_SECRET: 'calendly-client-secret',
    OCMGR_CALENDLY_APP_WEBHOOK_SIGNING_KEY: 'app-webhook-key'.repeat(3),
    OCMGR_AUTH_SECRET: 's'.repeat(32),
  };
  it('binds new grants to the authorized account and connection', () => {
    const app = oauthInstanceApp(kind, env);
    if (!app) throw new Error('Fixture app is missing');
    const config = {
      user: 'https://api.calendly.com/users/U-1',
      organization: 'https://api.calendly.com/organizations/O-1',
    };
    const grant = calendlyAccountGrant(app, connection, config);
    if (!grant) throw new Error('Fixture account is missing');
    const credentials = { instance_grant: grant, app_owner: 'instance' };
    expect(oauthAppCredentials(kind, credentials, connection, config, env).clientId).toBe(
      app.clientId,
    );
    for (const update of [
      { user: 'https://api.calendly.com/users/U-2' },
      { organization: 'https://api.calendly.com/organizations/O-2' },
    ]) {
      expect(() =>
        oauthAppCredentials(kind, credentials, connection, { ...config, ...update }, env),
      ).toThrow(OAuthInstanceAppError);
    }
    expect(() => oauthAppCredentials(kind, credentials, 'another-connection', config, env)).toThrow(
      OAuthInstanceAppError,
    );
  });
  it('requires all three variables without using the signing key as app identity or token credentials', () => {
    const app = oauthInstanceApp(kind, env);
    if (!app) throw new Error('unconfigured');
    expect(app.appId).toBe(env.OCMGR_CALENDLY_APP_CLIENT_ID);
    for (const name of Object.keys(env))
      expect(oauthInstanceApp(kind, { ...env, [name]: '' })).toBeUndefined();
    const credentials = {
      app_owner: 'instance',
      instance_grant: oauthInstanceGrant(app, connection),
    };
    expect(oauthAppCredentials(kind, credentials, connection, {}, env)).toEqual({
      ...credentials,
      clientId: env.OCMGR_CALENDLY_APP_CLIENT_ID,
      clientSecret: env.OCMGR_CALENDLY_APP_CLIENT_SECRET,
    });
    expect(
      oauthAppCredentials(
        kind,
        credentials,
        connection,
        {},
        {
          ...env,
          OCMGR_CALENDLY_APP_WEBHOOK_SIGNING_KEY: 'rotated-key'.repeat(4),
        },
      ).clientId,
    ).toBe(app.clientId);
    expect(usesOAuthInstanceApp(kind, {}, {}, env)).toBe(true);
    expect(
      usesOAuthInstanceApp(kind, { app: 'instance' }, { ...credentials, apiKey: 'personal' }, env),
    ).toBe(false);
  });
});

describe.each([
  ['piece:typeform', 'typeform', 'OCMGR_TYPEFORM_APP'],
  ['piece:calendly', 'calendly', 'OCMGR_CALENDLY_APP'],
] as const)('%s on a separate pieces worker', (kind, name, prefix) => {
  const secret = 's'.repeat(32);
  const client = {
    [`${prefix}_CLIENT_ID`]: 'shared-client',
    [`${prefix}_CLIENT_SECRET`]: 'shared-secret',
  };
  const web = {
    ...client,
    OCMGR_CALENDLY_APP_WEBHOOK_SIGNING_KEY: 'app-webhook-key'.repeat(3),
    OCMGR_AUTH_SECRET: secret,
  };
  const config = {
    user: 'https://api.calendly.com/users/U-1',
    organization: 'https://api.calendly.com/organizations/O-1',
  };
  const key = createHmac('sha256', secret).update(`ocmgr ${name} grant v1`).digest('hex');
  const worker = { ...client, [`${prefix}_GRANT_KEY`]: key };
  const grant = (grantKey?: Buffer) => {
    const app = oauthInstanceApp(kind, web);
    if (!app) throw new Error('unconfigured');
    const signed = grantKey ? { ...app, grantKey } : app;
    const instance_grant =
      kind === 'piece:calendly'
        ? calendlyAccountGrant(signed, connection, config)
        : oauthInstanceGrant(signed, connection);
    if (!instance_grant) throw new Error('Fixture account is missing');
    return { app_owner: 'instance', instance_grant };
  };

  it('refreshes a web-issued grant with its own key and no session or webhook secret', () => {
    const stored = grant();
    expect(oauthInstanceApp(kind, worker)).toBeUndefined();
    expect(usesOAuthInstanceApp(kind, config, stored, worker)).toBe(false);
    expect(oauthAppCredentials(kind, stored, connection, config, worker)).toMatchObject({
      clientId: 'shared-client',
      clientSecret: 'shared-secret',
    });
    expect(() => oauthAppCredentials(kind, stored, 'other', config, worker)).toThrow(
      OAuthInstanceAppError,
    );
    for (const settings of [
      client,
      { ...client, OCMGR_HUBSPOT_APP_GRANT_KEY: key, OCMGR_GOOGLE_SHEETS_APP_GRANT_KEY: key },
      { ...worker, OCMGR_AUTH_SECRET: 'short' },
      { ...worker, [`${prefix}_GRANT_KEY`]: 'bad' },
      { ...worker, [`${prefix}_GRANT_KEY`]: 'f'.repeat(64) },
      { ...worker, [`${prefix}_CLIENT_ID`]: 'another-client' },
      { ...worker, [`${prefix}_CLIENT_SECRET`]: '' },
    ])
      expect(() => oauthAppCredentials(kind, stored, connection, config, settings)).toThrow(
        OAuthInstanceAppError,
      );
  });

  it('keeps grants signed with the older shared key on the session host only', () => {
    const stored = grant(
      createHmac('sha256', secret).update('ocmgr instance app grant v1').digest(),
    );
    expect(stored.instance_grant).not.toBe(grant().instance_grant);
    expect(oauthAppCredentials(kind, stored, connection, config, web).clientId).toBe(
      'shared-client',
    );
    expect(() => oauthAppCredentials(kind, stored, 'other', config, web)).toThrow(
      OAuthInstanceAppError,
    );
    expect(() => oauthAppCredentials(kind, stored, connection, config, worker)).toThrow(
      OAuthInstanceAppError,
    );
  });
});

describe('the instance Google Sheets app', () => {
  const kind = 'piece:google-sheets';
  const env = {
    OCMGR_GOOGLE_SHEETS_APP_CLIENT_ID: '1234-abc.apps.googleusercontent.com',
    OCMGR_GOOGLE_SHEETS_APP_CLIENT_SECRET: 'GOCSPX-instance-secret',
    OCMGR_AUTH_SECRET: 'g'.repeat(32),
  };

  it('binds the grant to the kind, client ID and connection across secret rotations', () => {
    const app = oauthInstanceApp(kind, env);
    if (!app) throw new Error('unconfigured');
    expect(app).toMatchObject({
      appId: env.OCMGR_GOOGLE_SHEETS_APP_CLIENT_ID,
      clientSecret: env.OCMGR_GOOGLE_SHEETS_APP_CLIENT_SECRET,
    });
    for (const name of Object.keys(env))
      expect(oauthInstanceApp(kind, { ...env, [name]: '' }), name).toBeUndefined();
    const stored = { app_owner: 'instance', instance_grant: oauthInstanceGrant(app, connection) };
    expect(oauthAppCredentials(kind, stored, connection, {}, env).clientId).toBe(
      env.OCMGR_GOOGLE_SHEETS_APP_CLIENT_ID,
    );
    expect(() => oauthAppCredentials(kind, stored, 'other-connection', {}, env)).toThrow(
      OAuthInstanceAppError,
    );
    const otherGrant = oauthInstanceGrant({ ...app, kind: 'piece:typeform' }, connection);
    expect(() =>
      oauthAppCredentials(kind, { ...stored, instance_grant: otherGrant }, connection, {}, env),
    ).toThrow(OAuthInstanceAppError);
    expect(() =>
      oauthAppCredentials(
        kind,
        stored,
        connection,
        {},
        { ...env, OCMGR_GOOGLE_SHEETS_APP_CLIENT_ID: 'changed' },
      ),
    ).toThrow(OAuthInstanceAppError);
    expect(
      oauthAppCredentials(
        kind,
        stored,
        connection,
        {},
        { ...env, OCMGR_GOOGLE_SHEETS_APP_CLIENT_SECRET: 'rotated' },
      ).clientSecret,
    ).toBe('rotated');
  });

  it('allows a separate delivery host to refresh Sheets only, without a session secret', () => {
    const app = oauthInstanceApp(kind, env);
    if (!app) throw new Error('unconfigured');
    const credentials = {
      app_owner: 'instance',
      instance_grant: oauthInstanceGrant(app, connection),
    };
    const worker = {
      ...env,
      OCMGR_AUTH_SECRET: undefined,
      OCMGR_GOOGLE_SHEETS_APP_GRANT_KEY: app.grantKey.toString('hex'),
      OCMGR_TYPEFORM_APP_CLIENT_ID: app.clientId,
      OCMGR_TYPEFORM_APP_CLIENT_SECRET: app.clientSecret,
    };
    expect(oauthInstanceApp(kind, worker)).toBeUndefined();
    expect(oauthAppCredentials(kind, credentials, connection, {}, worker).clientId).toBe(
      app.clientId,
    );
    expect(() =>
      oauthAppCredentials(
        kind,
        credentials,
        connection,
        {},
        {
          ...worker,
          OCMGR_GOOGLE_SHEETS_APP_GRANT_KEY: 'f'.repeat(64),
        },
      ),
    ).toThrow(OAuthInstanceAppError);
    const typeform = oauthInstanceApp('piece:typeform', {
      ...worker,
      OCMGR_AUTH_SECRET: env.OCMGR_AUTH_SECRET,
    });
    if (!typeform) throw new Error('unconfigured');
    expect(typeform.grantKey).not.toEqual(app.grantKey);
    expect(() =>
      oauthAppCredentials(
        'piece:typeform',
        {
          ...credentials,
          instance_grant: oauthInstanceGrant(typeform, connection),
        },
        connection,
        {},
        worker,
      ),
    ).toThrow(OAuthInstanceAppError);
  });

  it('leaves a connection with its own Google client on that client', () => {
    expect(usesOAuthInstanceApp(kind, {}, {}, env)).toBe(true);
    expect(usesOAuthInstanceApp(kind, {}, { clientId: 'own', clientSecret: 's' }, env)).toBe(false);
    expect(usesOAuthInstanceApp(kind, {}, {}, {})).toBe(false);
    expect(usesOAuthInstanceApp(kind, { app: 'customer' }, {}, env)).toBe(false);
  });

  it.each(['valid', 'forged', 'copied', 'rotated', 'customer-mode', 'customer'])(
    'refreshes Google tokens with the correct client for %s credentials',
    async (variant) => {
      const app = oauthInstanceApp(kind, env);
      if (!app) throw new Error('unconfigured');
      let stored: Record<string, string> = {
        access_token: 'expired',
        expires_at: new Date(0).toISOString(),
        refresh_token: 'consent-refresh',
        app_owner: 'instance',
        instance_grant: oauthInstanceGrant(app, connection),
        // Writable client fields cannot override the validated instance app.
        clientId: 'customer-client',
        clientSecret: 'customer-secret',
      };
      if (variant === 'forged') stored.instance_grant = 'x'.repeat(43);
      if (variant === 'customer') {
        delete stored.app_owner;
        delete stored.instance_grant;
      }
      const grant = stored.instance_grant;
      const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
        const body = new URLSearchParams(String(init?.body));
        expect(body.get('grant_type')).toBe('refresh_token');
        expect(body.get('refresh_token')).toBe('consent-refresh');
        expect(body.get('client_id')).toBe(
          variant === 'customer' ? 'customer-client' : app.clientId,
        );
        expect(body.get('client_secret')).toBe(
          variant === 'customer' ? 'customer-secret' : app.clientSecret,
        );
        return Response.json({ access_token: 'fresh', expires_in: 3600 });
      });
      const write = vi.fn(async (_tx: object, _id: string, minted: Record<string, string>) => {
        stored = withoutOAuthAppCredentials(minted);
      });
      const token = createTokenClient({
        lock: async () => {},
        read: async () =>
          oauthAppCredentials(
            kind,
            stored,
            variant === 'copied' ? 'other-connection' : connection,
            variant === 'customer-mode' ? { app: 'customer' } : {},
            variant === 'rotated' ? { ...env, OCMGR_GOOGLE_SHEETS_APP_CLIENT_ID: 'new' } : env,
          ),
        write,
        needsReauth: async () => {},
      }).tokenFor(
        {},
        connection,
        {
          kind: 'oauth2',
          authorizeUrl: 'https://accounts.google.com/o/oauth2/auth',
          tokenUrl: 'https://oauth2.googleapis.com/token',
          scopes: ['https://www.googleapis.com/auth/drive.file'],
          pkce: 'S256',
          tokenAuth: 'body',
          refresh: 'standard',
        },
        { fetch },
      );
      if (variant !== 'valid' && variant !== 'customer') {
        await expect(token).rejects.toThrow(OAuthInstanceAppError);
        expect(fetch).not.toHaveBeenCalled();
        expect(write).not.toHaveBeenCalled();
        return;
      }
      await expect(token).resolves.toBe('fresh');
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(stored.refresh_token).toBe('consent-refresh');
      expect(stored.instance_grant).toBe(grant);
      expect(stored.app_owner).toBe(variant === 'customer' ? undefined : 'instance');
      expect(JSON.stringify(stored)).not.toContain(app.clientSecret);
      expect(stored.clientSecret).toBe(variant === 'customer' ? 'customer-secret' : undefined);
    },
  );
});
