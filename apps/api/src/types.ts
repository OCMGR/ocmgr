/** What the app needs from its process: a database handle and a few knobs. */
import type { OcmgrAuth } from '@ocmgr/auth';
import type { GitHubInstanceApp } from '@ocmgr/connector-github';
import type { SlackInstanceApp } from '@ocmgr/connector-slack';
import type { TenantDb } from '@ocmgr/db';
import type { BackfillRequest, BackfillSubmission } from '@ocmgr/engine';
import type { EventsClient } from '@ocmgr/events';
import type { ToolContext } from '@ocmgr/mcp';
import type { BillingDeps } from './billing.js';
import type { RateLimitPolicy } from './rate-limit.js';
import type { TrustPolicy } from './trusted-proxy.js';

/**
 * What `/healthz?deep=1` renders. Structurally what `@ocmgr/jobs`'
 * `queueHealth` returns, declared here rather than imported so the API package
 * does not depend on the queue to describe its own response.
 */
export interface QueueHealthReport {
  /**
   * `queue_stuck` is the one the monitor branches on. `ok` and `queue_failing`
   * both answer 200; the second is for whoever reads the body.
   */
  status: string;
  /** Which condition tripped; empty when `ok`. */
  reasons: readonly string[];
}

export interface ServerDeps {
  createWorkspace?: import('@ocmgr/core').ServedWorkspaceCreator;
  /** Connector secret fallbacks resolved by the serving process; vault-only by default. */
  credentialEnv?: NodeJS.ProcessEnv;
  /** Persist a coalesced GitHub intake failure for the core worker. */
  enqueueGithubRecovery?(failedAt: string): Promise<void>;
  /** Receipt group: null skips lookup without grouping; omitted preserves legacy lookup. */
  enqueueInbound?(workspaceId: string, id: string, group?: string | null): Promise<void>;
  enqueueBackfill?(workspaceId: string, input: BackfillRequest): Promise<BackfillSubmission>;
  /** Ask a worker to fetch a workspace's new link favicons (`images.link_icons`, ADR 0046). */
  enqueueLinkIcons?(workspaceId: string): Promise<void>;
  /** Ask a worker to walk the segments a committed write deferred (`segment.refresh`). */
  enqueueSegmentRefresh?(workspaceId: string, segmentId?: string): Promise<void>;
  /** Ask a worker to walk a sink's members (`sync.backfill_page`, ADR 0031). */
  enqueueSinkBackfill?(
    workspaceId: string,
    sinkId: string,
  ): Promise<{ queued: boolean; hint?: string }>;
  db: TenantDb;
  /**
   * The instance's own GitHub App (ADR 0026 amendment). Read from the
   * `OCMGR_GITHUB_APP_*` environment when absent; tests pass one here.
   */
  githubInstanceApp?: GitHubInstanceApp | undefined;
  /** The instance's own Slack app (ADR 0026 amendment); from the environment when absent. */
  slackInstanceApp?: SlackInstanceApp | undefined;
  /**
   * Better Auth, when this process serves people as well as scripts.
   *
   * Absent is a supported configuration, not a broken one: a headless API
   * container, or a `serve` with no `OCMGR_AUTH_SECRET`, has no `/auth`
   * surface, no session branch in the principal resolver, and a web UI that
   * says so instead of showing a sign-in form nothing answers.
   */
  auth?: OcmgrAuth | undefined;
  /**
   * Polar, when this instance sells itself (ADR 0018).
   *
   * Absent is the default and is what every self-host install is
   * (`OCMGR_BILLING=off`): no `/webhooks/polar`, no `/v1/billing/*`, no
   * gate on any write, and a Settings screen with no Billing section — not a
   * disabled one, an absent one. Present only when the environment named a
   * product, a token and a webhook secret, which `billingFromEnv` checks and
   * `doctor` reports on.
   */
  billing?: BillingDeps | undefined;
  /**
   * The per-cell secret the hosted directory signs with (`OCMGR_POLAR_FORWARD_SECRET`).
   * Present on a hosted cell: mounts `POST /webhooks/control/sign-in`, which
   * sends this cell's magic link to an address login.ocmgr.com routed here.
   */
  controlSecret?: string | undefined;
  /**
   * `OCMGR_CELL_COOKIE_DOMAIN`, e.g. `ocmgr.com`: after sign-in, a cookie on
   * that domain names this cell's host so login.ocmgr.com can offer "Continue
   * to …" next time. Ignored unless the public URL's host is under it.
   */
  cellCookieDomain?: string | undefined;
  /**
   * Look up signed-in people's photos (GitHub or Slack sign-in, then Gravatar).
   * `ocmgr serve` turns it on; left unset, nothing is fetched and people show
   * their upload or their initial, which is what tests want.
   */
  photos?: import('./user-photos.js').PhotoDeps | undefined;
  /** Where `GET /v1/export` writes an export too large to return inline. */
  exportDir?: string;
  /** Remote connector paths must stay beneath this directory; local operators leave it unset. */
  importRoot?: string;
  /** Above this many bytes an export becomes a file. */
  inlineExportBytes?: number;
  /** Per-key request budget. Defaults to 600/minute. */
  rateLimit?: RateLimitPolicy;
  /** Sign-in emails per normalised recipient. Defaults to `SIGN_IN_EMAIL_RATE_LIMIT`. */
  signInEmailRateLimit?: RateLimitPolicy;
  /**
   * What is in front of this process (ADR 0024), from
   * `OCMGR_TRUST_PROXY`.
   *
   * Absent means nothing is, which is the only safe default: a process that
   * assumed a proxy would read `X-Forwarded-For` from a client that sent it,
   * and every per-client limit would become one a header escapes. Supplying it
   * is what turns the unauthenticated rate-limit bucket from one shared by the
   * whole internet into one per caller.
   */
  trustProxy?: TrustPolicy;
  /**
   * The queue's health, for `/healthz?deep=1`.
   *
   * A function rather than a value because the answer changes every second, and
   * absent rather than optional-with-a-default because "this process has no
   * worker" is a real deployment: `serve` without `--embedded-worker` reports
   * `queue: "not in this process"` and stays 200, since a health check that
   * failed on the API container of a scaled-out install would take the whole
   * instance down for being correctly configured.
   */
  queueHealth?: () => Promise<QueueHealthReport>;
  /**
   * Ask for the cards already posted about these people to be re-rendered,
   * because a merge, an unmerge or a split has just changed who they are.
   *
   * Absent is a supported shape: an API process with no queue handle has
   * nowhere to send a `route.relabel`, and a merge must not fail for that. When
   * `serve` supplies one it is enqueue-only and opens lazily, so an instance
   * that has never routed anything still never connects to pg-boss.
   */
  toneWritten?: (workspaceId: string, eventIds: readonly string[]) => Promise<void>;
  activityTagged?: (workspaceId: string, eventId: string) => Promise<void>;
  relabel?: (workspaceId: string, memberIds: readonly string[]) => Promise<void>;
  /**
   * The instance's queue, for `GET /v1/ops`.
   *
   * A function, like `queueHealth`, because the answer changes every second —
   * and separate from it because the two have different audiences: that one is
   * a monitor's yes/no on `/healthz?deep=1`, this one is what somebody
   * diagnosing a stalled pipeline reads. Absent means this process cannot see
   * the queue, and the route says so rather than inventing an "ok".
   */
  queueOps?: ToolContext['queueOps'];
  dbStatements?: ToolContext['dbStatements'];
  /**
   * This instance's Outpost, or the honest absence of one (ADR 0017).
   *
   * A function so the process reads `OUTPOST_URL` once and hands over a client
   * rather than a configuration, and `null` because the `events` compose
   * profile is optional: `GET /v1/events` answers on every install because it
   * reads our own table, and `GET /v1/destinations` says `configured: false`
   * rather than returning an empty list that reads like "nothing is set up".
   */
  eventsClient?: () => EventsClient | null;
  /**
   * The public base URL, used to render `common_room_member_url` in the compat
   * responses as *our* member URL. Falls back to the request's own origin.
   */
  publicUrl?: string;
  /** Hosted vendor-app browser relay; absent on self-hosted instances. */
  oauthRelay?: import('@ocmgr/connector-oauth').OAuthRelay;
  /**
   * The largest JSON request body any route will read, in bytes. Defaults to
   * `DEFAULT_MAX_BODY_BYTES`. A body over it is refused while it is still
   * arriving, so the process never holds it.
   */
  maxBodyBytes?: number;
  /**
   * Structured logging. One line per request, with the request id, the method,
   * the path, the status and — once authenticated — the workspace and key ids.
   * Never a header, a token or a body.
   */
  requestLog?: (message: string, fields: Record<string, unknown>) => void;
  /** Injected in tests. */
  now?: () => Date;
}
