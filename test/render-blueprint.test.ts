/**
 * `deploy/render.yaml` against the things it has to agree with.
 *
 * A Blueprint is read by the deployment vendor, so a mistake in it can leave a
 * deploy only partially working. Every check below is a claim the file makes
 * about something in this repository — a command the CLI has, a route the app
 * serves, a variable `doctor` validates — checked against
 * the repository rather than against a memory of it.
 *
 * What it deliberately does *not* check is Render's own schema, which is a
 * network fetch: `render-schema.test.ts` does that, and only when asked.
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { ENV_KEYS } from '../packages/cli/src/doctor/env.js';
import { ROOT, read } from './workspace.js';

interface EnvVar {
  key?: string;
  value?: string | number;
  sync?: boolean;
  generateValue?: boolean;
  fromGroup?: string;
  fromDatabase?: { name: string; property: string };
  fromService?: { type: string; name: string; property?: string; envVarKey?: string };
}

interface Service {
  type: string;
  name: string;
  numInstances?: number;
  runtime?: string;
  region?: string;
  plan?: string;
  dockerfilePath?: string;
  dockerContext?: string;
  dockerCommand?: string;
  healthCheckPath?: string;
  preDeployCommand?: string;
  maxShutdownDelaySeconds?: number;
  autoDeployTrigger?: string | boolean;
  envVars?: EnvVar[];
  disk?: { name: string; mountPath: string; sizeGB?: number };
}

interface Blueprint {
  services?: Service[];
  databases?: {
    name: string;
    databaseName?: string;
    user?: string;
    region?: string;
    plan?: string;
    postgresMajorVersion?: string;
    ipAllowList?: unknown[];
  }[];
  envVarGroups?: { name: string; envVars: EnvVar[] }[];
  previews?: { generation?: string | boolean };
}

const SOURCE = read('deploy/render.yaml');
const blueprint = parse(SOURCE) as Blueprint;

const services = blueprint.services ?? [];
const api = services.find((s) => s.type === 'web');
const worker = services.find((s) => s.type === 'worker');
const database = (blueprint.databases ?? [])[0];
const group = (blueprint.envVarGroups ?? [])[0];

describe('deploy/render.yaml', () => {
  it('parses, and declares the four resources ADR 0011 names', () => {
    expect(api, 'no web service').toBeDefined();
    expect(worker, 'no worker service').toBeDefined();
    expect(database, 'no managed Postgres').toBeDefined();
    expect(group, 'no env var group').toBeDefined();
  });

  it('is Frankfurt everywhere, which is the ADR and the DPA', () => {
    for (const service of services) expect(service.region, service.name).toBe('frankfurt');
    expect(database?.region).toBe('frankfurt');
  });

  /**
   * The image is the repository's, built from the repository root — the same
   * one the compose file and the self-host evidence script build. A Blueprint
   * pointing at a different Dockerfile would be a second image nobody tests.
   */
  it('builds the image this repository actually has', () => {
    for (const service of services) {
      expect(service.runtime, service.name).toBe('docker');
      expect(service.dockerfilePath, service.name).toBe('./Dockerfile');
      expect(service.dockerContext, service.name).toBe('.');
    }
    expect(read('Dockerfile')).toContain('FROM node:');
  });
});

/**
 * Every command the Blueprint runs, against the commands the CLI registers.
 *
 * Render needs the complete command. Keep the same init process and CLI
 * binary as the image entrypoint, then pass the registered subcommand.
 */
