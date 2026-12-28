import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONNECTORS, checkRoutingDestination, credentialsFor, posterFor } from '@ocmgr/connectors';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CLI_BIN } from '../../db/test/cli-build.js';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';

// Native connectors use undici through the real policy transport; keep its
// enforcement and bounded response readers while replacing only network I/O.
vi.mock('@ocmgr/egress', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../egress/src/index.js')>();
  return {
    ...actual,
    policyFetch: (...args: Parameters<typeof fetch>) =>
      actual.egressFetch(actual.egressPolicy(), globalThis.fetch)(...args),
    // Connector clients use the kind-labelled variant (ADR 0052 egress metrics).
    fetchForKind:
      (kind: string) =>
      (...args: Parameters<typeof fetch>) =>
        actual.egressFetch(actual.egressPolicy(), globalThis.fetch, { kind })(...args),
  };
});

it('uses stored inputs first and warns once per individual env fallback', () => {
  const warn = vi.fn();
  const github = CONNECTORS.github;
  if (!github) throw new Error('GitHub connector is missing');
  expect(
    credentialsFor(github, { GITHUB_TOKEN: 'environment-token-value' }, { token: 'stored' }, warn),
  ).toEqual({ token: 'stored' });
  expect(warn).not.toHaveBeenCalled();
  expect(credentialsFor(github, { GITHUB_TOKEN: 'environment-token-value' }, {}, warn)).toEqual({
    token: 'environment-token-value',
  });
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0]?.[0]).toContain('GITHUB_TOKEN');
  expect(warn.mock.calls[0]?.[0]).not.toContain('environment-token-value');
});
it('uses a stored Slack OAuth token for destination checks and card delivery', async () => {
  const calls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: unknown, init?: RequestInit) => {
      calls.push(new Headers(init?.headers).get('authorization') ?? '');
      return Response.json(
        { ok: true, ts: '123.456', channel: 'C123' },
        { headers: { 'x-oauth-scopes': 'chat:write,im:write' } },
      );
    }),
  );
  try {
    const row = { id: 'slack-connection', kind: 'slack', config: { connector: 'slack' } };
    const stored = {
      access_token: 'vault-oauth-token',
      accessToken: 'stale-alias',
      token: 'legacy-token',
    };
    expect(
      await checkRoutingDestination(row, { SLACK_BOT_TOKEN: 'wrong-env-token' }, stored),
    ).toMatchObject({ hasChatWrite: true, hasImWrite: true });
    const destination = posterFor(row, { SLACK_BOT_TOKEN: 'wrong-env-token' }, stored);
    if ('skip' in destination) throw new Error(destination.skip);
    expect(
      await destination.poster.post({ channelId: 'C123', text: 'test card', blocks: [] }),
    ).toEqual({ channelId: 'C123', ts: '123.456' });
    expect(calls).toEqual(['Bearer vault-oauth-token', 'Bearer vault-oauth-token']);
  } finally {
    vi.unstubAllGlobals();
  }
});
describe.skipIf(databaseUrl() === null)('compiled CLI credential writes', () => {
  let h: TestDatabase;
  let ws: string;
  const key = `test:${randomBytes(32).toString('base64')}`;
  beforeAll(async () => {
    h = await freshDatabase();
    ws = await seedWorkspace(h.system);
  });
  afterAll(async () => h?.close());
  const run = (args: string[], input?: string) =>
    spawnSync(process.execPath, [CLI_BIN, ...args, '--json'], {
      input,
      encoding: 'utf8',
      env: { ...process.env, DATABASE_URL: h.url, OCMGR_WORKSPACE: ws, OCMGR_MASTER_KEYS: key },
    });
  it('refuses to move a stored Postgres password to a different database', () => {
    const created = run(
      [
        'connection',
        'create',
        '--kind',
        'piece:postgres',
        '--config',
        '{"host":"warehouse.example","database":"community"}',
        '--secret-file',
        '-',
      ],
      '{"user":"writer","password":"test-private-value"}',
    );
    expect(created.status).toBe(0);
    const id = JSON.parse(created.stdout).id;
    const moved = run(['connection', 'update', id, '--config', '{"database":"other"}']);
    expect(moved.status).toBe(2);
    expect(moved.stderr).toContain('Create a new Postgres connection');
    expect(moved.stdout + moved.stderr).not.toContain('test-private-value');
    expect(JSON.parse(run(['connection', 'show', id]).stdout).config.database).toBe('community');
  });
  it('reads credential JSON from a protected file and stdin without echoing it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ocmgr-credentials-'));
    try {
      const path = join(dir, 'credentials.json');
      writeFileSync(path, JSON.stringify({ token: 'file-private-value' }), { mode: 0o600 });
      const created = run([
        'connection',
        'create',
        '--kind',
        'github',
        '--config',
        '{"org":"example"}',
        '--secret-file',
        path,
      ]);
      expect(created.status).toBe(0);
      expect(created.stdout + created.stderr).not.toContain('file-private-value');
      const id = JSON.parse(created.stdout).id;
      const updated = run(
        ['connection', 'update', id, '--secret-file', '-'],
        '{"webhook_secret":"stdin-private-value"}',
      );
      expect(updated.status).toBe(0);
      expect(JSON.parse(updated.stdout).credentials).toEqual(['token', 'webhook_secret']);
      expect(updated.stdout + updated.stderr).not.toContain('stdin-private-value');
      for (const input of ['{"token":"malformed-private-value"', '{"token":42}', '[]']) {
        const bad = run(['connection', 'update', id, '--secret-file', '-'], input);
        expect(bad.status).toBe(2);
        expect(bad.stdout + bad.stderr).not.toContain('malformed-private-value');
      }
      const conflict = run([
        'connection',
        'update',
        id,
        '--secret-file',
        path,
        '--secret',
        'token=conflict-private-value',
      ]);
      expect(conflict.status).toBe(2);
      expect(conflict.stdout + conflict.stderr).not.toContain('conflict-private-value');
      expect(run(['connection', 'update', id, '--secret-file', join(dir, 'missing')]).status).toBe(
        2,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('removes one credential through JSON, supports dry-run, and refuses null on create', () => {
    const created = run(
      [
        'connection',
        'create',
        '--kind',
        'github',
        '--config',
        '{"org":"example"}',
        '--secret-file',
        '-',
      ],
      '{"token":"keep-private","webhook_secret":"remove-private"}',
    );
    expect(created.status).toBe(0);
    const id = JSON.parse(created.stdout).id;
    const dry = run([
      'connection',
      'update',
      id,
      '--credentials',
      '{"webhook_secret":null}',
      '--dry-run',
    ]);
    expect(dry.status).toBe(0);
    expect(JSON.parse(dry.stdout)).toMatchObject({ dryRun: true, credentials: ['token'] });
    expect(JSON.parse(run(['connection', 'show', id]).stdout).credentials).toEqual([
      'token',
      'webhook_secret',
    ]);
    const removed = run(
      ['connection', 'update', id, '--secret-file', '-'],
      '{"webhook_secret":null}',
    );
    expect(removed.status).toBe(0);
    expect(JSON.parse(removed.stdout).credentials).toEqual(['token']);
    expect(removed.stdout + removed.stderr).not.toContain('private');
    const last = run(['connection', 'update', id, '--credentials', '{"token":null}']);
    expect(last.status).toBe(0);
    expect(JSON.parse(run(['connection', 'show', id]).stdout).credentials).toEqual([]);
    const invalid = run(
      [
        'connection',
        'create',
        '--kind',
        'github',
        '--config',
        '{"org":"example"}',
        '--secret-file',
        '-',
      ],
      '{"token":null}',
    );
    expect(invalid.status).toBe(2);
  });
  it('shows only sorted credential names, never values, on connection reads', () => {
    const created = run([
      'connection',
      'create',
      '--kind',
      'github',
      '--config',
      '{"org":"example"}',
      '--secret',
      'webhook_secret=read-private-webhook',
      '--secret',
      'token=read-private-token',
    ]);
    expect(created.status, created.stderr).toBe(0);
    const shown = run(['connection', 'show', JSON.parse(created.stdout).id]);
    expect(shown.status, shown.stderr).toBe(0);
    expect(JSON.parse(shown.stdout).credentials).toEqual(['token', 'webhook_secret']);
    for (const secret of ['read-private-webhook', 'read-private-token']) {
      expect(shown.stdout + shown.stderr).not.toContain(secret);
    }
  });
  it('accepts repeated secrets without echoing values and rotates through the CLI', () => {
    const created = run([
      'connection',
      'create',
      '--kind',
      'github',
      '--config',
      '{"org":"example"}',
      '--secret',
      'token=private-value',
      '--secret',
      'webhook_secret=other-private-value',
    ]);
    expect(created.status, created.stderr).toBe(0);
    expect(JSON.parse(created.stdout).credentials).toEqual(['token', 'webhook_secret']);
    expect(created.stdout + created.stderr).not.toContain('private-value');
    const dry = run(['keys', 'rotate-workspace', ws, '--dry-run']);
    expect(dry.status, dry.stderr).toBe(0);
    expect(JSON.parse(dry.stdout).dryRun).toBe(true);
    const rotated = run(['keys', 'rotate-workspace', ws]);
    expect(rotated.status, rotated.stderr).toBe(0);
    const status = run(['keys', 'status']);
    expect(status.status, status.stderr).toBe(0);
    expect(JSON.parse(status.stdout).keys[0]).toMatchObject({
      keyId: 'test',
      ok: true,
      workspaces: 1,
    });
  });
});
