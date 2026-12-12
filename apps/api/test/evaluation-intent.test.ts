import type { TenantDb } from '@ocmgr/db';
import { TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { Hono } from 'hono';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { toApiError } from '../src/errors.js';
import type { ApiEnv, Principal } from '../src/principal.js';
import { RateLimiter } from '../src/rate-limit.js';
import { v1Router } from '../src/v1/router.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

const origin = 'https://ocmgr.test';
const id = '00000000-0000-4000-8000-000000000001';
const evaluations = [
  ['list_discovered_targets', `/connections/${id}/discover`, 'source discovery read'],
  ['evaluate_judgment', '/match/judgment-eval', 'judgment provider evaluation'],
  [
    'evaluate_tone',
    `/activity/tone-eval?${new URLSearchParams({
      connection: id,
      labels: JSON.stringify([{ event_id: id, label: 'neutral' }]),
    })}`,
    'tone provider evaluation',
  ],
] as const;

function appFor(kind: 'session' | 'api_key') {
  const principal: Principal =
    kind === 'session'
      ? {
          kind,
          workspaceId: id,
          scopes: ['admin'],
          userId: id,
          email: 'owner@example.test',
          name: 'Owner',
          role: 'owner',
        }
      : {
          kind,
          purpose: 'integration',
          workspaceId: id,
          scopes: ['admin'],
          keyId: id,
          keyName: 'admin',
        };
  const app = new Hono<ApiEnv>();
  app.onError((error, c) => {
    const mapped = toApiError(error);
    return c.json({ message: mapped.message }, mapped.status);
  });
  app.use('*', async (c, next) => {
    c.set('principal', principal);
    await next();
  });
  app.route('/v1', v1Router({ db: {} as TenantDb, publicUrl: origin, limiter: new RateLimiter() }));
  return app;
}

afterEach(() => vi.restoreAllMocks());

it('refuses malformed tone labels as caller input before contacting the provider', async () => {
  const evaluate = vi.spyOn(TOOL_DEFINITIONS.evaluate_tone, 'handler');
  const response = await appFor('api_key').request(
    `/v1/activity/tone-eval?${new URLSearchParams({ connection: id, labels: '[' })}`,
  );
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({
    message: 'labels must be a JSON array of event_id,label objects',
  });
  expect(evaluate).not.toHaveBeenCalled();
});

describe.each(evaluations)('%s browser intent', (name, path, what) => {
  it.each([
    { origin: 'https://attacker.test' },
    { origin: 'https://blog.ocmgr.test' },
    { 'sec-fetch-site': 'cross-site' },
    { 'sec-fetch-site': 'same-site' },
    {},
  ])('rejects ambient owner cookies with headers %j before evaluation', async (headers) => {
    const evaluate = vi.spyOn(TOOL_DEFINITIONS[name], 'handler');
    const response = await appFor('session').request(`/v1${path}`, {
      headers: { ...headers, 'x-ocmgr-evaluation-intent': 'evaluate' },
    });
    expect(response.status).toBe(403);
    expect(evaluate).not.toHaveBeenCalled();
  });

  it.each([{ origin }, { 'sec-fetch-site': 'same-origin' }])(
    'allows an intentional same-origin evaluation with headers %j',
    async (headers) => {
      const evaluate = vi.spyOn(TOOL_DEFINITIONS[name], 'handler').mockResolvedValue({} as never);
      const response = await appFor('session').request(`/v1${path}`, {
        headers: { ...headers, 'x-ocmgr-evaluation-intent': 'evaluate' },
      });
      expect(response.status, await response.clone().text()).toBe(200);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(evaluate).toHaveBeenCalledOnce();
    },
  );

  it.each([undefined, 'true'])(
    'refuses missing or invalid explicit intent (%s)',
    async (intent) => {
      const evaluate = vi.spyOn(TOOL_DEFINITIONS[name], 'handler').mockResolvedValue({} as never);
      const response = await appFor('session').request(`/v1${path}`, {
        headers: {
          'sec-fetch-site': 'same-origin',
          ...(intent === undefined ? {} : { 'x-ocmgr-evaluation-intent': intent }),
        },
      });
      expect(response.status).toBe(403);
      // Each route names what it would do: a Slack channel listing is not an
      // "evaluation".
      expect(((await response.json()) as { message: string }).message).toBe(
        `a browser ${what} requires explicit intent`,
      );
      expect(evaluate).not.toHaveBeenCalled();
    },
  );

  it('allows an explicitly authenticated API client without browser headers', async () => {
    const evaluate = vi.spyOn(TOOL_DEFINITIONS[name], 'handler').mockResolvedValue({} as never);
    expect((await appFor('api_key').request(`/v1${path}`)).status).toBe(200);
    expect(evaluate).toHaveBeenCalledOnce();
  });

  it('never evaluates a HEAD metadata probe', async () => {
    const evaluate = vi.spyOn(TOOL_DEFINITIONS[name], 'handler');
    const response = await appFor('api_key').request(`/v1${path}`, { method: 'HEAD' });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET');
    expect(evaluate).not.toHaveBeenCalled();
  });
});

describe.skipIf(databaseUrl() === null)('evaluation intent with a real owner session', () => {
  let h: ApiHarness;
  let cookies: string[];
  beforeAll(async () => {
    h = await apiHarness({ auth: true });
    if (!h.signIn) throw new Error('Expected an authenticated harness');
    cookies = await h.signIn('owner@evaluation-intent.example');
  });
  afterAll(async () => h.close());

  it.each(evaluations)('a passive same-origin image cannot invoke %s', async (name, path) => {
    const evaluate = vi.spyOn(TOOL_DEFINITIONS[name], 'handler').mockResolvedValue({} as never);
    // PhotoCell can render a source-chosen URL on this app's own public host.
    // No Origin on an image GET; Fetch Metadata still says same-origin.
    const response = await h.request(`/v1${path}`, {
      cookies,
      origin: null,
      headers: {
        'sec-fetch-site': 'same-origin',
        'sec-fetch-dest': 'image',
        'sec-fetch-mode': 'no-cors',
      },
    });
    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(evaluate).not.toHaveBeenCalled();
  });

  it.each(evaluations)(
    'explicit owner fetch and bearer clients can invoke %s',
    async (name, path) => {
      const evaluate = vi.spyOn(TOOL_DEFINITIONS[name], 'handler').mockResolvedValue({} as never);
      const browser = await h.request(`/v1${path}`, {
        cookies,
        origin: null,
        headers: {
          'sec-fetch-site': 'same-origin',
          'sec-fetch-dest': 'empty',
          'x-ocmgr-evaluation-intent': 'evaluate',
        },
      });
      expect(browser.status).toBe(200);
      expect(browser.headers.get('cache-control')).toBe('private, no-store');
      expect((await h.request(`/v1${path}`, { token: h.adminToken, origin: null })).status).toBe(
        200,
      );
      expect(evaluate).toHaveBeenCalledTimes(2);
    },
  );
});
