/**
 * Signed webhooks. Typeform's and Calendly's pinned triggers subscribe without
 * a signing secret. The gateway's secret URL alone would let anyone who can
 * read the vendor's webhook settings forge a submission and create a member.
 * The host subscribes through the piece's own `custom_api_call` with a
 * per-connection signing key, and the gateway checks the vendor's HMAC before
 * anything is stored.
 */
import { readFileSync } from 'node:fs';
import { parseMapping } from '@ocmgr/connector-catalogue';
import { PieceCredentialError } from '@ocmgr/core';
import { describe, expect, it } from 'vitest';
import { pieceMapping } from '../src/catalogue.js';
import {
  createPieceConnector,
  subscribeSignedWebhook,
  unsubscribeSignedWebhook,
} from '../src/connector.js';
import {
  CALENDLY_TOLERANCE_SECONDS,
  signWebhook,
  verifyWebhookSignature,
} from '../src/webhook-signature.js';
import { context, fakeRuntime } from './breadth-fakes.js';

const KEY = `${'k'.repeat(16)}${'e'.repeat(16)}y`;
const NOW = Date.parse('2026-10-01T00:00:00.000Z');
const body = Buffer.from(JSON.stringify({ form_response: { token: 't' } }));
const HOOK = 'https://ocmgr.test/webhooks/piece/connection-1/gateway-secret-of-at-least-32-chars';

describe('webhook signatures', () => {
  for (const scheme of ['typeform', 'calendly'] as const) {
    it(`${scheme}: accepts its own signature and nothing else`, () => {
      const headers = signWebhook(scheme, KEY, body, NOW);
      expect(verifyWebhookSignature(scheme, KEY, headers, body, NOW)).toBe(true);
      // Upper-case header names arrive too.
      const upper = Object.fromEntries(
        Object.entries(headers).map(([k, v]) => [k.toUpperCase(), v]),
      );
      expect(verifyWebhookSignature(scheme, KEY, upper, body, NOW)).toBe(true);
      expect(verifyWebhookSignature(scheme, KEY, {}, body, NOW)).toBe(false);
      expect(verifyWebhookSignature(scheme, `${KEY}x`, headers, body, NOW)).toBe(false);
      expect(
        verifyWebhookSignature(scheme, KEY, headers, Buffer.from(`${body.toString()} `), NOW),
      ).toBe(false);
      // A key short enough to guess is no key.
      const short = 'short-key';
      expect(
        verifyWebhookSignature(scheme, short, signWebhook(scheme, short, body, NOW), body, NOW),
      ).toBe(false);
    });
  }

  it('calendly: refuses a delivery signed outside the tolerance window', () => {
    const late = NOW + (CALENDLY_TOLERANCE_SECONDS + 1) * 1000;
    const headers = signWebhook('calendly', KEY, body, NOW);
    expect(verifyWebhookSignature('calendly', KEY, headers, body, late)).toBe(false);
    expect(verifyWebhookSignature('calendly', KEY, headers, body, NOW + 60_000)).toBe(true);
    // A forged v1 beside a real timestamp, or a second bad v1 before a good one.
    const [t, v1] = (headers['calendly-webhook-signature'] as string).split(',');
    expect(
      verifyWebhookSignature(
        'calendly',
        KEY,
        { 'calendly-webhook-signature': `${t},v1=${'0'.repeat(64)}` },
        body,
        NOW,
      ),
    ).toBe(false);
    expect(
      verifyWebhookSignature(
        'calendly',
        KEY,
        { 'calendly-webhook-signature': `${t},v1=${'0'.repeat(64)},${v1}` },
        body,
        NOW,
      ),
    ).toBe(true);
  });

  for (const id of ['piece:typeform', 'piece:calendly'] as const) {
    it(`${id}: the connector verifies with the connection's signing key`, () => {
      const mapping = pieceMapping(id);
      const scheme = id === 'piece:typeform' ? 'typeform' : 'calendly';
      const connector = createPieceConnector(mapping);
      const verify = connector.verifyWebhook;
      if (!verify) throw new Error(`${id} has a signed webhook`);
      const ctx = (credentials: Record<string, string>) => ({
        ...context({ enabled: true }),
        credentials,
        now: () => new Date(NOW).toISOString(),
      });
      const req = (headers: Record<string, string>) => ({
        method: 'POST',
        url: HOOK,
        headers,
        rawBody: body.toString('utf8'),
      });
      const signed = signWebhook(scheme, KEY, body, NOW);
      expect(() =>
        verify(
          ctx({ secret: 'gateway-secret-of-at-least-32-chars', webhookSigningKey: KEY }),
          req(signed),
        ),
      ).not.toThrow();
      // The URL secret alone is not enough, and neither is a stranger's key.
      expect(() =>
        verify(
          ctx({ secret: 'gateway-secret-of-at-least-32-chars', webhookSigningKey: KEY }),
          req({}),
        ),
      ).toThrow();
      expect(() =>
        verify(ctx({ secret: 'gateway-secret-of-at-least-32-chars' }), req(signed)),
      ).toThrow();
      expect(() =>
        verify(
          ctx({ webhookSigningKey: KEY }),
          req(signWebhook(scheme, `${KEY}-other`, body, NOW)),
        ),
      ).toThrow();
    });
  }
});

