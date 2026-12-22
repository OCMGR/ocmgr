/**
 * Two lists that have to stay in step with the code, and neither of which
 * anything else checks.
 *
 * `deploy/.env.example` is documented as "every variable the code reads"
 * (AGENTS.md) and `packages/cli/src/doctor/env.ts` is documented as the only
 * complete list of the same thing. They are maintained by hand, so these
 * checks keep them aligned.
 *
 * The Dockerfile needs an explicit manifest `COPY` for every package before
 * installing dependencies. `COPY packages ./packages` brings missing
 * manifests in later and lets the build succeed, so this check makes an
 * incomplete manifest block fail loudly.
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { ENV_KEYS, EnvSchema } from '../packages/cli/src/doctor/env.js';
import { ROOT, read, workspacePackages } from './workspace.js';

describe('deploy/.env.example', () => {
  const example = read('deploy/.env.example');
  /** `FOO=` and `#FOO=` both document a variable; only the first sets one. */
  const documented = new Set(
    example
      .split('\n')
      .map((l) => l.match(/^#?\s*([A-Z][A-Z0-9_]*)=/)?.[1])
      .filter((k): k is string => k !== undefined),
  );

  it('passes the published app port to doctor even when it comes from the shell', () => {
    const { app } = parse(read('deploy/docker-compose.yml')).services;
    expect(app.environment.OCMGR_PORT).toMatch(/^\$\{OCMGR_PORT:-3000\}$/);
    expect(app.ports[0]).toContain(`:${app.environment.OCMGR_PORT}:3000`);
  });

  it('documents every variable doctor validates', () => {
    const missing = ENV_KEYS.filter((k) => !documented.has(k));
    expect(missing, 'add these to deploy/.env.example').toEqual([]);
  });

  it('documents noindex as an optional 0/1 override without forcing it on the demo', () => {
    expect(documented.has('OCMGR_NOINDEX')).toBe(true);
    expect(example).toMatch(/^#\s*OCMGR_NOINDEX=$/m);
    expect(example).not.toMatch(/^OCMGR_NOINDEX=/m);
    const noindex = EnvSchema.shape.OCMGR_NOINDEX;
    for (const value of [undefined, '0', '1']) expect(noindex.safeParse(value).success).toBe(true);
    for (const value of ['true', 'false', '2'])
      expect(noindex.safeParse(value).success).toBe(false);
  });

  /**
   * `env.ts` is documented as the only complete list of what the *code* reads,
   * and `.env.example` as the only complete list of what an *operator* sets.
   * The two are not the same list: compose reads some of these before the
   * process starts, and the entrypoint reads one. Everything else in the file
   * is a variable the code reads, and a variable the code reads that `doctor`
   * does not validate is a variable that fails at 3am instead of at install
   * time.
   */
  const NOT_VALIDATED_BY_DOCTOR = new Map<string, string>([
    ['POSTGRES_USER', 'read by the postgres image when it initialises its volume, never by us'],
    ['POSTGRES_PASSWORD', 'same; `doctor`’s db_password check reads it out of DATABASE_URL'],
    ['POSTGRES_DB', 'same'],
    [
      'POSTGRES_EFFECTIVE_IO_CONCURRENCY',
      'substituted by compose into the postgres command line; the process never sees it',
    ],
    ['OCMGR_IMAGE', 'substituted by compose to choose the image; the process never sees it'],
    ['OCMGR_BIND_ADDR', 'compose port mapping'],
    ['OCMGR_PUBLIC_HOST', 'the Caddyfile’s domain, under the `tls` profile'],
    ['COMPOSE_PROFILES', 'read by Compose itself to choose profiles; the process never sees it'],
    ['OCMGR_MIGRATE_ATTEMPTS', 'read by the container entrypoint’s retry loop, not by the CLI'],
    ['OCMGR_REQUIRE_DOCKER', 'read by the test harnesses; the shipped code never sees it'],
    ['OCMGR_ALLOW_NO_DOCKER', 'as OCMGR_REQUIRE_DOCKER: the opt-out that overrides it'],
    [
      'OCMGR_REQUIRE_BACKUP_TOOLS',
      'as OCMGR_REQUIRE_DOCKER: it decides whether the backup suites skip or fail when pg_dump and age are missing',
    ],
    ['BASELINE', 'as OCMGR_REQUIRE_DOCKER: the matcher harness, not the product'],
    /*
     * Outbound events (ADR 0017). `OUTPOST_URL` and `OUTPOST_API_KEY` are the
     * two the *app* reads and they are in `doctor`'s schema, with the `outpost`
     * check behind them; they are deliberately absent from this
     * list. Everything below is Outpost's own — secrets and knobs its
     * containers read under the `events` profile, which this process never
     * sees, so validating them here would be claiming to check something
     * nothing in this codebase can be wrong about.
     */
    [
      'EVENT_LOG_RETENTION_BATCH_SIZE',
      'read by `deploy/events/retain.sh` under the `events` profile, which enforces its own bounds; no OCMGR process sees it',
    ],
    ['EVENT_LOG_RETENTION_MAX_BATCHES', 'same'],
    ['EVENT_LOG_RETENTION_INTERVAL_SECONDS', 'same'],
    ['OUTPOST_JWT_SECRET', 'Outpost’s own, under the `events` profile; the app never reads it'],
    ['OUTPOST_AES_SECRET', 'same — Outpost encrypts destination credentials with it'],
    ['OUTPOST_REDIS_PASSWORD', 'same — the profile’s Redis'],
    ['OUTPOST_RABBITMQ_PASSWORD', 'same — the profile’s RabbitMQ'],
    ['OUTPOST_RABBITMQ_USER', 'same'],
    ['OUTPOST_ORGANIZATION_NAME', 'the name Outpost’s portal shows; compose substitution only'],
    ['OUTPOST_BIND_ADDR', 'compose port mapping'],
    ['OUTPOST_PORT', 'compose port mapping'],
    ['OUTPOST_POSTGRES_URL', 'Outpost’s log storage; compose substitution only'],
    [
      'DELIVERY_MAX_CONCURRENCY',
      'Outpost’s own delivery concurrency, and the egress proxy’s sizing input inside the events image; no OCMGR process sees it',
    ],
    [
      'LOG_WRITE_RETRY_SECONDS',
      'Outpost’s own delivery-log write retry window, from our patched build in the events image; no OCMGR process sees it',
    ],
    [
      'OCMGR_EGRESS_PROXY_MAX_CONNECTIONS',
      'read by `deploy/events/egress-proxy.mjs` inside the events image, which ignores a value that is not a positive integer; no OCMGR process sees it',
    ],
    [
      'SLACK_TEST_CHANNEL',
      'read only by the live routing smoke test, which is skipped unless it and SLACK_BOT_TOKEN are both set; the shipped code never sees it',
    ],
  ]);

  it('validates every variable it documents, or says why not', () => {
    const known = new Set<string>(ENV_KEYS);
    const unvalidated = [...documented].filter(
      (k) => !known.has(k) && !NOT_VALIDATED_BY_DOCTOR.has(k),
    );
    expect(
      unvalidated.sort(),
      'add these to packages/cli/src/doctor/env.ts, or to NOT_VALIDATED_BY_DOCTOR with a reason',
    ).toEqual([]);
    // A reason for a variable nobody documents any more is a reason nobody
    // reads; the exemption list has to shrink when the file does.
    const stale = [...NOT_VALIDATED_BY_DOCTOR.keys()].filter((k) => !documented.has(k));
    expect(stale, 'these are exempted but no longer documented').toEqual([]);
    // The two lists are alternatives, not layers. A variable in both is a
    // variable `doctor` reports green about after checking bounds nothing in
    // this codebase enforces, such as the three EVENT_LOG_RETENTION_* knobs
    // read only by `deploy/events/retain.sh`.
    const both = ENV_KEYS.filter((k) => NOT_VALIDATED_BY_DOCTOR.has(k));
    expect(both.sort(), 'these are both validated and exempted').toEqual([]);
  });

  it('names every connector credential the connectors declare', () => {
    // Each connector's setup descriptor names the environment variable it
    // reads (`env:` in its `setup`). An operator who cannot find that name in
    // `.env.example` has no way to discover it but reading the source.
    const declared = new Set<string>();
    for (const pkg of workspacePackages()) {
      let src: string[];
      try {
        src = readdirSync(join(ROOT, pkg, 'src'));
      } catch {
        continue;
      }
      for (const file of src) {
        if (!file.endsWith('.ts')) continue;
        for (const m of read(join(pkg, 'src', file)).matchAll(/env:\s*'([A-Z][A-Z0-9_]*)'/g)) {
          const name = m[1];
          if (name !== undefined) declared.add(name);
        }
      }
    }
    expect(declared.size).toBeGreaterThan(0);
    const missing = [...declared].filter((k) => !documented.has(k)).sort();
    expect(missing, 'connector credentials nothing documents').toEqual([]);
  });

  it('ships no password anybody could use', () => {
    // `doctor`'s db_password check fails on whatever is here, so this is only
    // a statement of intent — but an .env.example that looked usable would
    // invite a `cp` that produces an instance on a published password.
    expect(example).toMatch(/^POSTGRES_PASSWORD=change-me$/m);
  });
});

describe('deploy/docker-compose.yml', () => {
  const compose = parse(read('deploy/docker-compose.yml')) as {
    services: Record<string, { profiles?: string[] } & Record<string, unknown>>;
  };

  it('parses, and has the two services the base stack is', () => {
    expect(Object.keys(compose.services)).toContain('db');
    expect(Object.keys(compose.services)).toContain('app');
  });

  it('runs the app and embedded worker without Linux capabilities or privilege gains', () => {
    const app = compose.services.app;
    expect(app?.cap_drop).toContain('ALL');
    expect(app?.cap_add ?? []).toEqual([]);
    expect(app?.privileged ?? false).toBe(false);
    expect(app?.security_opt).toContain('no-new-privileges:true');
    expect(app?.user ?? 'node').toBe('node');
    expect(
      read('Dockerfile')
        .match(/^USER .+$/gm)
        ?.at(-1),
    ).toBe('USER node');
  });

  /**
   * Compose interpolates the **whole file** whatever profile is selected, so a
   * `${FOO:?…}` inside a service carrying `profiles:` refuses to start the base
   * stack as well. Requiring Outpost passwords there would prevent an install
   * that never runs Outpost from starting: `doctor --init` writes those secrets
   * only with `--with-events`.
   *
   * The refusal belongs in the profile, not in the substitution: the
   * `events-preflight` one-shot names every missing secret and everything else
   * in the profile waits on it. `POSTGRES_PASSWORD` keeps its `:?` because it is
   * in the base stack, where refusing to start is the entire point.
   */
  it('has no required-variable refusal inside a profiled service', () => {
    const offenders: string[] = [];
    for (const [name, service] of Object.entries(compose.services)) {
      if (service.profiles === undefined) continue;
      const rendered = JSON.stringify(service);
      // `${VAR:?message}` — the message may contain anything, so anchor on the
      // two characters that make it a refusal.
      if (/\$\{[A-Z_][A-Z0-9_]*:\?/.test(rendered)) offenders.push(name);
    }
    expect(
      offenders.sort(),
      'these profiled services would refuse to start the *base* stack too; refuse inside the profile instead (see events-preflight)',
    ).toEqual([]);
  });

  /** The base stack requires a database password chosen by the operator. */
  it('keeps the refusal where it does belong', () => {
    expect(JSON.stringify(compose.services.db)).toMatch(/\$\{POSTGRES_PASSWORD:\?/);
    expect(compose.services.db?.profiles, 'db is not in the base stack any more').toBeUndefined();
  });

  /**
   * Everything in the profile that would start on an empty secret has to wait
   * for preflight — a Redis with `--requirepass ""` is a Redis anybody on the
   * compose network can write to.
   */
  it('makes the events profile wait for its preflight', () => {
    const preflight = compose.services['events-preflight'];
    expect(preflight, 'no events-preflight service').toBeDefined();
    expect(preflight?.profiles).toEqual(['events']);
    for (const name of ['redis', 'rabbitmq', 'outpost-migrate']) {
      const depends = compose.services[name]?.depends_on as
        | Record<string, { condition?: string }>
        | undefined;
      expect(depends?.['events-preflight']?.condition, `${name} does not wait for it`).toBe(
        'service_completed_successfully',
      );
    }
  });
});

describe('Dockerfile', () => {
  const dockerfile = read('Dockerfile');

  it('copies a manifest for every workspace package', () => {
    const missing = workspacePackages().filter(
      (pkg) => pkg !== '.' && !dockerfile.includes(`COPY ${pkg}/package.json ${pkg}/`),
    );
    expect(missing, 'add a COPY line for these to the Dockerfile manifest block').toEqual([]);
  });

  /**
   * `pg_dump` refuses to dump a server newer than itself, so the client major
   * in the image and the server major in the compose file are one fact written
   * in two places (ADR 0014). Getting it wrong produces no error until 03:00,
   * and then produces a backup that wrote nothing.
   */
  it('installs a postgresql-client at the major the compose db runs', () => {
    const client = /postgresql-client-(\d+)/.exec(dockerfile);
    expect(client, 'the runtime stage must install postgresql-client-<major>').not.toBeNull();
    const compose = read('deploy/docker-compose.yml');
    const server = /image:\s*postgres:(\d+)/.exec(compose);
    expect(server, 'the compose db service must name a postgres:<major> image').not.toBeNull();
    expect(Number(client?.[1])).toBeGreaterThanOrEqual(Number(server?.[1]));
  });

  /**
   * The other half of that pipe: an encrypted dump needs `age` in the image,
   * and a post-quantum one needs 1.3 or later, which Debian bookworm does not
   * package. So it is the upstream release, pinned by a checksum per
   * architecture, and never the apt package that would shadow it.
   */
  it('installs a pinned post-quantum age, and trusts PGDG through a vendored key', () => {
    const version = /version=(\d+)\.(\d+)\.(\d+);/.exec(dockerfile);
    expect(version, 'the age stage must pin version=<x.y.z>').not.toBeNull();
    const [major, minor] = [Number(version?.[1]), Number(version?.[2])];
    expect(
      major > 1 || (major === 1 && minor >= 3),
      'age 1.3 is the first with post-quantum keys',
    ).toBe(true);
    expect(dockerfile).toMatch(/amd64\) sum=[0-9a-f]{64} ;;/);
    expect(dockerfile).toMatch(/arm64\) sum=[0-9a-f]{64} ;;/);
    expect(dockerfile).toContain('sha256sum -c -');
    expect(dockerfile).toContain('COPY --from=age /usr/local/bin/age /usr/local/bin/age-keygen');
    const aptPackages = /apt-get install -y --no-install-recommends([\s\S]*?);/.exec(
      dockerfile,
    )?.[1];
    expect(aptPackages, 'the runtime stage installs its packages with apt-get').toBeDefined();
    expect(aptPackages, 'Debian’s age (1.1) would shadow the pinned release').not.toMatch(
      /\bage\b/,
    );
    expect(dockerfile).toContain(
      'COPY --chmod=0644 deploy/pgdg-ACCC4CF8.asc /usr/share/keyrings/pgdg.asc',
    );
    expect(dockerfile).toContain('signed-by=/usr/share/keyrings/pgdg.asc');
    // A key fetched at build time is a build that depends on a key server and
    // a change nobody reviews.
    expect(read('deploy/pgdg-ACCC4CF8.asc')).toContain('BEGIN PGP PUBLIC KEY BLOCK');
  });

  /**
   * A published image is the one artefact somebody has without the source, and
   * `docker image inspect` is all they can ask it. Unlabelled, it says nothing
   * about where it came from, that it is Apache-2.0, or which commit built
   * it — and the licence in particular is a thing this project is obliged to
   * carry rather than a nicety.
   *
   * The four fixed labels are read against `package.json`, so a repository that
   * moves or a licence that changes cannot leave the image asserting the old
   * one; `version` and `revision` come from build args, and the revision is
   * checked for real — against the deployed image — by every release
   * (the hosted release's image check, in ocmgr-internal).
   */
  describe('the OCI labels', () => {
    const pkg = JSON.parse(read('package.json')) as {
      homepage: string;
      license: string;
      repository: { url: string };
    };
    const label = (name: string): string | undefined =>
      new RegExp(`org\\.opencontainers\\.image\\.${name}="([^"]*)"`).exec(dockerfile)?.[1];

    it('declares source, url, licenses, title and description', () => {
      expect(label('source')).toBe(pkg.repository.url.replace(/\.git$/, ''));
      expect(label('url')).toBe(pkg.homepage);
      expect(label('licenses')).toBe(pkg.license);
      expect(label('title')).toBe('Datum');
      expect(label('description')?.length ?? 0).toBeGreaterThan(20);
    });

    /**
     * Both are `ARG`s with defaults, so `docker compose build app` on a
     * self-hoster's box needs no arguments and still produces a labelled
     * image — and both are used below the expensive layers, because a `LABEL`
     * interpolating an `ARG` invalidates the cache from the point of use.
     */
    it('stamps version and revision from build args', () => {
      expect(label('version')).toBe(`\${OCMGR_VERSION}`);
      expect(label('revision')).toBe(`\${OCMGR_REVISION}`);
      for (const arg of ['OCMGR_VERSION', 'OCMGR_REVISION']) {
        expect(dockerfile, `${arg} must have a default`).toMatch(
          new RegExp(`^ARG ${arg}=\\S+$`, 'm'),
        );
        // Anchor to the instruction: matching a comment above it would let
        // an `ARG` above the apt install and the real `COPY --from=builder`
        // pass, despite invalidating every expensive layer on every commit.
        const copy = dockerfile.search(/^COPY --from=builder/m);
        expect(copy, 'the Dockerfile has no COPY --from=builder instruction').toBeGreaterThan(-1);
        expect(
          dockerfile.indexOf(`ARG ${arg}`),
          `${arg} is used above the layers it would invalidate`,
        ).toBeGreaterThan(copy);
      }
    });
  });

  it('pins every base image to the same digest', () => {
    const digests = [...dockerfile.matchAll(/^FROM \S+@(sha256:[0-9a-f]{64})/gm)].map((m) => m[1]);
    // builder, age and runtime.
    expect(digests).toHaveLength(3);
    expect(new Set(digests).size).toBe(1);
  });
});

describe('.dockerignore', () => {
  const ignored = read('.dockerignore')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));

  it('excludes everything gitignored that a COPY would otherwise sweep in', () => {
    // `COPY apps ./apps` and `COPY packages ./packages` are wholesale, so
    // anything gitignored underneath them ships unless it is named here.
    for (const path of ['node_modules', 'dist', 'local', 'data', 'docs/spike', '.env']) {
      expect(ignored, `.dockerignore must exclude ${path}`).toContain(path);
    }
    expect(ignored).toContain('apps/web/screenshots');
    for (const recoveryFile of [
      'backup-key.txt',
      'ocmgr-*.dump*',
      'secrets.json',
      'events-secrets.json',
      'app.env',
      'worker.env',
      'pieces.env',
      'postgres.env',
      'postgres-bootstrap.sql',
      'postgres-create.private.log',
    ]) {
      expect(ignored).toContain(`**/${recoveryFile}`);
      expect(read('.gitignore').split('\n')).toContain(recoveryFile);
    }
  });
});

it('copies dependency patches into the Docker install layer', () => {
  const dockerfile = read('Dockerfile');
  const install = dockerfile.indexOf('pnpm install --frozen-lockfile');
  const patchCopy = dockerfile.indexOf('COPY patches ./patches');
  expect(patchCopy).toBeGreaterThanOrEqual(0);
  expect(patchCopy).toBeLessThan(install);
  const workspace = parse(read('pnpm-workspace.yaml')) as {
    patchedDependencies: Record<string, string>;
  };
  for (const path of Object.values(workspace.patchedDependencies)) {
    expect(path).toMatch(/^patches\//);
    expect(read(path)).toContain('diff --git');
  }
});

it('doctor accepts zero job-wake coalescing and refuses invalid timer bounds', () => {
  const setting = EnvSchema.shape.OCMGR_JOB_NOTIFY_COALESCE_MS;
  for (const value of [undefined, '0', '100', '2147483647'])
    expect(setting.safeParse(value).success).toBe(true);
  for (const value of ['-1', '1.5', 'NaN', '2147483648'])
    expect(setting.safeParse(value).success).toBe(false);
});
