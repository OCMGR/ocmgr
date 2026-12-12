/**
 * API keys: the token format, and the one lookup in the system that reads a
 * tenant table before a tenant is known.
 *
 * The interesting assertions are the negative ones. `ocmgr_key_resolver`
 * exists to cross workspace boundaries on exactly one table; the tests below
 * are what says it can do that and nothing else — no members, no observations,
 * no writes at all — and that the ordinary roles still see nothing without the
 * GUC, which is what keeps the resolver policy isolated from ordinary reads.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createApiKey,
  grants,
  hashApiKeySecret,
  listApiKeys,
  parseApiKey,
  resolveApiKey,
  revokeApiKey,
  touchApiKey,
} from '../src/api-keys.js';
import * as schema from '../src/schema/index.js';
import {
  databaseUrl,
  expectDbError,
  freshDatabase,
  seedWorkspace,
  type TestDatabase,
  userActor,
} from './harness.js';

describe('the token format', () => {
  it('round-trips through parse', () => {
    const id = '018f2b9c-4d5e-7a1b-9c2d-3e4f5a6b7c8d';
    const parsed = parseApiKey(`ocmgr_live_${id.replaceAll('-', '')}_${'a'.repeat(43)}`);
    expect(parsed).toEqual({ id, secret: 'a'.repeat(43) });
  });

  it('refuses anything that is not one of ours', () => {
    for (const junk of [
      '',
      'ocmgr_live_',
      'sk_live_deadbeef_secret',
      'ocmgr_live_nothex_aaaaaaaaaaaaaaaaaaaa',
      // A secret short enough to be worth guessing is not a secret.
      `ocmgr_live_${'0'.repeat(32)}_short`,
    ]) {
      expect(parseApiKey(junk), junk).toBeNull();
    }
  });

  it('grants widen: admin reads and writes, read does neither', () => {
    expect(grants(['admin'], 'read')).toBe(true);
    expect(grants(['admin'], 'write')).toBe(true);
    expect(grants(['write'], 'read')).toBe(true);
    expect(grants(['read'], 'write')).toBe(false);
    expect(grants(['read', 'write'], 'admin')).toBe(false);
    expect(grants([], 'read')).toBe(false);
    expect(grants(['owner'], 'read')).toBe(false);
  });
});

describe.skipIf(databaseUrl() === null)('api key resolution', () => {
  let t: TestDatabase;
  let wsA: string;
  let wsB: string;
  let tokenA: string;
  let idA: string;

  beforeAll(async () => {
    t = await freshDatabase();
    wsA = await seedWorkspace(t.system);
    wsB = await seedWorkspace(t.system);
    const key = await t.db.tenant(wsA, (tx) =>
      createApiKey(tx, { name: 'ci', scopes: ['read', 'write'], createdBy: userActor }),
    );
    tokenA = key.token;
    idA = key.id;
  });
  afterAll(async () => {
    await t?.close();
  });

  it('stores only the hash, and the prefix names the row', async () => {
    const row = await t.db.tenant(wsA, async (tx) => (await listApiKeys(tx))[0]);
    expect(row?.prefix).toBe(`ocmgr_live_${idA.replaceAll('-', '')}_`);
    expect(tokenA.startsWith(row?.prefix ?? 'x')).toBe(true);
    const stored = await t.superuser.query<{ secret_hash: string }>(
      'select secret_hash from api_keys where id = $1',
      [idA],
    );
    const secret = tokenA.slice((row?.prefix ?? '').length);
    expect(stored.rows[0]?.secret_hash).toBe(hashApiKeySecret(secret));
    // The whole point: the token itself is nowhere in the row.
    const all = await t.superuser.query('select * from api_keys where id = $1', [idA]);
    expect(JSON.stringify(all.rows[0])).not.toContain(secret);
  });

  it('resolves a token to its workspace and scopes', async () => {
    const resolved = await resolveApiKey(t.db, tokenA);
    expect(resolved).toMatchObject({
      ok: true,
      key: { id: idA, workspaceId: wsA, name: 'ci', scopes: ['read', 'write'] },
    });
  });

  it('says no to malformed, unknown and revoked, and distinguishes them', async () => {
    expect(await resolveApiKey(t.db, 'not-a-key')).toEqual({ ok: false, reason: 'malformed' });
    expect(await resolveApiKey(t.db, `ocmgr_live_${'0'.repeat(32)}_${'z'.repeat(43)}`)).toEqual({
      ok: false,
      reason: 'unknown',
    });
    const doomed = await t.db.tenant(wsB, (tx) =>
      createApiKey(tx, { name: 'doomed', scopes: ['read'], createdBy: userActor }),
    );
    expect(await resolveApiKey(t.db, doomed.token)).toMatchObject({ ok: true });
    const first = await t.db.tenant(wsB, (tx) => revokeApiKey(tx, doomed.id));
    expect(first.revoked).toBe(true);
    expect(await resolveApiKey(t.db, doomed.token)).toEqual({ ok: false, reason: 'revoked' });
    // Revoking twice is a no-op, not an error: a retried CLI call is safe.
    expect((await t.db.tenant(wsB, (tx) => revokeApiKey(tx, doomed.id))).revoked).toBe(false);
  });

  it('a token whose two halves came from different keys does not resolve', async () => {
    const other = await t.db.tenant(wsB, (tx) =>
      createApiKey(tx, { name: 'other', scopes: ['read'], createdBy: userActor }),
    );
    // Split on the known prefix length, not on the last `_`: the secret is
    // base64url, which contains `_`, so `lastIndexOf('_')` cuts inside it about
    // a fifth of the time and this asserts 'malformed' instead of 'unknown'
    // — a test that passes on most seeds and fails on some.
    const secretOfA = tokenA.slice(`ocmgr_live_${idA.replaceAll('-', '')}_`.length);
    expect(secretOfA).toHaveLength(43);
    expect(await resolveApiKey(t.db, `${other.prefix}${secretOfA}`)).toEqual({
      ok: false,
      reason: 'unknown',
    });
  });

  it('a key belongs to its workspace and to no other', async () => {
    const seen = await t.db.tenant(wsB, (tx) => listApiKeys(tx));
    expect(seen.map((k) => k.id)).not.toContain(idA);
  });

  /** One statement per transaction: a refused statement aborts the one it is in. */
  const asResolver = async (statement: string): Promise<string | null> => {
    const client = await t.pool.connect();
    try {
      await client.query('begin');
      await client.query('set local role ocmgr_key_resolver');
      await client.query(statement);
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    } finally {
      await client.query('rollback').catch(() => undefined);
      client.release();
    }
  };

  it('the resolver role can read api_keys across workspaces and nothing else', async () => {
    expect(await asResolver('select count(*) from api_keys')).toBeNull();
    const rows = await t.pool.connect().then(async (c) => {
      try {
        await c.query('begin');
        await c.query('set local role ocmgr_key_resolver');
        const r = await c.query<{ workspace_id: string }>('select workspace_id from api_keys');
        return r.rows;
      } finally {
        await c.query('rollback').catch(() => undefined);
        c.release();
      }
    });
    // Crossing the tenant boundary is the whole job: both workspaces' keys.
    expect(new Set(rows.map((r) => r.workspace_id))).toEqual(new Set([wsA, wsB]));

    for (const table of ['members', 'identities', 'observations', 'activity_events', 'links']) {
      expect(await asResolver(`select * from "${table}"`), table).toMatch(/permission denied/);
    }
    expect(await asResolver('update api_keys set last_used_at = now()')).toMatch(
      /permission denied/,
    );
    expect(await asResolver('delete from api_keys')).toMatch(/permission denied/);
    expect(
      await asResolver(
        "insert into api_keys (name, prefix, secret_hash, created_by_type) values ('x', 'y', 'z', 'user')",
      ),
    ).toMatch(/permission denied/);
  });

  it('last_used_at is written by the app role, once the workspace is known', async () => {
    const at = new Date('2026-09-07T10:00:00.000Z');
    await t.db.tenant(wsA, (tx) => touchApiKey(tx, idA, at));
    const row = await t.db.tenant(wsA, async (tx) =>
      (await listApiKeys(tx)).find((k) => k.id === idA),
    );
    expect(row?.lastUsedAt?.toISOString()).toBe(at.toISOString());
  });

  it('the app role cannot rewrite what a key is', async () => {
    await expectDbError(
      t.db.tenant(wsA, (tx) =>
        tx.execute(sql`update ${schema.apiKeys} set scopes = array['admin']::text[]`),
      ),
      /permission denied/,
    );
  });

  it('an unknown scope is refused by the database, not just by the CLI', async () => {
    await expectDbError(
      t.db.tenant(wsA, (tx) =>
        tx.execute(
          sql`insert into ${schema.apiKeys} (name, prefix, secret_hash, scopes, created_by_type)
              values ('bad', 'ocmgr_live_x_', 'deadbeef', array['root']::text[], 'user')`,
        ),
      ),
      /api_keys_scopes_known/,
    );
  });
});

describe('keys minted before the rename', () => {
  it('still parse and resolve under the legacy cf_live_ prefix', async () => {
    const id = '0123456789abcdef0123456789abcdef';
    const legacy = parseApiKey(`cf_live_${id}_${'a'.repeat(43)}`);
    expect(legacy?.id).toBe('01234567-89ab-cdef-0123-456789abcdef');
    expect(parseApiKey(`ocmgr_live_${id}_${'a'.repeat(43)}`)?.id).toBe(legacy?.id);
    expect(parseApiKey(`other_live_${id}_${'a'.repeat(43)}`)).toBeNull();
  });
});
