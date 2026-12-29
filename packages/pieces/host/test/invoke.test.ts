import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { PieceInvocation, PieceOutcome } from '@ocmgr/pieces-runner';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { memoryMetrics } from '../../../telemetry/test/manual.js';
import { pieceCapacity } from '../src/capacity.js';
import { invokePiece } from '../src/invoke.js';

describe('piece subprocess isolation', () => {
  let root: string;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'ocmgr-piece-test-'));
    const dir = join(root, 'piece-fixture@1.0.0', 'node_modules', '@activepieces', 'piece-fixture');
    await mkdir(dir, { recursive: true });
    await cp(fileURLToPath(new URL('../../test/fixtures/piece-fixture', import.meta.url)), dir, {
      recursive: true,
    });
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const invoke = (
    kind: string,
    name?: string,
    extra: Record<string, unknown> = {},
    options: Record<string, number | boolean | AbortSignal | string> = {},
  ) =>
    invokePiece({
      piecesDir: root,
      name: '@activepieces/piece-fixture',
      version: '1.0.0',
      invocation: PieceInvocation.parse({ kind, name, ...extra }),
      ...options,
    });
  it('records child egress in the parent without exporting request canaries', async () => {
    const metrics = memoryMetrics();
    try {
      // Port 9 is blocked by fetch itself; this exercises the child without a server.
      const result = await invoke('action', 'insecureFetch', {
        propsValue: { url: 'http://127.0.0.1:9/PrivateMetricCanary?secret=PrivateMetricCanary' },
      });
      expect(result.ok).toBe(false);
      const data = await metrics.collect();
      expect(JSON.stringify(data)).not.toContain('PrivateMetricCanary');
      const points = data.flatMap((r) => r.scopeMetrics.flatMap((s) => s.metrics));
      const metric = points.find((p) => p.descriptor.name === 'datum.egress.duration');
      expect(metric?.dataPoints[0]?.attributes).toEqual({
        'connector.kind': 'piece',
        outcome: 'error',
      });
    } finally {
      await metrics.shutdown();
    }
  });
  it('shares one child slot across independent action and metadata invocations', async () => {
    const order: number[] = [];
    const calls = [
      invoke('action', 'timed').then((result) => {
        order.push(1);
        return result;
      }),
      invoke('describe').then((result) => {
        order.push(2);
        return result;
      }),
      invoke('action', 'timed').then((result) => {
        order.push(3);
        return result;
      }),
    ];
    const results = await Promise.all(calls);
    expect(results.every((result) => result.ok)).toBe(true);
    expect(order).toEqual([1, 2, 3]);
    if (results[0]?.ok && results[2]?.ok) {
      const first = results[0].result as { ended: number };
      const last = results[2].result as { started: number };
      expect(last.started).toBeGreaterThanOrEqual(first.ended);
    }
  });
  it('still serves queued callers after a child holds the slot for 35 seconds', async () => {
    const holder = invoke('action', 'hold', { propsValue: { ms: 35_000 } });
    const queued = [invoke('describe'), invoke('action', 'timed')];
    expect(await holder).toMatchObject({ ok: true, result: { held: 35_000 } });
    for (const result of await Promise.all(queued)) expect(result).toMatchObject({ ok: true });
  }, 60_000);
  it('releases capacity after cancellation, preparation failure and child failure', async () => {
    const controller = new AbortController();
    const running = invoke('action', 'wait', {}, { signal: controller.signal });
    const queuedController = new AbortController();
    const queued = invoke('action', 'env', {}, { signal: queuedController.signal });
    queuedController.abort();
    expect(await queued).toEqual({ ok: false, error: 'cancelled' });
    const timer = setTimeout(() => controller.abort(), 500);
    try {
      expect(await running).toMatchObject({ ok: false });
    } finally {
      clearTimeout(timer);
    }
    await expect(
      invokePiece({
        piecesDir: join(root, 'missing'),
        name: '@activepieces/piece-fixture',
        version: '1.0.0',
        invocation: PieceInvocation.parse({ kind: 'describe' }),
      }),
    ).rejects.toThrow();
    expect(
      await invoke('describe', undefined, {}, { runnerPath: join(root, 'missing-runner.js') }),
    ).toMatchObject({ ok: false });
    expect(await invoke('describe')).toMatchObject({ ok: true });
  });
  it('kills a cancelled child, says so, and holds the slot until it has closed', async () => {
    const controller = new AbortController();
    const running = invoke(
      'action',
      'hold',
      { propsValue: { ms: 30_000 } },
      {
        signal: controller.signal,
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 500));
    const started = Date.now();
    controller.abort();
    let granted = false;
    const next = pieceCapacity.acquire().then((release) => {
      granted = true;
      return release;
    });
    await Promise.resolve();
    expect(granted).toBe(false);
    expect(await running).toEqual({ ok: false, error: 'cancelled', dispatched: true });
    expect(Date.now() - started).toBeLessThan(5_000);
    (await next)?.();
    expect(await invoke('describe')).toMatchObject({ ok: true });
  }, 40_000);
  it('never spawns for a caller cancelled in the queue, and leaves the holder running', async () => {
    const holder = invoke('action', 'hold', { propsValue: { ms: 1_000 } });
    const controller = new AbortController();
    const queued = invoke('action', 'env', {}, { signal: controller.signal });
    controller.abort();
    expect(await queued).toEqual({ ok: false, error: 'cancelled' });
    expect(await holder).toMatchObject({ ok: true, result: { held: 1_000 } });
  });
  it('separates refusing admission from killing what is already running', async () => {
    const admission = new AbortController();
    const kill = new AbortController();
    const finishes = invoke(
      'action',
      'hold',
      { propsValue: { ms: 800 } },
      {
        signal: admission.signal,
        killSignal: kill.signal,
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    admission.abort();
    expect(await finishes).toMatchObject({ ok: true, result: { held: 800 } });
    const killed = new AbortController();
    const dies = invoke(
      'action',
      'hold',
      { propsValue: { ms: 30_000 } },
      {
        signal: new AbortController().signal,
        killSignal: killed.signal,
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    killed.abort();
    expect(await dies).toEqual({ ok: false, error: 'cancelled', dispatched: true });
  }, 40_000);
  it('lets no child frame claim to have been cancelled', () => {
    expect(PieceOutcome.safeParse({ ok: false, error: 'cancelled' }).success).toBe(false);
  });
  it('hydrates warehouse file bytes and supplies the pinned Postgres action context', async () => {
    const result = await invoke('action', 'warehouseContext', {
      propsValue: { file: { ocmgr_base64: gzipSync('{"member_id":"m1"}\n').toString('base64') } },
    });
    expect(result).toMatchObject({
      ok: true,
      result: { project: 'ocmgr', flow: 'ocmgr', run: 'ocmgr', file: '{"member_id":"m1"}\n' },
    });
  });
  it('refuses diagnostic text supplied by the child result frame', async () => {
    expect(await invoke('action', 'spoofDetail')).toEqual({ ok: false, error: 'failed' });
    expect(await invoke('action', 'spoofDetail', {}, { captureStderr: true })).not.toHaveProperty(
      'detail',
      'SECRET IN CHILD FRAME',
    );
  });
  it('exposes only the approved environment and no parent credentials', async () => {
    const result = await invoke('action', 'env');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(Object.keys(result.result as object).sort()).toEqual(['HOME', 'NODE_OPTIONS', 'PATH']);
    expect(JSON.stringify(result.result)).not.toContain('DATABASE_URL');
  });
  it('rejects an untrusted certificate even when the pinned HTTP client disables TLS checks', async () => {
    const key = join(root, 'tls-key.pem'),
      cert = join(root, 'tls-cert.pem');
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        key,
        '-out',
        cert,
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
      ],
      { stdio: 'ignore' },
    );
    let received = 0;
    const server = createServer(
      { key: readFileSync(key), cert: readFileSync(cert) },
      (_req, res) => {
        received++;
        res.end('credential accepted');
      },
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address() as { port: number };
      expect(
        await invoke('action', 'insecureFetch', {
          propsValue: { url: `https://127.0.0.1:${address.port}` },
        }),
      ).toEqual({ ok: false, error: 'failed' });
      expect(received).toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  it('forwards nothing from a worker process holding every real secret', async () => {
    // The shape of an actual worker's environment (ADR 0028: no database URL,
    // OCMGR variable, vault key or parent environment reaches the child).
    const planted = {
      DATABASE_URL: 'postgres://ocmgr:pw@db:5432/ocmgr',
      OCMGR_MASTER_KEYS: 'k1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
      OCMGR_AUTH_SECRET: 'auth-secret-value',
      OCMGR_GOOGLE_SHEETS_APP_CLIENT_ID: 'sheets-client-id',
      OCMGR_GOOGLE_SHEETS_APP_CLIENT_SECRET: 'sheets-secret-value',
      OCMGR_GOOGLE_SHEETS_APP_GRANT_KEY: 'a'.repeat(64),
      OCMGR_HUBSPOT_APP_CLIENT_SECRET: 'hubspot-secret-value',
      OCMGR_HUBSPOT_APP_GRANT_KEY: 'b'.repeat(64),
      OCMGR_TYPEFORM_APP_GRANT_KEY: 'c'.repeat(64),
      OCMGR_CALENDLY_APP_GRANT_KEY: 'd'.repeat(64),
      OCMGR_WORKSPACE: '00000000-0000-4000-8000-000000000000',
      POLAR_ACCESS_TOKEN: 'polar-token-value',
      SLACK_BOT_TOKEN: 'xoxb-token-value',
      SLACK_SIGNING_SECRET: 'slack-signing-value',
      GITHUB_TOKEN: 'ghp-token-value',
      SMTP_URL: 'smtp://user:pw@mail:587',
    };
    const saved = Object.fromEntries(Object.keys(planted).map((k) => [k, process.env[k]]));
    Object.assign(process.env, planted);
    try {
      const result = await invoke('action', 'env');
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const dumped = result.result as Record<string, string>;
      expect(Object.keys(dumped).sort()).toEqual(['HOME', 'NODE_OPTIONS', 'PATH']);
      const serialised = JSON.stringify(dumped);
      for (const [name, value] of Object.entries(planted)) {
        expect(serialised).not.toContain(name);
        expect(serialised).not.toContain(value);
      }
      // The two the host does set carry nothing but a heap bound and a fresh
      // temporary directory it will delete.
      expect(dumped.NODE_OPTIONS).toMatch(/^--max-old-space-size=\d+$/);
      expect(dumped.HOME?.startsWith(root)).toBe(false);
    } finally {
      for (const [k, v] of Object.entries(saved))
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
  });
  it('denies reads outside the piece and runtime and denies generated code', async () => {
    expect(await invoke('action', 'read', { propsValue: { path: '/etc/passwd' } })).toEqual({
      ok: false,
      error: 'sandbox',
    });
    expect(await invoke('action', 'codegen')).toEqual({ ok: false, error: 'failed' });
    expect(await invoke('action', 'symlink')).toEqual({ ok: false, error: 'sandbox' });
    expect(await invoke('action', 'child')).toEqual({ ok: false, error: 'sandbox' });
  });
  it('allows temporary files and reports timeouts and oversized output', async () => {
    expect((await invoke('action', 'write')).ok).toBe(true);
    expect(await invoke('action', 'wait', {}, { timeoutMs: 1000 })).toEqual({
      ok: false,
      error: 'timeout',
    });
    expect(await invoke('action', 'huge', {}, { maxBytes: 10000 })).toEqual({
      ok: false,
      error: 'too_large',
    });
  });
  it('reports the result a piece wrote even when it leaves a handle open', async () => {
    // The host settles on the child's exit; setting exitCode alone would wait
    // on the piece's timer until the host killed it as a timeout.
    expect(await invoke('action', 'lingering', {}, { timeoutMs: 5000 })).toEqual({
      ok: true,
      result: 'done',
      store: {},
    });
  });
  it('reports a result that cannot be serialised as failed, not as a timeout', async () => {
    // Stringifying must precede marking the runner replied, so a thrown error
    // can still produce an error frame.
    expect(await invoke('action', 'unserialisable', {}, { timeoutMs: 5000 })).toEqual({
      ok: false,
      error: 'failed',
    });
  });
  it('preserves store changes across enable, run and disable', async () => {
    const enabled = await invoke('trigger-enable', 'test', {
      webhookUrl: 'https://example.test/hooks/secret',
    });
    expect(enabled).toMatchObject({ ok: true, store: { enabled: true } });
    if (!enabled.ok) return;
    const run = await invoke('trigger-run', 'test', {
      store: enabled.store,
      payload: { body: { id: 'event' } },
    });
    expect(run).toMatchObject({
      ok: true,
      result: [{ id: 'event' }],
      store: { enabled: true, runs: 1 },
    });
    if (!run.ok) return;
    expect(await invoke('trigger-disable', 'test', { store: run.store })).toMatchObject({
      ok: true,
      store: { runs: 1 },
    });
  });
  /**
   * The frame needs its own pipe: sharing stdout with a piece's logs would
   * let a dependency's deprecation notice corrupt the result.
   */
  it('keeps the outcome frame clear of anything the piece writes to stdout', async () => {
    const result = await invoke('action', 'noisy');
    expect(result).toMatchObject({ ok: true, result: 'clean' });
    expect(JSON.stringify(result)).not.toContain('forged-by-the-piece');
    expect(JSON.stringify(result)).not.toContain('progress');
  });
  it('does not leak thrown messages or logs, and carries Retry-After', async () => {
    const fail = await invoke('action', 'fail');
    expect(fail).toEqual({ ok: false, error: 'failed' });
    expect(JSON.stringify(fail)).not.toContain('SECRET');
    expect(await invoke('action', 'rate')).toEqual({
      ok: false,
      error: 'rate_limit',
      retryAfterSeconds: 120,
    });
  });
  it('hands the install-time check the reason a piece failed, and nobody else', async () => {
    // The image build's pre-install is the one caller that needs to know *why*
    // a pinned piece would not load; a runtime invocation never carries a
    // piece's log text out of the sandbox, which the test above pins.
    const explained = await invoke('action', 'fail', {}, { captureStderr: true });
    expect(explained).toMatchObject({ ok: false, error: 'failed' });
    if (!explained.ok) {
      expect(explained.detail).toContain('SECRET');
      expect(explained.detail?.length ?? 0).toBeLessThanOrEqual(4096);
    }
    const success = await invoke('action', 'noisy', {}, { captureStderr: true });
    expect(success).toMatchObject({ ok: true, result: 'clean' });
    expect(JSON.stringify(success)).not.toContain('detail');
  });
  it('supports framework store scopes and HTTP-date retry delays', async () => {
    expect(await invoke('action', 'scoped')).toMatchObject({
      ok: true,
      result: ['flow', 'project'],
      store: { key: 'flow' },
    });
    const limited = await invoke('action', 'rateDate');
    expect(limited).toMatchObject({ ok: false, error: 'rate_limit' });
    if (!limited.ok && limited.error === 'rate_limit') {
      expect(limited.retryAfterSeconds).toBeGreaterThanOrEqual(118);
      expect(limited.retryAfterSeconds).toBeLessThanOrEqual(120);
    }
  });
  it('can inspect or validate auth without running an action', async () => {
    expect(
      await invoke('verify', undefined, { auth: 'key', authType: 'SECRET_TEXT' }),
    ).toMatchObject({ ok: true, result: { valid: true } });
    expect(await invoke('describe')).toMatchObject({
      ok: true,
      result: { auth: [{ type: 'SECRET_TEXT' }], triggers: [{ name: 'test', type: 'WEBHOOK' }] },
    });
  });
  it('hands a SECRET_TEXT action the framework shape and validate the bare secret', async () => {
    // Calendly 0.6.0 reads `auth.secret_text` in its actions and triggers and
    // passes `auth` itself as the token in `validate`.
    expect(
      await invoke('action', 'authShape', { auth: 'key', authType: 'SECRET_TEXT' }),
    ).toMatchObject({ ok: true, result: { type: 'SECRET_TEXT', secret_text: 'key' } });
    expect(
      await invoke('verify', undefined, { auth: 'key', authType: 'SECRET_TEXT' }),
    ).toMatchObject({ ok: true, result: { valid: true } });
    // Any other auth type is handed over exactly as the host sent it.
    expect(
      await invoke('action', 'authShape', {
        auth: { access_token: 't', token_type: 'Bearer' },
        authType: 'OAUTH2',
      }),
    ).toMatchObject({ ok: true, result: { access_token: 't', token_type: 'Bearer' } });
  });
});
