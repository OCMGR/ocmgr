/**
 * The operator's egress host map reaches the piece runner: the child is handed
 * the map and, only then, the cell's NODE_EXTRA_CA_CERTS. Without a map the
 * child's arguments and environment are exactly what they were before the map
 * existed.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configureEgress } from '@ocmgr/egress';
import { PieceInvocation } from '@ocmgr/pieces-runner';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { childLaunch, invokePiece } from '../src/invoke.js';

const input = {
  piece: '/pieces/piece-x@1.0.0',
  runner: '/app/runner/dist/bin.js',
  zod: '/nm/zod',
  undici: '/nm/undici',
  egress: '/app/egress',
  telemetry: '/app/telemetry',
  temp: '/tmp/ocmgr-piece-abc',
  memory: 128,
  metrics: false,
  policy: 'deny' as const,
  name: '@activepieces/piece-x',
  version: '1.0.0',
};

/** The launch as it was before the host map existed, spelled out. */
const before = {
  args: [
    '--experimental-permission',
    '--disallow-code-generation-from-strings',
    '--allow-fs-read=/pieces/piece-x@1.0.0',
    '--allow-fs-read=/app/runner',
    '--allow-fs-read=/nm/zod',
    '--allow-fs-read=/nm/undici',
    '--allow-fs-read=/app/egress',
    '--allow-fs-read=/app/telemetry',
    '--allow-fs-read=/tmp/ocmgr-piece-abc',
    '--allow-fs-write=/tmp/ocmgr-piece-abc',
    '/app/runner/dist/bin.js',
    '--egress',
    'deny',
    '--metrics',
    'off',
    '--pieces-dir',
    '/pieces',
    '--piece',
    '@activepieces/piece-x@1.0.0',
  ],
  env: { PATH: '/usr/bin', NODE_OPTIONS: '--max-old-space-size=128', HOME: '/tmp/ocmgr-piece-abc' },
};

describe('childLaunch', () => {
  it('is unchanged without a map, even when the parent trusts an extra CA', () => {
    for (const parentEnv of [
      { PATH: '/usr/bin' },
      { PATH: '/usr/bin', NODE_EXTRA_CA_CERTS: '/etc/loadtest-ca.pem' },
    ])
      expect(childLaunch(input, {}, parentEnv)).toEqual(before);
  });

  it('hands the runner the map and, with one, the parent’s extra CA', () => {
    const hosts = { 'slack.com': ['fdaa:0:1::2'], 'api.typeform.com': ['203.0.113.9', 'fdaa::3'] };
    const launch = childLaunch(input, hosts, {
      PATH: '/usr/bin',
      NODE_EXTRA_CA_CERTS: 'certs/loadtest-ca.pem',
    });
    const ca = resolve('certs/loadtest-ca.pem');
    expect(launch.args).toEqual([
      ...before.args.slice(0, 13),
      '--egress-hosts',
      'slack.com=fdaa:0:1::2,api.typeform.com=203.0.113.9|fdaa::3',
      ...before.args.slice(13),
    ]);
    expect(launch.env).toEqual({ ...before.env, NODE_EXTRA_CA_CERTS: ca });
    // A map with no CA in the parent adds the map and nothing else.
    const bare = childLaunch(input, hosts, { PATH: '/usr/bin' });
    expect(bare.env).toEqual(before.env);
    expect(bare.args.filter((arg) => !before.args.includes(arg))).toEqual([
      '--egress-hosts',
      'slack.com=fdaa:0:1::2,api.typeform.com=203.0.113.9|fdaa::3',
    ]);
  });
});

describe('a piece calling a mapped vendor host', () => {
  const host = 'vendor.loadtest.invalid';
  let root: string;
  let cert: string;
  let port: number;
  let server: ReturnType<typeof createServer>;
  const seen: string[] = [];
  const savedCa = process.env.NODE_EXTRA_CA_CERTS;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'ocmgr-piece-hosts-'));
    const dir = join(root, 'piece-fixture@1.0.0', 'node_modules', '@activepieces', 'piece-fixture');
    await mkdir(dir, { recursive: true });
    await cp(fileURLToPath(new URL('../../test/fixtures/piece-fixture', import.meta.url)), dir, {
      recursive: true,
    });
    // A throwaway self-signed certificate for the made-up vendor name: the CA
    // a load-test cell would add with NODE_EXTRA_CA_CERTS.
    const key = join(root, 'key.pem');
    cert = join(root, 'cert.pem');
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
        `/CN=${host}`,
        '-addext',
        `subjectAltName=DNS:${host}`,
      ],
      { stdio: 'ignore' },
    );
    server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
      seen.push(String(req.headers.host));
      res.end('mock vendor');
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise<void>((done) => server.close(() => done()));
    await rm(root, { recursive: true, force: true });
  });
  afterEach(() => {
    configureEgress('allow');
    if (savedCa === undefined) delete process.env.NODE_EXTRA_CA_CERTS;
    else process.env.NODE_EXTRA_CA_CERTS = savedCa;
    seen.length = 0;
  });

  const fetchVendor = () =>
    invokePiece({
      piecesDir: root,
      name: '@activepieces/piece-fixture',
      version: '1.0.0',
      invocation: PieceInvocation.parse({
        kind: 'action',
        name: 'insecureFetch',
        propsValue: { url: `https://${host}:${port}/v1/forms` },
      }),
    });

  it('reaches the mock with the vendor’s name and a certificate the cell’s CA signed', async () => {
    configureEgress('allow', { hosts: { [host]: ['127.0.0.1'] } });
    process.env.NODE_EXTRA_CA_CERTS = cert;
    expect(await fetchVendor()).toMatchObject({ ok: true, result: 'mock vendor' });
    expect(seen).toEqual([`${host}:${port}`]);
  });

  it('cannot be intercepted by the map alone: an untrusted certificate is refused', async () => {
    configureEgress('allow', { hosts: { [host]: ['127.0.0.1'] } });
    delete process.env.NODE_EXTRA_CA_CERTS;
    expect(await fetchVendor()).toEqual({ ok: false, error: 'failed' });
    expect(seen).toEqual([]);
  });
});
