import { configureEgress } from '@ocmgr/engine';
import { afterEach, expect, it, vi } from 'vitest';
import {
  agentAuthCheck,
  billingPolarCheck,
  cookieSecurityCheck,
  githubTokenCheck,
  outpostCheck,
  publicUrlCheck,
  slackTokenCheck,
  trustedProxyCheck,
} from '../src/doctor/checks.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each([
  ['healthy', 200, '{"status":"ok","database":"ok"}', true],
  ['database missing', 200, '{"status":"ok"}', false],
  ['database unhealthy', 200, '{"status":"ok","database":"unreachable"}', false],
  ['application unhealthy', 200, '{"status":"error","database":"ok"}', false],
  ['invalid JSON', 200, '<html>Maintenance</html>', false],
  ['accepted', 202, '{"status":"ok","database":"ok"}', false],
  ['redirect to healthy application', 302, '', false],
] as const)(
  'checks health at the configured public origin (%s)',
  async (_name, status, body, ok) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      if (status === 302) {
        if (init?.redirect === 'manual')
          return Response.redirect('https://other.example/healthz', 302);
        return Response.json({ status: 'ok', database: 'ok' });
      }
      return new Response(body, { status });
    });
    vi.stubGlobal('fetch', fetch);
    const result = await publicUrlCheck({ OCMGR_PUBLIC_URL: 'https://community.example/' });
    expect(fetch).toHaveBeenCalledWith('https://community.example/healthz', expect.anything());
    expect(result).toMatchObject({ name: 'public_url', ok, status: ok ? 'ok' : 'failed' });
  },
);

it.each(['health', 'metadata', 'keys'] as const)(
  'keeps the doctor deadline active while the %s response body stalls',
  async (stage) => {
    vi.useFakeTimers();
    // AbortSignal.timeout uses native timers; give both timeout mechanisms the
    // same deterministic clock.
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new Error('request deadline')), ms);
      return controller.signal;
    });
    let bodySignal: AbortSignal | null | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input, init) => {
        if (stage === 'keys' && String(input).includes('oauth-authorization-server'))
          return Response.json({
            issuer: 'https://community.example',
            jwks_uri: 'https://community.example/auth/jwks',
          });
        bodySignal = init?.signal;
        if (!bodySignal) throw new Error('doctor supplied no request signal');
        const signal = bodySignal;
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{'));
              signal.addEventListener('abort', () => controller.error(signal.reason), {
                once: true,
              });
            },
          }),
        );
      }),
    );
    const env = { OCMGR_PUBLIC_URL: 'https://community.example', OCMGR_AUTH_SECRET: 'configured' };
    const check = stage === 'health' ? publicUrlCheck(env) : agentAuthCheck(env);
    await vi.advanceTimersByTimeAsync(10_001);
    expect(await Promise.race([check, Promise.resolve('still pending')])).toMatchObject({
      status: 'failed',
      ok: false,
    });
    expect(bodySignal?.aborted).toBe(true);
  },
);

it.each([
  'https://community.example/prefix?key=fixture-private',
  'https://operator:fixture-private@community.example',
  'fixture-private',
])('rejects invalid public and Outpost configuration without disclosing it', async (url) => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal('fetch', fetch);
  const env = {
    OCMGR_PUBLIC_URL: url,
    OCMGR_AUTH_SECRET: 'configured',
    OUTPOST_URL: url,
    OUTPOST_API_KEY: 'configured',
  };
  const reports = await Promise.all([
    publicUrlCheck(env),
    agentAuthCheck(env),
    trustedProxyCheck(env),
    cookieSecurityCheck(env),
    outpostCheck(env),
  ]);
  expect(reports.every((report) => report.status === 'failed')).toBe(true);
  expect(JSON.stringify(reports)).not.toContain('fixture-private');
  expect(fetch).not.toHaveBeenCalled();
});

