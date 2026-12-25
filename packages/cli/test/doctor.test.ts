/**
 * `doctor`: the checks against a real migrated database, and `--init`'s promise
 * that re-running it never loses anything.
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAuth, createAuthPool } from '@ocmgr/auth';
import { configureEgress, linkHostFingerprint } from '@ocmgr/engine';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { backupDir, majorVersion, pgDumpConnection, toolVersion } from '../src/commands/backup.js';
import { runDoctor } from '../src/commands/doctor.js';
import {
  agentAuthCheck,
  appRoleCheck,
  backupTargetCheck,
  billingPolarCheck,
  databasePasswordCheck,
  dataDirCheck,
  egressCheck,
  egressWorkspaceCheck,
  envCheck,
  extensionsCheck,
  githubTokenCheck,
  linkHostCheck,
  migrationJournal,
  migrationsCheck,
  outpostCheck,
  PUBLISHED_PASSWORDS,
  postgresCheck,
  publicUrlCheck,
  rlsCheck,
  signingKeyCheck,
  slackTokenCheck,
  trustedProxyCheck,
} from '../src/doctor/checks.js';
import { checkEnv, ENV_KEYS, EnvSchema } from '../src/doctor/env.js';
import { initEnvFile, parseEnvFile } from '../src/doctor/init.js';
import { ensureBackupToolsOnPath, hasPostQuantumAge, pqRecipient } from './backup-tools.js';

const BASE = 'postgres://u:p@localhost:5432/db';

describe('the environment schema', () => {
  it('reports incomplete Google Sheets app settings without disclosing their values', () => {
    const settings = {
      OCMGR_GOOGLE_SHEETS_APP_CLIENT_ID: 'sheets-client',
      OCMGR_GOOGLE_SHEETS_APP_CLIENT_SECRET: 'sheets-secret',
      OCMGR_AUTH_SECRET: 'a'.repeat(32),
    };
    expect(checkEnv({ DATABASE_URL: BASE, ...settings }).ok).toBe(true);
    const worker = {
      ...settings,
      DATABASE_URL: BASE,
      OCMGR_AUTH_SECRET: undefined,
      OCMGR_GOOGLE_SHEETS_APP_GRANT_KEY: 'f'.repeat(64),
    };
    expect(checkEnv(worker).ok).toBe(true);
    expect(checkEnv({ ...worker, OCMGR_GOOGLE_SHEETS_APP_GRANT_KEY: 'bad' }).ok).toBe(false);
    for (const key of Object.keys(settings)) {
      const report = checkEnv({ DATABASE_URL: BASE, ...settings, [key]: '' });
      expect(report.issues.map((issue) => issue.key)).toEqual([key]);
      expect(JSON.stringify(report)).not.toContain('sheets-secret');
    }
  });

  it('rejects shared keys in cells even without a working relay', () => {
    for (const key of ['OCMGR_GITHUB_APP_PRIVATE_KEY', 'OCMGR_DISCORD_APP_BOT_TOKEN']) {
      const self = { DATABASE_URL: BASE, [key]: 'secret-value' };
      expect(checkEnv(self).ok).toBe(true);
      const report = checkEnv({ ...self, OCMGR_HOSTED: '1' });
      expect(report.issues.map((issue) => issue.key)).toContain(key);
      expect(JSON.stringify(report)).not.toContain('secret-value');
    }
  });

  it('requires a signed HTTPS broker for shared apps on cells', () => {
    const cell = {
      DATABASE_URL: BASE,
      OCMGR_GITHUB_APP_ID: '42',
      OCMGR_CELL_SLUG: 'one',
      OCMGR_OAUTH_RELAY_URL: 'https://login.ocmgr.com',
      OCMGR_POLAR_FORWARD_SECRET: 'a'.repeat(64),
    };
    expect(checkEnv(cell).ok).toBe(true);
    expect(checkEnv({ ...cell, OCMGR_POLAR_FORWARD_SECRET: '' }).ok).toBe(false);
    expect(checkEnv({ ...cell, OCMGR_OAUTH_RELAY_URL: 'http://localhost:3000' }).ok).toBe(false);
  });

  it('requires both vendor relay settings and validates their values', () => {
    const relay = { OCMGR_OAUTH_RELAY_URL: 'https://login.ocmgr.com', OCMGR_CELL_SLUG: 'acme' };
    expect(checkEnv({ DATABASE_URL: BASE }).ok).toBe(true);
    expect(checkEnv({ DATABASE_URL: BASE, ...relay }).ok).toBe(true);
    for (const origin of ['http://localhost:3000', 'http://127.0.0.1:3000'])
      expect(checkEnv({ DATABASE_URL: BASE, ...relay, OCMGR_OAUTH_RELAY_URL: origin }).ok).toBe(
        true,
      );
    for (const settings of [
      { OCMGR_OAUTH_RELAY_URL: relay.OCMGR_OAUTH_RELAY_URL },
      { OCMGR_CELL_SLUG: relay.OCMGR_CELL_SLUG },
    ]) {
      const result = checkEnv({ DATABASE_URL: BASE, ...settings });
      expect(result.ok).toBe(false);
      expect(result.issues[0]?.message).toContain('both or neither');
    }
    for (const origin of [
      'http://relay.example.com',
      'https://login.ocmgr.com/path',
      'https://login.ocmgr.com?x=1',
      'https://login.ocmgr.com#x',
      'https://user@login.ocmgr.com',
    ])
      expect(checkEnv({ DATABASE_URL: BASE, ...relay, OCMGR_OAUTH_RELAY_URL: origin }).ok).toBe(
        false,
      );
    const keys = checkEnv({ OCMGR_CELL_SLUG: 'broken-' }).issues.map(({ key }) => key);
    expect(keys).toEqual(
      expect.arrayContaining([
        'DATABASE_URL',
        'OCMGR_CELL_SLUG',
        'OCMGR_OAUTH_RELAY_URL / OCMGR_CELL_SLUG',
      ]),
    );
    for (const slug of ['Acme', 'a.b', '-acme', 'a-', 'a--b', 'a'.repeat(64)])
      expect(checkEnv({ DATABASE_URL: BASE, ...relay, OCMGR_CELL_SLUG: slug }).ok).toBe(false);
  });
  it('validates the inbound contended workspace ceiling', () => {
    expect(ENV_KEYS).toContain('OCMGR_INBOUND_MAX_SHARE');
    for (const value of [undefined, '', '0', '1', '8']) {
      expect(checkEnv({ DATABASE_URL: BASE, OCMGR_INBOUND_MAX_SHARE: value }).ok).toBe(true);
    }
    for (const value of ['-1', '9', '1.5', 'auto', 'Infinity']) {
      expect(
        checkEnv({ DATABASE_URL: BASE, OCMGR_INBOUND_MAX_SHARE: value }).issues,
      ).toContainEqual({
        key: 'OCMGR_INBOUND_MAX_SHARE',
        message: expect.any(String),
      });
    }
  });
  it('validates the backfill contended workspace ceiling', () => {
    expect(ENV_KEYS).toContain('OCMGR_BACKFILL_MAX_SHARE');
    for (const value of [undefined, '', '0', '1', '4']) {
      expect(checkEnv({ DATABASE_URL: BASE, OCMGR_BACKFILL_MAX_SHARE: value }).ok).toBe(true);
    }
    for (const value of ['-1', '5', '1.5', 'auto']) {
      expect(
        checkEnv({ DATABASE_URL: BASE, OCMGR_BACKFILL_MAX_SHARE: value }).issues,
      ).toContainEqual({
        key: 'OCMGR_BACKFILL_MAX_SHARE',
        message: expect.any(String),
      });
    }
  });
  it('validates the optional instance workspace cap', () => {
    expect(ENV_KEYS).toContain('OCMGR_MAX_WORKSPACES');
    for (const value of [undefined, '', '1', '3']) {
      expect(checkEnv({ DATABASE_URL: BASE, OCMGR_MAX_WORKSPACES: value }).ok).toBe(true);
    }
    for (const value of ['0', '-1', '1.5', 'many', 'Infinity']) {
      expect(checkEnv({ DATABASE_URL: BASE, OCMGR_MAX_WORKSPACES: value }).issues).toContainEqual({
        key: 'OCMGR_MAX_WORKSPACES',
        message: expect.any(String),
      });
    }
  });

  it('accepts a minimal environment', () => {
    expect(checkEnv({ DATABASE_URL: BASE }).ok).toBe(true);
  });

  it('documents and validates the optional test-only judgment flag', () => {
    expect(ENV_KEYS).toContain('OCMGR_JUDGMENT_FAKE');
    expect(EnvSchema.shape.OCMGR_JUDGMENT_FAKE.description).toContain('Test-only');
    for (const value of [undefined, '', '0', '1']) {
      expect(checkEnv({ DATABASE_URL: BASE, OCMGR_JUDGMENT_FAKE: value }).ok).toBe(true);
    }
    expect(checkEnv({ DATABASE_URL: BASE, OCMGR_JUDGMENT_FAKE: 'true' }).issues).toEqual([
      { key: 'OCMGR_JUDGMENT_FAKE', message: expect.any(String) },
    ]);
  });

  it('fails env when the fake judgment provider is allowed on a public instance', () => {
    const fake = { DATABASE_URL: BASE, OCMGR_JUDGMENT_FAKE: '1' };
    const r = envCheck({ ...fake, OCMGR_PUBLIC_URL: 'https://community.example' });
    expect(r.status).toBe('failed');
    expect(r.ok).toBe(false);
    expect(r.detail).toContain('OCMGR_JUDGMENT_FAKE');
    expect(r.detail).toContain('community.example');
    expect(r.hint).toContain('Unset OCMGR_JUDGMENT_FAKE');
    expect(r.docs_url).toMatch(/\/docs\/self-hosting\/setup#judgment-fake$/);
    // A development machine is what the flag is for.
    for (const url of [
      undefined,
      'http://localhost:3000',
      'http://127.0.0.1:3000',
      'http://[::1]:3000',
    ]) {
      expect(envCheck({ ...fake, OCMGR_PUBLIC_URL: url }).status, String(url)).toBe('ok');
    }
    // Off is off, whatever the URL.
    for (const flag of [undefined, '0']) {
      expect(
        envCheck({
          DATABASE_URL: BASE,
          OCMGR_JUDGMENT_FAKE: flag,
          OCMGR_PUBLIC_URL: 'https://community.example',
        }).status,
      ).toBe('ok');
    }
    // Beside a schema problem it is still named, not hidden behind it.
    const both = envCheck({
      OCMGR_JUDGMENT_FAKE: '1',
      OCMGR_PUBLIC_URL: 'https://community.example',
    });
    expect(both.detail).toContain('DATABASE_URL');
    expect(both.detail).toContain('OCMGR_JUDGMENT_FAKE');
  });

  it('reports a missing DATABASE_URL as unset, not as a type error', () => {
    const r = checkEnv({});
    expect(r.ok).toBe(false);
    expect(r.issues).toEqual([{ key: 'DATABASE_URL', message: 'is not set' }]);
  });

  it('treats an exported-but-empty variable as unset', () => {
    expect(checkEnv({ DATABASE_URL: '' }).ok).toBe(false);
    // …and does not then complain that the empty optional is malformed.
    const r = checkEnv({ DATABASE_URL: BASE, GITHUB_TOKEN: '' });
    expect(r.ok).toBe(true);
    expect(r.present).not.toContain('GITHUB_TOKEN');
  });

  it('rejects the values that would fail much later', () => {
    const issues = (env: NodeJS.ProcessEnv) => checkEnv(env).issues.map((i) => i.key);
    expect(issues({ DATABASE_URL: 'https://example.com' })).toEqual(['DATABASE_URL']);
    expect(issues({ DATABASE_URL: BASE, OCMGR_WORKSPACE: 'nope' })).toEqual(['OCMGR_WORKSPACE']);
    expect(issues({ DATABASE_URL: BASE, OCMGR_PUBLIC_URL: 'example.com' })).toEqual([
      'OCMGR_PUBLIC_URL',
    ]);
    // A master key that is not 32 bytes is a key the vault will refuse later.
    expect(issues({ DATABASE_URL: BASE, OCMGR_MASTER_KEYS: 'k1:c2hvcnQ=' })).toEqual([
      'OCMGR_MASTER_KEYS',
    ]);
    expect(
      issues({
        DATABASE_URL: BASE,
        OCMGR_MASTER_KEYS: `k2:${Buffer.alloc(32, 2).toString('base64')},k1:${Buffer.alloc(32, 1).toString('base64')}`,
      }),
    ).toEqual([]);
  });
});

describe('doctor --init', () => {
  it('writes a file, then leaves every value in it alone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cf-doctor-'));
    const path = join(dir, '.env');

    const first = await initEnvFile(path);
    expect(first.created).toBe(true);
    expect(first.added).toContain('DATABASE_URL');
    const written = parseEnvFile(readFileSync(path, 'utf8'));
    // The generated password is what DATABASE_URL points at, or the compose
    // stack comes up with an app that cannot log in to its own database.
    expect(written.get('OCMGR_EGRESS_PRIVATE')).toBe('deny');
    const password = written.get('POSTGRES_PASSWORD');
    expect(password).toBeTruthy();
    expect(written.get('DATABASE_URL')).toContain(password as string);
    // …and it is a fresh secret, not a constant baked into the build.
    const other = await initEnvFile(join(mkdtempSync(join(tmpdir(), 'cf-doctor-')), '.env'));
    expect(other.added).toContain('POSTGRES_PASSWORD');

    const second = await initEnvFile(path);
    expect(second.created).toBe(false);
    expect(second.added).toEqual([]);
    expect(parseEnvFile(readFileSync(path, 'utf8')).get('POSTGRES_PASSWORD')).toBe(password);
  });

  it('preserves an explicitly configured private egress policy', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'cf-doctor-')), '.env');
    writeFileSync(path, 'OCMGR_EGRESS_PRIVATE=allow\n');
    await initEnvFile(path);
    expect(parseEnvFile(readFileSync(path, 'utf8')).get('OCMGR_EGRESS_PRIVATE')).toBe('allow');
  });

  it('writes a public URL, so a fresh install is not two failed checks', async () => {
    // The generated auth secret configures sign-in; without a URL beside it,
    // `cookie_security` and `agent_auth` both fail on the first `doctor` run.
    const path = join(mkdtempSync(join(tmpdir(), 'cf-doctor-')), '.env');
    const r = await initEnvFile(path);
    expect(r.added).toContain('OCMGR_PUBLIC_URL');
    expect(parseEnvFile(readFileSync(path, 'utf8')).get('OCMGR_PUBLIC_URL')).toBe(
      'http://localhost:3000',
    );
    // `--public-url` is the operator's, and a re-run keeps it.
    const own = join(mkdtempSync(join(tmpdir(), 'cf-doctor-')), '.env');
    await initEnvFile(own, { publicUrl: ' https://community.example ' });
    await initEnvFile(own);
    expect(parseEnvFile(readFileSync(own, 'utf8')).get('OCMGR_PUBLIC_URL')).toBe(
      'https://community.example',
    );
  });

  it('refuses a non-literal or credential-bearing public URL before rewriting the environment', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'cf-doctor-')), '.env');
    await initEnvFile(path);
    const previous = readFileSync(path, 'utf8');
    for (const publicUrl of [
      'https://community.example/?key=fixture-private',
      'https://community.example\nX=fixture-private',
      'https://$DOMAIN.example',
    ]) {
      await expect(initEnvFile(path, { publicUrl })).rejects.toThrow(/origin/);
      expect(readFileSync(path, 'utf8') === previous).toBe(true);
    }
  });

  it('lets --public-url take over the loopback default it wrote itself', async () => {
    /*
     * `install.sh --domain example.com` on a box first installed without one.
     * The installer hands `--public-url https://example.com` to `doctor --init`
     * and appends nothing, so if "never overwrite" applied to the default this
     * command generated, the box would serve every cookie origin and every
     * OAuth identifier for `http://localhost:3000` while Caddy answered on the
     * domain — sign-in looping with nothing in any log.
     */
    const path = join(mkdtempSync(join(tmpdir(), 'cf-doctor-')), '.env');
    await initEnvFile(path);
    expect(parseEnvFile(readFileSync(path, 'utf8')).get('OCMGR_PUBLIC_URL')).toBe(
      'http://localhost:3000',
    );
    const second = await initEnvFile(path, { publicUrl: 'https://community.example' });
    expect(second.replaced).toEqual(['OCMGR_PUBLIC_URL']);
    expect(parseEnvFile(readFileSync(path, 'utf8')).get('OCMGR_PUBLIC_URL')).toBe(
      'https://community.example',
    );
    // Everything else is still untouched — the exception is this one key.
    expect(second.added).toEqual([]);

    // And a URL somebody chose is not the default, so it is not replaced.
    const chosen = join(mkdtempSync(join(tmpdir(), 'cf-doctor-')), '.env');
    await initEnvFile(chosen, { publicUrl: 'https://first.example' });
    const again = await initEnvFile(chosen, { publicUrl: 'https://second.example' });
    expect(again.replaced).toEqual([]);
    expect(parseEnvFile(readFileSync(chosen, 'utf8')).get('OCMGR_PUBLIC_URL')).toBe(
      'https://first.example',
    );
  });

  it('keeps a hand-edited value and an unknown variable', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cf-doctor-'));
    const path = join(dir, '.env');
    writeFileSync(
      path,
      ['DATABASE_URL=postgres://me:secret@elsewhere:5432/mine', 'MY_OWN_THING=42', ''].join('\n'),
    );
    const r = await initEnvFile(path);
    expect(r.kept).toContain('DATABASE_URL');
    expect(r.unknown).toEqual(['MY_OWN_THING']);
    const after = parseEnvFile(readFileSync(path, 'utf8'));
    expect(after.get('DATABASE_URL')).toBe('postgres://me:secret@elsewhere:5432/mine');
    expect(after.get('MY_OWN_THING')).toBe('42');
  });

  it('generates a canonical 32-byte master key now the vault exists', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'cf-doctor-')), '.env');
    const r = await initEnvFile(path);
    expect(r.masterKeys).toBe('generated');
    const again = await initEnvFile(path);
    expect(again.masterKeys).toBe('kept');
    expect(again.kept).toContain('OCMGR_MASTER_KEYS');
    const value = parseEnvFile(readFileSync(path, 'utf8')).get('OCMGR_MASTER_KEYS');
    expect(value).toMatch(/^k1:[A-Za-z0-9+/]{43}=$/);
    expect(Buffer.from(value?.split(':')[1] ?? '', 'base64')).toHaveLength(32);
    expect(r.notes.join(' ')).toMatch(/back.*up/i);
  });

  /**
   * `writeFile`'s `mode` applies only when it creates the file. The `.env` this
   * writes carries a database password and two vendor tokens, and the way most
   * people get one is `cp .env.example .env` — 0644 under the usual umask.
   */
  it('locks the file down even when it already existed, world-readable', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'cf-doctor-')), '.env');
    writeFileSync(path, 'MY_OWN_THING=42\n');
    chmodSync(path, 0o644);
    await initEnvFile(path);
    expect(statSync(path).mode % 0o1000).toBe(0o600);
  });

  it('creates the file 0600 too', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'cf-doctor-')), '.env');
    await initEnvFile(path);
    expect(statSync(path).mode % 0o1000).toBe(0o600);
  });

  /**
   * The URL embeds the password, so the two are one decision. When a file
   * keeps `POSTGRES_PASSWORD` but lacks `DATABASE_URL`, the generated URL must
   * use that password or the instance cannot authenticate to its database.
   */
  it('rebuilds a missing DATABASE_URL from the password already in the file', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'cf-doctor-')), '.env');
    writeFileSync(path, 'POSTGRES_PASSWORD=already-chosen\n');
    const r = await initEnvFile(path);
    expect(r.kept).toContain('POSTGRES_PASSWORD');
    expect(r.added).toContain('DATABASE_URL');
    const after = parseEnvFile(readFileSync(path, 'utf8'));
    expect(after.get('POSTGRES_PASSWORD')).toBe('already-chosen');
    expect(after.get('DATABASE_URL')).toContain('already-chosen');
  });

  /**
   * The `events` profile's five secrets (ADR 0017).
   *
   * `deploy/docker-compose.yml` requires these values and directs the operator
   * to `ocmgr doctor --init`; `--with-events` must generate them for the
   * profile to start.
   */
  it('writes the events profile’s secrets only when asked', async () => {
    const bare = join(mkdtempSync(join(tmpdir(), 'cf-doctor-')), '.env');
    await initEnvFile(bare);
    const without = parseEnvFile(readFileSync(bare, 'utf8'));
    expect(without.has('OUTPOST_API_KEY')).toBe(false);
    // Documented all the same: a variable an operator cannot discover is a
    // variable they cannot set, so the key is present, commented, with its
    // explanation — which is also what the `.env.example` contract test reads.
    expect(readFileSync(bare, 'utf8')).toContain('#OUTPOST_API_KEY=');

    const path = join(mkdtempSync(join(tmpdir(), 'cf-doctor-')), '.env');
    const r = await initEnvFile(path, { withEvents: true });
    const after = parseEnvFile(readFileSync(path, 'utf8'));
    for (const key of [
      'OUTPOST_URL',
      'OUTPOST_API_KEY',
      'OUTPOST_JWT_SECRET',
      'OUTPOST_AES_SECRET',
      'OUTPOST_REDIS_PASSWORD',
      'OUTPOST_RABBITMQ_PASSWORD',
    ]) {
      expect(after.get(key), key).toBeTruthy();
      expect(r.added, key).toContain(key);
    }
    // Distinct values, not one secret written five times.
    const secrets = [
      after.get('OUTPOST_API_KEY'),
      after.get('OUTPOST_JWT_SECRET'),
      after.get('OUTPOST_AES_SECRET'),
      after.get('OUTPOST_REDIS_PASSWORD'),
      after.get('OUTPOST_RABBITMQ_PASSWORD'),
    ];
    expect(new Set(secrets).size).toBe(5);
    // No `+`, `/` or `=`: these land on a redis-server command line and inside
    // an amqp:// URL, where each of those three needs quoting or escaping by a
    // different one of the three readers.
    for (const secret of secrets) expect(secret).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(r.notes.some((n) => n.includes('--profile events'))).toBe(true);
  });

  /** Re-running with the flag must not mint a second set over the first. */
  it('leaves the events secrets alone on a second run', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'cf-doctor-')), '.env');
    await initEnvFile(path, { withEvents: true });
    const first = parseEnvFile(readFileSync(path, 'utf8')).get('OUTPOST_API_KEY');
    const again = await initEnvFile(path, { withEvents: true });
    expect(again.kept).toContain('OUTPOST_API_KEY');
    expect(parseEnvFile(readFileSync(path, 'utf8')).get('OUTPOST_API_KEY')).toBe(first);
  });

  it('names the next steps, with the vendor URL where there is one', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'cf-doctor-')), '.env');
    const { nextSteps } = await initEnvFile(path);
    expect(nextSteps.length).toBeGreaterThan(0);
    expect(nextSteps.every((s) => s.what_to_say.length > 0)).toBe(true);
    expect(nextSteps.some((s) => s.human_url?.includes('api.slack.com'))).toBe(true);
    expect(nextSteps.some((s) => s.human_url === undefined)).toBe(true);
    // `exec` without -T allocates a TTY, which an agent's shell does not have.
    const steps = nextSteps.map((s) => s.what_to_say).join('\n');
    expect(steps).toContain('exec -T app ocmgr doctor --json');
    expect(steps).not.toMatch(/exec app/);
    expect(steps).toContain('curl -s http://localhost:3000/healthz');
    // Only the command prints an `admin user create` link; the server never logs it.
    expect(steps).not.toMatch(/that output and in the server log/);
  });

  it('names the configured public URL in the health check step', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'cf-doctor-')), '.env');
    const assignment = 'OCMGR_PUBLIC_URL="http://localhost:3100" # custom port\n';
    writeFileSync(path, assignment);
    const { nextSteps } = await initEnvFile(path);
    expect(readFileSync(path, 'utf8')).toContain(assignment);
    const steps = nextSteps.map((s) => s.what_to_say).join('\n');
    expect(steps).toContain('curl -s http://localhost:3100/healthz');
    expect(steps).not.toContain('localhost:3000');
    const own = join(mkdtempSync(join(tmpdir(), 'cf-doctor-')), '.env');
    const custom = await initEnvFile(own, { publicUrl: 'https://community.example' });
    expect(custom.nextSteps.map((s) => s.what_to_say).join('\n')).toContain(
      'curl -s https://community.example/healthz',
    );
  });
});

