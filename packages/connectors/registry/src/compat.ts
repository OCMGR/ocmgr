import type { Connector } from '@ocmgr/core';
import { z } from 'zod';

const CompatConfig = z.strictObject({
  sourceId: z.string().regex(/^[A-Za-z0-9][\w.:@+-]{0,63}$/),
  trusted: z.boolean().default(false),
  // Accepted for stored-row compatibility. Message text is always discarded.
  storeText: z.boolean().default(false),
});

/** Existing API-created sources only; not another installable connector kind. */
export const compatConnector: Connector<z.infer<typeof CompatConfig>, null> = {
  name: 'commonroom-compat',
  source: 'generic',
  runKind: 'webhook',
  configSchema: CompatConfig,
  cursorSchema: z.null(),
  configUpdateRefusal: (before, after) =>
    before.sourceId !== after.sourceId ? 'A compatibility source ID cannot be changed.' : undefined,
  setup: {
    inputs: [
      { name: 'sourceId', label: 'Common Room API source ID', kind: 'string', required: true },
      {
        name: 'trusted',
        label: 'Trust pushed email verification',
        kind: 'boolean',
        required: false,
      },
    ],
    humanSteps: [],
    verify: { description: 'Check the Common Room-compatible push settings.' },
  },
  async verify() {
    return { ok: true, message: 'Ready for Common Room-compatible API pushes.', details: {} };
  },
  async discover() {
    return { streams: ['users', 'activities'] };
  },
  async backfill() {
    return { fragments: [], activities: [], nextCursor: null, stats: {} };
  },
};