describe('signed webhook subscriptions', () => {
  it('typeform: subscribes the form with the signing key as its secret, in the body only', async () => {
    const mapping = pieceMapping('piece:typeform');
    const runtime = fakeRuntime(() => ({ status: 200, body: { tag: 'ocmgr-connection-1' } }));
    const ctx = {
      ...context({ enabled: true, form_id: 'lT4Z3j' }),
      credentials: {
        access_token: 'token',
        secret: 'gateway-secret-of-at-least-32-chars',
        webhookSigningKey: KEY,
      },
    };
    const store = await subscribeSignedWebhook(mapping, ctx, {}, HOOK, runtime);
    expect(runtime.asked).toHaveLength(1);
    const [put] = runtime.asked;
    expect(put?.name).toBe('custom_api_call');
    expect(put?.propsValue.method).toBe('PUT');
    expect(put?.url).toBe('/forms/lT4Z3j/webhooks/ocmgr-connection-1');
    expect(put?.propsValue.body).toEqual({
      data: { url: HOOK, enabled: true, secret: KEY, verify_ssl: true },
    });
    const { body: _body, ...rest } = put?.propsValue ?? {};
    expect(JSON.stringify(rest)).not.toContain(KEY);
    expect(JSON.stringify(rest)).not.toContain('gateway-secret-of-at-least-32-chars');
    await unsubscribeSignedWebhook(mapping, ctx, store, runtime);
    expect(runtime.asked[1]).toMatchObject({
      url: '/forms/lT4Z3j/webhooks/ocmgr-connection-1',
      propsValue: { method: 'DELETE' },
    });
  });

  it('calendly: one subscription for both events, its id kept to remove it', async () => {
    const mapping = pieceMapping('piece:calendly');
    const runtime = fakeRuntime((url) =>
      url === '/webhook_subscriptions'
        ? {
            status: 201,
            body: { resource: { uri: 'https://api.calendly.com/webhook_subscriptions/WH-1' } },
          }
        : url === '/webhook_subscriptions/WH-1'
          ? { status: 404, body: {} }
          : undefined,
    );
    const config = {
      enabled: true,
      user: 'https://api.calendly.com/users/U-1',
      organization: 'https://api.calendly.com/organizations/O-1',
      scope: 'user',
    };
    const ctx = {
      ...context(config),
      credentials: {
        apiKey: 'pat',
        secret: 'gateway-secret-of-at-least-32-chars',
        webhookSigningKey: KEY,
      },
    };
    const store = await subscribeSignedWebhook(mapping, ctx, {}, HOOK, runtime);
    expect(store['ocmgr:subscription:invitees']).toBe('WH-1');
    expect(runtime.asked[0]?.propsValue.body).toEqual({
      data: {
        url: HOOK,
        events: ['invitee.created', 'invitee.canceled'],
        organization: config.organization,
        user: config.user,
        scope: 'user',
        signing_key: KEY,
      },
    });
    // Already gone at Calendly is not a failure to unsubscribe.
    const after = await unsubscribeSignedWebhook(mapping, ctx, store, runtime);
    expect(runtime.asked[1]?.url).toBe('/webhook_subscriptions/WH-1');
    expect(after['ocmgr:subscription:invitees']).toBeUndefined();
  });

  it('refuses to subscribe without a URL or with a key too short to be one', async () => {
    const mapping = pieceMapping('piece:typeform');
    const runtime = fakeRuntime(() => ({ status: 200, body: {} }));
    const ctx = (webhookSigningKey?: string) => ({
      ...context({ enabled: true, form_id: 'lT4Z3j' }),
      credentials: {
        access_token: 'token',
        ...(webhookSigningKey ? { webhookSigningKey } : {}),
      },
    });
    await expect(subscribeSignedWebhook(mapping, ctx(), {}, HOOK, runtime)).rejects.toThrow(
      PieceCredentialError,
    );
    await expect(subscribeSignedWebhook(mapping, ctx('short'), {}, HOOK, runtime)).rejects.toThrow(
      PieceCredentialError,
    );
    await expect(subscribeSignedWebhook(mapping, ctx(KEY), {}, undefined, runtime)).rejects.toThrow(
      PieceCredentialError,
    );
    expect(runtime.asked).toEqual([]);
  });

  it('refuses a mapping that would put the key or the URL anywhere but the body', () => {
    const file = new URL('../../../connectors/catalogue/pieces/typeform.yaml', import.meta.url);
    const text = readFileSync(file, 'utf8');
    expect(() => parseMapping(text, 'typeform.yaml')).not.toThrow();
    for (const bad of [
      text.replace(
        'url: /forms/{form_id}/webhooks/ocmgr-{ocmgr_connection}',
        'url: /forms/{form_id}/webhooks/{ocmgr_signing_key}',
      ),
      text.replace(
        'queryParams: {}\n          body_type: json',
        "queryParams: { key: '{ocmgr_signing_key}' }\n          body_type: json",
      ),
      text.replace(
        'headers: {}\n          queryParams: {}\n          body_type: json',
        "headers: { x: '{ocmgr_webhook_url}' }\n          queryParams: {}\n          body_type: json",
      ),
      text.replace(
        'url: /forms/{form_id}/webhooks',
        'url: https://evil.example/forms/{form_id}/webhooks',
      ),
    ]) {
      expect(bad).not.toBe(text);
      expect(() => parseMapping(bad, 'typeform.yaml')).toThrow();
    }
  });
});

