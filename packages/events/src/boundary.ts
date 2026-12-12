/**
 * The delivery boundary across the whole instance.
 *
 * Under private-egress deny a queue destination opens its own connections,
 * which the delivery egress proxy never sees, so the events client disables
 * any enabled one in a workspace before that workspace's first publish and
 * every five minutes after. That is per workspace and per publish, and two
 * things fall outside it: retries the delivery service scheduled for such a
 * destination while it was allowed, which fire without a publish, and a
 * destination created with the delivery service's own admin key for a
 * workspace that is not publishing. This walks every workspace instead.
 *
 * The walk needs the one read ADR 0004 keeps from a tenant handle: which
 * workspaces exist. It uses `db.sweeper`, whose grant on `workspaces` is the
 * `id` column and nothing else (migration 0058), and the delivery service's
 * tenant id is the workspace id. The delivery service's own tenant listing is
 * not used: it needs a search module neither shipped Redis has, and answers
 * 501 without it.
 */
import { schema, type TenantDb } from '@ocmgr/db';
import { asc, gt } from 'drizzle-orm';
import { type EventsClient, queueDestinationsAllowed } from './outpost.js';

export interface BoundarySweep {
  /** Workspaces asked about. */
  workspaces: number;
  /** Of those, the ones the delivery service has a tenant for. */
  tenants: number;
  /** Enabled destinations outside the boundary; disabled when `disable` is set. */
  uncovered: { workspaceId: string; destinationId: string; type: string }[];
  /**
   * Set when a time budget stopped the walk before the last workspace: every
   * workspace up to and including this id has been asked about, and passing it
   * back as `after` resumes with the next. Absent when complete.
   */
  next?: string;
}

const PAGE = 100;

/** The delivery service did not answer as the delivery service. */
export class BoundaryProbeError extends Error {
  constructor() {
    super(
      'The delivery service did not answer its health check, so its answers about tenants cannot be trusted; check OUTPOST_URL.',
    );
    this.name = 'BoundaryProbeError';
  }
}

/**
 * Every workspace's uncovered destinations, disabled when `disable` is set.
 *
 * `null` when there is nothing to enforce — queue destinations are allowed,
 * which is also the answer under `allow` — or when the client cannot say.
 * Throws on the first workspace it cannot ask about, so a delivery service
 * that is down costs one failed call rather than one per workspace; the
 * caller retries the whole walk.
 *
 * **It asks the delivery service's health first.** "No tenant" is read from a
 * 404, and an `OUTPOST_URL` whose path is wrong answers 404 to everything: the
 * walk would complete having found no tenant anywhere, and never be tried
 * again. A service that does not answer its own health check is not asked
 * about tenants; the walk throws and is retried.
 *
 * **`budgetMs` bounds one call** so a walk over thousands of workspaces does
 * not outlive the job that runs it or hold up publishing for its length. No
 * workspace is started once the budget is spent (the ones in flight finish),
 * at least one always is, and the result's `next` says where to resume with
 * `after`. Without a budget the walk runs to the end, as `doctor` wants.
 */
export async function sweepDeliveryBoundary(
  db: TenantDb,
  client: EventsClient,
  options: {
    disable: boolean;
    concurrency?: number;
    env?: NodeJS.ProcessEnv;
    /** Resume after this workspace id (a previous result's `next`). */
    after?: string;
    budgetMs?: number;
    now?: () => number;
  },
): Promise<BoundarySweep | null> {
  if (queueDestinationsAllowed(options.env)) return null;
  const boundary = client.boundary?.bind(client);
  if (boundary === undefined) return null;
  if (!(await client.health()).ok) throw new BoundaryProbeError();
  const concurrency = Math.max(1, options.concurrency ?? 4);
  const now = options.now ?? Date.now;
  const deadline = options.budgetMs === undefined ? Infinity : now() + options.budgetMs;
  const result: BoundarySweep = { workspaces: 0, tenants: 0, uncovered: [] };
  let after = options.after;
  const spent = () => result.workspaces > 0 && now() >= deadline;
  for (;;) {
    const page = await db.sweeper((tx) =>
      tx
        .select({ id: schema.workspaces.id })
        .from(schema.workspaces)
        .where(after === undefined ? undefined : gt(schema.workspaces.id, after))
        .orderBy(asc(schema.workspaces.id))
        .limit(PAGE),
    );
    const ids = page.map((row) => row.id);
    let next = 0;
    let failed = false;
    let stopped = false;
    const lane = async () => {
      while (!failed && next < ids.length) {
        if (spent()) {
          stopped = true;
          return;
        }
        const workspaceId = ids[next++] as string;
        const answer = await boundary(workspaceId, { disable: options.disable }).catch((err) => {
          failed = true;
          throw err;
        });
        result.workspaces++;
        if (!answer.tenant) continue;
        result.tenants++;
        for (const d of answer.uncovered)
          result.uncovered.push({ workspaceId, destinationId: d.id, type: d.type });
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, ids.length) }, lane));
    // Workspaces are handed out in order and every one handed out finished,
    // so everything up to the last one handed out has been asked about.
    if (stopped && next < ids.length)
      return { ...result, next: (next > 0 ? ids[next - 1] : after) as string };
    if (ids.length < PAGE) return result;
    after = ids.at(-1);
    if (spent()) return { ...result, next: after as string };
  }
}
