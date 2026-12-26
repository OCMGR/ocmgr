/**
 * `direct` mode over stdio: what `ocmgr mcp` starts.
 *
 * The environment is the whole configuration, as the MCP spec expects of a
 * stdio server: `DATABASE_URL` for the database, `OCMGR_WORKSPACE` for the
 * workspace, `OCMGR_MCP_WRITE=1` to allow the write tools. The pool is
 * small (2) — a stdio server serves one client, one call at a time.
 *
 * Nothing may be written to stdout except JSON-RPC: stdout *is* the transport.
 * Diagnostics go to stderr, which the client shows in its logs.
 */

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { createDb, isWorkspaceId, type TenantDb } from '@ocmgr/db';
import { type AgentPrivacyMode, agentPrivacyMode } from '@ocmgr/engine';
import type { EventsClient } from '@ocmgr/events';
import pg from 'pg';
import { directContext, type ToolContext } from './context.js';
import { createMcpServer, type McpServerOptions } from './server.js';
import { parseToolListMode } from './tool-list.js';

export const WORKSPACE_ENV = 'OCMGR_WORKSPACE';
export const WRITE_ENV = 'OCMGR_MCP_WRITE';

export class McpConfigError extends Error {
  constructor(
    message: string,
    readonly hint: string,
  ) {
    super(message);
    this.name = 'McpConfigError';
  }
}

/** What a process supplies so a merge here can ask for posted cards to be edited. */
export interface RelabelSink {
  activityTagged?(eventId: string): Promise<void>;
  relabel(memberIds: readonly string[]): Promise<void>;
  close(): Promise<void>;
}

export interface StdioOptions extends McpServerOptions {
  noteMentions?: ToolContext['noteMentions'];
  feedbackNotify?: ToolContext['feedbackNotify'];
  env?: NodeJS.ProcessEnv;
  createInbound?(args: {
    db: TenantDb;
    workspaceId: string;
    connectionString: string;
    pool: pg.Pool;
  }): NonNullable<ToolContext['enqueueInbound']>;
  createBackfill?(args: {
    db: TenantDb;
    workspaceId: string;
    connectionString: string;
    pool: pg.Pool;
  }): NonNullable<ToolContext['enqueueBackfill']>;
  /** The `sync.backfill_page` handle, for `backfill_sink` (ADR 0031). */
  createSinkBackfill?(args: {
    db: TenantDb;
    workspaceId: string;
    connectionString: string;
    pool: pg.Pool;
  }): NonNullable<ToolContext['enqueueSinkBackfill']>;
  createLinkIcons?(args: {
    db: TenantDb;
    workspaceId: string;
    connectionString: string;
    pool: pg.Pool;
  }): NonNullable<ToolContext['enqueueLinkIcons']>;
  /** `segment.refresh` for what a segment save or settings change deferred. */
  createSegmentRefresh?(args: {
    db: TenantDb;
    workspaceId: string;
    connectionString: string;
    pool: pg.Pool;
  }): NonNullable<ToolContext['enqueueSegmentRefresh']>;
  /** Where diagnostics go. Never stdout. */
  log?: (message: string) => void;
  /**
   * Build the thing that turns a merge into a `route.relabel` job.
   *
   * A factory rather than a value because the pool and the workspace are read
   * from the environment *here*, and a caller cannot hand over what it does not
   * yet know. `packages/mcp` must not depend on the queue — its whole job is
   * the tools — so `ocmgr mcp` passes this in and a test passes nothing.
   */
  createRelabel?(args: {
    db: TenantDb;
    workspaceId: string;
    connectionString: string;
  }): RelabelSink;
  /**
   * This instance's Outpost, when it has one (ADR 0017).
   *
   * Passed in for the same reason `createRelabel` is: `packages/mcp` describes
   * capabilities and must not learn to read `OUTPOST_URL` for itself. A server
   * given none reports `configured: false` from the destination tools, which is
   * the truth on any install that is not running the `events` compose profile.
   */
  eventsClient?(): EventsClient | null;
}