/**
 * A password that shipped with ocmgr is not a weak password, it is a
 * published one — and `deploy/.env.example`'s `change-me` is the likeliest
 * value on an instance somebody put on the internet, because `cp` is the
 * fastest route to a running stack.
 */
describe('the database password', () => {
  it('fails on every value that ships with the repo', () => {
    for (const bad of PUBLISHED_PASSWORDS) {
      const r = databasePasswordCheck({
        DATABASE_URL: `postgres://ocmgr:${bad}@db:5432/ocmgr`,
      });
      expect(r.status, bad).toBe('failed');
      expect(r.hint).toMatch(/doctor --init/);
    }
  });

  it('is case-insensitive, because Change-Me is the same password', () => {
    expect(databasePasswordCheck({ DATABASE_URL: 'postgres://u:Change-Me@db:5432/d' }).status).toBe(
      'failed',
    );
  });

  it('passes a password somebody chose', () => {
    expect(
      databasePasswordCheck({
        DATABASE_URL: 'postgres://ocmgr:hV8kQ2nR7pL4wX1zT6yB3mC9@db:5432/ocmgr',
      }).status,
    ).toBe('ok');
  });

  it('reads a percent-encoded password', () => {
    expect(
      databasePasswordCheck({ DATABASE_URL: 'postgres://u:change%2Dme@db:5432/d' }).status,
    ).toBe('failed');
  });

  it('skips rather than fails when there is no password to check', () => {
    // A socket, a client certificate, or a managed provider's own scheme.
    expect(databasePasswordCheck({ DATABASE_URL: 'postgres://u@db:5432/d' }).status).toBe(
      'skipped',
    );
    expect(databasePasswordCheck({}).status).toBe('skipped');
    expect(databasePasswordCheck({ DATABASE_URL: 'not a url' }).status).toBe('skipped');
  });
});

