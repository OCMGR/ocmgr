import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { overlayDecisions } from '../src/commands/restore-decisions.js';

const { state } = vi.hoisted(() => ({ state: { client: undefined as unknown } }));
vi.mock('pg', () => ({
  default: {
    Client: class extends EventEmitter {
      constructor() {
        super();
        state.client = this;
      }
      async connect() {}
      async query() {
        // The connection dies while the command is between awaited operations.
        this.emit('error', new Error('idle connection terminated'));
        throw new Error('connection is not queryable');
      }
      end = vi.fn(async () => {});
    },
  },
}));

it('handles an idle client error and closes the failed connection', async () => {
  const work = overlayDecisions(
    'postgres://localhost/restore',
    {
      path: '/unused',
      origin: '/unused',
      encrypted: false,
      authenticated: false,
      manifest: null,
      cleanup: async () => {},
    },
    null,
    // A dry run migrates nothing first, so this client is the first connection.
    { dryRun: true },
  );
  await expect(work).rejects.toThrow('connection is not queryable');
  expect((state.client as { end: unknown }).end).toHaveBeenCalledOnce();
});
