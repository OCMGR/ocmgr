import { publicUrlOriginProblem } from '@ocmgr/auth';
import { oauthRelayFromEnv } from '@ocmgr/connector-oauth';
import {
  cellAppProblem,
  configureEgress,
  defaultExportDir,
  startExportSweeper,
} from '@ocmgr/engine';
import { redactDeliveryFields } from '@ocmgr/events';
import { startTelemetry } from '@ocmgr/telemetry';
import { VERSION } from '../build-version.js';
import { ExportTtlHours, resolveEgressConfig } from '../doctor/env.js';
import { warnEgressHosts } from '../runtime-env.js';
import {
  openCheckedServedCredentialEnv,
  servedWorkspaceCreator,
} from '../system/workspace.js';
/**
 * `ocmgr serve` and `ocmgr worker`: the long-running processes.
 * API-key commands live separately so inspecting keys does not load the server.
 */

import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createApp,
  describeTrustPolicy,
  noindexFromEnv,
  parseTrustProxy,
  type RateLimitPolicy,
  startServer,
  TRUST_PROXY_ENV,
  type TrustPolicy,
  TrustProxyError,
} from '@ocmgr/api';
import { queueSnapshot } from '@ocmgr/jobs';
import type { Command } from 'commander';
import { openBilling } from '../billing.js';
import { databaseUrl, openHandles } from '../context.js';
import { CliError } from '../errors.js';
import { eventsClientFromEnv } from '../events.js';
import type { Output } from '../output.js';
import { syncPieceInventory } from '../pieces.js';
import { withResources } from '../resources.js';
import { drainSeconds, waitForDrain } from '../shutdown.js';
import { openServerAuth } from '../system/auth.js';
import {
  buildWorker,
  createRelabelRouter,
  submitBackfill,
  submitLinkIcons,
  submitSinkBackfill,
} from '../worker.js';
import { type GlobalOptions, withOutput } from './shared.js';

/** The protocol log must not enable the HTTP logger's principal/user IDs. */
export function mcpRequestLogger(out: Pick<Output, 'note'>) {
  return (message: string, fields: Record<string, unknown>) => {
    const { trace_id } = fields;
    const correlation =
      typeof trace_id === 'string' && /^[a-f0-9]{32}$/.test(trace_id) ? { trace_id } : undefined;
    if (message === 'request' && correlation) {
      const { method, route, status, ms } = fields;
      out.note(message, { ...correlation, method, route, status, ms });
      return;
    }
    if (message === 'mcp tool failed') {
      // mcp.ts supplies failureSummary's message-free diagnostics. Keep this
      // allowlist: args, provider messages and principal IDs never belong here.
      const { tool, code, kind, error_class, pg_code, sys_code, frames, cause } = fields;
      out.note(message, {
        ...correlation,
        tool,
        code,
        kind,
        error_class,
        pg_code,
        sys_code,
        frames,
        cause,
      });
      return;
    }
    if (message === 'unhandled') {
      // app.ts's onError diagnostic for a 500: failureSummary's message-free
      // fields plus where it happened. Without this branch a 500 left no log
      // line at all. Keep the allowlist: the error's own message, the path and
      // the principal never belong here.
      const { req_id, method, route, code, kind, error_class, pg_code, sys_code } = fields;
      const { provider_status, frames, cause } = fields;
      out.note(message, {
        ...correlation,
        req_id,
        method,
        route,
        code,
        kind,
        error_class,
        ...(pg_code === undefined ? {} : { pg_code }),
        ...(sys_code === undefined ? {} : { sys_code }),
        ...(provider_status === undefined ? {} : { provider_status }),
        frames,
        ...(cause === undefined ? {} : { cause }),
      });
      return;
    }
    if (message === 'healthz database unreachable' || message === 'healthz queue unreadable') {
      // The driver's reason names a host, port or role, never a password; it
      // is kept out of the unauthenticated response body and belongs here.
      const { req_id, error } = fields;
      out.note(message, { req_id, error });
      return;
    }
    if (message !== 'mcp request') return;
    const { level, method, protocol_version, client_name, status, bytes, ms } = fields;
    out.note(message, {
      ...correlation,
      level,
      method,
      protocol_version,
      ...(client_name === undefined ? {} : { client_name }),
      // How the request ended; numbers only, never the body.
      ...(typeof status === 'number' ? { status } : {}),
      ...(typeof bytes === 'number' ? { bytes } : {}),
      ...(typeof ms === 'number' ? { ms } : {}),
    });
  };
}

