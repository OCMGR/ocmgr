/** Disposable dependencies for the opt-in Outpost upgrade test. Never reads deploy/.env. */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import type { TestDatabase } from '../../../packages/db/test/harness.js';
import { linuxGateway, publishedPostgres } from './host-reporting/network.js';

export const OLD_OUTPOST =
  'hookdeck/outpost:v1.2.0@sha256:cd4e86c83f2fd507d394a59a86f1cce0cd50a4762976b2af782c480ff759aa6d';
export const PREVIOUS_OUTPOST =
  process.env.OCMGR_TEST_PREVIOUS_OUTPOST ??
  'hookdeck/outpost:v1.10.0@sha256:dee47e0c67a2ce6eae08748722b7e8357e3fb508e12a88796e27bcf3e6030f9a';
export const NEW_OUTPOST = 'ocmgr-outpost:https-webhooks';
export const waitFor = async (check: () => Promise<boolean>, ms = 45_000) => {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for disposable Outpost stack');
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
};

export function liveStack() {
  const prefix = `ocmgr-outpost-upgrade-${process.pid}-${randomBytes(4).toString('hex')}`;
  const dir = mkdtempSync(join(tmpdir(), 'ocmgr-outpost-upgrade-'));
  const names: string[] = [];
  const compose = parse(
    readFileSync(new URL('../../../deploy/docker-compose.yml', import.meta.url), 'utf8'),
  );
  const apiKey = randomBytes(32).toString('hex');
  const env: Record<string, string> = {
    API_KEY: apiKey,
    API_JWT_SECRET: randomBytes(32).toString('hex'),
    AES_ENCRYPTION_SECRET: randomBytes(32).toString('hex'),
    SERVICE: 'all',
    API_PORT: '3333',
    DESTINATIONS_WEBHOOK_MODE: 'standard',
    TOPICS: compose.services['outpost-migrate'].environment.TOPICS,
    REDIS_HOST: `${prefix}-redis`,
    REDIS_PORT: '6379',
    RABBITMQ_SERVER_URL: `amqp://guest:guest@${prefix}-rabbitmq:5672`,
    // Retain the old publisher in memory while testing next-delivery credential use.
    OCMGR_EGRESS_PRIVATE: 'allow',
  };
  const envFile = join(dir, 'outpost.env');
  const docker = (args: string[], input?: string): string => {
    try {
      return execFileSync('docker', args, {
        input,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 120_000,
      }).trim();
    } catch {
      // Docker errors include argv; an env file keeps credentials off argv, but
      // migration logs can still include a DSN. Never include captured output.
      throw new Error(`Disposable Docker operation failed: ${args[0]} (output withheld)`);
    }
  };
  const saveEnv = () =>
    writeFileSync(
      envFile,
      Object.entries(env)
        .map(([k, v]) => `${k}=${v}`)
        .join('\n'),
      { mode: 0o600 },
    );
  const start = (kind: string, image: string, extra: string[] = [], command: string[] = []) => {
    const name = `${prefix}-${kind}`;
    names.push(name);
    docker(['run', '-d', '--name', name, '--network', prefix, ...extra, image, ...command]);
    return name;
  };
  const retentionArgs = (once: boolean): string[] => {
    const pg = new URL(env.POSTGRES_URL ?? '');
    const file = join(dir, 'retention.env');
    writeFileSync(
      file,
      Object.entries({
        PGHOST: pg.hostname,
        PGPORT: pg.port,
        PGDATABASE: pg.pathname.slice(1),
        PGUSER: pg.username,
        PGPASSWORD: pg.password,
        EVENT_LOG_RETENTION_DAYS: '14',
        RETENTION_ONCE: once ? '1' : '0',
        EVENT_LOG_RETENTION_INTERVAL_SECONDS: '1',
      })
        .map(([k, v]) => `${k}=${v}`)
        .join('\n'),
      { mode: 0o600 },
    );
    return [
      '--network',
      prefix,
      '--add-host',
      'host.docker.internal:host-gateway',
      '--env-file',
      file,
      '-v',
      `${new URL('../../../deploy/events/retain.sh', import.meta.url).pathname}:/retain.sh:ro`,
      '-v',
      `${new URL('../../../deploy/events/partitions.sql', import.meta.url).pathname}:/partitions.sql:ro`,
      '--entrypoint',
      'sh',
      compose.services.db.image,
      '/retain.sh',
    ];
  };
  const migration = (image: string, ...args: string[]) => {
    saveEnv();
    return docker([
      'run',
      '--rm',
      '--network',
      prefix,
      '--add-host',
      'host.docker.internal:host-gateway',
      '--env-file',
      envFile,
      image,
      'migrate',
      ...args,
    ]);
  };
  let url = '';
  let postgres: string | undefined;
  let callbackHost = 'host-gateway';
  return {
    apiKey,
    get url() {
      return url;
    },
    env,
    docker,
    // Point the container and listener at the same private bridge, even if
    // the daemon has a custom host-gateway. Desktop forwards to loopback.
    callbackAddress() {
      if (process.platform !== 'linux') return '127.0.0.1';
      callbackHost = linuxGateway(prefix, (name) =>
        docker([
          'network',
          'inspect',
          name,
          '--format',
          '{{range .IPAM.Config}}{{println .Gateway}}{{end}}',
        ]),
      );
      return callbackHost;
    },
    async prepare(t: TestDatabase) {
      docker(['network', 'create', prefix]);
      const password = randomBytes(24).toString('hex');
      // A disposable database only. The role is exactly migration 0039's role.
      await t.superuser.query(`ALTER ROLE ocmgr_outpost LOGIN PASSWORD '${password}'`);
      const pg = new URL(t.url);
      // On Linux host-gateway cannot reach the harness's 127.0.0.1::5432.
      // Join only the matching disposable cluster to this private network.
      // Keep the host port loopback-only and leave caller-supplied DBs alone.
      if (
        process.platform === 'linux' &&
        pg.hostname === '127.0.0.1' &&
        !process.env.DATABASE_URL &&
        !process.env.OCMGR_TEST_DATABASE_URL
      ) {
        const containers = docker([
          'ps',
          '--filter',
          'name=ocmgr-test-',
          '--format',
          '{{.Names}} {{.Ports}}',
        ]);
        const name = publishedPostgres(containers, pg.port);
        docker(['network', 'connect', '--alias', 'fixture-postgres', prefix, name]);
        postgres = name;
        pg.hostname = 'fixture-postgres';
        pg.port = '5432';
      } else pg.hostname = 'host.docker.internal';
      pg.username = 'ocmgr_outpost';
      pg.password = password;
      pg.searchParams.set('search_path', 'outpost');
      pg.searchParams.set('sslmode', 'disable');
      env.POSTGRES_URL = pg.toString();
      saveEnv();
      start('redis', compose.services.redis.image);
      start('rabbitmq', compose.services.rabbitmq.image, [
        '-e',
        'RABBITMQ_SERVER_ADDITIONAL_ERL_ARGS=+S 2:2',
      ]);
      await waitFor(async () => {
        try {
          docker([
            'exec',
            '--user',
            'rabbitmq',
            `${prefix}-rabbitmq`,
            'rabbitmq-diagnostics',
            '-q',
            'check_port_connectivity',
          ]);
          return true;
        } catch {
          return false;
        }
      }, 90_000);
    },
    plan: (image: string) => migration(image, 'plan'),
    migrate: (image: string) => migration(image, 'apply', '--yes'),
    async serve(policy = 'allow', recovery = '', image = NEW_OUTPOST, mounts: string[] = []) {
      env.OCMGR_EGRESS_PRIVATE = policy;
      env.SUPERVISOR_RESTART_WORKERS = recovery;
      saveEnv();
      const name = start(
        'server',
        image,
        [
          '--add-host',
          `host.docker.internal:${callbackHost}`,
          '--env-file',
          envFile,
          '-p',
          '127.0.0.1::3333',
          ...mounts,
        ],
        ['serve'],
      );
      const port = docker(['port', name, '3333/tcp']).split(':').at(-1);
      url = `http://127.0.0.1:${port}`;
      await waitFor(async () =>
        fetch(`${url}/healthz`)
          .then((r) => r.ok)
          .catch(() => false),
      );
    },
    stopServer() {
      docker(['rm', '-f', '-v', `${prefix}-server`]);
    },
    async restartBroker() {
      docker(['restart', `${prefix}-rabbitmq`]);
      await waitFor(async () => {
        try {
          docker([
            'exec',
            '--user',
            'rabbitmq',
            `${prefix}-rabbitmq`,
            'rabbitmq-diagnostics',
            '-q',
            'check_port_connectivity',
          ]);
          return true;
        } catch {
          return false;
        }
      }, 60_000);
    },
    serverStartedAt() {
      return docker(['inspect', '--format', '{{.State.StartedAt}}', `${prefix}-server`]);
    },
    retention(statementTimeoutMs?: number) {
      const options = statementTimeoutMs
        ? ['--env', `PGOPTIONS=-c statement_timeout=${statementTimeoutMs}`]
        : [];
      return docker(['run', '--rm', ...options, ...retentionArgs(true)]);
    },
    startRetention() {
      const name = `${prefix}-retention`;
      names.push(name);
      docker(['run', '-d', '--name', name, ...retentionArgs(false)]);
      return {
        logs: () => docker(['logs', name]),
        stop: () => docker(['stop', '--time', '10', name]),
      };
    },
    close() {
      for (const name of names.reverse()) {
        try {
          docker(['rm', '-f', '-v', name]);
        } catch {}
      }
      if (postgres) {
        try {
          docker(['network', 'disconnect', prefix, postgres]);
        } catch {}
      }
      try {
        docker(['network', 'rm', prefix]);
      } catch {}
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