describe('the Polar token can do more than open a checkout page', () => {
  let server: Server | undefined;
  let base = '';
  /** What each path answers; tests mutate this between calls. */
  const answers: Record<string, [number, unknown]> = {};
  const product = (over: Record<string, unknown> = {}) => ({
    id: 'prod_live',
    name: 'Hosted',
    is_recurring: true,
    is_archived: false,
    prices: [{ amount_type: 'fixed', price_amount: 50000, price_currency: 'usd' }],
    ...over,
  });
  beforeAll(async () => {
    server = createServer((req, res) => {
      const path = (req.url ?? '').split('?')[0] ?? '';
      const [status, body] = answers[path] ?? [404, { error: 'unknown path' }];
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    });
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    server?.close();
  });
  const env = {
    OCMGR_BILLING: 'polar',
    POLAR_ACCESS_TOKEN: 'polar_oat_test',
    POLAR_PRODUCT_STARTER: 'prod_live',
    POLAR_PRODUCT_PRO: 'prod_pro',
    POLAR_METER_EVENTS_IN: 'meter_in',
    POLAR_METER_EVENTS_OUT: 'meter_out',
    POLAR_WEBHOOK_SECRET: 'whsec',
  };
  const happy = () => {
    answers['/v1/products/prod_live'] = [200, product()];
    answers['/v1/products/prod_pro'] = [200, product()];
    answers['/v1/subscriptions/'] = [200, { items: [], pagination: { total_count: 0 } }];
    answers['/v1/customers/'] = [200, { items: [], pagination: { total_count: 0 } }];
  };

  it('is skipped when billing is off, which is what a self-host is', async () => {
    const r = await billingPolarCheck({}, base);
    expect(r.status).toBe('skipped');
    expect(r.ok).toBe(true);
  });

  it('passes a token with every scope against a live subscription product', async () => {
    happy();
    const r = await billingPolarCheck(env, base);
    expect(r.status).toBe('ok');
    expect(r.detail).toContain('Hosted');
  });

  it('names the scope a token is missing, because the checkout page would not', async () => {
    // Exactly the token a "products, checkouts and webhooks" setup produces:
    // the product reads, the checkout opens, and the nightly reconcile 403s.
    happy();
    answers['/v1/subscriptions/'] = [403, { error: 'insufficient_scope' }];
    answers['/v1/customers/'] = [403, { error: 'insufficient_scope' }];
    const r = await billingPolarCheck(env, base);
    expect(r.status).toBe('failed');
    expect(r.detail).toContain('subscriptions:read');
    expect(r.detail).toContain('customers:read');
    expect(r.hint).toContain('customer_sessions:write');
  });

  it('tells a wrong-environment token from a missing product', async () => {
    happy();
    answers['/v1/products/prod_live'] = [401, { error: 'invalid_token' }];
    expect((await billingPolarCheck(env, base)).hint).toMatch(
      /sandbox token is refused by production/,
    );
    answers['/v1/products/prod_live'] = [404, { error: 'not found' }];
    expect((await billingPolarCheck(env, base)).detail).toMatch(/no product prod_live/);
  });

  it('refuses a product that cannot drive the gate: one-time, archived, or free in a currency', async () => {
    happy();
    answers['/v1/products/prod_live'] = [200, product({ is_recurring: false })];
    expect((await billingPolarCheck(env, base)).detail).toMatch(/not a subscription/);
    answers['/v1/products/prod_live'] = [200, product({ is_archived: true })];
    expect((await billingPolarCheck(env, base)).detail).toMatch(/archived/);
    // A second currency at zero also makes the product free.
    answers['/v1/products/prod_live'] = [
      200,
      product({
        prices: [
          { amount_type: 'fixed', price_amount: 0, price_currency: 'gbp' },
          { amount_type: 'fixed', price_amount: 50000, price_currency: 'usd' },
        ],
      }),
    ];
    const r = await billingPolarCheck(env, base);
    expect(r.status).toBe('failed');
    expect(r.detail).toMatch(/GBP \(fixed\)/);
  });

  it('catches the other two ways a price is free, not just a fixed zero', async () => {
    /*
     * `free` is Polar's own legacy amount type — absent from the 0.49 SDK
     * but returned by the API — and `custom` is pay-what-you-want,
     * where `minimum_amount` is what a customer may get away with. Both are a
     * subscription anybody can have for nothing, which is exactly what this
     * rule exists to catch; only checking `fixed` would wave them through.
     */
    happy();
    answers['/v1/products/prod_live'] = [
      200,
      product({ prices: [{ amount_type: 'free', price_currency: 'usd' }] }),
    ];
    expect((await billingPolarCheck(env, base)).status).toBe('failed');
    answers['/v1/products/prod_live'] = [
      200,
      product({ prices: [{ amount_type: 'custom', minimum_amount: 0, price_currency: 'usd' }] }),
    ];
    expect((await billingPolarCheck(env, base)).detail).toMatch(/USD \(custom\)/);
    // A pay-what-you-want price with a floor is a price, and passes.
    answers['/v1/products/prod_live'] = [
      200,
      product({
        prices: [{ amount_type: 'custom', minimum_amount: 50000, price_currency: 'usd' }],
      }),
    ];
    expect((await billingPolarCheck(env, base)).status).toBe('ok');
    // And an archived zero price is not a price anybody can check out at.
    answers['/v1/products/prod_live'] = [
      200,
      product({
        prices: [
          { amount_type: 'fixed', price_amount: 0, price_currency: 'gbp', is_archived: true },
          { amount_type: 'fixed', price_amount: 50000, price_currency: 'usd' },
        ],
      }),
    ];
    expect((await billingPolarCheck(env, base)).status).toBe('ok');
  });

  it('fails a polar mode the server would silently start with billing off', async () => {
    /*
     * `billingFromEnv` answers an incomplete `polar` configuration with `off`,
     * so a missing POLAR_WEBHOOK_SECRET means no /webhooks/polar, no gate and
     * no Billing section — with nothing in any log to say so. A check that
     * reported `ok` there would be reporting on four strings rather than on the
     * process the operator is about to start.
     */
    happy();
    const { POLAR_WEBHOOK_SECRET: _secret, ...noSecret } = env;
    const r = await billingPolarCheck(noSecret, base);
    expect(r.status).toBe('failed');
    expect(r.detail).toMatch(/POLAR_WEBHOOK_SECRET/);
    expect(r.detail).toMatch(/billing is off/);
    // The same for a POLAR_SERVER the server would refuse to read.
    expect((await billingPolarCheck({ ...env, POLAR_SERVER: 'staging' }, base)).status).toBe(
      'failed',
    );
  });
});