const launcher = '/usr/bin/tini -- /usr/local/bin/ocmgr';
describe('the commands it runs', () => {
  const commands = (() => {
    const dir = join(ROOT, 'packages/cli/src/commands');
    const found = new Set<string>();
    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.ts')) continue;
      for (const m of read(join('packages/cli/src/commands', file)).matchAll(
        /\.command\('([a-z][\w-]*)/g,
      )) {
        found.add(m[1] as string);
      }
    }
    return found;
  })();

  it('found the CLI’s commands, so the checks below mean something', () => {
    expect(commands.size).toBeGreaterThan(10);
    expect(commands).toContain('serve');
    expect(commands).toContain('worker');
    expect(commands).toContain('migrate');
  });

  it('starts each service with the image entrypoint and a registered CLI command', () => {
    const entrypoint = /^ENTRYPOINT (.+)$/m.exec(read('Dockerfile'))?.[1];
    expect(JSON.parse(entrypoint ?? 'null')).toEqual(launcher.split(' '));
    for (const service of services) {
      const command = service.dockerCommand ?? '';
      expect(command.startsWith(`${launcher} `), service.name).toBe(true);
      const subcommand = command.slice(launcher.length + 1).split(/\s+/)[0];
      expect(commands, service.name).toContain(subcommand);
      if (service.type === 'web') expect(subcommand).toBe('serve');
    }
  });

  it('migrates before it serves, and only in one place', () => {
    expect(api?.preDeployCommand).toBe('ocmgr migrate');
    expect(worker?.preDeployCommand).toBeUndefined();
  });

  it('separates core and pieces consumption without embedding an API worker (ADR 0028)', () => {
    expect(api?.dockerCommand).not.toContain('--embedded-worker');
    expect(worker?.dockerCommand).toBe(`${launcher} worker --queues core`);
    const workers = services.filter((service) => service.type === 'worker');
    expect(workers.map((service) => service.dockerCommand).sort()).toEqual([
      `${launcher} worker --queues core`,
      `${launcher} worker --queues pieces`,
    ]);
  });

  it('uses the same hosted switch for the API and every worker', () => {
    const hosted = group?.envVars.find((entry) => entry.key === 'OCMGR_HOSTED');
    expect(hosted?.value).toBe('1');
    for (const service of services) {
      const env = (service.envVars ?? []).flatMap((entry) =>
        entry.fromGroup
          ? (blueprint.envVarGroups?.find((g) => g.name === entry.fromGroup)?.envVars ?? [])
          : [entry],
      );
      expect(
        env.filter((entry) => entry.key === 'OCMGR_HOSTED'),
        service.name,
      ).toEqual([hosted]);
    }
  });

  it('gives the pieces worker only its required environment, not the shared secret group', () => {
    const pieces = services.find(
      (service) => service.dockerCommand === `${launcher} worker --queues pieces`,
    );
    expect(pieces, 'missing isolated pieces worker').toBeDefined();
    const env = pieces?.envVars ?? [];
    expect(env.some((entry) => entry.fromGroup !== undefined)).toBe(false);
    expect(env.map((entry) => entry.key).sort()).toEqual([
      'DATABASE_URL',
      'OCMGR_EGRESS_PRIVATE',
      'OCMGR_HOSTED',
      'OCMGR_MASTER_KEYS',
      'OCMGR_PIECES_IMAGE_ONLY',
      'OCMGR_PUBLIC_URL',
    ]);
    expect(env.find((entry) => entry.key === 'OCMGR_MASTER_KEYS')).toEqual({
      key: 'OCMGR_MASTER_KEYS',
      fromService: { type: 'web', name: api?.name, envVarKey: 'OCMGR_MASTER_KEYS' },
    });
    expect(env.find((entry) => entry.key === 'OCMGR_PIECES_IMAGE_ONLY')?.value).toBe('1');
    expect(env.find((entry) => entry.key === 'OCMGR_EGRESS_PRIVATE')?.value).toBe('deny');
  });

  /** Render routes to the container's address; loopback is unreachable. */
  it('binds an interface the load balancer can reach, on the port it declares', () => {
    expect(api?.dockerCommand).toContain('--host 0.0.0.0');
    const port = /--port\s+(\d+)/.exec(api?.dockerCommand ?? '')?.[1];
    expect(port, 'no --port in the api command').toBeDefined();
    const declared = api?.envVars?.find((v) => v.key === 'PORT')?.value;
    expect(String(declared), 'PORT and --port disagree').toBe(port);
  });
});

