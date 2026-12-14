import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { parse } from 'yaml';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (p: string) => readFileSync(join(root, p), 'utf8');
const freePort = async () => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
};

/**
 * The entrypoint, run for real with `sh`: the shipped script with its four
 * image paths pointed at this checkout (Node, the proxy, a fake upstream
 * entrypoint standing in for Outpost, and a free loopback port). The fake
 * reports its arguments, the proxy environment it was given, and whether the
 * proxy was already accepting connections when it started.
 */
it('starts the egress proxy before Outpost under deny, and not under allow', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'outpost-policy-'));
  const port = await freePort();
  try {
    const fake = join(dir, 'upstream.sh');
    writeFileSync(
      fake,
      [
        '#!/bin/sh',
        'printf "upstream invoked: %s\\n" "$*"',
        `printf "destination proxy: %s %s\\n" "\${DESTINATIONS_PROXY_URL-unset}" "\${DESTINATIONS_WEBHOOK_PROXY_URL-unset}"`,
        `printf "env proxy: %s %s %s %s [%s][%s]\\n" ${['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'NO_PROXY', 'no_proxy'].map((name) => `"\${${name}-unset}"`).join(' ')}`,
        `"${process.execPath}" -e 'require("net").connect(${port}, "127.0.0.1").on("connect", () => { console.log("proxy listening"); process.exit(0) }).on("error", () => { console.log("no proxy"); process.exit(0) })'`,
        // `migrate` under the migrate-on-start tests: fail the first
        // MIGRATE_FAILURES runs, counted in a file, or hang until stopped.
        `if [ "$1" = migrate ] && [ -n "\${MIGRATE_COUNTER-}" ]; then`,
        `  [ -n "\${MIGRATE_HANG-}" ] && exec sleep 30`,
        '  n=$(( $(cat "$MIGRATE_COUNTER" 2>/dev/null || echo 0) + 1 ))',
        '  echo "$n" > "$MIGRATE_COUNTER"',
        `  [ "$n" -gt "\${MIGRATE_FAILURES:-0}" ] && exit 0`,
        '  exit 3',
        'fi',
        'exit 7',
        '',
      ].join('\n'),
    );
    const wrapper = join(dir, 'wrapper.sh');
    const shipped = read('deploy/events/outpost-entrypoint.sh');
    const substituted = shipped
      .replace('NODE=/opt/ocmgr-egress/node', `NODE='${process.execPath}'`)
      .replace(
        'PROXY=/opt/ocmgr-egress/egress-proxy.mjs',
        `PROXY='${join(root, 'deploy/events/egress-proxy.mjs')}'`,
      )
      .replace('UPSTREAM=/usr/local/bin/entrypoint.sh', `UPSTREAM='${fake}'`)
      .replace('LISTEN=127.0.0.1:3128', `LISTEN=127.0.0.1:${port}`)
      .replace("MIGRATE_DELAYS='2 4 8 16'", "MIGRATE_DELAYS='0 0 0 0'");
    // The shipped script must name each substituted path only once.
    expect(substituted).not.toMatch(
      /^(?:NODE|PROXY|UPSTREAM|LISTEN)=(?:\/opt\/|\/usr\/local\/|127\.0\.0\.1:3128$)/m,
    );
    expect(substituted).toContain("MIGRATE_DELAYS='0 0 0 0'");
    writeFileSync(wrapper, substituted);
    const run = (
      args: string[],
      policy?: string,
      service = 'all',
      extra: Record<string, string> = {},
    ) => {
      const env: NodeJS.ProcessEnv = { ...process.env, SERVICE: service };
      for (const name of [
        'OCMGR_EGRESS_PRIVATE',
        'OCMGR_OUTPOST_MIGRATE_ON_START',
        'DESTINATIONS_PROXY_URL',
        'DESTINATIONS_WEBHOOK_PROXY_URL',
        'HTTP_PROXY',
        'HTTPS_PROXY',
        'http_proxy',
        'https_proxy',
        'NO_PROXY',
        'no_proxy',
      ])
        delete env[name];
      if (policy !== undefined) env.OCMGR_EGRESS_PRIVATE = policy;
      Object.assign(env, extra);
      return spawnSync('/bin/sh', [wrapper, ...args], { encoding: 'utf8', env, timeout: 20_000 });
    };
    const proxied = `http://127.0.0.1:${port}`;

    // Deny, and everything that is not exactly `allow`, is deny: proxy first.
    for (const policy of [undefined, '', 'deny', 'ALLOW', 'junk'])
      for (const args of [[], ['serve'], ['--debug', 'serve']]) {
        const r = run(args, policy);
        const label = `${policy} ${args.join(' ')}`;
        expect(r.status, label).toBe(7); // Outpost's own status, passed through.
        expect(r.stderr, label).toContain(`ocmgr-outpost: egress mode deny`);
        expect(r.stderr, label).toMatch(/ocmgr-egress-proxy: listening on 127\.0\.0\.1:\d+/);
        expect(r.stderr.indexOf('egress mode deny'), label).toBeLessThan(
          r.stderr.indexOf('listening on'),
        );
        expect(r.stdout, label).toContain(`upstream invoked: ${args.join(' ')}`);
        expect(r.stdout, label).toContain(`destination proxy: ${proxied} unset`);
        expect(r.stdout, label).toContain(
          `env proxy: ${proxied} ${proxied} ${proxied} ${proxied} [][]`,
        );
        expect(r.stdout, label).toContain('proxy listening');
        // Without OCMGR_OUTPOST_MIGRATE_ON_START, serving never migrates.
        expect(r.stdout, label).not.toContain('upstream invoked: migrate');
        expect(r.stderr, label).not.toContain('applying migrations');
      }
    for (const service of ['api', 'delivery', 'log'])
      expect(run(['serve'], 'deny', service).stdout, service).toContain('proxy listening');

    // Allow runs Outpost without the proxy.
    const allowed = run(['serve'], 'allow');
    expect(allowed.status).toBe(7);
    expect(allowed.stderr).toContain('ocmgr-outpost: egress mode allow');
    expect(allowed.stderr).not.toContain('ocmgr-egress-proxy');
    expect(allowed.stdout).toContain('upstream invoked: serve');
    expect(allowed.stdout).toContain('destination proxy: unset unset');
    expect(allowed.stdout).toContain('no proxy');

    // Migration, in both modes: straight to the upstream, no proxy.
    for (const policy of ['deny', 'allow', undefined]) {
      const r = run(['migrate', 'apply', '--yes'], policy);
      expect(r.status, String(policy)).toBe(7);
      expect(r.stdout, String(policy)).toContain('upstream invoked: migrate apply --yes');
      expect(r.stdout, String(policy)).toContain('destination proxy: unset unset');
      expect(r.stderr, String(policy)).not.toContain('ocmgr-egress-proxy');
    }

    for (const args of [['--version'], ['--help']]) {
      const r = run(args, 'deny', 'all', { OCMGR_OUTPOST_MIGRATE_ON_START: '1' });
      expect(r.status).toBe(7);
      expect(r.stdout).not.toContain('upstream invoked: migrate');
      expect(r.stderr).not.toContain('applying migrations');
      expect(r.stderr).not.toContain('ocmgr-egress-proxy');
    }
    // A flag before `serve` still serves, so it must migrate first; an
    // argument list that does not name `serve` is refused under
    // migrate-on-start rather than started unmigrated.
    {
      const r = run(['--debug', 'serve'], 'deny', 'all', {
        OCMGR_OUTPOST_MIGRATE_ON_START: '1',
        MIGRATE_COUNTER: join(dir, 'debug-migrations'),
      });
      expect(r.status).toBe(7);
      const invoked = r.stdout.split('\n').filter((l) => l.startsWith('upstream invoked:'));
      expect(invoked).toEqual([
        'upstream invoked: migrate apply --yes',
        'upstream invoked: --debug serve',
      ]);
      expect(r.stderr).toContain('applying migrations before serving (attempt 1)');
      expect(r.stdout).toContain('proxy listening');
    }
    for (const args of [['--debug'], ['--config', 'outpost.yaml']]) {
      const r = run(args, 'deny', 'all', { OCMGR_OUTPOST_MIGRATE_ON_START: '1' });
      expect(r.status, args.join(' ')).toBe(2);
      expect(r.stderr, args.join(' ')).toContain("name 'serve' among the arguments");
      expect(r.stdout, args.join(' ')).not.toContain('upstream invoked');
    }
    for (const API_PORT of ['not-a-port', '0', '65536']) {
      const r = run(['serve'], 'deny', 'all', { API_PORT, OCMGR_OUTPOST_MIGRATE_ON_START: '1' });
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('API_PORT must');
      expect(r.stdout).not.toContain('upstream invoked');
    }

    // On Fly the delivery Machine migrates before it serves, in
    // place of a release Machine. Migration runs before the proxy and without
    // its environment, is retried, and gates serving.
    const counter = join(dir, 'migrations');
    const migrating = (policy: string, failures: number) => {
      rmSync(counter, { force: true });
      return run(['serve'], policy, 'all', {
        OCMGR_OUTPOST_MIGRATE_ON_START: '1',
        MIGRATE_COUNTER: counter,
        MIGRATE_FAILURES: String(failures),
      });
    };
    for (const policy of ['deny', 'allow']) {
      const r = migrating(policy, 2);
      expect(r.status, policy).toBe(7);
      const invoked = r.stdout.split('\n').filter((l) => l.startsWith('upstream invoked:'));
      expect(invoked, policy).toEqual([
        'upstream invoked: migrate apply --yes',
        'upstream invoked: migrate apply --yes',
        'upstream invoked: migrate apply --yes',
        'upstream invoked: serve',
      ]);
      const migrations = r.stdout.split('upstream invoked: serve')[0] ?? '';
      expect(migrations, policy).not.toContain('proxy listening');
      expect(migrations, policy).not.toContain(`destination proxy: ${proxied}`);
      expect(r.stderr, policy).toContain(
        'ocmgr-outpost: migrations failed (exit 3); retrying in 0s',
      );
      expect(r.stderr, policy).toContain('applying migrations before serving (attempt 3)');
      // The mode is the first line, before any migration, which
      // is where test/fixtures/site/events.md tells an operator to read it.
      expect(r.stderr.split('\n')[0], policy).toMatch(
        new RegExp(`^ocmgr-outpost: egress mode ${policy}: `),
      );
      expect(r.stderr.indexOf('applying migrations'), policy).toBeGreaterThan(
        r.stderr.indexOf(`egress mode ${policy}`),
      );
      if (policy === 'deny')
        expect(r.stderr.indexOf('attempt 3'), policy).toBeLessThan(
          r.stderr.indexOf('ocmgr-egress-proxy: listening'),
        );
      expect(r.stdout.includes('proxy listening'), policy).toBe(policy === 'deny');
    }
    // Five failures in a row: Outpost is not started, with migrate's status.
    const failed = migrating('deny', 99);
    expect(failed.status).toBe(3);
    expect(failed.stderr).toContain(
      'migrations failed 5 times (last exit 3); not starting Outpost',
    );
    expect(failed.stdout).not.toContain('upstream invoked: serve');
    expect(failed.stderr.split('\n')[0]).toContain('ocmgr-outpost: egress mode deny');
    expect(failed.stderr).not.toContain('ocmgr-egress-proxy');
    // A stop that arrives mid-migration stops it, and starts nothing.
    rmSync(counter, { force: true });
    const stopped = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolve) => {
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          SERVICE: 'all',
          OCMGR_EGRESS_PRIVATE: 'deny',
          OCMGR_OUTPOST_MIGRATE_ON_START: '1',
          MIGRATE_COUNTER: counter,
          MIGRATE_HANG: '1',
        };
        const child = spawn('/bin/sh', [wrapper, 'serve'], { env });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (c) => {
          stdout += c;
          if (stdout.includes('upstream invoked: migrate')) child.kill('SIGTERM');
        });
        child.stderr.on('data', (c) => {
          stderr += c;
        });
        child.on('exit', (code) => resolve({ code, stdout, stderr }));
      },
    );
    expect(stopped.code).toBe(143);
    expect(stopped.stdout).not.toContain('upstream invoked: serve');
    expect(stopped.stderr).not.toContain('ocmgr-egress-proxy');

    // A proxy that cannot bind starts nothing, and says why.
    const taken = createServer();
    await new Promise<void>((resolve) => taken.listen(port, '127.0.0.1', resolve));
    try {
      const r = run(['serve'], 'deny');
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`cannot listen on 127.0.0.1:${port}: EADDRINUSE`);
      expect(r.stdout).not.toContain('upstream invoked');
    } finally {
      await new Promise((resolve) => taken.close(resolve));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // Real shells, proxies and Node processes run one after another and can
  // exceed Vitest's 5 s default when repository test files run in parallel.
}, 30_000);

