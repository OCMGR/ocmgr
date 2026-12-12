import { randomBytes } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import {
  checkCanaries,
  createVault,
  lockWorkspace,
  rotateMaster,
  rotateWorkspace,
  SECRET_COLUMNS,
} from '../src/index.js';

const first = `old:${randomBytes(32).toString('base64')}`;
const next = `new:${randomBytes(32).toString('base64')}`;
const vault = createVault({ masterKeys: first });
it('rotation covers every schema-declared secret column', () =>
  expect(SECRET_COLUMNS).toEqual(schema.SECRET_COLUMNS));
describe.skipIf(databaseUrl() === null)('tenant vault and rotations', () => {
  let h: TestDatabase;
  let a: string;
  let b: string;
  let ca: string;
  let cb: string;
  const plain = Buffer.from('{"token":"sample"}');
  beforeAll(async () => {
    h = await freshDatabase();
    a = await seedWorkspace(h.system);
    b = await seedWorkspace(h.system);
    for (const ws of [a, b])
      await h.db.tenant(ws, async (tx) => {
        const id = await seedConnection(tx);
        if (ws === a) ca = id;
        else cb = id;
        const v = await vault.forWorkspace(tx);
        await tx
          .update(schema.connections)
          .set({ credentialsEnc: v.encrypt('connections', 'credentials_enc', id, plain) })
          .where(eq(schema.connections.id, id));
      });
  });
  afterAll(async () => h?.close());
  const ciphertext = (ws: string, id: string) =>
    h.db.tenant(
      ws,
      async (tx) =>
        (await tx.select().from(schema.connections).where(eq(schema.connections.id, id)))[0]
          ?.credentialsEnc,
    );
  const read = (ws: string, id: string, keys: string) =>
    h.db.tenant(ws, async (tx) => {
      const [row] = await tx.select().from(schema.connections).where(eq(schema.connections.id, id));
      if (!row?.credentialsEnc) throw new Error('missing ciphertext');
      return (await createVault({ masterKeys: keys }).forWorkspace(tx)).decrypt(
        'connections',
        'credentials_enc',
        id,
        row.credentialsEnc,
      );
    });
  it('isolates keys and ciphertext between tenants', async () => {
    expect(await ciphertext(a, ca)).not.toEqual(await ciphertext(b, cb));
    expect(
      await h.db.tenant(a, (tx) =>
        tx.select().from(schema.workspaceKeys).where(eq(schema.workspaceKeys.workspaceId, b)),
      ),
    ).toEqual([]);
    expect(await read(a, ca, first)).toEqual(plain);
  });
  it('is readable through an upper-case workspace or row id', async () => {
    // `OCMGR_WORKSPACE`, `--workspace`, a REST path segment and `/mcp/{ws}` all
    // accept either case, and Postgres reads both as the same uuid. Without the
    // case fold, a workspace first used through the upper-case form would write
    // a wrapped DEK nothing could unwrap, and `doctor` would blame the master key.
    expect(await read(a.toUpperCase(), ca, first)).toEqual(plain);
    expect(
      await h.db.tenant(a, async (tx) => {
        const [row] = await tx
          .select()
          .from(schema.connections)
          .where(eq(schema.connections.id, ca));
        return (await createVault({ masterKeys: first }).forWorkspace(tx)).decrypt(
          'connections',
          'credentials_enc',
          ca.toUpperCase(),
          row?.credentialsEnc as Buffer,
        );
      }),
    ).toEqual(plain);
  });
  it('locks one workspace however the caller spells its id', async () => {
    const objid = (ws: string) =>
      h.db.tenant(ws, async (tx) => {
        await lockWorkspace(tx);
        const held = await tx.execute<{ classid: number; objid: number }>(
          sql`select classid, objid from pg_locks where locktype = 'advisory' and pid = pg_backend_pid()`,
        );
        return held.rows;
      });
    const [held] = await objid(a);
    expect(held?.classid).toBe(20260910);
    expect(await objid(a.toUpperCase())).toEqual([held]);
  });
  it('does not decrypt a ciphertext moved to another row of the same table', async () => {
    const moved = await h.db.tenant(a, async (tx) => {
      const other = await seedConnection(tx);
      const [row] = await tx.select().from(schema.connections).where(eq(schema.connections.id, ca));
      await tx
        .update(schema.connections)
        .set({ credentialsEnc: row?.credentialsEnc })
        .where(eq(schema.connections.id, other));
      return other;
    });
    await expect(read(a, moved, first)).rejects.toThrow();
    // Clear the moved ciphertext so its row binding does not prevent the
    // rotation tests below from re-encrypting this workspace.
    await h.db.tenant(a, (tx) =>
      tx
        .update(schema.connections)
        .set({ credentialsEnc: null })
        .where(eq(schema.connections.id, moved)),
    );
  });
  it('lets the sweeper discover IDs but never wrapped keys or canaries', async () => {
    expect(
      await h.db.sweeper((tx) => tx.select({ id: schema.workspaces.id }).from(schema.workspaces)),
    ).toHaveLength(2);
    await expect(
      h.db.sweeper((tx) =>
        tx.select({ key: schema.workspaceKeys.wrappedDek }).from(schema.workspaceKeys),
      ),
    ).rejects.toThrow();
    await expect(h.db.sweeper((tx) => tx.select().from(schema.vaultCanary))).rejects.toThrow();
  });
  it('rewraps unchanged DEKs and diagnoses removed keys', async () => {
    const before = await ciphertext(a, ca);
    expect((await checkCanaries(h.db, next)).find((r) => r.keyId === 'old')).toMatchObject({
      ok: false,
      workspaces: 2,
      failed: 2,
    });
    await rotateMaster(h.db, `${next},${first}`);
    expect(await ciphertext(a, ca)).toEqual(before);
    expect(await read(a, ca, next)).toEqual(plain);
    expect((await checkCanaries(h.db, next))[0]).toMatchObject({ ok: true, workspaces: 2 });
  });
  it('rotates every secret in only one workspace atomically', async () => {
    const beforeA = await ciphertext(a, ca);
    const beforeB = await ciphertext(b, cb);
    const keyBefore = await h.db.tenant(a, (tx) => tx.select().from(schema.workspaceKeys));
    const preview = await h.db.tenant(a, (tx) => rotateWorkspace(tx, next, true));
    // One connector credential and the workspace's vault canary.
    expect(preview).toMatchObject({ dryRun: true, current: 'new', active: 'new', values: 2 });
    expect(await ciphertext(a, ca)).toEqual(beforeA);
    expect(await h.db.tenant(a, (tx) => tx.select().from(schema.workspaceKeys))).toEqual(keyBefore);
    await h.db.tenant(a, (tx) => rotateWorkspace(tx, next));
    expect(await ciphertext(a, ca)).not.toEqual(beforeA);
    expect(await ciphertext(b, cb)).toEqual(beforeB);
    expect(await read(a, ca, next)).toEqual(plain);
    expect((await checkCanaries(h.db, next)).every((r) => r.ok)).toBe(true);
    await expect(
      h.db.tenant(a, async (tx) => {
        await rotateWorkspace(tx, next);
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(await read(a, ca, next)).toEqual(plain);
  });
  it('keeps existing transaction handles current when rotating in that transaction', async () => {
    await h.db.tenant(a, async (tx) => {
      // A rotating transaction must take the fence exclusive before opening handles (ADR 0053).
      await lockWorkspace(tx);
      const v = await createVault({ masterKeys: next }).forWorkspace(tx);
      await rotateWorkspace(tx, next);
      await tx
        .update(schema.connections)
        .set({ credentialsEnc: v.encrypt('connections', 'credentials_enc', ca, plain) })
        .where(eq(schema.connections.id, ca));
    });
    expect(await read(a, ca, next)).toEqual(plain);
  });
  it('reports orphaned ciphertext instead of treating the workspace as empty', async () => {
    await h.superuser.query('delete from workspace_keys where workspace_id = $1', [a]);
    expect(
      (await checkCanaries(h.db, next)).find((row) => row.keyId === '(missing workspace key)'),
    ).toMatchObject({ ok: false, workspaces: 1, failed: 1 });
    await expect(
      h.db.tenant(a, (tx) => createVault({ masterKeys: next }).forWorkspace(tx)),
    ).rejects.toThrow('missing');
  });
});