describe('the health check', () => {
  it('points at a route the app serves without a credential', () => {
    expect(api?.healthCheckPath).toBe('/healthz');
    expect(read('apps/api/src/app.ts')).toContain("app.get('/healthz'");
    // And the same path the image's own HEALTHCHECK probes, so a container that
    // is healthy to Docker is healthy to Render.
    expect(read('Dockerfile')).toContain('/healthz');
  });

  /**
   * `docs/routing.md`'s exactly-once window: a delivery already posted to Slack
   * has to be *recorded* before the process dies, or the next deploy posts it
   * again. The compose file gives it 45 seconds and so must this.
   */
  it('gives a delivery in flight the same grace the compose file does', () => {
    const compose = /stop_grace_period:\s*(\d+)s/.exec(read('deploy/docker-compose.yml'))?.[1];
    expect(compose, 'no stop_grace_period in the compose file').toBeDefined();
    for (const service of services) {
      expect(String(service.maxShutdownDelaySeconds), service.name).toBe(compose);
      // Render's own bound on the field: an integer from 1 to 300. A value
      // outside it is rejected at Blueprint sync — after a commit, on somebody
      // else's machine — rather than here, which is the wrong end.
      expect(service.maxShutdownDelaySeconds, service.name).toBeGreaterThanOrEqual(1);
      expect(service.maxShutdownDelaySeconds, service.name).toBeLessThanOrEqual(300);
    }
  });

  /**
   * The rate limiter is in-process (`apps/api/src/rate-limit.ts`), so N replicas
   * enforce every limit N times over and a per-caller ceiling of 600/minute
   * quietly becomes N × 600. That is a fine trade to make deliberately and a bad
   * one to inherit from a default, so the number is declared — and this asserts
   * it is still the number the comment beside it explains.
   */
  it('declares how many of each it runs, because the limiter is per process', () => {
    for (const service of services) {
      expect(service.numInstances, `${service.name} does not declare numInstances`).toBe(1);
    }
  });
});

describe('the database', () => {
  it('is the Postgres major the schema needs', () => {
    // A string in Render's schema, not a number, and `doctor` refuses below 16.
    expect(database?.postgresMajorVersion).toBe('17');
  });

  it('is not on the free plan, which has no point-in-time recovery', () => {
    expect(database?.plan).toBeDefined();
    expect(database?.plan).not.toBe('free');
  });

  it('is reachable only from inside the Render workspace', () => {
    expect(database?.ipAllowList, 'an entry here opens it to the internet').toEqual([]);
  });

  it('hands its connection string to both services, and never as a literal', () => {
    for (const service of services) {
      const url = service.envVars?.find((v) => v.key === 'DATABASE_URL');
      expect(url, `${service.name} has no DATABASE_URL`).toBeDefined();
      expect(url?.value, `${service.name} has a literal DATABASE_URL`).toBeUndefined();
      expect(url?.fromDatabase?.name).toBe(database?.name);
      expect(url?.fromDatabase?.property).toBe('connectionString');
    }
  });
});

/**
 * The defaults and optional settings against doctor’s vocabulary, in both directions.
 *
 * `.env.example` is documented as every variable the code reads and
 * `packages/cli/src/doctor/env.ts` as the only complete list of the same thing
 * (`deploy-contract.test.ts` keeps those two in step). This is the third copy,
 * and the one nothing else would notice going stale — a variable added to the
 * self-host file and not to the Blueprint is a feature that works on a droplet
 * and not on the hosted instance.
 */