interface ServeOptions extends GlobalOptions {
  port: string;
  host: string;
  publicUrl?: string;
  rateLimit: string;
  rateInterval: string;
  trustProxy?: string;
  web?: string;
  noWeb?: boolean;
  embeddedWorker?: boolean;
}

/**
 * Where the built web UI is, if it is anywhere.
 *
 * `apps/web/dist` sits two levels up from this package in a checkout and beside
 * the api package in an install, so both are tried and neither is required —
 * a server with no build serves the API alone and says nothing about it, which
 * is the right behaviour for a headless deployment.
 */
function webRootFor(flag: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  if (flag !== undefined) return resolve(flag);
  const fromEnv = env.OCMGR_WEB_ROOT;
  if (fromEnv !== undefined && fromEnv !== '') return resolve(fromEnv);
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [
    resolve(here, '../../../../apps/web/dist'),
    resolve(here, '../../../apps/web/dist'),
    resolve(here, '../web/dist'),
  ]) {
    if (existsSync(join(candidate, 'index.html'))) return candidate;
  }
  return resolve(here, '../../../../apps/web/dist');
}

/**
 * What is in front of this process (ADR 0024).
 *
 * The flag exists so that it can be tried without editing a file, but the
 * environment is where it belongs — it is a fact about the deployment, and both
 * `serve` and `doctor` have to agree about it. A bad value is fatal here rather
 * than a fallback, because both of the wrong answers are silent: one limiter
 * that a header escapes, one that puts the whole internet in a single bucket.
 */
function trustPolicy(flag: string | undefined, env: NodeJS.ProcessEnv = process.env): TrustPolicy {
  try {
    return parseTrustProxy(flag ?? env[TRUST_PROXY_ENV]);
  } catch (err) {
    if (err instanceof TrustProxyError) {
      throw new CliError(
        'CONFIG',
        err.message,
        `Set ${TRUST_PROXY_ENV} to \`1\` when one reverse proxy (Caddy, Render, nginx) is in front, to a comma-separated list of the proxies' addresses or CIDR ranges, or leave it unset when nothing is.`,
      );
    }
    throw err;
  }
}

function positiveInt(raw: string, flag: string, minimum = 0): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < minimum) {
    throw new CliError('USAGE', `${flag} must be a whole number >= ${minimum}, got "${raw}"`);
  }
  return n;
}

/** `--host` names something that is not an address here; the database is fine. */
function unknownHost(err: unknown, host: string): CliError | undefined {
  const { syscall, hostname } = (err ?? {}) as { syscall?: unknown; hostname?: unknown };
  return syscall === 'getaddrinfo' && hostname === host
    ? new CliError(
        'USAGE',
        `--host ${JSON.stringify(host)} is not an address this machine can find.`,
        'Use an address of this machine, 127.0.0.1 for this machine alone, or 0.0.0.0 for every interface.',
      )
    : undefined;
}