it.each(['issuer', 'jwks_uri'])(
  'checks the configured issuer and key endpoint before following discovery (%s)',
  async (field) => {
    const origin = 'https://community.example';
    const fetch = vi.fn().mockResolvedValue(
      Response.json({
        issuer: origin,
        jwks_uri: `${origin}/auth/jwks`,
        [field]: 'https://other.example/?token=fixture-private',
      }),
    );
    vi.stubGlobal('fetch', fetch);
    const result = await agentAuthCheck({
      OCMGR_PUBLIC_URL: origin,
      OCMGR_AUTH_SECRET: 'configured',
    });
    expect(result.status).toBe('failed');
    expect(JSON.stringify(result)).not.toContain('fixture-private');
    expect(fetch).toHaveBeenCalledTimes(1);
    // 'manual', not 'error': a redirect is reported as a failure of the public
    // URL rather than thrown, so the remapped-port fallback cannot mask it.
    // Neither follows the redirect.
    expect(fetch).toHaveBeenCalledWith(
      `${origin}/.well-known/oauth-authorization-server`,
      expect.objectContaining({ redirect: 'manual' }),
    );
  },
);

it('keeps bearer probes at their configured service and credentials out of transport diagnostics', async () => {
  const marker = 'probe-fixture-value';
  const calls: RequestInit[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof globalThis.fetch>(async (input, init) => {
      if (init) calls.push(init);
      if (String(input).endsWith('/healthz')) return Response.json({});
      throw new TypeError(`Invalid header value: ${marker}`);
    }),
  );
  const reports = await Promise.all([
    githubTokenCheck({ GITHUB_TOKEN: marker }),
    slackTokenCheck({ SLACK_BOT_TOKEN: marker }),
    billingPolarCheck({
      OCMGR_BILLING: 'polar',
      POLAR_ACCESS_TOKEN: marker,
      POLAR_PRODUCT_STARTER: 'starter',
      POLAR_PRODUCT_PRO: 'pro',
      POLAR_WEBHOOK_SECRET: 'fixture',
    }),
    outpostCheck({
      OUTPOST_URL: 'http://127.0.0.1/prefix',
      OUTPOST_API_KEY: marker,
      OCMGR_WORKSPACE: 'workspace',
    }),
  ]);
  expect(calls).toHaveLength(5);
  expect(calls.every((init) => init.redirect === 'error')).toBe(true);
  expect(
    calls.filter((init) => new Headers(init.headers).get('authorization') === `Bearer ${marker}`),
  ).toHaveLength(4);
  expect(reports.every((report) => report.status === 'failed')).toBe(true);
  expect(JSON.stringify(reports)).not.toContain(marker);
});

it('pins the vendor credential probes to the cell map and refuses redirects', async () => {
  const request = vi.fn<typeof fetch>(async () =>
    Response.json({ ok: true, login: 'test', team: 'test' }),
  );
  vi.stubGlobal('fetch', request);
  configureEgress('deny', {
    hosts: { 'slack.com': ['127.0.0.1'], 'api.github.com': ['127.0.0.1'] },
  });
  try {
    expect((await slackTokenCheck({ SLACK_BOT_TOKEN: 'fixture' })).ok).toBe(true);
    expect((await githubTokenCheck({ GITHUB_TOKEN: 'fixture' })).ok).toBe(true);
    expect(request).toHaveBeenCalledTimes(2);
    for (const [, init] of request.mock.calls)
      expect(init).toMatchObject({ dispatcher: expect.anything(), redirect: 'error' });
  } finally {
    configureEgress('allow');
  }
});

it('omits a credential reflected in a service label or error field', async () => {
  const marker = 'probe-fixture-value';
  vi.stubGlobal(
    'fetch',
    vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ login: marker }))
      .mockResolvedValueOnce(Response.json({ ok: false, error: marker })),
  );
  const github = await githubTokenCheck({ GITHUB_TOKEN: marker });
  const slack = await slackTokenCheck({ SLACK_BOT_TOKEN: marker });
  expect(github.status).toBe('ok');
  expect(slack.status).toBe('failed');
  expect(github.detail).toContain('[redacted]');
  expect(slack.detail).toContain('[redacted]');
  expect(JSON.stringify([github, slack])).not.toContain(marker);
});

it('requires a successful read at each billing scope probe', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof globalThis.fetch>(async (input) =>
      String(input).includes('/subscriptions/')
        ? new Response(null, { status: 503 })
        : Response.json({ is_recurring: true }),
    ),
  );
  const result = await billingPolarCheck({
    OCMGR_BILLING: 'polar',
    POLAR_ACCESS_TOKEN: 'fixture-key',
    POLAR_WEBHOOK_SECRET: 'fixture-secret',
    POLAR_PRODUCT_STARTER: 'starter',
    POLAR_PRODUCT_PRO: 'pro',
  });
  expect(result.status).toBe('failed');
  expect(result.detail).toContain('read access');
});
