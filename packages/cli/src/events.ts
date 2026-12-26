/**
 * Outbound events, from the process's side (ADR 0017).
 *
 * Two things, and both exist because the environment is a *process's* business
 * rather than the engine's — the same reason `posterFor` is resolved in
 * `worker.ts` and not inside `@ocmgr/engine`:
 *
 * 1. `eventsClientFromEnv` reads `OUTPOST_URL` / `OUTPOST_API_KEY` once and
 *    caches the client, because the SDK holds a connection pool and a publish
 *    job at concurrency 8 should not create eight of them a second. It returns
 *    `null` on an instance with no Outpost, which is the ordinary case: the
 *    `events` compose profile is optional, and everything is still recorded and
 *    readable through `ocmgr events list` without it.
 * 2. `eventsJobsFromEnv` binds the sweep, drain and retry queues to that client
 *    and, when the caller has one, to a pool the sweep can use to find pending
 *    events across every workspace.
 *
 * **What publishes, and when.** `events.sweep` runs once a minute in the worker
 * (which the base stack runs inside `serve --embedded-worker`), asks
 * `db.eventSweep()` for candidate workspaces, and enqueues two drain lanes per workspace on
 * `events.publish_drain`. There is deliberately no enqueue on the write path: a hook that had to
 * reach a queue could fail a merge because Outpost was restarting, and a
 * process that committed and then died would lose the enqueue anyway. A sweep
 * has neither problem, and it is the same machinery that recovers a queue
 * outage. `ocmgr events publish` remains the manual path, for an instance
 * running no worker at all and for "send it now".
 */

import type { TenantDb } from '@ocmgr/db';
import { failureSummary } from '@ocmgr/engine';
import {
  createOutpostClient,
  discoverDestinationHolds,
  type EventsClient,
  eventsJobs,
  OutpostEgressDeniedError,
  outpostConfig,
  pendingEventWorkspaces,
  pendingPublicationsBackfill,
  prepareEventsDelivery,
  reclaimStalePublishOwnersAcrossWorkspaces,
  sweepDeliveryBoundary,
} from '@ocmgr/events';
import { sql } from 'drizzle-orm';
import { isHosted } from './runtime-env.js';

/** Cached per environment object, so `serve` and the worker share one client. */
const clients = new WeakMap<NodeJS.ProcessEnv, EventsClient | null>();

export function eventsClientFromEnv(env: NodeJS.ProcessEnv = process.env): EventsClient | null {
  if (clients.has(env)) return clients.get(env) ?? null;
  // A misconfiguration (a URL with no key) throws out of `outpostConfig`, and
  // it should: it is the one shape where staying quiet would leave an operator
  // believing webhooks were on.
  //
  // The private-egress refusal is different. Under deny the client may reach
  // only the origin admitted at startup (`resolveEgressConfig`);
  // a client for any other origin is refused, and every long-lived reader of
  // this client — `/healthz?deep=1`, `get_ops_status`, the usage rollup, the
  // destinations screen — must see "no delivery service" rather than fail.
  // `doctor`'s `outpost` check calls `outpostConfig` itself and still fails
  // with the hint. Not cached, so a process whose configuration changes is not
  // held to this answer.
  let client: EventsClient | null;
  try {
    const config = outpostConfig(env);
    client = config === null ? null : createOutpostClient(config);
  } catch (err) {
    if (err instanceof OutpostEgressDeniedError) return null;
    throw err;
  }
  clients.set(env, client);
  return client;
}

/**
 * The job catalogue's events half, bound to this process's client *and* to its
 * pool.
 *
 * The pool is the half that is easy to leave out and was, once: `events.sweep`
 * has to find pending events across every workspace, which no tenant handle can
 * do, so a runtime built without a `db` gives the sweep no `pending` and the
 * sweep does nothing. That is the right behaviour for the enqueue-only handle a
 * writing process holds — it should not be sweeping — and the wrong behaviour
 * for a worker, which is why `buildWorker` always passes one.
 */
export function eventsJobsFromEnv(env: NodeJS.ProcessEnv = process.env, db?: TenantDb) {
  let heldAfterWorkspace: string | undefined;
  return eventsJobs({
    hosted: isHosted(env),
    client: () => eventsClientFromEnv(env),
    publicUrl: () => {
      const url = env.OCMGR_PUBLIC_URL;
      return url === undefined || url === '' ? undefined : url;
    },
    ...(db === undefined
      ? {}
      : {
          prepare: async () => {
            const client = eventsClientFromEnv(env);
            return client === null ? false : prepareEventsDelivery(db, client);
          },
          publicationBackfillPending: async () => (await pendingPublicationsBackfill(db)) !== null,
          pending: () => db.eventSweep((tx) => pendingEventWorkspaces(tx)),
          discoverHeld: async () => {
            const client = eventsClientFromEnv(env);
            if (client)
              heldAfterWorkspace = await discoverDestinationHolds(db, client, heldAfterWorkspace);
          },
          heldPending: () =>
            db.sweeper(
              async (tx) =>
                (
                  await tx.execute<{ workspaceId: string; holdId: string }>(sql`
            select workspace_id as "workspaceId", id as "holdId" from destination_holds
            where next_scan_at <= now() order by next_scan_at, id limit 100
          `)
                ).rows,
            ),
          reclaim: () => reclaimStalePublishOwnersAcrossWorkspaces(db),
          boundary: async (slice) => {
            const client = eventsClientFromEnv(env);
            return client === null
              ? null
              : sweepDeliveryBoundary(db, client, { disable: true, env, ...slice });
          },
          describeFailure: (err) => ({ ...failureSummary(err) }),
        }),
  });
}