export function registerServe(program: Command): void {
  program
    .command('serve')
    .description(
      'Run the REST API: /v1, the Common Room compatibility layer at /community/v1, /openapi.json and /healthz',
    )
    .option('--port <port>', 'Port to listen on', '3000')
    .option('--host <host>', 'Interface to bind', '0.0.0.0')
    .option(
      '--public-url <url>',
      'The URL this instance is reachable at; used for member links in the compatibility responses (default: $OCMGR_PUBLIC_URL)',
    )
    .option(
      '--trust-proxy <value>',
      `What is in front of this process: a hop count (\`1\`) or a comma-separated list of proxy IPs/CIDRs. Defaults to $${TRUST_PROXY_ENV}; unset means nothing is in front and no forwarded header is read`,
    )
    .option('--rate-limit <n>', 'Requests per interval, per API key', '600')
    .option('--rate-interval <seconds>', 'The rate-limit interval, in seconds', '60')
    .option(
      '--web <dir>',
      'The built web UI to serve at /, same origin as the API (default: apps/web/dist, or $OCMGR_WEB_ROOT)',
    )
    .option('--no-web', 'Serve the API alone, even when a build is present')
    .option(
      '--embedded-worker',
      'Run the job worker in this process too, so the whole stack is one container (ADR 0003)',
    )
    .action(
      withOutput(async (out, opts: ServeOptions) => {
        const drainMs = drainSeconds(process.env, process.stdin.isTTY === true) * 1_000;
        const readiness = { draining: false };
        const port = positiveInt(opts.port, '--port');
        if (port > 65535)
          throw new CliError('USAGE', `--port must be between 0 and 65535, got "${opts.port}"`);
        const publicUrl = opts.publicUrl ?? (process.env.OCMGR_PUBLIC_URL || undefined);
        const originProblem = publicUrl === undefined ? null : publicUrlOriginProblem(publicUrl);
        if (originProblem !== null) throw new CliError('CONFIG', originProblem);
        const rateLimit: RateLimitPolicy = {
          limit: positiveInt(opts.rateLimit, '--rate-limit', 1),
          intervalSeconds: positiveInt(opts.rateInterval, '--rate-interval', 1),
        };
        const trustProxy = trustPolicy(opts.trustProxy);
        // Commander's `--no-web` sets `web` to false rather than setting
        // `noWeb`, so the flag is read off the same key it negates.
        const webDisabled = (opts as { web?: string | false }).web === false;
        const webRoot = webDisabled
          ? undefined
          : webRootFor(typeof opts.web === 'string' ? opts.web : undefined);
        const serving = webRoot !== undefined && existsSync(join(webRoot, 'index.html'));
        const importRoot =
          process.env.OCMGR_IMPORT_DIR ?? join(process.env.OCMGR_DATA_DIR ?? '/data', 'imports');
        const problem = cellAppProblem(process.env);
        if (problem) throw new CliError('CONFIG', `${problem.key} ${problem.message}`);
        const egress = resolveEgressConfig(process.env);
        configureEgress(egress.policy, egress);
        warnEgressHosts(egress.hosts);
        const cleanup: Array<() => unknown> = [];
        let h: ReturnType<typeof openHandles>;
        let failed = false;
        try {
          const telemetry = await startTelemetry(opts.dryRun ? {} : process.env, {
            service: 'ocmgr-api',
            version: VERSION.match(/\(([^)]+)\)$/)?.[1] ?? VERSION,
          });
          cleanup.push(() => telemetry.shutdown());
          h = openHandles(process.env, 'api');
          cleanup.push(() => h.close());
          const credentials = await openCheckedServedCredentialEnv(h.pool, h.db, process.env);
          cleanup.push(() => credentials.close());
          const { credentialEnv } = credentials;
          if (!opts.dryRun) {
            try {
              await syncPieceInventory(h.pool);
            } catch {
              // Inventory is optional startup bookkeeping, not a readiness gate.
              // Keep serving so /healthz can report an unavailable database as 503;
              // migrations and explicit worker startup still fail closed.
              out.note(
                'pieces: inventory sync failed; check Postgres and migrations with `ocmgr doctor`, then restart to retry',
              );
            }
          }
          /*
           * Sign-in, when this instance has any. `null` is a real deployment —
           * an API-only container — so it is reported rather than refused, and
           * the message names the one command that changes it.
           */
          const auth = openServerAuth(databaseUrl(), h.db, {
            ...(publicUrl !== undefined ? { publicUrl } : {}),
            // A public URL sign-in cannot use turns it off rather than stopping
            // the process; the reason goes here so it is not silent.
            log: (message, fields) => out.note(message, fields),
          });
          if (auth !== null) cleanup.push(() => auth.close());
          // `--dry-run` on a server means "prove you can start": build the app,
          // reach the database, and report the routes without binding a port.
          /*
           * Polar, when this instance sells itself (ADR 0018). `null` on every
           * self-host install, which is the default — and then `createApp` mounts
           * no webhook, no `/v1/billing/*` and no gate at all.
           */
          const billing = await openBilling(h.pool, process.env, (m) => out.note(m));
          const oauthRelay = oauthRelayFromEnv();
          const cellOptions = {
            noindex: noindexFromEnv(),
            ...(serving ? { webRoot } : {}),
            ...(oauthRelay ? { oauthRelay } : {}),
            createWorkspace: servedWorkspaceCreator(h.pool, process.env),
            // Signed-in people's photos: their sign-in's, then Gravatar's.
            photos: {},
            ...(process.env.OCMGR_POLAR_FORWARD_SECRET
              ? { controlSecret: process.env.OCMGR_POLAR_FORWARD_SECRET }
              : {}),
            ...(process.env.OCMGR_CELL_COOKIE_DOMAIN
              ? { cellCookieDomain: process.env.OCMGR_CELL_COOKIE_DOMAIN }
              : {}),
          };
          if (opts.dryRun === true) {
            createApp({
              ...cellOptions,
              ...(publicUrl !== undefined ? { publicUrl } : {}),
              credentialEnv,
              db: h.db,
              importRoot,
              rateLimit,
              trustProxy,
              ...(billing !== null ? { billing } : {}),
              ...(auth !== null ? { auth: auth.auth } : {}),
            });
            out.result({
              dryRun: true,
              port,
              host: opts.host,
              rateLimit,
              trustProxy: describeTrustPolicy(trustProxy),
              web: serving ? webRoot : null,
              signIn: auth === null ? null : auth.auth.methods,
              billing: billing === null ? 'off' : 'polar',
            });
            return;
          }
          /*
           * The worker, in this process, when asked (ADR 0003). It starts after
           * the server is listening rather than before, so a container whose
           * queue boot is slow still answers `/healthz` inside its start period
           * — the health check is what compose waits on, and a process that is
           * serving but has not finished reconciling its queues is healthy.
           */
          const jobs =
            opts.embeddedWorker === true
              ? buildWorker({
                  db: h.db,
                  connectionString: databaseUrl(),
                  work: true,
                  credentialEnv,
                  ...(billing !== null ? { billing } : {}),
                  ...(publicUrl !== undefined ? { publicUrl } : {}),
                  log: (m, fields) =>
                    out.note(
                      fields === undefined
                        ? m
                        : `${m} ${JSON.stringify(redactDeliveryFields(fields))}`,
                    ),
                })
              : null;
          if (jobs !== null) cleanup.push(() => jobs.worker.stop());
          /*
           * The queue handle the *API* holds for routing relabels: a
           * merge accepted over REST or MCP means the cards already posted about
           * those people name an account that is no longer the whole story.
           *
           * It is the embedded worker's handle when there is one, and otherwise
           * an enqueue-only handle of its own — lazily, so a `serve` on an
           * instance that has never routed anything still never opens a pg-boss
           * connection for relabels.
           */
          const relabelRouter = createRelabelRouter({
            db: h.db,
            ops: h.pool,
            connectionString: databaseUrl(),
            ...(publicUrl !== undefined ? { publicUrl } : {}),
            warn: (m) => out.note(m),
          });
          cleanup.push(() => relabelRouter.close());
          const exportDir = process.env.OCMGR_EXPORT_DIR ?? defaultExportDir();
          const exportTtlHours = ExportTtlHours.parse(process.env.OCMGR_EXPORT_TTL_HOURS);
          const server = await startServer({
            ...cellOptions,
            isDraining: () => readiness.draining,
            exportDir,
            credentialEnv,
            db: h.db,
            importRoot,
            enqueueGithubRecovery: (failedAt) => relabelRouter.githubIntakeFailed(failedAt),
            enqueueInbound: (workspaceId, id, group) =>
              relabelRouter.inboundReceived(workspaceId, id, group),
            enqueueBackfill: (workspaceId, input) =>
              submitBackfill({
                db: h.db,
                connectionString: databaseUrl(),
                ops: h.pool,
                workspaceId,
                input,
              }),
            // A new tracked link's favicon (ADR 0046), on the core partition.
            enqueueLinkIcons: (workspaceId) =>
              submitLinkIcons({
                db: h.db,
                connectionString: databaseUrl(),
                ops: h.pool,
                workspaceId,
              }),
            // Segments a save or a team-domain change deferred, on the router's
            // one lazy handle: walked by a worker now, not at the hourly sweep.
            enqueueSegmentRefresh: (workspaceId, segmentId) =>
              relabelRouter.segmentsDeferred(workspaceId, segmentId),
            // The sink walk, on the `pieces` partition (ADR 0031). Enqueue-only,
            // per request, so an instance with no sinks opens nothing.
            enqueueSinkBackfill: (workspaceId, sinkId) =>
              submitSinkBackfill({
                db: h.db,
                connectionString: databaseUrl(),
                ops: h.pool,
                workspaceId,
                sinkId,
              }),
            toneWritten: (workspaceId, ids) => relabelRouter.toneWritten(workspaceId, ids),
            activityTagged: (workspaceId, eventId) =>
              relabelRouter.activityTagged(workspaceId, eventId),
            relabel: (workspaceId, memberIds) =>
              relabelRouter.membersChanged(workspaceId, memberIds),
            /*
             * `GET /v1/ops` reads the queue over this process's own pool rather
             * than through a pg-boss handle, so the answer is the same whether
             * the worker is embedded here or in another container — and asking
             * the question installs nothing.
             */
            queueOps: (workspaceId) => queueSnapshot(h.pool, { workspaceId }),
            /*
             * Outpost, or the honest absence of it (ADR 0017). Read from the
             * environment here rather than inside the tools, for the same reason
             * the Slack token is: the environment is the process's business. On
             * an instance with no `OUTPOST_URL` this returns `null` and the
             * destination routes say `configured: false` instead of pretending
             * an empty list is an answer.
             */
            eventsClient: () => eventsClientFromEnv(),
            // Embedded and separate workers use the same fleet evidence as ops:
            // completed core/pieces canaries, never a process-start timestamp.
            queueHealth: () => queueSnapshot(h.pool),
            port,
            hostname: opts.host,
            rateLimit,
            trustProxy,
            ...(auth !== null ? { auth: auth.auth } : {}),
            ...(billing !== null ? { billing } : {}),
            ...(publicUrl !== undefined ? { publicUrl } : {}),
            requestLog: mcpRequestLogger(out),
            log: (m) => out.note(m),
          }).catch((err: unknown) => {
            throw unknownHost(err, opts.host) ?? err;
          });
          cleanup.push(() => server.close());
          const stopExportSweeper = startExportSweeper({
            exportDir,
            ttlHours: exportTtlHours,
            log: (message) => out.note(message),
          });
          cleanup.push(stopExportSweeper);
          if (jobs !== null) await jobs.worker.start();
          out.note(`openapi: ${server.url}/openapi.json`);
          out.note(
            `proxy:   ${describeTrustPolicy(trustProxy)}${
              trustProxy.kind === 'none'
                ? ` (set ${TRUST_PROXY_ENV} if something terminates TLS in front of this)`
                : ''
            }`,
          );
          out.note(
            billing === null
              ? 'billing: off — no gate on any write, no /webhooks/polar (OCMGR_BILLING=polar turns it on)'
              : `billing: polar (${billing.config.server}) — webhook at ${server.url}/webhooks/polar`,
          );
          out.note(`health:  ${server.url}/healthz`);
          out.note(
            serving
              ? `web:     ${server.url}/`
              : 'web:     no build found; serving the API alone (pnpm --filter @ocmgr/web build)',
          );
          out.note(
            jobs === null
              ? 'worker:  not in this process (run `ocmgr worker`, or pass --embedded-worker)'
              : 'worker:  embedded — routing and the five-minute canary run here',
          );
          out.note(
            auth === null
              ? 'sign-in: off (OCMGR_AUTH_SECRET and OCMGR_PUBLIC_URL are what turn it on; `ocmgr doctor --init` writes the first). API keys still work.'
              : `sign-in: ${Object.entries(auth.auth.methods)
                  .filter(([, on]) => on)
                  .map(([name]) => name)
                  .join(
                    ', ',
                  )}${auth.auth.mailer.smtp ? '' : ' (no SMTP_URL: links are printed here)'}`,
          );
          // Long-running, like `mcp`. Resolves on SIGINT/SIGTERM so a container
          // stop is a clean shutdown rather than a killed process.
          await waitForDrain({
            signals: process,
            readiness,
            drainMs,
            beginStop: () => jobs?.worker.beginStop(),
            log: (signal) =>
              out.note(`${signal}: shutting down (draining for ${drainMs / 1_000}s)`),
          });
        } catch (error) {
          failed = true;
          throw error;
        } finally {
          // Unwind every acquired resource, including partial startup. Keep the
          // database alive until its dependants stop, and preserve the startup
          // error even if a synchronous or asynchronous close also fails.
          let cleanupError: unknown;
          for (const close of cleanup.reverse()) {
            try {
              await close();
            } catch (error) {
              cleanupError ??= error;
            }
          }
          // biome-ignore lint/correctness/noUnsafeFinally: Cleanup errors propagate only after success; the original startup error is preserved.
          if (!failed && cleanupError !== undefined) throw cleanupError;
        }
      }),
    );
}