it('ships the boundary for every Outpost process and denies by default', () => {
  const dockerfile = read('deploy/events/Dockerfile.outpost');
  expect(dockerfile).toContain(
    'FROM hookdeck/outpost:v1.10.0@sha256:dee47e0c67a2ce6eae08748722b7e8357e3fb508e12a88796e27bcf3e6030f9a',
  );
  // Node for the proxy, from a pinned image; no npm package in this image.
  expect(dockerfile).toMatch(
    /^FROM gcr\.io\/distroless\/nodejs22-debian13:nonroot@sha256:[0-9a-f]{64} AS node$/m,
  );
  expect(dockerfile).toContain('COPY --chmod=644 deploy/events/egress-proxy.mjs');
  // The build stages compile Outpost (and its portal) from pinned source; the
  // final stage, the image that ships, only copies files: no npm, no RUN.
  const instructions = dockerfile
    .slice(dockerfile.lastIndexOf('\nFROM '))
    .split('\n')
    .filter((line) => !line.startsWith('#'))
    .join('\n');
  expect(instructions).toMatch(/^\nFROM hookdeck\/outpost:v1\.10\.0@sha256:/);
  expect(instructions).not.toMatch(/\bnpm\b|node_modules|\bRUN\b/);
  expect(read('deploy/events/egress-proxy.mjs')).not.toMatch(/from '(?!node:)[^']+'/);
  expect(dockerfile).toContain(
    'ENTRYPOINT ["/bin/sh", "/usr/local/bin/ocmgr-outpost-entrypoint.sh"]',
  );
  const compose = parse(read('deploy/docker-compose.yml'), { merge: true });
  for (const name of ['outpost', 'outpost-delivery', 'outpost-log', 'outpost-migrate']) {
    const service = compose.services[name];
    expect(service.build.dockerfile).toBe('deploy/events/Dockerfile.outpost');
    expect(service.environment.OCMGR_EGRESS_PRIVATE).toBe(`\${OCMGR_EGRESS_PRIVATE:-deny}`);
    expect(service.entrypoint).toBeUndefined();
  }
  expect(compose.services['outpost-log'].environment).toMatchObject({
    SERVICE: 'log',
    LOG_WRITE_RETRY_SECONDS: `\${LOG_WRITE_RETRY_SECONDS:-300}`,
  });
  // Compose keeps its own one-shot migrate service, and does not migrate twice.
  for (const name of ['outpost', 'outpost-delivery', 'outpost-log', 'outpost-migrate'])
    expect(compose.services[name].environment.OCMGR_OUTPOST_MIGRATE_ON_START).toBeUndefined();
  // The supervisor watches the endpoint Fly's own check reads,
  // and exits when it stays unhealthy; only a restart policy turns that exit
  // into a restart. `always`, because a graceful stop can exit 0.
  const entrypoint = read('deploy/events/outpost-entrypoint.sh');
  expect(entrypoint).toContain(
    'exec "$NODE" "$PROXY" --listen "$LISTEN" --health-url "$HEALTH" -- /bin/sh "$UPSTREAM" "$@"',
  );
  expect(entrypoint).toContain('HEALTH="http://127.0.0.1:$API_PORT/healthz"');
  expect(entrypoint).toContain('HEALTH=http://127.0.0.1:3333/healthz');
  expect(read('deploy/render.yaml')).toContain(
    '#     dockerfilePath: ./deploy/events/Dockerfile.outpost',
  );
  // The image itself is exercised by the script the next test runs against
  // the shipped entrypoint.
  const smoke = read('deploy/events/smoke-image.sh');
  expect(smoke).toContain(`LISTEN=\${OCMGR_SMOKE_LISTEN:-127.0.0.1:3128}`);
  expect(smoke).toContain(
    'docker run --rm --network none -e "OCMGR_EGRESS_PRIVATE=$policy" "$IMAGE" "$@"',
  );
  expect(smoke).toContain('out=$(docker run --rm --network none "$IMAGE" "$@" 2>&1)');
});

