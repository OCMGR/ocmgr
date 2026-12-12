import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  findTenantCaseCollisions,
  validateConnectionOptions,
} from '../deploy/events/check-tenant-case.mjs';

it('reports case collisions across SCAN pages, counts empty tenants, and only reads IDs/counts', async () => {
  const low = 'abcd0000-0000-4000-8000-000000000000';
  const high = low.toUpperCase();
  const key = (id: string) => `test:tenant:{${id}}:tenant`;
  const calls: string[][] = [];
  const result = await findTenantCaseCollisions(async (args) => {
    calls.push(args);
    if (args[0] === 'SCAN')
      return args[1] === '0'
        ? ['27', [key(low), key('alone'), 'other:tenant:{wrong}:tenant']]
        : ['0', [key(low), key(high), key('vanished')]];
    const id = args[1]?.match(/\{(.*?)\}/)?.[1];
    if (args[0] === 'HGET') return id === 'vanished' ? null : id;
    if (args[0] === 'HLEN') return id === low ? 3 : 0;
    throw new Error('Unexpected command');
  }, 'test');
  expect(result).toHaveLength(1);
  expect(result[0]?.canonicalId).toBe(low);
  expect(result[0]?.tenants).toEqual(
    expect.arrayContaining([
      { id: low, destinations: 3 },
      { id: high, destinations: 0 },
    ]),
  );
  expect(calls.every((c) => ['SCAN', 'HGET', 'HLEN'].includes(c[0] ?? ''))).toBe(true);
  expect(calls.filter((c) => c[0] === 'HGET').every((c) => c[2] === 'id')).toBe(true);
  expect(
    calls.filter((c) => c[0] === 'HLEN' && c[1] === `test:tenant:{${low}}:destinations`),
  ).toHaveLength(1);
});
it('fails instead of claiming there are no collisions after malformed/incomplete replies', async () => {
  await expect(findTenantCaseCollisions(async () => null)).rejects.toThrow();
  await expect(
    findTenantCaseCollisions(async (args) =>
      args[0] === 'SCAN' ? ['0', ['tenant:{a}:tenant']] : 'wrong-id',
    ),
  ).rejects.toThrow();
});

it('groups UUID variants on different cluster primaries before dropping singletons', async () => {
  const low = 'abcd0000-0000-4000-8000-000000000000';
  const ids = [low, low.toUpperCase(), 'unrelated'];
  const scans: number[] = [];
  const primaries = ids.map((id, primary) => async (args: string[]) => {
    if (args[0] === 'SCAN') {
      scans.push(primary);
      return args[1] === '0' ? ['12', [`tenant:{${id}}:tenant`]] : ['0', [`tenant:{${id}}:tenant`]];
    }
    // Each primary owns one slot; other nodes' hashes are not readable here.
    expect(args[1]).toContain(`{${id}}`);
    if (args[0] === 'HGET') return id;
    if (args[0] === 'HLEN') return primary + 1;
    throw new Error('Unexpected command');
  });
  expect(await findTenantCaseCollisions(primaries)).toEqual([
    {
      canonicalId: low,
      tenants: expect.arrayContaining([
        { id: low, destinations: 1 },
        { id: low.toUpperCase(), destinations: 2 },
      ]),
    },
  ]);
  expect(scans).toEqual([0, 0, 1, 1, 2, 2]);
  await expect(
    findTenantCaseCollisions([
      ...primaries.slice(0, 1),
      async () => {
        throw new Error('primary unavailable');
      },
    ]),
  ).rejects.toThrow('primary unavailable');
});

it('accepts only connection options with complete values', () => {
  const options = [
    '-h',
    'localhost',
    '-p',
    '6379',
    '-s',
    '/tmp/redis.sock',
    '-n',
    '0',
    '--user',
    'reader',
    '--tls',
    '--sni',
    'redis.example',
    '--cacert',
    '/tmp/ca.pem',
    '--cacertdir',
    '/tmp/ca',
    '--cert',
    '/tmp/client.pem',
    '--key',
    '/tmp/key.pem',
    '--tls-ciphers',
    'DEFAULT',
    '--tls-ciphersuites',
    'TLS_AES_256_GCM_SHA384',
  ];
  expect(validateConnectionOptions(options)).toEqual(options);
  for (const bad of [
    ['-h'],
    ['-h', '--eval'],
    ['-p', '0'],
    ['-p', '65536'],
    ['-n', '-1'],
    ['-n', 'NaN'],
    ['--tls=1'],
    ['-hlocalhost'],
  ])
    expect(() => validateConnectionOptions(bad)).toThrow();
});

it('refuses commands and operational modes before invoking redis-cli or docker', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tenant-case-argv-'));
  const marker = join(dir, 'invoked');
  for (const executable of ['redis-cli', 'docker'])
    writeFileSync(join(dir, executable), `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: 0o700 });
  const run = (args: string[]) =>
    spawnSync(process.execPath, ['deploy/events/check-tenant-case.mjs', ...args], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    });
  try {
    const bad = [
      ['-p', '6379', 'DEL', 'sentinel'],
      ...[
        '--eval',
        '--cluster',
        '--pipe',
        '-x',
        '--rdb',
        '--bigkeys',
        '-c',
        '-a',
        '--pass',
        '-u',
        '--uri',
      ].map((option) => [option, 'anything']),
    ];
    for (const connection of bad) {
      for (const prefix of [[], ['--redis-container', 'redis-test']]) {
        const result = run([...prefix, '--', ...connection]);
        expect(result.status).toBe(1);
        expect(result.stdout).toBe('');
        expect(result.stderr).not.toContain('No changes were made');
        expect(existsSync(marker)).toBe(false);
      }
    }
    for (const override of [
      ['-s', '/tmp/redis.sock'],
      ['-h', 'other'],
      ['-p', '6380'],
    ]) {
      expect(run(['--primary', 'redis-a:6379', '--', ...override]).status).toBe(1);
      expect(existsSync(marker)).toBe(false);
    }
    // Even a real connection failure must not claim knowledge of side effects.
    const failure = run(['--', '-p', '6379']);
    expect(existsSync(marker)).toBe(true);
    expect(failure.status).toBe(1);
    expect(failure.stderr).not.toContain('No changes were made');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
