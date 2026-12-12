import { randomBytes } from 'node:crypto';
import type { Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { enrichmentConnector } from '../../connectors/registry/src/enrichment.js';
import {
  databaseUrl,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { prepareConnectionUpdate, setCredentials, updateConnection } from '../src/connections.js';
import { classifyError } from '../src/errors.js';
import { credentialsForConnector, resolveConnectionCredentials } from '../src/oauth.js';
import { type TenantRun, verifyConnection } from '../src/setup.js';

describe.skipIf(databaseUrl() === null)('credential configuration binding', () => {
  let t: TestDatabase;
  let oldKey: string | undefined;
  beforeAll(async () => {
    oldKey = process.env.OCMGR_MASTER_KEYS;
    process.env.OCMGR_MASTER_KEYS = `test:${randomBytes(32).toString('base64')}`;
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
    if (oldKey === undefined) delete process.env.OCMGR_MASTER_KEYS;
    else process.env.OCMGR_MASTER_KEYS = oldKey;
  });

  async function fixture() {
    const ws = await seedWorkspace(t.system);
    const run: TenantRun = (fn) => t.db.tenant(ws, fn);
    const row = await run(async (tx) => {
      const [connection] = await tx
        .insert(schema.connections)
        .values({
          kind: 'enrichment',
          name: 'Provider binding regression',
          config: { connector: 'enrichment', provider: 'pdl' },
        })
        .returning();
      if (!connection) throw new Error('Missing test connection');
      await setCredentials(tx, connection.id, { apiKey: 'pdl-sentinel' });
      return connection;
    });
    const swap = async () => {
      const prepared = await prepareConnectionUpdate(run, {
        connectionId: row.id,
        config: { provider: 'apollo' },
        replace: true,
        credentials: { apiKey: 'apollo-sentinel' },
        connectorFor: () => enrichmentConnector,
      });
      return run((tx) => updateConnection(tx, prepared));
    };
    return { run, row, swap };
  }

  it('does not return a replacement provider key to a stale resolver caller', async () => {
    const { run, row, swap } = await fixture();
    await swap();
    await expect(
      resolveConnectionCredentials(run, row, () => enrichmentConnector).catch((error) => {
        throw classifyError(error);
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringMatching(/changed.*retry/) });
  });

  it('also fences the resolver fallback when no connector implementation exists', async () => {
    const { run, row, swap } = await fixture();
    await swap();
    await expect(resolveConnectionCredentials(run, row, () => undefined)).rejects.toThrow();
  });

  it('fences direct static credential callers such as backfill', async () => {
    const { run, row, swap } = await fixture();
    await swap();
    await expect(
      credentialsForConnector(run, row.id, enrichmentConnector, row.config),
    ).rejects.toThrow();
  });

  it('fences direct OAuth callers before accepting even an unexpired new token', async () => {
    const { run, row, swap } = await fixture();
    await swap();
    await run((tx) =>
      setCredentials(tx, row.id, {
        access_token: 'replacement-oauth-sentinel',
        expires_at: new Date(Date.now() + 86400_000).toISOString(),
      }),
    );
    const oauth = {
      ...enrichmentConnector,
      setup: {
        ...enrichmentConnector.setup,
        auth: {
          kind: 'oauth2',
          authorizeUrl: 'https://oauth.example/authorize',
          tokenUrl: 'https://oauth.example/token',
          scopes: [],
          refresh: 'standard',
          pkce: 'none',
          tokenAuth: 'body',
        },
      },
    } as Connector;
    await expect(credentialsForConnector(run, row.id, oauth, row.config)).rejects.toThrow();
  });

  it('stops verification before provider I/O when a provider and key change after its first read', async () => {
    const { run, row, swap } = await fixture();
    const verify = vi.fn(async () => ({ ok: true, message: 'Sent', details: {} }));
    const connector = { ...enrichmentConnector, verify };
    let first = true;
    let swapped = false;
    const interleaved: TenantRun = async (fn) => {
      const result = await run(fn);
      if (first) {
        first = false;
        await swap();
        swapped = true;
      }
      return result;
    };
    // The final result may be a conflict or an unavailable-credentials report;
    // neither may happen only after the new key reaches the old provider.
    await verifyConnection(interleaved, row.id, {
      connectorFor: () => connector,
      credentialsFor: (_connector, stored) => stored,
      publicUrl: 'https://ocmgr.example',
    }).catch(() => undefined);
    expect(swapped).toBe(true);
    expect(verify).not.toHaveBeenCalled();
  });

  it('keeps unchanged snapshots usable and permits same-provider key rotation', async () => {
    const { run, row } = await fixture();
    expect(await resolveConnectionCredentials(run, row, () => enrichmentConnector)).toEqual({
      apiKey: 'pdl-sentinel',
    });
    await run((tx) => setCredentials(tx, row.id, { apiKey: 'rotated-pdl-sentinel' }));
    expect(await resolveConnectionCredentials(run, row, () => enrichmentConnector)).toEqual({
      apiKey: 'rotated-pdl-sentinel',
    });
  });
});