describe('checks that need no database', () => {
  it('skips the credential probes when there is no credential', async () => {
    for (const check of [githubTokenCheck, slackTokenCheck, publicUrlCheck]) {
      const r = await check({});
      expect(r.status).toBe('skipped');
      // A skip is not a failure: `doctor` must exit 0 on a workspace that runs
      // Slack exports only and has no tokens at all.
      expect(r.ok).toBe(true);
      expect(r.docs_url).toMatch(/^https:\/\//);
    }
  });

  it('fails when a configured public URL does not answer', async () => {
    // Port 1 is reserved and nothing listens on it.
    // Serving port 1 too, so the remapped-port fallback below cannot find an
    // app another process happens to run on 3000.
    const r = await publicUrlCheck({ OCMGR_PUBLIC_URL: 'http://127.0.0.1:1' }, 1);
    expect(r.status).toBe('failed');
    expect(r.detail).toContain('/healthz');
  });

  describe('a loopback public URL on a host port remapped with OCMGR_PORT', () => {
    // Inside the compose container `localhost:3100` is nothing; the app is on
    // the port it serves. This server stands in for that app.
    let app: Server;
    let servePort: number;
    let issuer = '';
    beforeAll(async () => {
      app = createServer((req, res) => {
        res.setHeader('content-type', 'application/json');
        if (req.url === '/healthz') res.end(JSON.stringify({ status: 'ok', database: 'ok' }));
        else if (req.url === '/.well-known/oauth-authorization-server')
          res.end(JSON.stringify({ issuer, jwks_uri: `${issuer}/auth/jwks` }));
        else if (req.url === '/auth/jwks') res.end(JSON.stringify({ keys: [{ kid: 'k' }] }));
        else res.writeHead(404).end('{}');
      });
      await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
      servePort = (app.address() as AddressInfo).port;
    });
    afterAll(async () => {
      await new Promise((resolve) => app?.close(resolve));
    });

    it('skips public_url with a hint naming the remap rather than the firewall', async () => {
      const r = await publicUrlCheck(
        { OCMGR_PUBLIC_URL: 'http://localhost:1', OCMGR_PORT: '1' },
        servePort,
      );
      expect(r.status).toBe('skipped');
      expect(r.ok).toBe(true);
      expect(r.detail).toContain(`127.0.0.1:${servePort}/healthz`);
      expect(r.hint).toContain('OCMGR_PORT');
      expect(r.hint).toContain('curl -s http://localhost:1/healthz');
      expect(r.hint).not.toMatch(/ufw|firewall/);
    });

    it('checks agent_auth against the app, keeping the configured URL as the issuer', async () => {
      issuer = 'http://localhost:1';
      const env = {
        OCMGR_AUTH_SECRET: 'x'.repeat(32),
        OCMGR_PUBLIC_URL: issuer,
        OCMGR_PORT: '1',
      };
      const r = await agentAuthCheck(env, servePort);
      expect(r.status).toBe('ok');
      expect(r.detail).toContain('issuer http://localhost:1, 1 signing key');
      expect(r.detail).toContain('OCMGR_PORT');
      // The issuer is still compared with the configured URL, not the one read.
      issuer = `http://127.0.0.1:${servePort}`;
      expect((await agentAuthCheck(env, servePort)).status).toBe('failed');
    });

    it('fails a loopback URL whose port is not the declared OCMGR_PORT', async () => {
      // On the host, or with a mistyped port, nothing was remapped.
      for (const env of [
        { OCMGR_PUBLIC_URL: 'http://localhost:1' },
        { OCMGR_PUBLIC_URL: 'http://localhost:1', OCMGR_PORT: '2' },
      ])
        expect((await publicUrlCheck(env, servePort)).status).toBe('failed');
    });

    it.each(['metadata', 'keys', 'redirect'])(
      'does not mask broken public %s with the healthy local app',
      async (failure) => {
        const proxy = createServer((req, res) => {
          if (failure === 'redirect') return res.writeHead(302, { location: '/login' }).end();
          if (failure === 'metadata' || req.url === '/auth/jwks')
            return res.end('<html>error</html>');
          res.end(JSON.stringify({ issuer, jwks_uri: `${issuer}/auth/jwks` }));
        });
        await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
        try {
          issuer = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
          const env = {
            OCMGR_AUTH_SECRET: 'x'.repeat(32),
            OCMGR_PUBLIC_URL: issuer,
            OCMGR_PORT: new URL(issuer).port,
          };
          expect((await agentAuthCheck(env, servePort)).status).toBe('failed');
        } finally {
          await new Promise((resolve) => proxy.close(resolve));
        }
      },
    );

    it('still fails a non-loopback URL that does not answer', async () => {
      const r = await publicUrlCheck({ OCMGR_PUBLIC_URL: 'http://doctor-test.invalid' }, servePort);
      expect(r.status).toBe('failed');
    });
  });

  it('skips the agent authorization server when there is no sign-in at all', async () => {
    const r = await agentAuthCheck({});
    expect(r.status).toBe('skipped');
    expect(r.ok).toBe(true);
    // The skip has to say what an agent does instead, or an operator reads it
    // as "MCP is broken here".
    expect(r.hint).toMatch(/API key/);
  });

  it('refuses a plain-http public URL for the agent authorization server', async () => {
    const r = await agentAuthCheck({
      OCMGR_AUTH_SECRET: 'x'.repeat(32),
      OCMGR_PUBLIC_URL: 'http://community.example',
    });
    expect(r.status).toBe('failed');
    // Named, so somebody knows which variable to change.
    expect(r.detail).toContain('OCMGR_PUBLIC_URL');
    expect(r.detail).toContain('https');
  });

  it('accepts loopback http, which is what local development is', async () => {
    // Port 1 is reserved, so this gets past the scheme rule and fails on the
    // fetch — which is the point: the scheme is not what refused it.
    const r = await agentAuthCheck(
      {
        OCMGR_AUTH_SECRET: 'x'.repeat(32),
        OCMGR_PUBLIC_URL: 'http://127.0.0.1:1',
      },
      1,
    );
    expect(r.status).toBe('failed');
    expect(r.detail).toContain('.well-known/oauth-authorization-server');
  });

  it('skips the signing key when there is no sign-in, and when the URL is wrong', async () => {
    const none = await signingKeyCheck({});
    expect(none.status).toBe('skipped');
    expect(none.ok).toBe(true);

    // `agent_auth` already names the part of the URL to fix; repeating it here
    // would be two failures for one cause.
    const badUrl = await signingKeyCheck({
      OCMGR_AUTH_SECRET: 'x'.repeat(32),
      OCMGR_PUBLIC_URL: 'http://community.example',
    });
    expect(badUrl.status).toBe('skipped');
    expect(badUrl.detail).toContain('agent_auth');
  });

  it('checks the data directory only when there is one', async () => {
    expect((await dataDirCheck({})).status).toBe('skipped');
    const dir = mkdtempSync(join(tmpdir(), 'cf-doctor-data-'));
    expect((await dataDirCheck({ OCMGR_DATA_DIR: dir })).status).toBe('ok');
    // A path under a file gives ENOTDIR at once on every platform. On Linux,
    // recursive mkdir under `/proc` never returns (see fs-probe.ts).
    const file = join(mkdtempSync(join(tmpdir(), 'cf-doctor-data-')), 'a-file');
    writeFileSync(file, '');
    const r = await dataDirCheck({ OCMGR_DATA_DIR: join(file, 'nope') });
    expect(r.status).toBe('failed');
    expect(r.hint).toMatch(/uid 1000/);
  });

  it('reports an unreachable database rather than throwing', async () => {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({
      connectionString: 'postgres://nobody:nobody@127.0.0.1:1/none',
      connectionTimeoutMillis: 2_000,
    });
    try {
      const r = await postgresCheck(pool);
      expect(r.status).toBe('failed');
      expect(r.hint).toMatch(/DATABASE_URL/);
    } finally {
      await pool.end().catch(() => undefined);
    }
  });
});

describe.skipIf(databaseUrl() === null)('checks against a migrated database', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  it('warns about private egress across workspaces without requiring events', async () => {
    await seedWorkspace(t.system);
    await seedWorkspace(t.system);
    for (const env of [{}, { OCMGR_EGRESS_PRIVATE: 'allow' }]) {
      const result = await egressWorkspaceCheck(env, t.db);
      expect(result.ok).toBe(true);
      expect(result.detail).toContain('Warning:');
      expect(result.detail).toContain('more than one workspace');
      expect(result.hint).toContain('OCMGR_EGRESS_PRIVATE=deny');
    }
    expect(
      (await egressWorkspaceCheck({ OCMGR_EGRESS_PRIVATE: 'deny' }, t.db)).detail,
    ).not.toContain('Warning:');
  });

  it('catches a signing key the current secret cannot decrypt', async () => {
    const env = {
      OCMGR_AUTH_SECRET: 'the-original-secret-'.padEnd(40, 'x'),
      OCMGR_PUBLIC_URL: 'http://127.0.0.1:3999',
    };
    // Nothing has signed anything yet: early, not broken.
    const fresh = await signingKeyCheck(env, t.url);
    expect(fresh.status).toBe('ok');

    /*
     * Mint a key under the original secret, the way the first sign-in does,
     * then ask the same question with a rotated one. This is the whole failure
     * `agent_auth` cannot see: `/auth/jwks` keeps serving the public half from
     * a column stored in the clear while the private half becomes unreadable.
     */
    const pool = createAuthPool(t.url);
    const auth = createAuth({
      pool,
      secret: env.OCMGR_AUTH_SECRET,
      publicUrl: env.OCMGR_PUBLIC_URL,
      createWorkspace: async () => ({ id: '00000000-0000-4000-8000-000000000000' }),
      log: () => undefined,
    });
    try {
      const jwks = await auth.handler(new Request(`${env.OCMGR_PUBLIC_URL}/auth/jwks`));
      expect(jwks.status).toBe(200);
    } finally {
      await auth.ready.catch(() => undefined);
      await pool.end();
    }

    expect((await signingKeyCheck(env, t.url)).status).toBe('ok');

    const rotated = await signingKeyCheck(
      { ...env, OCMGR_AUTH_SECRET: 'a-different-secret-'.padEnd(40, 'y') },
      t.url,
    );
    expect(rotated.status).toBe('failed');
    expect(rotated.detail).toMatch(/decrypt private key/i);
    // The hint has to name the way out, because there is no obvious one.
    expect(rotated.hint).toContain('auth_jwks');
    expect(rotated.hint).toMatch(/OCMGR_AUTH_SECRET/);
  });

  it('passes every database check on a freshly migrated database', async () => {
    for (const check of [postgresCheck, extensionsCheck, migrationsCheck, appRoleCheck, rlsCheck]) {
      const r = await check(t.pool);
      expect(r, `${r.name}: ${r.detail}`).toMatchObject({ status: 'ok', ok: true });
    }
  });

  it('notices a table that is not covered by row-level security', async () => {
    // The catalog lint is the point of the check: a table added by hand, or a
    // policy dropped during an incident, is invisible until someone reads
    // another workspace's rows.
    await t.superuser.query('create table public.doctor_lint_probe (workspace_id uuid)');
    try {
      const r = await rlsCheck(t.pool);
      expect(r.status).toBe('failed');
      expect(r.detail).toContain('doctor_lint_probe');
    } finally {
      await t.superuser.query('drop table public.doctor_lint_probe');
    }
    expect((await rlsCheck(t.pool)).status).toBe('ok');
  });

  /*
   * The ledger can have the right number of rows without being at head: the
   * migrator applies whatever is newer than the newest `created_at`, so that
   * timestamp must be checked too. Each case restores the ledger because the
   * next test reads the same database.
   */
  it('is not at head when the newest recorded timestamp is not the journal last', async () => {
    const newest = `(select id from drizzle.__drizzle_migrations order by created_at desc limit 1)`;
    for (const [delta, expected] of [
      [-1, /pending/],
      [1, /newer than this build/],
    ] as const) {
      await t.superuser.query(
        `update drizzle.__drizzle_migrations set created_at = created_at + $1 where id = ${newest}`,
        [delta],
      );
      try {
        const r = await migrationsCheck(t.pool);
        expect(r.status, r.detail).toBe('failed');
        expect(r.detail).toMatch(expected);
      } finally {
        await t.superuser.query(
          `update drizzle.__drizzle_migrations set created_at = created_at - $1 where id = ${newest}`,
          [delta],
        );
      }
    }
    expect((await migrationsCheck(t.pool)).status).toBe('ok');
  });

  it('names a journal entry behind the head that the ledger never recorded', async () => {
    const journal = migrationJournal();
    const middle = journal[Math.floor(journal.length / 2)];
    if (middle === undefined) throw new Error('no journal');
    const removed = await t.superuser.query<{ hash: string }>(
      'delete from drizzle.__drizzle_migrations where created_at = $1 returning hash',
      [middle.when],
    );
    expect(removed.rows).toHaveLength(1);
    try {
      const r = await migrationsCheck(t.pool);
      expect(r.status).toBe('failed');
      expect(r.detail).toContain(middle.tag);
      // `ocmgr migrate` is not the way out: the migrator only looks forward.
      expect(r.hint).toMatch(/will not apply/);
    } finally {
      await t.superuser.query(
        'insert into drizzle.__drizzle_migrations (hash, created_at) values ($1, $2)',
        [removed.rows[0]?.hash, middle.when],
      );
    }
    expect((await migrationsCheck(t.pool)).status).toBe('ok');
  });

  it('notices a migration that has not been applied', async () => {
    // Simulating "the image is newer than the database" the only way that is
    // honest: remove the last applied row and ask again.
    await t.superuser.query(
      'delete from drizzle.__drizzle_migrations where id = (select id from drizzle.__drizzle_migrations order by created_at desc limit 1)',
    );
    const r = await migrationsCheck(t.pool);
    expect(r.status).toBe('failed');
    expect(r.hint).toMatch(/ocmgr migrate/);
  });
});

