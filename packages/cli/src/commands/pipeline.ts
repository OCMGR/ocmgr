/** `ingest`, `avatars hash`, `match`, `profiles rebuild`. */
import { setTimeout as delay } from 'node:timers/promises';
import { linkSettingsFrom } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import {
  credentialsForConnector,
  DEFAULT_CONCURRENCY,
  hashAvatars,
  keysBehind,
  matchIdentities,
  pendingAvatarCount,
  rebuildAttribution,
  rebuildStaleKeys,
  recomputeProfiles,
  refreshAnalytics,
  refreshDerivedProfiles,
  refreshKeyCounts,
  runBackfill,
  runShadowJudgments,
  type ShadowPair,
} from '@ocmgr/engine';
import type { Command } from 'commander';
import { eq } from 'drizzle-orm';
import { connectorForConnection, credentialsFor } from '../connectors.js';
import {
  databaseUrl,
  openHandles,
  parseJsonFlag,
  requireUuid,
  requireWorkspace,
} from '../context.js';
import { CliError } from '../errors.js';
import { positiveInt } from '../number-flag.js';
import { createIngestRouter, submitBackfill } from '../worker.js';
import { queueDeferredSegments } from './labels.js';
import { DryRunRollback, type GlobalOptions, isDryRunRollback, withOutput } from './shared.js';