describe('the hosted environment', () => {
  const declared = new Map<string, EnvVar>();
  for (const entry of [...(group?.envVars ?? []), ...(api?.envVars ?? [])]) {
    if (entry.key !== undefined && entry.key !== 'PORT') declared.set(entry.key, entry);
  }
  const optional = [...SOURCE.matchAll(/^\s*# Optional: (\w+)$/gm)].map((m) => m[1] as string);

  /**
   * The variables Render supplies, compose substitutes, or only a container
   * entrypoint reads. Each is a variable `doctor` deliberately does not see on
   * this platform, and the reason is here so the list has to shrink when a
   * reason stops being true.
   */
  const NOT_ON_RENDER = new Map<string, string>([
    ['OCMGR_PORT', 'the compose host port mapping; Render routes to the service port itself'],
    [
      'OCMGR_BARMAN_CATALOG_URL',
      'Owner-supplied Fly postgres-flex catalog credential; Render uses managed backups instead',
    ],
    [
      'FLY_PROCESS_GROUP',
      'Fly supplies its own process-group name; Render does not run Fly groups',
    ],
    ['OCMGR_JUDGMENT_FAKE', 'test-only calibration stand-in; never enabled by a hosted deployment'],
    ['OCMGR_EGRESS_HOSTS', 'load-test cells only; a customer deployment never sets it'],
    /*
     * Outbound events (ADR 0017). Both are read by the app and both are in
     * `doctor`'s schema — and both belong to the `events` resources, which are
     * a commented specification in the Blueprint. Declaring them live would
     * be an environment group naming a service the Blueprint does not create;
     * the Blueprint's commented block carries their `fromService` wiring,
     * and the check further down asserts that block is still exactly a
     * specification.
     */
    ['OUTPOST_URL', 'part of the commented `events` block; nothing declares the service yet'],
    ['OUTPOST_API_KEY', 'same — generated with the Outpost service when that block lands'],
    [
      'OUTPOST_POSTGRES_PASSWORD',
      'same, and compose-shaped besides: it is the password `ocmgr migrate` puts on the ocmgr_outpost role, and the commented block wires Outpost to a Render managed database instead',
    ],
  ]);

  it('declares or documents every variable doctor validates', () => {
    const missing = ENV_KEYS.filter(
      (k) => !declared.has(k) && !optional.includes(k) && !NOT_ON_RENDER.has(k),
    );
    expect(missing, 'add defaults or optional dashboard settings to deploy/render.yaml').toEqual(
      [],
    );
    const stale = [...NOT_ON_RENDER.keys()].filter((k) => !ENV_KEYS.includes(k as never));
    expect(stale, 'these are exempted but doctor no longer validates them').toEqual([]);
    /*
     * And the exemption is a claim the Blueprint does not set them, held on
     * every service and group rather than on `declared` alone, and on the
     * `# Optional:` lines too. Without this the exemption would only excuse a
     * variable's absence: `OCMGR_JUDGMENT_FAKE=1` added to the worker would pass,
     * and that is a stand-in answering questions about real people on the
     * hosted instance. The commented `events` block is text, not a declaration,
     * so the Outpost keys it carries do not trip it.
     */
    const setAnywhere = new Set([
      ...(blueprint.envVarGroups ?? []).flatMap((g) => (g.envVars ?? []).map((e) => e.key)),
      ...services.flatMap((service) => (service.envVars ?? []).map((e) => e.key)),
      ...optional,
    ]);
    const declaredAnyway = [...NOT_ON_RENDER.keys()].filter((k) => setAnywhere.has(k));
    expect(
      declaredAnyway,
      'these are exempted as not on Render, yet the Blueprint sets them',
    ).toEqual([]);
  });

  /**
   * Documented here, but read by something other than an OCMGR process — so
   * `doctor`'s schema, which is the list of what the *code* reads, does not
   * name them and should not. The Blueprint's own comment beside these says the
   * same thing: setting them on the API runs no retention. The reason is here
   * so the list has to shrink when one stops being true.
   */
  const READ_ELSEWHERE = new Map<string, string>([
    [
      'EVENT_LOG_RETENTION_BATCH_SIZE',
      'read by `deploy/events/retain.sh`, a separately hosted process; nothing this Blueprint starts sees it',
    ],
    ['EVENT_LOG_RETENTION_MAX_BATCHES', 'same'],
    ['EVENT_LOG_RETENTION_INTERVAL_SECONDS', 'same'],
  ]);

  it('declares nothing the code does not read', () => {
    const unknown = [...declared.keys(), ...optional].filter(
      (k) => !ENV_KEYS.includes(k as never) && !READ_ELSEWHERE.has(k),
    );
    expect(
      unknown.sort(),
      'a variable nothing reads is a variable nobody can remove later',
    ).toEqual([]);
    // An exemption for something absent from the Blueprint would hide the
    // variable being added somewhere else.
    const stale = [...READ_ELSEWHERE.keys()].filter(
      (k) => !declared.has(k) && !optional.includes(k),
    );
    expect(stale, 'these are exempted but the Blueprint no longer names them').toEqual([]);
  });

  /**
   * The point of `sync: false`. A Blueprint is in a public repository, and a
   * credential with a literal value in it is a credential that has been
   * published — the same reasoning `deploy/.env.example` rests on.
   */
  /**
   * The same rule, swept over *every* service rather than over `declared`.
   *
   * `declared` is the env group plus the web service, because that is the set
   * the doctor-vocabulary checks above are about — and it is therefore the
   * wrong set for this one. A `GITHUB_TOKEN` with a literal value on the core
   * worker is not in it or in `optional`, so checking only those sets would
   * allow a live credential in a public Blueprint.
   *
   * `KEY|CREDENTIAL` is in the pattern beside `_KEY` for `OCMGR_BACKUP_PRIVKEY`,
   * which has no underscore before `KEY` and is the private half of the age key
   * the instance's backups are encrypted to.
   */
  it('holds no credential as a literal, on any service', () => {
    const secretish = /TOKEN|SECRET|KEY|PASSWORD|CREDENTIAL|SMTP_URL/;
    const everywhere = [
      ...(blueprint.envVarGroups ?? []).flatMap((g) => g.envVars ?? []),
      ...services.flatMap((service) => service.envVars ?? []),
    ];
    expect(everywhere.length).toBeGreaterThan(declared.size);
    for (const entry of everywhere) {
      if (entry.key === undefined || !secretish.test(entry.key)) continue;
      /*
       * The one assertion, and it is about the file rather than about which
       * of Render's several indirections was used: a credential is either a
       * literal in a public repository or it is not. `sync: false`,
       * `generateValue`, `fromGroup`, `fromService` and `fromDatabase` are all
       * ways of not being one; the check below keeps the *declared* set to the
       * two the hosted instance actually uses.
       */
      expect(entry.value, `${entry.key} has a literal value in a public file`).toBeUndefined();
    }
  });

  it('holds no credential as a literal', () => {
    const secretish = /TOKEN|SECRET|_KEY|PASSWORD|SMTP_URL/;
    for (const [key, entry] of declared) {
      if (!secretish.test(key)) continue;
      expect(entry.value, `${key} has a literal value in a public file`).toBeUndefined();
      expect(
        entry.sync === false || entry.generateValue === true,
        `${key} must be \`sync: false\` or \`generateValue: true\``,
      ).toBe(true);
    }
  });

  it('has Render generate the session-signing secret rather than asking for one', () => {
    expect(declared.get('OCMGR_AUTH_SECRET')?.generateValue).toBe(true);
  });

  /**
   * The one value that turns the unauthenticated rate-limit bucket from a
   * single bucket for the internet into one per caller (ADR 0024). Render
   * terminates TLS at its load balancer and forwards over HTTP with
   * `X-Forwarded-For`.
   */
  it('trusts exactly the proxy Render puts in front', () => {
    expect(String(declared.get('OCMGR_TRUST_PROXY')?.value)).toBe('1');
    // And the comment beside it says how to check the number rather than
    // trusting this file, because Render does not document the hop count.
    expect(SOURCE).toMatch(/trusted_proxy/);
  });

  /**
   * Every OAuth identifier is derived from it (ADR 0009), so it cannot be a
   * literal guessed at authoring time and cannot come from a request header.
   */
  it('uses Render’s full public URL on the first deploy', () => {
    expect(declared.get('OCMGR_PUBLIC_URL')).toEqual({
      key: 'OCMGR_PUBLIC_URL',
      fromService: { type: 'web', name: api?.name, envVarKey: 'RENDER_EXTERNAL_URL' },
    });
  });

  it('uses only supported environment group values (Render silently ignores sync: false)', () => {
    for (const envGroup of blueprint.envVarGroups ?? []) {
      for (const entry of envGroup.envVars) {
        expect(entry.sync, `${envGroup.name}: ${entry.key}`).toBeUndefined();
        expect(entry.fromService).toBeUndefined();
        expect(entry.fromDatabase).toBeUndefined();
        expect(entry.fromGroup).toBeUndefined();
        expect(entry.value !== undefined || entry.generateValue === true).toBe(true);
      }
    }
  });

  /**
   * `OCMGR_MASTER_KEYS` on the API is a `sync: false` prompt — a literal, by the
   * time anything reads it — so a worker may reference it by name.
   * `OCMGR_PUBLIC_URL` on the API is itself a `fromService` reference to
   * `RENDER_EXTERNAL_URL`, and whether Render resolves a reference to a
   * reference is not something this repository can test. It fails quietly when
   * it does not: member links on routed Slack cards lose their host. So every
   * service reads `RENDER_EXTERNAL_URL` directly, one hop to a value Render
   * itself sets.
   */
  it('prompts once for the vault key and never chains one reference off another', () => {
    const prompts = services.flatMap((service) =>
      (service.envVars ?? []).filter((entry) => entry.sync === false),
    );
    expect(prompts).toEqual([{ key: 'OCMGR_MASTER_KEYS', sync: false }]);
    for (const service of services) {
      const url = service.envVars?.find((entry) => entry.key === 'OCMGR_PUBLIC_URL');
      expect(url, `${service.name} has no OCMGR_PUBLIC_URL`).toEqual({
        key: 'OCMGR_PUBLIC_URL',
        fromService: { type: 'web', name: api?.name, envVarKey: 'RENDER_EXTERNAL_URL' },
      });
    }
    for (const service of services.filter((s) => s.type === 'worker')) {
      expect(service.envVars?.find((entry) => entry.key === 'OCMGR_MASTER_KEYS')).toEqual({
        key: 'OCMGR_MASTER_KEYS',
        fromService: { type: 'web', name: api?.name, envVarKey: 'OCMGR_MASTER_KEYS' },
      });
    }
    /*
     * The general rule, so a later addition cannot create a chain: an
     * `envVarKey` reference must name either a Render-provided variable or a
     * key whose own declaration on the target service is a literal or a prompt.
     */
    for (const service of services)
      for (const entry of service.envVars ?? []) {
        const ref = entry.fromService;
        if (ref?.envVarKey === undefined || ref.envVarKey.startsWith('RENDER_')) continue;
        const target = services.find((s) => s.name === ref.name);
        const declaration = target?.envVars?.find((e) => e.key === ref.envVarKey);
        expect(
          declaration?.fromService,
          `${service.name}.${entry.key} points at ${ref.name}.${ref.envVarKey}, which is itself a reference`,
        ).toBeUndefined();
      }
  });

  it('keeps optional settings absent so a sync cannot overwrite operator values', () => {
    expect(optional.length).toBeGreaterThan(0);
    for (const key of optional) expect(declared.has(key), key).toBe(false);
  });

  it('gives the API and core worker the shared group', () => {
    for (const service of [api, worker]) {
      if (!service) throw new Error('Missing API or core worker');
      expect(
        service.envVars?.some((v) => v.fromGroup === group?.name),
        `${service.name} does not read the ${group?.name} group`,
      ).toBe(true);
    }
  });
});

/**
 * Ground rule 6: one queue, Postgres only in the core. Redis and RabbitMQ exist
 * inside the optional compose `events` profile and nowhere else. The Blueprint
 * keeps those resources in a commented specification, outside the core.
 */
describe('the operational surface', () => {
  it('declares no key-value store or message broker', () => {
    for (const service of services) {
      expect(['web', 'worker'], `${service.name} is a ${service.type}`).toContain(service.type);
    }
    expect(blueprint.databases).toHaveLength(1);
  });

  /*
   * The hosted events resources are a commented specification. The whole block
   * must remain commented so `render blueprint launch` cannot deploy a partial
   * events stack.
   */
  it('keeps the events resources as a specification naming their issue', () => {
    expect(SOURCE).toMatch(/NOT WRITTEN YET/);
    expect(SOURCE).toMatch(/#\s+- type: keyvalue/);
    // Nothing uncommented may name Outpost, Redis or RabbitMQ: those belong to
    // the profile, and ground rule 6 keeps them out of the core.
    const live = SOURCE.split('\n')
      .filter((l) => !l.trimStart().startsWith('#'))
      .join('\n');
    for (const word of ['outpost', 'keyvalue', 'rabbitmq']) {
      expect(
        live.toLowerCase(),
        `deploy/render.yaml declares ${word} outside a comment`,
      ).not.toContain(word);
    }
  });

  /**
   * A commented specification still has to be *right*, because the one thing
   * anybody will ever do with it is uncomment it. Two ways it can be wrong
   * silently, and neither the schema check nor the live-YAML check above would
   * see either.
   *
   * The topic list is the first. `packages/events/test/catalogue.test.ts`
   * asserts the compose file's `TOPICS:` is exactly `OUTPOST_TOPICS`, so
   * pinning this block to the compose file's line pins it to the catalogue: a
   * topic added in TypeScript reaches both files or fails in one of them.
   */
  it('configures the hosted Outpost with the same topics the compose profile does', () => {
    const compose = read('deploy/docker-compose.yml')
      .split('\n')
      .find((l) => l.trimStart().startsWith('TOPICS:'));
    expect(compose, 'the compose events profile no longer sets TOPICS').toBeDefined();
    const topics = (compose as string).split('TOPICS:')[1]?.trim();
    const declared = SOURCE.split('\n')
      .map((l) => /^#\s+value:\s*(organisation_set\.entered\S*)$/.exec(l.trimStart())?.[1])
      .find((v) => v !== undefined);
    expect(declared, 'the commented events block no longer names TOPICS').toBeDefined();
    expect(declared, 'render.yaml’s TOPICS has drifted from the compose profile’s').toBe(topics);
  });

  /**
   * Render's `connectionString` property is the database's *owner*: handing it
   * to `hookdeck/outpost` gives a third-party container BYPASSRLS over members,
   * observations and every tenant's rows in order to write a delivery log.
   * Outpost connects as
   * `ocmgr_outpost` and as nothing else, on both platforms — so no part of
   * this block, comment or not, may name that property inside the Outpost
   * service.
   */
  it('does not hand the managed database’s owner to Outpost', () => {
    const at = SOURCE.indexOf('name: ocmgr-outpost');
    expect(at, 'the commented events block no longer names the Outpost service').toBeGreaterThan(0);
    const block = SOURCE.slice(at);
    // `fromDatabase` is the only way to reach the managed database's own
    // credentials, and every property of it — `connectionString`, `user`,
    // `password` — is the owner's. The app services above use it; nothing from
    // the Outpost service down may.
    // The YAML key, not the word: the comment above it explains why it is not
    // used, and a check that could not tell those apart would be a check that
    // fails when somebody writes the reason down.
    expect(block, 'the Outpost service reads the managed database directly').not.toMatch(
      /^\s*#?\s*-?\s*fromDatabase:/m,
    );
    expect(block, 'the Outpost service must name the restricted role').toContain('ocmgr_outpost');
  });
});