/**
 * `ocmgr backup` and `doctor`'s `backup_target` (ADR 0014).
 *
 * The database half needs a real Postgres and `pg_dump`, and neither is
 * guaranteed on a laptop — so the parts that can be tested without either are
 * tested without either, and the one that cannot skips loudly rather than
 * pretending. What is under test here is the reasoning around the dump: where
 * it goes, what it refuses, what it records, and what it deletes.
 */
describe('where a backup goes', () => {
  it('is the data directory unless something says otherwise', () => {
    expect(backupDir({})).toBe('/data/backups');
    expect(backupDir({ OCMGR_DATA_DIR: '/srv/cf' })).toBe('/srv/cf/backups');
    expect(backupDir({ OCMGR_BACKUP_DIR: '/mnt/dumps' })).toBe('/mnt/dumps');
    // An exported-but-empty variable is a variable that is not set, which is
    // the rule the whole env schema applies.
    expect(backupDir({ OCMGR_BACKUP_DIR: '', OCMGR_DATA_DIR: '/srv/cf' })).toBe('/srv/cf/backups');
  });
});

/**
 * The password must not reach the argument vector. `ps` on a shared box shows
 * every argument of every process, so `pg_dump 'postgres://u:p@host/db'` is a
 * password published to everybody with a shell there.
 */
describe('how pg_dump is told where to connect', () => {
  const url = 'postgres://cf_user:s3cr%40t@db.example:6432/ocmgr?sslmode=require';

  it('puts the password in the environment and nothing else', () => {
    const { args, env } = pgDumpConnection(url);
    expect(args.join(' ')).not.toContain('s3cr');
    expect(args).toContain('--host=db.example');
    expect(args).toContain('--port=6432');
    expect(args).toContain('--dbname=ocmgr');
    expect(args).toContain('--username=cf_user');
    // Percent-encoding is undone: libpq wants the real password, and `s3cr@t`
    // arriving as `s3cr%40t` is an authentication failure nobody can read.
    expect(env.PGPASSWORD).toBe('s3cr@t');
  });

  /**
   * Managed Postgres requires TLS and says so in the URL. Drop it and every
   * dump fails with "no pg_hba.conf entry … SSL off", which reads as a
   * credentials problem rather than a missing flag.
   */
  it('preserves the database client’s effective TLS verification for the dump', () => {
    expect(pgDumpConnection(url).env.PGSSLMODE).toBe('verify-full');
    expect(pgDumpConnection('postgres://h/db').env.PGSSLMODE).toBeUndefined();
  });

  it('defaults the port rather than passing an empty one', () => {
    expect(pgDumpConnection('postgres://h/db').args).toContain('--port=5432');
  });
});

describe('reading a tool version', () => {
  it('answers null for something that is not installed', async () => {
    expect(await toolVersion('ocmgr-no-such-binary-xyz')).toBeNull();
  });

  it('reads the major out of what pg_dump prints', () => {
    expect(majorVersion('pg_dump (PostgreSQL) 17.4')).toBe(17);
    expect(majorVersion('pg_dump (PostgreSQL) 15.10 (Debian 15.10-1)')).toBe(15);
    expect(majorVersion(null)).toBeNull();
    expect(majorVersion('nonsense')).toBeNull();
  });
});

/**
 * The check, driven through a temporary directory rather than a database: every
 * state it reports is a fact about the filesystem and PATH.
 */
describe('the backup_target check', () => {
  const dir = () => mkdtempSync(join(tmpdir(), 'cf-backup-'));

  /**
   * An install that has never configured one. Not a failure — ADR 0014 asks for
   * the command and the schedule, and telling every fresh install it is broken
   * would make the report noise on the day it matters.
   */
  it('skips when nothing is configured and no dump exists', async () => {
    // Neither variable set: the directory is derived from the data directory,
    // which every install has, so its emptiness is the whole signal.
    const r = await backupTargetCheck({ OCMGR_DATA_DIR: dir() });
    expect(r.status).toBe('skipped');
    expect(r.ok).toBe(true);
    expect(r.hint).toMatch(/age-keygen/);
  });

  /**
   * …but setting a destination *is* configuring one, so the same empty
   * directory becomes a failure the moment somebody has said where dumps go.
   * "I set this up and nothing has run" is the state worth being loud about.
   */
  it('still skips unconfigured backups after the worker writes local dumps', async () => {
    const data = dir();
    mkdirSync(join(data, 'backups'));
    writeFileSync(join(data, 'backups', 'ocmgr-decisions-2026.dump'), 'local unencrypted dump');
    const result = await backupTargetCheck({ OCMGR_DATA_DIR: data });
    expect(result.status).toBe('skipped');
    expect(result.detail).toContain('1 local dump(s)');
    expect(result.hint).toContain('OCMGR_BACKUP_PUBKEY');
  });

  it('does not skip once a destination has been named', async () => {
    const r = await backupTargetCheck({ OCMGR_BACKUP_DIR: dir() });
    expect(r.status).toBe('failed');
  });

  /**
   * The state that reads as a working backup and is not: a directory, a
   * recipient, and dumps written in the clear because `age` was never there.
   * The check fails on the *unencrypted* case too, because a dump is every
   * address in the community and its purpose is to be copied elsewhere.
   */
  it('fails when a destination is configured and nothing encrypts the dump', async () => {
    const d = dir();
    const r = await backupTargetCheck({ OCMGR_BACKUP_DIR: d });
    // pg_dump may or may not be installed on the machine running this; both
    // answers are failures and both name what to install.
    expect(r.status).toBe('failed');
    expect(r.hint).toMatch(/postgresql-client|age-keygen/);
  });

  it('fails when the directory cannot be written to', async () => {
    const d = join(dir(), 'sub');
    mkdirSync(d);
    chmodSync(d, 0o500);
    try {
      const r = await backupTargetCheck({
        OCMGR_BACKUP_DIR: join(d, 'backups'),
        OCMGR_BACKUP_PUBKEY: pqRecipient,
      });
      expect(r.status).toBe('failed');
      // Either pg_dump is missing (checked first) or the directory is; both
      // are the honest failure and both are actionable.
      expect(r.detail).toMatch(/not writable|pg_dump/);
    } finally {
      chmodSync(d, 0o700);
    }
  });

  /**
   * The failure a nightly job actually has: it stopped weeks ago, and a
   * directory of old dumps looks exactly like a working backup in a listing.
   */
  it('fails on a stale newest dump when the tools are all there', async () => {
    ensureBackupToolsOnPath();
    if ((await toolVersion('pg_dump')) === null || !hasPostQuantumAge()) return;
    const d = dir();
    const old = join(d, 'ocmgr-20240101T000000Z.dump.age');
    writeFileSync(old, 'x');
    // Copying or touching an old archive today cannot make its snapshot recent.
    const r = await backupTargetCheck({
      OCMGR_BACKUP_DIR: d,
      OCMGR_BACKUP_PUBKEY: pqRecipient,
    });
    expect(r.status).toBe('failed');
    expect(r.detail).toMatch(/day\(s\) old/);
  });

  /**
   * A classic X25519 key still encrypts, and `backup` still uses it, but a dump
   * kept off-site for weeks is the file a "harvest now, decrypt later"
   * attacker wants, so the check fails it and names the post-quantum fix.
   */
  it('fails a classic X25519 recipient', async () => {
    ensureBackupToolsOnPath();
    if ((await toolVersion('pg_dump')) === null || (await toolVersion('age', '--version')) === null)
      return;
    const r = await backupTargetCheck({
      OCMGR_BACKUP_DIR: dir(),
      OCMGR_BACKUP_PUBKEY: `age1${'q'.repeat(58)}`,
    });
    expect(r.status).toBe('failed');
    expect(r.detail).toContain('not post-quantum');
    expect(r.hint).toContain('age-keygen -pq');
  });

  it('passes on a recent encrypted dump', async () => {
    ensureBackupToolsOnPath();
    if ((await toolVersion('pg_dump')) === null || !hasPostQuantumAge()) return;
    const d = dir();
    const stamp = new Date()
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\.\d+Z$/, 'Z');
    writeFileSync(join(d, `ocmgr-${stamp}.dump.age`), 'x');
    const r = await backupTargetCheck({
      OCMGR_BACKUP_DIR: d,
      OCMGR_BACKUP_PUBKEY: pqRecipient,
    });
    expect(r.status).toBe('ok');
    // No bucket, which is a supported way to run and is said out loud rather
    // than reported as a plain tick: the dump is on the same disk as the
    // database it is of.
    expect(r.detail).toMatch(/local only/);
  });

  it('rejects a mistyped PQ recipient even when a recent encrypted dump exists', async () => {
    if (!hasPostQuantumAge() || (await toolVersion('pg_dump')) === null) return;
    const d = dir();
    const stamp = new Date()
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\.\d+Z$/, 'Z');
    writeFileSync(join(d, `ocmgr-${stamp}.dump.age`), 'fixture');
    const corrupted = pqRecipient.slice(0, -1) + (pqRecipient.endsWith('q') ? 'p' : 'q');
    const result = await backupTargetCheck({ OCMGR_BACKUP_DIR: d, OCMGR_BACKUP_PUBKEY: corrupted });
    expect(result.status).toBe('failed');
    expect(result.detail).toContain('cannot encrypt');
    expect(JSON.stringify(result)).not.toContain(corrupted);
  });

  it('excludes decisions and unfinished dumps from local fallback evidence', async () => {
    ensureBackupToolsOnPath();
    if ((await toolVersion('pg_dump')) === null || !hasPostQuantumAge()) return;
    const d = dir();
    const staged = 'ocmgr-20260101T000000Z.dump.age';
    for (const name of ['ocmgr-decisions-20260102T000000Z.dump.age', staged, `${staged}.partial`])
      writeFileSync(join(d, name), 'fixture');
    const env = { OCMGR_BACKUP_DIR: d, OCMGR_BACKUP_PUBKEY: pqRecipient };
    expect(await backupTargetCheck(env)).toMatchObject({
      status: 'failed',
      detail: expect.stringContaining('No completed full backup'),
    });
    writeFileSync(join(d, 'ocmgr-20260101T000000Z.dump'), 'unencrypted');
    expect(await backupTargetCheck(env)).toMatchObject({
      status: 'failed',
      detail: expect.stringContaining('without encryption'),
    });
  });
});