export function registerPipeline(program: Command): void {
  program
    .command('ingest <connectionId>')
    .description('Backfill a connection page by page, resuming from its stored cursor')
    .option('--cursor <json>', 'Start from this cursor instead of the stored one (`null` restarts)')
    .option('--pages <n>', 'Stop after n pages')
    .option('--wait', 'Import synchronously at this terminal (default)')
    .option('--enqueue', 'Queue pages for a live worker')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            cursor?: string;
            pages?: string;
            wait?: boolean;
            enqueue?: boolean;
          },
          connectionId: string,
        ) => {
          const ws = requireWorkspace(opts.workspace);
          if (opts.wait && opts.enqueue)
            throw new CliError('USAGE', 'Use either --wait or --enqueue');
          const cursor = parseJsonFlag(opts.cursor, '--cursor');
          const pages = positiveInt(opts.pages, '--pages');
          const h = openHandles();
          try {
            if (opts.enqueue) {
              out.result(
                await submitBackfill({
                  db: h.db,
                  connectionString: databaseUrl(),
                  ops: h.pool,
                  workspaceId: ws,
                  input: {
                    id: connectionId,
                    ...(pages === undefined ? {} : { pages }),
                    ...(cursor === undefined ? {} : { cursor }),
                  },
                  dryRun: opts.dryRun === true,
                }),
              );
              return;
            }
            const row = await h.db.tenant(ws, async (tx) => {
              const [r] = await tx
                .select({
                  id: schema.connections.id,
                  kind: schema.connections.kind,
                  config: schema.connections.config,
                })
                .from(schema.connections)
                .where(eq(schema.connections.id, connectionId))
                .limit(1);
              return r;
            });
            if (row === undefined) {
              throw new CliError(
                'NOT_FOUND',
                `connection ${connectionId} not found in this workspace`,
                'List connections with `ocmgr connection list`; check --workspace.',
              );
            }
            const connector = connectorForConnection(row);
            const stored = await credentialsForConnector(
              (fn) => h.db.tenant(ws, fn),
              connectionId,
              connector,
              row.config,
              { dryRun: opts.dryRun === true },
            );
            if (stored === null)
              throw new CliError('CONNECTOR', 'Reconnect from Settings → Sources.');
            const credentials = credentialsFor(connector, process.env, stored, (message) =>
              out.note(message),
            );
            const missing = connector.setup.inputs.filter(
              (i) => i.kind === 'secret' && i.required && credentials[i.name] === undefined,
            );
            if (missing.length > 0) {
              throw new CliError(
                'CONFIG',
                `missing credentials: ${missing.map((i) => i.env ?? i.name).join(', ')}`,
                'See `ocmgr connection setup <kind>` for the human steps.',
              );
            }

            /*
             * Routing hangs off ingest here, and nowhere else.
             *
             * `runBackfill` reports the activity ids a page *inserted*; this is
             * what turns them into `route.evaluate` jobs.
             * Without it every part of routing works and nothing ever fires —
             * rules match, deliveries would be created, and no row is ever
             * offered to the evaluator. It is inert on a workspace with no
             * live rule, and it never fails the ingest.
             */
            const router = createIngestRouter({
              db: h.db,
              connectionString: databaseUrl(),
              workspaceId: ws,
              // The pool this command already holds, for the one question that
              // decides whether matching is enqueued or left to `match`: has a
              // worker completed the canary lately?
              ops: h.pool,
              warn: (message) => out.note(message),
            });
            try {
              const report = await runBackfill(h.db, ws, connectionId, connector, credentials, {
                ...(cursor !== undefined ? { cursor } : {}),
                ...(pages !== undefined ? { pages } : {}),
                dryRun: opts.dryRun === true,
                log: (message, fields) => out.note(message, fields),
                onPage: (p) =>
                  out.note(
                    `page ${p.page}: ${p.fragments} fragments, ${p.activities} activities, ${p.identitiesCreated} new identities`,
                  ),
                onToneEvents: (ids) => router.onActivityEvents(ids, true),
                onActivityEvents: (ids) => router.onActivityEvents(ids),
                onDerived: async () => {
                  if (await router.onDerived()) return;
                  let remaining: boolean;
                  do {
                    const result = await h.db.tenant(ws, refreshDerivedProfiles);
                    remaining = result.remaining;
                    // Busy members stay dirty; wait outside the transaction.
                    if (result.busy) await delay(1000);
                  } while (remaining);
                },
                onIdentities: (ids) => router.onIdentities(ids),
              });
              // The avatars, once, at the end. Before the report so the count
              // it prints is the whole of what this run asked the queue for.
              if (!(opts.dryRun === true) && report.identitiesCreated > 0) {
                await router.onRunComplete(connectionId);
              }
              out.result({ connector: connector.name, ...report, enqueued: router.enqueued });
            } finally {
              await router.close();
            }
          } finally {
            await h.close();
          }
        },
      ),
    );

  const avatars = program
    .command('avatars')
    .description('Perceptual hashes for the avatar images identities already point at');
  avatars
    .command('hash')
    .description(
      'Fetch every avatar_url with no hash yet, hash it, and record whether it is a real photo or shared placeholder art',
    )
    .option('--connection <id>', 'Only identities on this connection')
    .option('--limit <n>', 'Stop after this many identities')
    .option('--concurrency <n>', `Requests in flight (default ${DEFAULT_CONCURRENCY})`)
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { connection?: string; limit?: string; concurrency?: string },
        ) => {
          const ws = requireWorkspace(opts.workspace);
          const limit = positiveInt(opts.limit, '--limit');
          const concurrency = positiveInt(opts.concurrency, '--concurrency');
          const h = openHandles();
          try {
            // `--dry-run` is honoured inside the step rather than by rolling a
            // transaction back: the run waits on the network between writes, so
            // there is no single transaction to roll back.
            const result = await hashAvatars(h.db, ws, {
              ...(opts.connection !== undefined ? { connectionId: opts.connection } : {}),
              ...(limit !== undefined ? { limit } : {}),
              ...(concurrency !== undefined ? { concurrency } : {}),
              dryRun: opts.dryRun === true,
              log: (message, fields) => out.note(message, fields),
            });
            const remaining = await h.db.tenant(ws, (tx) =>
              pendingAvatarCount(tx, opts.connection),
            );
            out.result({ ...result, remaining });
          } finally {
            await h.close();
          }
        },
      ),
    );

  program
    .command('match')
    .description('Refresh key counts and run the matcher (auto-links + review items)')
    .option('--all', 'Every identity in the workspace (default)')
    .option('--identity <id...>', 'Only these identities and their blocking neighbourhood')
    .option(
      '--allow-stale-keys',
      'With --dry-run only: score keys an older key version wrote instead of refusing',
    )
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { all?: boolean; identity?: string[]; allowStaleKeys?: boolean },
        ) => {
          const ws = requireWorkspace(opts.workspace);
          const scoped = opts.identity !== undefined && opts.identity.length > 0;
          if (opts.all === true && scoped) {
            throw new CliError(
              'USAGE',
              '--all and --identity are mutually exclusive',
              'Pass --all for the whole workspace, or --identity <id...> for a neighbourhood.',
            );
          }
          const scope = scoped
            ? (opts.identity as string[]).map((id) => requireUuid(id, '--identity'))
            : 'all';
          const h = openHandles();
          try {
            /*
             * The judgment pairs, carried out of the transaction rather than
             * asked about inside it (ADR 0035). Two reasons, and the second is
             * the one `--dry-run` cares about: a
             * tenant transaction must not be held open across somebody else's
             * network, and a request to a third party about a customer's members
             * is not a thing `DryRunRollback` can undo — the same carve-out
             * `sink verify`, `sink test` and `sink backfill` have.
             */
            let judgmentPairs: ShadowPair[] = [];
            if (opts.allowStaleKeys === true && opts.dryRun !== true) {
              throw new CliError(
                'USAGE',
                '--allow-stale-keys only applies to --dry-run',
                'A real `ocmgr match` rebuilds stale keys before it scores; drop the flag.',
              );
            }
            /*
             * Keys an older normaliser wrote are rebuilt first, page by page in
             * transactions of their own, as the `keys.rebuild` job does: never
             * inside the match transaction. A dry run rebuilds nothing (each
             * page would commit) and, with `--allow-stale-keys`, scores what is
             * stored, saying so with `keysBehind`.
             */
            const keys =
              opts.dryRun === true
                ? null
                : await rebuildStaleKeys((fn) => h.db.tenant(ws, fn), {
                    onPage: (page) => {
                      if (page.identities > 0)
                        out.note(`keys: rebuilt ${page.identities} identities (${page.keys} keys)`);
                    },
                  });
            const keysBehindDryRun =
              opts.dryRun === true && (await h.db.tenant(ws, (tx) => keysBehind(tx)));
            /*
             * A dry run cannot rebuild (each page would commit), and scoring
             * keys in another version's forms answers a question nobody asked:
             * which pairs the old normaliser would link. So it refuses unless
             * asked for exactly that.
             */
            if (keysBehindDryRun && opts.allowStaleKeys !== true) {
              throw new CliError(
                'DATABASE',
                "this workspace's stored blocking keys were written by another key version, and a dry run cannot rebuild them",
                'Run `ocmgr match` without --dry-run (it rebuilds the keys first), or wait for `ocmgr jobs status --json` to show `.keys.behind` false. `--allow-stale-keys` scores the stale keys as they are.',
              );
            }
            // A real run releases the maintenance fence before matching. A preview
            // must score against its refreshed counts before rolling both back.
            const counts = opts.dryRun ? undefined : await h.db.tenant(ws, refreshKeyCounts);
            const run = () =>
              h.db.tenant(ws, async (tx) => {
                const { values } = counts ?? (await refreshKeyCounts(tx));
                const report = await matchIdentities(tx, scope, {
                  onJudgmentPairs: (pairs) => {
                    judgmentPairs = pairs;
                  },
                  ...(keysBehindDryRun ? { allowStaleKeys: true } : {}),
                });
                const result = {
                  keyValues: values,
                  ...(keys?.rebuilt === true ? { keysRebuilt: keys } : {}),
                  ...(keysBehindDryRun ? { keysBehind: true } : {}),
                  ...report,
                };
                if (opts.dryRun === true) throw new DryRunRollback(result);
                return result;
              });
            let result: Awaited<ReturnType<typeof run>> & { dryRun?: boolean };
            try {
              result = await run();
            } catch (err) {
              if (!isDryRunRollback<Awaited<ReturnType<typeof run>>>(err)) throw err;
              result = { ...err.result, dryRun: true };
              judgmentPairs = [];
            }
            if (judgmentPairs.length > 0) {
              const judged = await runShadowJudgments(h.db, ws, judgmentPairs);
              if (judged !== null) result = { ...result, judgments: judged };
            }
            out.result(result);
          } finally {
            await h.close();
          }
        },
      ),
    );

  const profiles = program.command('profiles').description('Member golden records');
  profiles
    .command('rebuild')
    .description('Recompute member profiles via survivorship')
    .option('--member <id...>', 'Only these members (default: all active)')
    .action(
      withOutput(async (out, opts: GlobalOptions & { member?: string[] }) => {
        const ws = requireWorkspace(opts.workspace);
        const scope = opts.member !== undefined && opts.member.length > 0 ? opts.member : 'all';
        const h = openHandles();
        try {
          let result: { members: number; dryRun?: boolean };
          try {
            result = await h.db.tenant(ws, async (tx) => {
              const r = await recomputeProfiles(tx, scope, { membershipChanged: true });
              if (opts.dryRun === true) throw new DryRunRollback(r);
              return r;
            });
          } catch (err) {
            if (!isDryRunRollback<{ members: number }>(err)) throw err;
            result = { ...err.result, dryRun: true };
          }
          if (scope === 'all' && result.dryRun !== true) {
            try {
              await h.db.tenant(ws, refreshAnalytics);
            } catch {
              throw new CliError(
                'DATABASE',
                'Profiles committed, but analytics refresh failed.',
                'The hourly analytics.refresh job will retry; the profile rebuild was not rolled back.',
                { profiles: result, committed: true },
              );
            }
          }
          // A scoped recompute settles its members' conversion credit in its own
          // transaction. After `match` over everybody, that is every conversion:
          // a page each, and the sweep would not look at one over a week old.
          const links = linkSettingsFrom(process.env);
          if (scope === 'all' && result.dryRun !== true && links.enabled)
            await rebuildAttribution(h.db, ws, {}, links);
          // A whole-community recompute defers segment walks past the inline bound.
          if (result.dryRun !== true) await queueDeferredSegments(out, ws);
          out.result(result);
        } finally {
          await h.close();
        }
      }),
    );
}