/**
 * The self-host assertions in `deploy/events/smoke-image.sh` run with a
 * stand-in `docker` that runs the shipped entrypoint (paths pointed at this
 * checkout) and a stand-in Outpost that answers the way the pinned v1.10.0
 * does with no network and no configuration. `--version` goes straight to
 * Outpost, so it must not require the wrapper's egress mode banner.
 */
it('passes the self-host smoke script against the shipped entrypoint', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'outpost-smoke-'));
  const port = await freePort();
  try {
    const outpost = join(dir, 'outpost.sh');
    writeFileSync(
      outpost,
      [
        '#!/bin/sh',
        // What hookdeck/outpost:v1.10.0 prints: its version, or its refusal to
        // start without log storage, as its launcher reports it.
        'if [ "$#" -eq 1 ] && [ "$1" = --version ]; then echo "outpost version 1.10.0"; exit 0; fi',
        'if [ "$LOG_WRITE_RETRY_SECONDS" = invalid ]; then echo "env: parse error on field LogWriteRetrySeconds" >&2; exit 1; fi',
        'echo "config validation error: log storage must be provided" >&2',
        'echo "exit status 1" >&2',
        'exit 1',
        '',
      ].join('\n'),
    );
    const wrapper = join(dir, 'entrypoint.sh');
    writeFileSync(
      wrapper,
      read('deploy/events/outpost-entrypoint.sh')
        .replace('NODE=/opt/ocmgr-egress/node', `NODE='${process.execPath}'`)
        .replace(
          'PROXY=/opt/ocmgr-egress/egress-proxy.mjs',
          `PROXY='${join(root, 'deploy/events/egress-proxy.mjs')}'`,
        )
        .replace('UPSTREAM=/usr/local/bin/entrypoint.sh', `UPSTREAM='${outpost}'`)
        .replace('LISTEN=127.0.0.1:3128', `LISTEN=127.0.0.1:${port}`),
    );
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    // `docker run --rm --network none [-e K=V] <image> <args...>`, and only that.
    writeFileSync(
      join(bin, 'docker'),
      [
        '#!/bin/sh',
        '[ "$1" = run ] || { echo "stand-in docker: only run" >&2; exit 99; }',
        'shift',
        'while [ "$#" -gt 0 ]; do',
        '  case "$1" in',
        '    --rm) shift ;;',
        '    --network) shift 2 ;;',
        '    -e) export "$2"; shift 2 ;;',
        '    *) break ;;',
        '  esac',
        'done',
        `[ "$1" = ocmgr-outpost:local ] || { echo "stand-in docker: unexpected image $1" >&2; exit 99; }`,
        'shift',
        `exec /bin/sh '${wrapper}' "$@"`,
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
      OCMGR_SMOKE_LISTEN: `127.0.0.1:${port}`,
    };
    for (const name of [
      'OCMGR_EGRESS_PRIVATE',
      'OCMGR_OUTPOST_MIGRATE_ON_START',
      'API_PORT',
      'DESTINATIONS_PROXY_URL',
      'DESTINATIONS_WEBHOOK_PROXY_URL',
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'http_proxy',
      'https_proxy',
      'NO_PROXY',
      'no_proxy',
    ])
      delete env[name];
    const r = spawnSync(
      '/bin/sh',
      [join(root, 'deploy/events/smoke-image.sh'), 'ocmgr-outpost:local'],
      { encoding: 'utf8', env, timeout: 20_000 },
    );
    expect(r.stderr).not.toContain('FAILED');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout.match(/^ok: /gm)).toHaveLength(17);
    expect(r.stdout).toContain('--- OCMGR_EGRESS_PRIVATE=unset serve (exit 1)');
    expect(r.stdout).toContain('ok: unset: the image denies, and names its mode first');
    // Stock v1.10.0 reports the same version but ignores the retry setting.
    writeFileSync(
      outpost,
      readFileSync(outpost, 'utf8').replace(/^if .*LogWriteRetrySeconds.*$/m, ''),
    );
    // The script must reject a wrapper that omits its banner.
    writeFileSync(
      wrapper,
      readFileSync(wrapper, 'utf8').replace(
        /^( *)echo "ocmgr-outpost: egress mode deny.*$/m,
        '$1:',
      ),
    );
    const broken = spawnSync(
      '/bin/sh',
      [join(root, 'deploy/events/smoke-image.sh'), 'ocmgr-outpost:local'],
      { encoding: 'utf8', env, timeout: 20_000 },
    );
    expect(broken.status).toBe(1);
    expect(broken.stderr).toContain('FAILED: serve: the server parses the log write retry setting');
    expect(broken.stderr).toContain('FAILED: deny: the wrapper names its mode first');
    expect(broken.stderr).toContain('FAILED: unset: the image denies, and names its mode first');
    // An image that bakes in allow must fail the unset run; the wrapper
    // supplies that default when the environment has no policy.
    writeFileSync(
      wrapper,
      `OCMGR_EGRESS_PRIVATE=\${OCMGR_EGRESS_PRIVATE-allow}\n${read(
        'deploy/events/outpost-entrypoint.sh',
      )
        .replace('NODE=/opt/ocmgr-egress/node', `NODE='${process.execPath}'`)
        .replace(
          'PROXY=/opt/ocmgr-egress/egress-proxy.mjs',
          `PROXY='${join(root, 'deploy/events/egress-proxy.mjs')}'`,
        )
        .replace('UPSTREAM=/usr/local/bin/entrypoint.sh', `UPSTREAM='${outpost}'`)
        .replace('LISTEN=127.0.0.1:3128', `LISTEN=127.0.0.1:${port}`)}`,
    );
    const baked = spawnSync(
      '/bin/sh',
      [join(root, 'deploy/events/smoke-image.sh'), 'ocmgr-outpost:local'],
      { encoding: 'utf8', env, timeout: 20_000 },
    );
    expect(baked.status).toBe(1);
    expect(baked.stderr).toContain('FAILED: unset: the image denies, and names its mode first');
    expect(baked.stderr).not.toContain('FAILED: deny:');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
