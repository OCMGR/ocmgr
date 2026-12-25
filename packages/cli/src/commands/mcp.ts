/**
 * `ocmgr mcp`: serve the MCP tools over stdio, bound to this database and
 * workspace in `direct` mode.
 *
 * The command writes nothing to stdout — stdout is the JSON-RPC transport, and
 * a stray banner there is a protocol error in every client. `--json` is
 * accepted for uniformity and changes nothing; the startup line and any failure
 * go to stderr, where clients surface them in their logs.
 *
 * It resolves when the client disconnects.
 */

import { startStdioServer } from '@ocmgr/mcp';
import type { Command } from 'commander';
import { VERSION } from '../build-version.js';
import { requireWorkspace, WORKSPACE_ENV } from '../context.js';
import { eventsClientFromEnv } from '../events.js';
import { feedbackNotifyFromEnv } from '../feedback-mailer.js';
import { noteMentionsFor } from '../note-mentions.js';
import {
  createRelabelRouter,
  submitBackfill,
  submitInbound,
  submitLinkIcons,
  submitSegmentRefresh,
  submitSinkBackfill,
} from '../worker.js';
import { type GlobalOptions, withOutput } from './shared.js';

export function registerMcp(program: Command): void {
  program
    .command('mcp')
    .description(
      'Run the MCP server on stdin/stdout for an agent client (Claude Desktop, Claude Code, Cursor). Reads DATABASE_URL and OCMGR_WORKSPACE; set OCMGR_MCP_WRITE=1 to allow the write tools',
    )
    .action(
      withOutput(async (out, opts: GlobalOptions) => {
        // Resolve the flag once, with the same precedence as every tenant
        // command. The server and its mention service must name one workspace.
        const workspaceId = requireWorkspace(opts.workspace);
        const mentions = noteMentionsFor(workspaceId);
        const feedback = feedbackNotifyFromEnv((m) => out.note(m));
        const server = await startStdioServer({
          env: { ...process.env, [WORKSPACE_ENV]: workspaceId },
          version: VERSION,
          noteMentions: mentions,
          ...feedback.option,
          log: (m) => out.note(m),
          createInbound:
            ({ db, workspaceId, connectionString, pool }) =>
            (id) =>
              submitInbound({ db, workspaceId, connectionString, ops: pool, id }),
          createBackfill:
            ({ db, workspaceId, connectionString, pool }) =>
            (input) =>
              submitBackfill({ db, workspaceId, connectionString, ops: pool, input }),
          /*
           * `backfill_sink` walks a whole community into somebody's CRM, so it
           * runs on a worker rather than in this process: the handle is
           * enqueue-only and the `pieces` partition is what has to be alive.
           */
          createSinkBackfill:
            ({ db, workspaceId, connectionString, pool }) =>
            (sinkId) =>
              submitSinkBackfill({ db, workspaceId, connectionString, ops: pool, sinkId }),
          // A new link's favicon, fetched by a worker (ADR 0046).
          createLinkIcons:
            ({ db, workspaceId, connectionString, pool }) =>
            () =>
              submitLinkIcons({ db, workspaceId, connectionString, ops: pool }),
          // Segments a save or a team-domain change deferred, walked by a worker now.
          createSegmentRefresh:
            ({ db, workspaceId, connectionString, pool }) =>
            async (segmentId) => {
              await submitSegmentRefresh({
                db,
                workspaceId,
                connectionString,
                ops: pool,
                segmentId,
              });
            },
          /*
           * The instance's Outpost, when it has one. An agent at a stdio MCP
           * server holds `adminEnabled: false`, so it can read the event log
           * and the destinations and nothing more: publishing a backlog
           * (`publish_events`), changing a destination and minting a portal URL
           * are all admin, because each decides what leaves this instance and
           * where it goes. `ocmgr events …` at the terminal does those.
           */
          eventsClient: () => eventsClientFromEnv(),
          /*
           * An agent accepting merges over MCP changes who the cards in a
           * channel are about, exactly as a person at a terminal does. The
           * handle is enqueue-only and opens lazily — a workspace with no
           * posted cards never reaches pg-boss — and a queue it cannot
           * reach warns on stderr rather than failing the merge.
           */
          createRelabel: ({ db, workspaceId, connectionString }) => {
            const router = createRelabelRouter({ db, connectionString, warn: (m) => out.note(m) });
            return {
              activityTagged: (id) => router.activityTagged(workspaceId, id),
              relabel: (ids) => router.membersChanged(workspaceId, ids),
              close: () => router.close(),
            };
          },
        });
        try {
          await server.closed;
        } finally {
          await mentions.close();
          await feedback.close();
        }
      }),
    );
}