export interface RunningStdioServer {
  workspaceId: string;
  writeEnabled: boolean;
  /** Resolves when the client disconnects and the pool is closed. */
  closed: Promise<void>;
  close(): Promise<void>;
}

// A broken pipe completes pending write callbacks but never emits the drain the SDK awaits.
class StdioTransport extends StdioServerTransport {
  override send(message: JSONRPCMessage): Promise<void> {
    return new Promise((resolve, reject) => {
      process.stdout.write(serializeMessage(message), (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }
}

/**
 * Read the environment, connect, and serve MCP on stdin/stdout until the client
 * goes away.
 */
export async function startStdioServer(options: StdioOptions = {}): Promise<RunningStdioServer> {
  const env = options.env ?? process.env;
  let toolListMode: McpServerOptions['toolListMode'];
  try {
    toolListMode = parseToolListMode(env.OCMGR_MCP_TOOLS);
  } catch {
    throw new McpConfigError(
      'OCMGR_MCP_TOOLS must be full, act or unset',
      'Unset it for compact discovery, or set OCMGR_MCP_TOOLS=full or act.',
    );
  }
  const log = options.log ?? ((m: string) => process.stderr.write(`${m}\n`));

  const url = env.DATABASE_URL;
  if (url === undefined || url === '') {
    throw new McpConfigError(
      'DATABASE_URL is not set',
      "Set DATABASE_URL in the MCP client's server config (env), pointing at the Postgres 17 database ocmgr was migrated into.",
    );
  }
  const given = env[WORKSPACE_ENV];
  if (given === undefined || given === '') {
    throw new McpConfigError(
      `${WORKSPACE_ENV} is not set`,
      `Set ${WORKSPACE_ENV} to a workspace id (\`ocmgr workspace create --name "…" --json\` prints one). A stdio server serves exactly one workspace.`,
    );
  }
  if (!isWorkspaceId(given)) {
    throw new McpConfigError(
      `${WORKSPACE_ENV} must be a uuid, got ${given}`,
      'Copy the id from `ocmgr workspace list --json`.',
    );
  }
  // Lower-cased as the CLI reads the same variable: the id names an Outpost
  // tenant too, and an upper-case one would name a different tenant from the
  // one `ocmgr events` at the same terminal asks for.
  const workspaceId = given.toLowerCase();
  const writeEnabled = env[WRITE_ENV] === '1';

  // This pool bypasses the CLI context. Bound acquisition here too: a socket
  // that accepts TCP but never finishes PostgreSQL startup otherwise leaves
  // tool calls (and pool.end during client disconnect) pending indefinitely.
  const pool = new pg.Pool({ connectionString: url, max: 2, connectionTimeoutMillis: 5_000 });
  const db = createDb(pool);
  const relabelSink =
    options.createRelabel?.({ db, workspaceId, connectionString: url }) ?? undefined;
  const enqueueBackfill = options.createBackfill?.({
    db,
    workspaceId,
    connectionString: url,
    pool,
  });
  const enqueueInbound = options.createInbound?.({ db, workspaceId, connectionString: url, pool });
  const enqueueSinkBackfill = options.createSinkBackfill?.({
    db,
    workspaceId,
    connectionString: url,
    pool,
  });
  const enqueueLinkIcons = options.createLinkIcons?.({
    db,
    workspaceId,
    connectionString: url,
    pool,
  });
  const enqueueSegmentRefresh = options.createSegmentRefresh?.({
    db,
    workspaceId,
    connectionString: url,
    pool,
  });
  const ctx = directContext({
    agentChannel: true,
    // The terminal that started this server holds DATABASE_URL: it is the
    // instance operator, so instance-wide totals are its to read.
    // Nothing reads them over stdio — `get_ops_status` needs admin, which
    // this server never grants — so `ocmgr jobs status` is where they are shown.
    instanceOperator: true,
    credentialEnv: env,
    ...(options.noteMentions === undefined ? {} : { noteMentions: options.noteMentions }),
    ...(options.feedbackNotify === undefined ? {} : { feedbackNotify: options.feedbackNotify }),
    ...(enqueueInbound === undefined ? {} : { enqueueInbound }),
    ...(enqueueBackfill === undefined ? {} : { enqueueBackfill }),
    ...(enqueueLinkIcons === undefined ? {} : { enqueueLinkIcons }),
    ...(enqueueSegmentRefresh === undefined ? {} : { enqueueSegmentRefresh }),
    ...(enqueueSinkBackfill === undefined
      ? {}
      : {
          enqueueSinkBackfill: (_workspaceId: string, sinkId: string) =>
            enqueueSinkBackfill(sinkId),
        }),
    ...(env.OCMGR_PUBLIC_URL === undefined ? {} : { publicUrl: env.OCMGR_PUBLIC_URL }),
    ...(options.eventsClient !== undefined ? { eventsClient: options.eventsClient } : {}),
    db,
    workspaceId,
    writeEnabled,
    ...(writeEnabled ? { apiKeyIssuer: {} } : {}),
    actor: { type: 'api', id: 'mcp' },
    /*
     * `off`, always, and not read from the environment (ADR 0018). Nothing in a
     * stdio server enforces a plan — it is a process somebody started at their
     * own terminal against their own DATABASE_URL, and there is no request to
     * refuse. `workspace_stats.billing` says so rather than reporting a gate
     * that is not there.
     */
    billingMode: 'off',
    ...(env.OCMGR_EXPORT_DIR !== undefined ? { exportDir: env.OCMGR_EXPORT_DIR } : {}),
    ...(relabelSink !== undefined
      ? {
          relabel: (ids) => relabelSink.relabel(ids),
          activityTagged: (id: string) => relabelSink.activityTagged?.(id) ?? Promise.resolve(),
        }
      : {}),
  });
  const server = createMcpServer(ctx, {
    errorDisclosure: 'local',
    ...options,
    toolListMode,
    agentPrivacy: await stdioPrivacyGuidance(url, workspaceId),
  });

  let resolveClosed: () => void = () => {};
  const closed = new Promise<void>((r) => {
    resolveClosed = r;
  });
  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return closed;
    shuttingDown = true;
    process.stdin.off('end', onDisconnect);
    process.stdin.off('close', onDisconnect);
    process.stdout.off('error', onDisconnect);
    await server.close().catch(() => undefined);
    // Before the pool: a queue handle that is still draining needs it.
    await relabelSink?.close().catch(() => undefined);
    await pool.end().catch(() => undefined);
    resolveClosed();
    return closed;
  };
  // Either half of the client's pipe can disappear while the other stays open.
  const onDisconnect = (): void => {
    void shutdown();
  };
  process.stdin.once('end', onDisconnect);
  process.stdin.once('close', onDisconnect);
  process.stdout.once('error', onDisconnect);
  server.server.onclose = onDisconnect;

  await server.connect(new StdioTransport());
  log(
    `ocmgr mcp: workspace ${workspaceId}, writes ${writeEnabled ? 'enabled' : `disabled (set ${WRITE_ENV}=1 to enable)`}`,
  );
  return { workspaceId, writeEnabled, closed, close: shutdown };
}

/** Guidance must never make an otherwise usable stdio transport depend on a
 * healthy database. Use a separate, short-lived pool so its connection/query
 * budgets do not shorten real tool calls, and always close it before serving.
 * Projection still reads the authoritative mode on every agent call.
 */
async function stdioPrivacyGuidance(
  connectionString: string,
  workspaceId: string,
): Promise<AgentPrivacyMode> {
  const pool = new pg.Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: 1500,
    query_timeout: 1500,
  });
  try {
    return await createDb(pool).tenant(workspaceId, agentPrivacyMode);
  } catch {
    return 'standard';
  } finally {
    await pool.end().catch(() => undefined);
  }
}
