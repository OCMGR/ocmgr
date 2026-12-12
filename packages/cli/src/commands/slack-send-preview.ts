import { connectorForConnection, posterFor } from '@ocmgr/connectors';
import type { TenantTx } from '@ocmgr/db';
import { connectionForRouting, resolveConnectionCredentials } from '@ocmgr/engine';

/** Use the real send's credential and connector checks, without posting or refreshing tokens. */
export async function slackSendPreview(
  run: <T>(fn: (tx: TenantTx) => Promise<T>) => Promise<T>,
  connectionId: string,
) {
  const row = await run((tx) => connectionForRouting(tx, connectionId));
  const destination =
    row === undefined
      ? { skip: `connection ${connectionId} is not in this workspace` }
      : posterFor(
          row,
          process.env,
          await resolveConnectionCredentials(run, row, connectorForConnection, { dryRun: true }),
        );
  return 'skip' in destination
    ? { wouldSend: false, reason: destination.skip }
    : { wouldSend: true };
}
