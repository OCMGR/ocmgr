import { connectionHealthDescriptor } from '@ocmgr/connectors';
import { DigestInput, DigestOutput, getDigest, listConnections } from '@ocmgr/engine';
import { TOOL_PRIVACY } from '../tool-privacy.js';
import { defineTool, READ, setupRuntime } from './shared.js';

export const get_digest = defineTool({
  name: 'get_digest',
  privacy: TOOL_PRIVACY.get_digest,
  title: 'Read the community digest',
  description:
    'Needs-you queue and community KPIs for the last closed UTC week, 28 days or quarter. The badge counts open items, not their totals. Team excluded; unanswered questions exclude handled threads, use a rolling lookback independent of the period, and stop at a cap (capped=true; display count minus one with +). Request sections to limit reads, or format text for a copyable summary. Titles only, no message text or email addresses.',
  input: DigestInput,
  output: DigestOutput,
  annotations: READ('Read the community digest'),
  write: false,
  cli: 'ocmgr digest',
  route: 'GET /v1/digest',
  handler: (ctx, input) =>
    getDigest(
      {
        run: (read) => ctx.run(read),
        connections: (now, options) =>
          ctx.run((tx) =>
            listConnections(tx, connectionHealthDescriptor, {
              ...options,
              setup: setupRuntime(ctx),
              now,
            }),
          ),
      },
      input,
    ),
});