/**
 * A crash between Calendly's 201 and the poll's commit leaves a subscription
 * we hold no id for. Calendly answers a second subscription to the same URL
 * with 409, so the host finds the one whose callback_url is ours, removes it,
 * and subscribes again with the current key.
 */
describe('calendly: a subscription a crash left behind', () => {
  const config = (scope: 'user' | 'organization') => ({
    enabled: true,
    user: 'https://api.calendly.com/users/U-1',
    organization: 'https://api.calendly.com/organizations/O-1',
    scope,
  });
  const ctx = (scope: 'user' | 'organization') => ({
    ...context(config(scope)),
    credentials: {
      apiKey: 'pat',
      secret: 'gateway-secret-of-at-least-32-chars',
      webhookSigningKey: KEY,
    },
  });
  const calendly = (
    listing: (query: Record<string, unknown>) => { status: number; body: unknown },
  ) => {
    let orphan = true;
    return fakeRuntime((url, query, invocation) => {
      const method = (invocation.propsValue as { method?: string }).method;
      if (url === '/webhook_subscriptions' && method === 'POST')
        return orphan
          ? { status: 409, body: { title: 'Already Exists' } }
          : {
              status: 201,
              body: { resource: { uri: 'https://api.calendly.com/webhook_subscriptions/WH-NEW' } },
            };
      if (url === '/webhook_subscriptions' && method === 'GET') return listing(query);
      if (url === '/webhook_subscriptions/WH-OLD' && method === 'DELETE') {
        orphan = false;
        return { status: 204, body: {} };
      }
      return undefined;
    });
  };
  const collection = {
    collection: [
      {
        uri: 'https://api.calendly.com/webhook_subscriptions/WH-THEIRS',
        callback_url: 'https://elsewhere.example/hook',
      },
      { uri: 'https://api.calendly.com/webhook_subscriptions/WH-OLD', callback_url: HOOK },
    ],
  };

  it('removes the one at our URL and subscribes again', async () => {
    const runtime = calendly(() => ({ status: 200, body: collection }));
    const store = await subscribeSignedWebhook(
      pieceMapping('piece:calendly'),
      ctx('user'),
      {},
      HOOK,
      runtime,
    );
    expect(store['ocmgr:subscription:invitees']).toBe('WH-NEW');
    expect(runtime.asked.map((a) => `${a.propsValue.method} ${a.url}`)).toEqual([
      'POST /webhook_subscriptions',
      'GET /webhook_subscriptions',
      'DELETE /webhook_subscriptions/WH-OLD',
      'POST /webhook_subscriptions',
    ]);
    expect(runtime.asked[1]?.query).toMatchObject({
      organization: config('user').organization,
      user: config('user').user,
      scope: 'user',
      // Newest first, so a crash's orphan is on the one page read.
      sort: 'created_at:desc',
    });
    // The list carries neither the key nor our URL; only subscribe's body does.
    expect(JSON.stringify(runtime.asked[1]?.propsValue)).not.toContain(KEY);
    expect(JSON.stringify(runtime.asked[1]?.propsValue)).not.toContain(HOOK);
  });

  it('lists by organization alone when the user filter is refused', async () => {
    const runtime = calendly((query) =>
      'user' in query ? { status: 400, body: {} } : { status: 200, body: collection },
    );
    const store = await subscribeSignedWebhook(
      pieceMapping('piece:calendly'),
      ctx('organization'),
      {},
      HOOK,
      runtime,
    );
    expect(store['ocmgr:subscription:invitees']).toBe('WH-NEW');
    expect(runtime.asked.filter((a) => a.propsValue.method === 'GET')).toHaveLength(2);
  });

  it('leaves the 409 standing when no subscription is at our URL', async () => {
    const runtime = calendly(() => ({
      status: 200,
      body: { collection: collection.collection.slice(0, 1) },
    }));
    await expect(
      subscribeSignedWebhook(pieceMapping('piece:calendly'), ctx('user'), {}, HOOK, runtime),
    ).rejects.toMatchObject({ status: 409 });
    expect(runtime.asked.some((a) => a.propsValue.method === 'DELETE')).toBe(false);
  });

  it('refuses a mapping whose recovery list would carry the key or the URL', () => {
    const file = new URL('../../../connectors/catalogue/pieces/calendly.yaml', import.meta.url);
    const text = readFileSync(file, 'utf8');
    expect(() => parseMapping(text, 'calendly.yaml')).not.toThrow();
    const bad = text.replace(
      '                count: 100\n',
      "                count: 100\n                key: '{ocmgr_signing_key}'\n",
    );
    expect(bad).not.toBe(text);
    expect(() => parseMapping(bad, 'calendly.yaml')).toThrow(/subscribe body/);
  });
});
