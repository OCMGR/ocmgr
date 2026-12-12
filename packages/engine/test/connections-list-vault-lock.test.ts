import { randomBytes } from 'node:crypto';
import { discourseConnector } from '@ocmgr/connector-discourse';
import { schema } from '@ocmgr/db';
import { lockWorkspace as lockVault } from '@ocmgr/vault';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createConnection } from '../src/connections.js';
import { listConnections } from '../src/unmerge.js';

/*
 * Every inbound delivery holds the workspace's vault lock while it commits,
 * so on a workspace receiving a steady stream the lock is rarely free. The
 * source list and Home's digest read the key row in the same statement as the
 * connection rows, avoiding that lock during a backfill.
 */
describe.skipIf(databaseUrl() === null)('listing connections beside the vault lock', () => {
  let h: TestDatabase;
  beforeAll(async () => {
    vi.stubEnv('OCMGR_MASTER_KEYS', `list:${randomBytes(32).toString('base64')}`);
    h = await freshDatabase();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await h?.close();
  });

  const setup = {
    connectorFor: () => discourseConnector,
    credentialsFor: (_connector: unknown, stored: Record<string, string>) => stored,
  };

  it('reads stored credentials without waiting for the vault lock', async () => {
    const ws = await seedWorkspace(h.system);
    const { id } = await h.db.tenant(ws, (tx) =>
      createConnection(
        tx,
        {
          kind: 'discourse',
          config: { baseUrl: 'https://forum.example' },
          credentials: { apiKey: 'private-key', apiUsername: 'system' },
        },
        discourseConnector,
      ),
    );
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let holding = () => {};
    const locked = new Promise<void>((resolve) => {
      holding = resolve;
    });
    // What an inbound delivery holds while it commits: the vault lock, and the
    // connection row FOR SHARE.
    const delivery = h.db.tenant(ws, async (tx) => {
      await lockVault(tx);
      await tx
        .select({ id: schema.connections.id })
        .from(schema.connections)
        .where(eq(schema.connections.id, id))
        .for('share');
      holding();
      await held;
    });
    await locked;
    try {
      const listed = h.db.tenant(ws, (tx) =>
        listConnections(tx, () => ({ direction: 'source', authKind: 'secret' }), { setup }),
      );
      const views = await Promise.race([
        listed,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('the list waited for the vault lock')), 2000),
        ),
      ]);
      expect(views.map((view) => view.id)).toEqual([id]);
      // The credentials were decrypted: the setup check found nothing missing.
      expect(views[0]?.health.reason).not.toBe('setup_incomplete');
      expect(JSON.stringify(views)).not.toContain('private-key');
    } finally {
      release();
      await delivery;
    }
  });
});
