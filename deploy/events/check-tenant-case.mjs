#!/usr/bin/env node
// Read-only Outpost 1.6 tenant inventory. Never retrieves destination records,
// credentials, payloads or Redis hash values other than tenant identifiers.
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export async function findTenantCaseCollisions(commands, deployment = '') {
  const prefix = deployment ? `${deployment}:` : '';
  const groups = new Map();
  const seen = new Set();
  // Aggregate all primary inventories before discarding singleton groups.
  for (const command of Array.isArray(commands) ? commands : [commands]) {
    let cursor = '0';
    do {
      // Filter locally: deployment identifiers need not be Redis glob-safe.
      const page = await command([
        'SCAN',
        cursor,
        'MATCH',
        '*tenant:*:tenant',
        'COUNT',
        '200',
        'TYPE',
        'hash',
      ]);
      if (!Array.isArray(page) || page.length !== 2 || !Array.isArray(page[1]))
        throw new Error('Unexpected Redis SCAN response');
      cursor = String(page[0]);
      if (!/^\d+$/.test(cursor)) throw new Error('Unexpected Redis cursor');
      for (const key of page[1]) {
        if (
          typeof key !== 'string' ||
          !key.startsWith(`${prefix}tenant:{`) ||
          !key.endsWith('}:tenant') ||
          seen.has(key)
        )
          continue;
        seen.add(key); // SCAN can return the same key more than once.
        const id = await command(['HGET', key, 'id']);
        if (id === null) continue; // A concurrent change: this is not a snapshot.
        if (typeof id !== 'string' || key !== `${prefix}tenant:{${id}}:tenant`)
          throw new Error('Tenant identifier does not match its Redis key');
        const count = await command(['HLEN', `${prefix}tenant:{${id}}:destinations`]);
        if (!Number.isSafeInteger(count) || count < 0)
          throw new Error('Unexpected destination count');
        const canonical = id.toLowerCase();
        const tenants = groups.get(canonical) ?? [];
        tenants.push({ id, destinations: count });
        groups.set(canonical, tenants);
      }
    } while (cursor !== '0');
  }
  return [...groups]
    .filter(([, tenants]) => tenants.length > 1)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([canonicalId, tenants]) => ({
      canonicalId,
      tenants: tenants.sort((a, b) => a.id.localeCompare(b.id)),
    }));
}

// redis-cli stops parsing options at a command. Never let caller input supply one.
export function validateConnectionOptions(args) {
  const flags = new Set(['--tls']);
  const values = new Set([
    '-h',
    '-p',
    '-s',
    '-n',
    '--user',
    '--sni',
    '--cacert',
    '--cacertdir',
    '--cert',
    '--key',
    '--tls-ciphers',
    '--tls-ciphersuites',
  ]);
  for (let i = 0; i < args.length; i++) {
    const option = args[i];
    if (flags.has(option)) continue;
    if (!values.has(option)) throw new Error('Only connection options are allowed');
    const value = args[++i];
    if (!value || value.startsWith('-') || /[\r\n\0]/.test(value))
      throw new Error('Missing or invalid connection option value');
    if (option === '-p' && (!/^\d+$/.test(value) || +value < 1 || +value > 65535))
      throw new Error('Invalid port');
    if (option === '-n' && (!/^\d+$/.test(value) || !Number.isSafeInteger(+value)))
      throw new Error('Invalid database number');
  }
  return args;
}

async function main() {
  const { values, positionals } = parseArgs({
    options: {
      'redis-container': { type: 'string' },
      deployment: { type: 'string', default: '' },
      primary: { type: 'string', multiple: true },
    },
    allowPositionals: true,
  });
  // Remaining arguments are redis-cli connection options after `--`. Passwords
  // belong in REDISCLI_AUTH, never -a/-u, argv, stdout or a shell history.
  validateConnectionOptions(positionals);
  const container = values['redis-container'];
  if (container && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(container))
    throw new Error('Invalid container name');
  const primaries = values.primary ?? [];
  if (container && primaries.length)
    throw new Error('Use either a container or primary connection targets');
  if (primaries.length && positionals.some((arg) => ['-h', '-p', '-s'].includes(arg)))
    throw new Error('Primary targets cannot be combined with host, port or socket overrides');
  const targets = primaries.length
    ? primaries.map((target) => {
        const match = /^(\[[0-9a-fA-F:]+\]|[^:\s]+):(\d+)$/.exec(target);
        if (!match || Number(match[2]) < 1 || Number(match[2]) > 65535)
          throw new Error('A primary must be HOST:PORT or [IPv6]:PORT');
        return [...positionals, '-h', match[1].replace(/^\[|\]$/g, ''), '-p', match[2]];
      })
    : [positionals];
  const commands = targets.map((connection) => async (args) => {
    try {
      const executable = container ? 'docker' : 'redis-cli';
      const invocation = container
        ? ['exec', '-e', 'REDISCLI_AUTH', container, 'redis-cli', '--json', ...connection, ...args]
        : ['--json', ...connection, ...args];
      return JSON.parse(
        execFileSync(executable, invocation, {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 15_000,
        }),
      );
    } catch {
      throw new Error(
        'Read-only Redis query failed; check connection and read privileges. Details withheld.',
      );
    }
  });
  console.log(
    JSON.stringify(
      {
        collisions: await findTenantCaseCollisions(commands, values.deployment),
        consistentSnapshot: false,
      },
      null,
      2,
    ),
  );
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error(
      'Tenant case check failed; check redis-cli connection options and read privileges. No report is available.',
    );
    process.exitCode = 1;
  });
}
