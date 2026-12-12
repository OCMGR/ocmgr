import {
  connectionHealthDescriptor,
  connectorForConnection,
  credentialsFor,
  lookupConnector,
} from '@ocmgr/connectors';
import { ConnectionAuthScopes } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import {
  ConnectionNotFoundError,
  connectionForRouting,
  connectionHumanStep,
  connectionSummary,
  prepareConnectionWebhook,
  readCredentials,
} from '@ocmgr/engine';
import type { Command } from 'commander';
import { terminalActor } from '../actor.js';
import { openHandles, requireWorkspace } from '../context.js';
import { CliError } from '../errors.js';
import { type GlobalOptions, withOutput } from './shared.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function resolveConnectTarget(
  target: string,
  rows: { id: string; kind: string; config: Record<string, unknown> }[],
): string {
  if (UUID.test(target)) return target;
  if (!lookupConnector(target))
    throw new CliError(
      'USAGE',
      `Unknown connector ${target}.`,
      'Run ocmgr connection setup <kind> for a registered connector.',
    );
  const matches = rows.filter((row) => connectorForConnection(row)?.name === target);
  if (matches.length === 0)
    throw new CliError(
      'NOT_FOUND',
      `No ${target} connection exists in this workspace.`,
      'Run ocmgr connection create --kind ' +
        target +
        ' --config <json>, then connect its returned id.',
    );
  if (matches.length > 1)
    throw new CliError(
      'CONFLICT',
      `Several ${target} connections exist in this workspace.`,
      'Run ocmgr connection list --json, then ocmgr connect <connection-id>.',
    );
  return matches[0]?.id as string;
}
export function registerConnect(program: Command): void {
  const connection = program.commands.find((c) => c.name() === 'connection');
  if (!connection) throw new Error('Register connection commands first.');
  const connect = withOutput(
    async (out, opts: GlobalOptions & { for?: string }, target: string) => {
      const h = openHandles();
      try {
        const ws = requireWorkspace(opts.workspace);
        const rows = UUID.test(target)
          ? []
          : await h.db.tenant(ws, (tx) =>
              tx
                .select({
                  id: schema.connections.id,
                  kind: schema.connections.kind,
                  config: schema.connections.config,
                })
                .from(schema.connections),
            );
        const id = resolveConnectTarget(target, rows);
        const row = await h.db.tenant(requireWorkspace(opts.workspace), (tx) =>
          connectionForRouting(tx, id),
        );
        if (!row) throw new ConnectionNotFoundError(id);
        const connector = connectorForConnection(row);
        if (!connector) throw new Error('No connector is registered for this connection.');
        out.guidance(
          connectionHumanStep(
            id,
            connector,
            process.env.OCMGR_PUBLIC_URL ?? 'http://localhost:3000',
            row.config,
            opts.for === undefined ? undefined : ConnectionAuthScopes.parse(opts.for),
            await h.db.tenant(ws, (tx) => readCredentials(tx, id)),
          ),
        );
      } finally {
        await h.close();
      }
    },
  );
  connection
    .command('connect <id>')
    .description('Print the owner’s browser authorization link')
    .option('--for <purpose>', 'Authorization scopes: source or sinks')
    .action(connect);
  program
    .command('connect <piece>')
    .description(
      'Authorize a registered connector or a connection ID; pieces host connectors appear when installed',
    )
    .option('--for <purpose>', 'Authorization scopes: source or sinks')
    .action(connect);
  connection
    .command('webhook <id>')
    .description('Prepare the direct or hosted gateway webhook URL')
    .option('--reveal', 'Print a URL that contains a secret (otherwise hidden)')
    .option('--rotate-delivery-token', 'Rotate only the prepared gateway delivery credential')
    .option(
      '--finish-pending-rotation-only',
      'Finish a pending gateway credential rotation if one still exists',
    )
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & {
            rotateDeliveryToken?: boolean;
            finishPendingRotationOnly?: boolean;
            reveal?: boolean;
          },
          id: string,
        ) => {
          const h = openHandles();
          try {
            const result = await prepareConnectionWebhook(
              h.db,
              requireWorkspace(opts.workspace),
              id,
              {
                publicUrl: process.env.OCMGR_PUBLIC_URL ?? 'http://localhost:3000',
                ...(process.env.OCMGR_HOOKDECK_API_KEY
                  ? { apiKey: process.env.OCMGR_HOOKDECK_API_KEY }
                  : {}),
                ...(process.env.OCMGR_HOOKDECK_CONNECTION_RATE
                  ? { deliveryRate: process.env.OCMGR_HOOKDECK_CONNECTION_RATE }
                  : {}),
                ...(process.env.OCMGR_HOOKDECK_CONNECTION_RATES
                  ? { deliveryRates: process.env.OCMGR_HOOKDECK_CONNECTION_RATES }
                  : {}),
                ...(process.env.OCMGR_HOOKDECK_CELL_RATE
                  ? { cellRate: process.env.OCMGR_HOOKDECK_CELL_RATE }
                  : {}),
                dryRun: opts.dryRun === true,
                rotateDeliveryToken: opts.rotateDeliveryToken === true,
                finishPendingRotationOnly: opts.finishPendingRotationOnly === true,
                actor: terminalActor(),
                connectorFor: connectorForConnection,
                credentialsFor: (connector, stored) =>
                  credentialsFor(connector, process.env, stored),
              },
            );
            out.result(
              result.urlContainsSecret && !opts.reveal
                ? {
                    ...result,
                    url: null,
                    hint: `${result.hint} URL contains a secret. Run ocmgr connection webhook ${id} --dry-run --reveal to display it.`,
                  }
                : result,
            );
          } finally {
            await h.close();
          }
        },
      ),
    );
  connection
    .command('show <id>')
    .description('Read settings and authentication status, never tokens')
    .action(
      withOutput(async (out, opts: GlobalOptions, id: string) => {
        const h = openHandles();
        try {
          out.result(
            await h.db.tenant(requireWorkspace(opts.workspace), (tx) =>
              connectionSummary(tx, id, connectorForConnection, {
                descriptor: connectionHealthDescriptor,
                setup: {
                  connectorFor: connectorForConnection,
                  credentialsFor: (connector, stored) =>
                    credentialsFor(connector, process.env, stored),
                },
              }),
            ),
          );
        } finally {
          await h.close();
        }
      }),
    );
}