/**
 * `ocmgr worker` — the queue, on its own.
 *
 * The scale-out shape: the same image, the same catalogue, `work: true`, and
 * no HTTP. On the base self-host stack this command is not used at all —
 * `serve --embedded-worker` is one container — and on a deployment that has
 * grown past that, `serve` is run *without* the flag so exactly one process
 * reconciles the queues.
 */
export function registerWorker(program: Command): void {
  program
    .command('worker')
    .option('--queues <partition>', 'Queue partition: all, core, or pieces', 'all')
    .description('Run the job worker: routing, and the five-minute queue canary (ADR 0003)')
    .option(
      '--public-url <url>',
      'The URL this instance is reachable at; used for the member link on a routed Slack card (default: $OCMGR_PUBLIC_URL)',
    )
    .action(
      withOutput(async (out, opts: GlobalOptions & { publicUrl?: string; queues?: string }) => {
        if (!['all', 'core', 'pieces'].includes(opts.queues ?? 'all'))
          throw new CliError('USAGE', 'queues must be all, core or pieces');
        const problem = cellAppProblem(process.env);
        if (problem) throw new Error(`${problem.key} ${problem.message}`);
        const egress = resolveEgressConfig(process.env);
        configureEgress(egress.policy, egress);
        warnEgressHosts(egress.hosts);
        await withResources(async (defer) => {
          const telemetry = await startTelemetry(opts.dryRun ? {} : process.env, {
            service: 'ocmgr-worker',
            version: VERSION.match(/\(([^)]+)\)$/)?.[1] ?? VERSION,
          });
          defer(() => telemetry.shutdown());
          const h = openHandles(process.env, 'worker');
          defer(() => h.close());
          const credentials = await openCheckedServedCredentialEnv(h.pool, h.db, process.env);
          defer(() => credentials.close());
          const { credentialEnv } = credentials;
          const billing =
            opts.queues === 'pieces'
              ? null
              : await openBilling(h.pool, process.env, (m) => out.note(m));
          const jobs = buildWorker({
            db: h.db,
            connectionString: databaseUrl(),
            work: true,
            credentialEnv,
            queues: (opts.queues ?? 'all') as 'all' | 'core' | 'pieces',
            ...(billing !== null ? { billing } : {}),
            ...(opts.publicUrl !== undefined ? { publicUrl: opts.publicUrl } : {}),
            log: (m, fields) =>
              out.note(
                fields === undefined ? m : `${m} ${JSON.stringify(redactDeliveryFields(fields))}`,
              ),
          });
          defer(() => jobs.worker.stop());
          // `--dry-run` on a worker means "prove you can start": reach the
          // database and build the catalogue without creating a queue or
          // claiming a job.
          if (opts.dryRun === true) {
            out.result({ dryRun: true, queues: jobs.consumedQueues });
            return;
          }
          await syncPieceInventory(h.pool);
          await jobs.worker.start();
          out.note('worker: running. Ctrl-C, SIGTERM or a container stop shuts it down cleanly.');
          await new Promise<void>((resolve) => {
            const stop = (signal: string) => {
              out.note(`${signal}: shutting down`);
              resolve();
            };
            const onInterrupt = () => stop('SIGINT');
            const onTerminate = () => stop('SIGTERM');
            process.once('SIGINT', onInterrupt);
            process.once('SIGTERM', onTerminate);
            defer(() => {
              process.off('SIGINT', onInterrupt);
              process.off('SIGTERM', onTerminate);
            });
          });
        });
      }),
    );
}