/**
 * The `outpost` check (ADR 0017), against a stub that answers the way Outpost's
 * API does.
 *
 * A stub for the same reason the trusted-proxy one below is: what is under test
 * is the *report*. Four of these states are silent in production — a URL with
 * no key, a URL pointing at the portal, a key Outpost refuses, and a workspace
 * with no tenant — and the fifth is the ordinary install that has never turned
 * the profile on, which must come out `skipped` rather than red.
 */
describe('outbound events', () => {
  let server: Server;
  let base: string;
  /** What the next request gets: [status, contentType, body]. */
  let reply: [number, string, string] = [200, 'application/json', '{}'];
  let seen: { path: string; auth: string | null } | null = null;

  beforeAll(async () => {
    server = createServer((req, res) => {
      seen = { path: req.url ?? '', auth: req.headers.authorization ?? null };
      const [status, type, body] = reply;
      res.writeHead(status, { 'content-type': type });
      res.end(body);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    server?.close();
  });

  /**
   * The ordinary install, and the one this must not fail: no Outpost, every
   * event still recorded into `outbound_events` and readable through
   * `ocmgr events list`. Delivery is the optional half.
   */
  it('skips on an instance with no Outpost', async () => {
    const r = await outpostCheck({});
    expect(r.status).toBe('skipped');
    expect(r.ok).toBe(true);
    // Delivery is switched on the same way under either policy.
    expect(r.hint).toContain('--profile events up -d --build');
    expect(r.hint).toContain('OCMGR_EGRESS_PRIVATE=deny');
    expect(r.hint).not.toContain('OCMGR_EGRESS_PRIVATE=allow');
  });

  /** Deny with no admission: a process that did not configure its egress from this URL. */
  it('refuses configured delivery under deny before probing an origin it did not admit', async () => {
    seen = null;
    const r = await outpostCheck({
      OUTPOST_URL: base,
      OUTPOST_API_KEY: 'private-test-key',
      OCMGR_EGRESS_PRIVATE: 'deny',
    });
    expect(r.status).toBe('failed');
    expect(r.detail).toContain('not the origin this process admitted');
    expect(r.hint).toContain('OUTPOST_URL named when the process started');
    expect(r.hint).not.toMatch(/unset/);
    expect(JSON.stringify(r)).not.toContain('private-test-key');
    expect(seen).toBeNull();
  });

  describe('under private-egress deny with OUTPOST_URL admitted at startup', () => {
    afterEach(() => configureEgress('allow'));
    const denyEnv = () => ({
      OUTPOST_URL: base,
      OUTPOST_API_KEY: 'k',
      OCMGR_EGRESS_PRIVATE: 'deny',
      OCMGR_WORKSPACE: 'ws-1',
    });

    it('is reached through the operator-configured origin and says so', async () => {
      configureEgress('deny', { admit: { events: base } });
      reply = [200, 'application/json', '[{"id":"d1","type":"webhook","disabled_at":null}]'];
      const r = await outpostCheck(denyEnv());
      expect(r.status).toBe('ok');
      expect(r.detail).toContain('through the operator-configured origin under deny');
      expect(r.detail).toMatch(/1 destination/);
    });

    it('fails on an enabled queue destination the boundary does not cover', async () => {
      configureEgress('deny', { admit: { events: base } });
      reply = [
        200,
        'application/json',
        JSON.stringify([
          { id: 'd1', type: 'webhook', disabled_at: null },
          { id: 'd2', type: 'aws_sqs', disabled_at: null },
          { id: 'd4', type: 'rabbitmq', disabled_at: null },
          { id: 'd3', type: 'kafka', disabled_at: '2026-09-01T00:00:00Z' },
        ]),
      ];
      const r = await outpostCheck(denyEnv());
      expect(r.status).toBe('failed');
      expect(r.detail).toContain('d2 (aws_sqs)');
      // RabbitMQ tunnels through the egress proxy, so it is covered.
      expect(r.detail).not.toContain('d4');
      expect(r.detail).not.toContain('d3');
      expect(r.hint).toContain('ocmgr events destination disable');
    });

    it('does not fail on a queue destination the operator allowed', async () => {
      configureEgress('deny', { admit: { events: base } });
      reply = [200, 'application/json', '[{"id":"d2","type":"rabbitmq","disabled_at":null}]'];
      const r = await outpostCheck({ ...denyEnv(), OCMGR_QUEUE_DESTINATIONS: 'allow' });
      expect(r.status).toBe('ok');
    });

    it('says nothing about the boundary under allow', async () => {
      reply = [200, 'application/json', '[{"id":"d2","type":"rabbitmq","disabled_at":null}]'];
      const r = await outpostCheck({ ...denyEnv(), OCMGR_EGRESS_PRIVATE: 'allow' });
      expect(r.status).toBe('ok');
      expect(r.detail).not.toContain('under deny');
    });
  });

  it('reports the policy and the one admitted origin as egress_private', () => {
    expect(egressCheck({}).detail).toBe('Private-network egress: allow');
    expect(egressCheck({ OCMGR_HOSTED: '1' }).detail).toBe('Private-network egress: deny');
    const denied = egressCheck({ OCMGR_EGRESS_PRIVATE: 'deny', OUTPOST_URL: `${base}/` });
    expect(denied.status).toBe('ok');
    expect(denied.detail).toContain(`operator-configured origin ${base} (OUTPOST_URL)`);
    expect(denied.detail).toContain('no other private destination');
    expect(egressCheck({ OCMGR_EGRESS_PRIVATE: 'allow', OUTPOST_URL: base }).detail).toBe(
      'Private-network egress: allow',
    );
    expect(egressCheck({ OCMGR_EGRESS_PRIVATE: 'oops' }).status).toBe('failed');
  });

  it('names a load-test host map without failing, and fails a bad or refused one', () => {
    const OCMGR_EGRESS_HOSTS = 'slack.com=203.0.113.9,api.typeform.com=fdaa::3';
    const mapped = egressCheck({ OCMGR_HOSTED: '1', OCMGR_EGRESS_HOSTS });
    expect(mapped.status).toBe('ok');
    expect(mapped.detail).toContain('Private-network egress: deny');
    expect(mapped.detail).toContain('OCMGR_EGRESS_HOSTS connects slack.com, api.typeform.com');
    const polar = egressCheck({ OCMGR_BILLING: 'polar', OCMGR_EGRESS_HOSTS });
    expect(polar.status).toBe('failed');
    expect(polar.detail).toContain('refused with OCMGR_BILLING=polar');
    const bad = egressCheck({ OCMGR_EGRESS_HOSTS: 'slack.com=203.0.113.9,*.zoom.us=fdaa::3' });
    expect(bad.status).toBe('failed');
    expect(bad.detail).toContain('"*.zoom.us=fdaa::3" uses a wildcard');
    expect(bad.detail).not.toContain('203.0.113.9');
    expect(checkEnv({ DATABASE_URL: BASE, OCMGR_EGRESS_HOSTS }).ok).toBe(true);
    expect(
      checkEnv({ DATABASE_URL: BASE, OCMGR_EGRESS_HOSTS: '127.0.0.1=203.0.113.9' }).issues,
    ).toEqual([
      {
        key: 'OCMGR_EGRESS_HOSTS',
        message: expect.stringContaining('the key must be a hostname'),
      },
    ]);
  });

  it('warns when an unset policy runs the app under allow and the compose events image under deny', () => {
    const warned = egressCheck({ OUTPOST_URL: 'http://outpost:3333', OCMGR_EGRESS_PRIVATE: '' });
    expect(warned.status).toBe('ok');
    expect(warned.detail).toContain('Private-network egress: allow');
    expect(warned.detail).toContain('Warning: OCMGR_EGRESS_PRIVATE is unset');
    expect(warned.detail).toContain('defaults to deny');
    expect(warned.hint).toContain('Set OCMGR_EGRESS_PRIVATE explicitly');
    // Unset with no delivery configured, or set explicitly either way, is not a mismatch.
    expect(egressCheck({}).detail).toBe('Private-network egress: allow');
    expect(
      egressCheck({ OUTPOST_URL: 'http://outpost:3333', OCMGR_EGRESS_PRIVATE: 'allow' }).detail,
    ).toBe('Private-network egress: allow');
    expect(
      egressCheck({ OUTPOST_URL: 'http://outpost:3333', OCMGR_HOSTED: '1' }).detail,
    ).not.toContain('Warning');
  });

  it('warns, and never fails, when queue destinations are allowed under deny', () => {
    const warned = egressCheck({
      OCMGR_EGRESS_PRIVATE: 'deny',
      OUTPOST_URL: base,
      OCMGR_QUEUE_DESTINATIONS: 'allow',
    });
    expect(warned.status).toBe('ok');
    expect(warned.ok).toBe(true);
    expect(warned.detail).toContain(
      'Warning: queue destinations allowed by OCMGR_QUEUE_DESTINATIONS=allow; queue transports have no egress boundary',
    );
    expect(warned.hint).toContain('OCMGR_QUEUE_DESTINATIONS');
    for (const env of [
      { OCMGR_EGRESS_PRIVATE: 'deny', OCMGR_QUEUE_DESTINATIONS: 'deny' },
      { OCMGR_EGRESS_PRIVATE: 'deny' },
      { OCMGR_EGRESS_PRIVATE: 'allow', OCMGR_QUEUE_DESTINATIONS: 'allow' },
    ]) {
      const r = egressCheck(env);
      expect(r.detail, JSON.stringify(env)).not.toContain('Warning');
      expect(r.hint, JSON.stringify(env)).toBeUndefined();
    }
  });

  /** The half-configured state, which `outpostConfig` refuses and this names. */
  it('fails on a URL with no key, which is the shape that stays quiet', async () => {
    const r = await outpostCheck({ OUTPOST_URL: base });
    expect(r.status).toBe('failed');
    expect(r.detail).toMatch(/without its service credential/);
    expect(r.detail).not.toMatch(/outpost/i);
  });

  it('fails when nothing answers at the URL', async () => {
    // Port 1 on loopback: nothing listens, so the connection is refused
    // immediately rather than hanging until the timeout.
    const r = await outpostCheck({ OUTPOST_URL: 'http://127.0.0.1:1', OUTPOST_API_KEY: 'k' });
    expect(r.status).toBe('failed');
    expect(r.detail).toMatch(/did not answer/);
    // An events image whose egress proxy could not bind looks like this.
    expect(r.hint).toContain('exits non-zero only if the proxy cannot bind');
    expect(r.hint).not.toContain('status 78');
  });

  /**
   * The one-word mistake that wears a parser error's clothes: Outpost serves
   * its portal at `/` and its API under `/api/v1`, so a URL with a path already
   * on it is left alone — and the portal answers `index.html` with a 200.
   */
  it('fails when the URL reaches the portal rather than the API', async () => {
    reply = [200, 'text/html; charset=utf-8', '<!doctype html>'];
    const r = await outpostCheck({ OUTPOST_URL: base, OUTPOST_API_KEY: 'k' });
    expect(r.status).toBe('failed');
    expect(r.detail).toMatch(/portal/);
    expect(r.hint).toMatch(/service origin/);
  });

  it('fails when Outpost refuses the key, which is a 401 on every publish', async () => {
    reply = [401, 'application/json', '{"message":"unauthorized"}'];
    const r = await outpostCheck({
      OUTPOST_URL: base,
      OUTPOST_API_KEY: 'wrong',
      OCMGR_WORKSPACE: 'ws-1',
    });
    expect(r.status).toBe('failed');
    expect(r.detail).toMatch(/refused the API key/);
  });

  /**
   * A fresh instance that has published nothing. `ok`, and it says why — the
   * alternative would be `doctor` creating the tenant, and `doctor` does not
   * change things.
   */
  it.each([
    ['ABCDEFAB-1234-4123-8123-ABCDEFABCDEF', 'abcdefab-1234-4123-8123-abcdefabcdef'],
    ['OpaqueTenant', 'OpaqueTenant'],
  ])('probes the same delivery tenant as the publisher for %s', async (workspace, tenant) => {
    reply = [200, 'application/json', '[{"id":"d1"}]'];
    const result = await outpostCheck({
      OUTPOST_URL: base,
      OUTPOST_API_KEY: 'k',
      OCMGR_WORKSPACE: workspace,
    });
    expect(result.status).toBe('ok');
    expect(seen?.path).toBe(`/api/v1/tenants/${tenant}/destinations`);
  });

  it('passes, saying so, when the workspace has no tenant yet', async () => {
    reply = [404, 'application/json', '{"message":"not found"}'];
    const r = await outpostCheck({
      OUTPOST_URL: base,
      OUTPOST_API_KEY: 'k',
      OCMGR_WORKSPACE: 'ws-1',
    });
    expect(r.status).toBe('ok');
    expect(r.detail).toMatch(/no tenant yet/);
  });

  /**
   * Outpost's tenant-scoped path includes `tenants/`.
   * `/api/v1/{ws}/destinations` returns 404 for every workspace; treating that
   * as "no tenant yet" would report `ok` without exercising the key.
   */
  it('passes with the destination count, and asks under /api/v1/tenants with the key', async () => {
    reply = [200, 'application/json', '[{"id":"d1"},{"id":"d2"}]'];
    const r = await outpostCheck({
      OUTPOST_URL: base,
      OUTPOST_API_KEY: 'secret',
      OCMGR_WORKSPACE: 'ws-1',
    });
    expect(r.status).toBe('ok');
    expect(r.detail).toMatch(/2 destination/);
    expect(seen?.path).toBe('/api/v1/tenants/ws-1/destinations');
    expect(seen?.auth).toBe('Bearer secret');
    // The one thing it cannot see, said rather than implied.
    expect(r.detail).toMatch(/DESTINATIONS_WEBHOOK_MODE is not visible/);
  });

  /** With no workspace there is nothing to ask about, and it says that too. */
  it('passes without exercising the key when no workspace is configured', async () => {
    reply = [200, 'application/json', '{}'];
    const r = await outpostCheck({ OUTPOST_URL: base, OUTPOST_API_KEY: 'k' });
    expect(r.status).toBe('ok');
    expect(r.detail).toMatch(/OCMGR_WORKSPACE/);
  });

  /**
   * The database check names which role Outpost logs in as. A superuser
   * connection reads every workspace without complaint, while a role that
   * cannot log in produces only a password-authentication failure from a
   * container without a healthcheck.
   */
  describe.skipIf(databaseUrl() === null)('the database role Outpost connects as', () => {
    let db: TestDatabase;

    beforeAll(async () => {
      db = await freshDatabase();
      reply = [200, 'application/json', '[]'];
    }, 120_000);
    afterAll(async () => {
      await db?.close();
    });

    it('fails when Outpost would connect as a superuser', async () => {
      // `t.superuser` gives Outpost unrestricted access on the same host.
      const superuserUrl = new URL(db.url);
      superuserUrl.username = new URL(databaseUrl() ?? '').username;
      const r = await outpostCheck({
        OUTPOST_URL: base,
        OUTPOST_API_KEY: 'k',
        DATABASE_URL: db.url,
        OUTPOST_POSTGRES_URL: superuserUrl.toString(),
      });
      expect(r.status).toBe('failed');
      expect(r.detail).toMatch(/superuser|bypass row-level security/);
      expect(r.hint).toMatch(/ocmgr_outpost/);
    });

    it('fails when the role exists but no boot has given it a password', async () => {
      // Migration 0039 creates it NOLOGIN and this database has never run
      // `applyOutpostPassword`, which is the state of an operator who wrote the
      // `.env` and started the profile without restarting the app.
      const r = await outpostCheck({
        OUTPOST_URL: base,
        OUTPOST_API_KEY: 'k',
        DATABASE_URL: db.url,
      });
      expect(r.status).toBe('failed');
      expect(r.detail).toMatch(/cannot log in/);
      expect(r.hint).toMatch(/OUTPOST_POSTGRES_PASSWORD/);
    });

    it('fails when OUTPOST_POSTGRES_URL names a role that is not there', async () => {
      const other = new URL(db.url);
      other.username = 'nobody_by_that_name';
      const r = await outpostCheck({
        OUTPOST_URL: base,
        OUTPOST_API_KEY: 'k',
        DATABASE_URL: db.url,
        OUTPOST_POSTGRES_URL: other.toString(),
      });
      expect(r.status).toBe('failed');
      expect(r.detail).toMatch(/not a role in this database/);
    });

    /** A Postgres of its own is a supported choice, and not one to guess about. */
    it('says "not checked" for an Outpost pointed at another host', async () => {
      const r = await outpostCheck({
        OUTPOST_URL: base,
        OUTPOST_API_KEY: 'k',
        DATABASE_URL: db.url,
        OUTPOST_POSTGRES_URL: 'postgres://someone:pw@elsewhere.example:5432/outpost',
      });
      expect(r.status).toBe('ok');
      expect(r.detail).toMatch(/a database of its own, so its privileges are not checked/);
    });
  });
});

/**
 * The `outpost` check with the database sees every workspace's
 * destinations, not only `OCMGR_WORKSPACE`'s. The stub answers per tenant, the
 * way Outpost does: a workspace with no tenant is a 404.
 */
describe.skipIf(databaseUrl() === null)('the delivery boundary across the instance', () => {
  let t: TestDatabase;
  let server: Server;
  let base: string;
  const destinations = new Map<string, unknown[]>();
  const methods: string[] = [];
  let named: string;
  let other: string;

  beforeAll(async () => {
    t = await freshDatabase();
    named = await seedWorkspace(t.system);
    other = await seedWorkspace(t.system);
    await seedWorkspace(t.system); // no tenant at all
    server = createServer((req, res) => {
      methods.push(req.method ?? '');
      const path = (req.url ?? '').replace('/api/v1', '');
      res.setHeader('content-type', 'application/json');
      // The walk asks the health check first, in the SDK's shape.
      if (path === '/healthz')
        return res.end(
          JSON.stringify({ status: 'healthy', timestamp: new Date().toISOString(), workers: {} }),
        );
      // A missing tenant is only a resource miss after the client has proved
      // the API base path is valid. Model that API endpoint too.
      if (path === '/destination-types') return res.end('[]');
      const ws = /^\/tenants\/([^/]+)\/destinations$/.exec(path)?.[1];
      const list = ws === undefined ? undefined : destinations.get(ws);
      if (list === undefined) {
        res.statusCode = 404;
        return res.end('{}');
      }
      res.end(JSON.stringify(list));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const at = '2026-09-01T00:00:00Z';
    destinations.set(named, [
      {
        id: 'd-hook',
        type: 'webhook',
        topics: '*',
        config: { url: 'https://93.184.215.14/hook' },
        credentials: { secret: 's' },
        created_at: at,
        updated_at: at,
        disabled_at: null,
      },
    ]);
    destinations.set(other, [
      {
        id: 'd-queue',
        type: 'aws_sqs',
        topics: '*',
        config: { queue_url: 'https://sqs.eu-west-1.amazonaws.com/1/q' },
        credentials: { key: 'k', secret: 's' },
        created_at: at,
        updated_at: at,
        disabled_at: null,
      },
    ]);
  }, 120_000);
  afterAll(async () => {
    server?.close();
    await t?.close();
  });
  afterEach(() => configureEgress('allow'));

  const env = () => ({
    OUTPOST_URL: base,
    OUTPOST_API_KEY: 'k',
    OCMGR_EGRESS_PRIVATE: 'deny',
    OCMGR_WORKSPACE: named,
    DATABASE_URL: t.url,
    // Outpost's own role is another test's business.
    OUTPOST_POSTGRES_URL: 'postgres://someone:pw@elsewhere.example:5432/outpost',
  });

  it('fails on an enabled queue destination in a workspace other than OCMGR_WORKSPACE, and changes nothing', async () => {
    configureEgress('deny', { admit: { events: base } });
    const r = await outpostCheck(env());
    expect(r.status).toBe('failed');
    expect(r.detail).toContain(`${other}/d-queue (aws_sqs)`);
    expect(r.detail).toContain('1 enabled destination(s) in 1 of 3 workspace(s)');
    expect(r.hint).toContain('--workspace');
    expect(methods.filter((m) => m !== 'GET')).toEqual([]);
  });

  it('says how much of the instance it checked when nothing is outside the boundary', async () => {
    configureEgress('deny', { admit: { events: base } });
    const saved = destinations.get(other);
    destinations.set(other, []);
    try {
      const r = await outpostCheck(env());
      expect(r.status).toBe('ok');
      expect(r.detail).toContain('Across the instance, 2 of 3 workspace(s) have a delivery tenant');
    } finally {
      destinations.set(other, saved ?? []);
    }
  });
});

/**
 * The link-host check (ADR 0046): every pool domain answers `/healthz` as this
 * instance's link host. The fetch is injected, because the thing under test is
 * the report for each state a pool domain can be in, not DNS.
 */
describe('the link hosts', () => {
  const base = 'https://ocmgr.example';
  const env = {
    OCMGR_LINKS: 'on',
    OCMGR_LINK_POOL_HOSTS: 'goto.community,mtup.to',
    OCMGR_PUBLIC_URL: base,
  };
  const answering =
    (by: Record<string, unknown | Error>) =>
    async (url: string): Promise<Response> => {
      const host = new URL(url).host;
      const answer = by[host];
      if (answer instanceof Error) throw answer;
      return new Response(JSON.stringify(answer ?? {}), {
        status: answer === undefined ? 404 : 200,
        headers: { 'content-type': 'application/json' },
      });
    };
  const healthy = { status: 'ok', service: 'ocmgr-links', instance: linkHostFingerprint(base) };

  it('is skipped while OCMGR_LINKS is off', async () => {
    const r = await linkHostCheck({ OCMGR_LINK_POOL_HOSTS: 'goto.community' });
    expect(r.status).toBe('skipped');
    expect(r.docs_url).toMatch(/#link-host$/);
  });

  it('passes with no pool hosts, naming where links live instead', async () => {
    const r = await linkHostCheck({ OCMGR_LINKS: 'on', OCMGR_PUBLIC_URL: base });
    expect(r.status).toBe('ok');
    expect(r.detail).toContain('ocmgr.example/l/<slug>');
  });

  it('passes when every pool host answers as this instance', async () => {
    const r = await linkHostCheck(
      env,
      answering({ 'goto.community': healthy, 'mtup.to': healthy }),
    );
    expect(r.status).toBe('ok');
    expect(r.detail).toContain('goto.community, mtup.to');
  });

  it('names each host that is unreachable, something else, or another instance', async () => {
    const r = await linkHostCheck(
      env,
      answering({
        'goto.community': new Error('getaddrinfo ENOTFOUND goto.community'),
        'mtup.to': { ...healthy, instance: 'someone-else' },
      }),
    );
    expect(r.status).toBe('failed');
    expect(r.detail).toContain('goto.community did not answer over HTTPS');
    expect(r.detail).toContain('mtup.to is a Datum link host for a different public URL');
    expect(r.hint).toContain('fly certs add');
    const other = await linkHostCheck(env, answering({ 'goto.community': healthy }));
    expect(other.detail).toContain('mtup.to answers, but not as a Datum link host (HTTP 404)');
  });
});

/**
 * The trusted-proxy check (ADR 0024), against a stub that answers
 * `/healthz?whoami=1` the way a real instance does.
 *
 * A stub rather than the real app because the thing under test is the *report*:
 * the four states an operator can be in, and whether each one is named clearly
 * enough to act on. `apps/api/test/trusted-proxy*.test.ts` is where the
 * resolution itself is exercised.
 */
describe('the trusted proxy', () => {
  let server: Server;
  let base: string;
  let answer: unknown = null;

  beforeAll(async () => {
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    base = `http://127.0.0.1:${address.port}`;
  });
  afterAll(() => {
    server?.close();
  });

  const whoami = (client: Record<string, unknown> | null) => {
    answer = client === null ? { status: 'ok' } : { status: 'ok', client };
  };

  it('refuses a value that is neither a hop count nor a list', async () => {
    const r = await trustedProxyCheck({ OCMGR_TRUST_PROXY: 'yes' });
    expect(r.status).toBe('failed');
    expect(r.detail).toMatch(/is not usable/);
    expect(r.hint).toMatch(/comma-separated list/);
  });

  it('skips when there is no public URL to see the request over', async () => {
    const r = await trustedProxyCheck({ OCMGR_TRUST_PROXY: '1' });
    expect(r.status).toBe('skipped');
    expect(r.ok).toBe(true);
  });

  /**
   * The failure the whole rule exists for: something is appending a forwarded
   * header, nothing is trusted, and therefore every caller in the world is in
   * one rate-limit bucket. The hint has to carry the number to use, because
   * the operator cannot see the chain from where they are standing.
   */
  it('fails when a proxy is in front and nothing is trusted', async () => {
    whoami({ ip: null, proto: null, forwardedHops: 2, trustProxy: 'none' });
    const r = await trustedProxyCheck({ OCMGR_PUBLIC_URL: base });
    expect(r.status).toBe('failed');
    expect(r.hint).toContain('OCMGR_TRUST_PROXY=2');
  });

  /** The mirror image: a setting, and nothing in front to justify it. */
  it('fails when something is trusted and no forwarded header arrives', async () => {
    whoami({ ip: null, proto: null, forwardedHops: 0, trustProxy: 'hops' });
    const r = await trustedProxyCheck({
      OCMGR_PUBLIC_URL: base,
      OCMGR_TRUST_PROXY: '1',
    });
    expect(r.status).toBe('failed');
    expect(r.detail).toMatch(/no X-Forwarded-For/);
  });

  /**
   * A trusted-proxy count longer than the chain lets a caller that pads its
   * forwarded header choose its own rate-limit bucket. The hint must name
   * that opt-out, not just the null result for callers sending no header.
   */
  it('fails when the hop count is longer than the chain, and names the spoof', async () => {
    whoami({ ip: null, proto: null, forwardedHops: 1, trustProxy: 'hops' });
    const r = await trustedProxyCheck({
      OCMGR_PUBLIC_URL: base,
      OCMGR_TRUST_PROXY: '3',
    });
    expect(r.status).toBe('failed');
    expect(r.hint).toContain('OCMGR_TRUST_PROXY=1');
    expect(r.hint).toMatch(/choose its own rate-limit bucket/);
    expect(r.hint).not.toMatch(/for ever/);
  });

  it('passes, and names the address it resolved, when the two agree', async () => {
    whoami({ ip: '203.0.113.9', proto: 'https', forwardedHops: 1, trustProxy: 'hops' });
    const r = await trustedProxyCheck({
      OCMGR_PUBLIC_URL: base,
      OCMGR_TRUST_PROXY: '1',
    });
    expect(r.status).toBe('ok');
    expect(r.detail).toContain('203.0.113.9');
  });

  it('passes on a loopback instance with nothing in front', async () => {
    whoami({ ip: '127.0.0.1', proto: null, forwardedHops: 0, trustProxy: 'none' });
    const r = await trustedProxyCheck({ OCMGR_PUBLIC_URL: base });
    expect(r.status).toBe('ok');
  });

  /** An instance older than this check, which must not read as broken. */
  it('skips when the instance reports no client at all', async () => {
    whoami(null);
    const r = await trustedProxyCheck({ OCMGR_PUBLIC_URL: base });
    expect(r.status).toBe('skipped');
    expect(r.ok).toBe(true);
  });
});

describe('the report as a whole', () => {
  it('gives every check a hint and a docs url when it fails', () => {
    const r = envCheck({});
    expect(r.hint).toBeTruthy();
    expect(r.docs_url).toMatch(/#/);
  });

  /**
   * A `docs_url` is part of the JSON contract README.md and AGENTS.md publish.
   * A broken link leaves the operator without the promised hint, so the page
   * must exist and each anchor must name a real heading. Anchors follow
   * GitHub's rules: lower-case, spaces to hyphens, punctuation dropped.
   */
  it('points every check at a page and a heading that exist', async () => {
    const results = [
      ...(await runDoctor({})),
      // A result `runDoctor({})` cannot produce, with an anchor of its own.
      envCheck({
        DATABASE_URL: BASE,
        OCMGR_JUDGMENT_FAKE: '1',
        OCMGR_PUBLIC_URL: 'https://community.example',
      }),
    ];
    expect(results.length).toBeGreaterThan(8);

    const docs = readFileSync(
      fileURLToPath(new URL('../../../packages/mcp/resources/setup.md', import.meta.url)),
      'utf8',
    );
    const headings = new Set(
      [...docs.matchAll(/^#{1,6}\s+(.+)$/gm)].map((m) =>
        (m[1] as string)
          .toLowerCase()
          .replace(/`/g, '')
          .replace(/[^a-z0-9 -]/g, '')
          .trim()
          .replace(/\s+/g, '-'),
      ),
    );

    for (const check of results) {
      const url = check.docs_url;
      if (check.name === 'outpost') {
        expect(url).toBe('https://ocmgr.com/docs/self-hosting/profiles');
        continue;
      }
      expect(url, check.name).toMatch(/\/docs\/self-hosting\/setup#/);
      const anchor = url.split('#')[1] as string;
      expect(
        headings.has(anchor),
        `${check.name} points at #${anchor}, which is not a heading`,
      ).toBe(true);
    }
  });
});
