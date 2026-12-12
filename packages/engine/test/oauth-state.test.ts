import { randomBytes, randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { rotateWorkspace } from '@ocmgr/vault';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashState } from '../../connectors/oauth/src/client.js';
import { relayState, stripRelayState } from '../../connectors/oauth/src/relay.js';
import { consumeOAuthState, createOAuthState } from '../../connectors/oauth/src/state.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';

describe.skipIf(databaseUrl() === null)('OAuth state secret lifecycle', () => {
  let t: TestDatabase;
  let oldKey: string | undefined;
  beforeAll(async () => {
    oldKey = process.env.OCMGR_MASTER_KEYS;
    process.env.OCMGR_MASTER_KEYS = `test:${randomBytes(32).toString('base64')}`;
    t = await freshDatabase();
  });
  afterAll(async () => {
    if (oldKey === undefined) delete process.env.OCMGR_MASTER_KEYS;
    else process.env.OCMGR_MASTER_KEYS = oldKey;
    await t?.close();
  });
  async function setup(pkce = true, redirectUri?: string) {
    const ws = await seedWorkspace(t.system);
    const sessionId = randomUUID();
    const connectionId = await t.db.tenant(ws, (tx) => seedConnection(tx));
    const now = new Date();
    const attempt = await t.db.tenant(ws, (tx) =>
      createOAuthState(tx, {
        connectionId,
        kind: 'github',
        sessionId,
        pkce,
        binding: 'app-binding',
        ...(redirectUri ? { redirectUri } : {}),
        now,
      }),
    );
    const input = { state: attempt.state, kind: 'github', sessionId, now };
    const row = async () =>
      (await t.db.tenant(ws, (tx) => tx.select().from(schema.oauthStates)))[0];
    return { ws, connectionId, attempt, input, row };
  }
  it.each([true, false])(
    'scrubs atomically while returning decrypted fields (PKCE %s)',
    async (pkce) => {
      const s = await setup(pkce);
      const before = await s.row();
      expect(before?.verifierEnc).not.toBeNull();
      expect(await t.db.tenant(s.ws, (tx) => consumeOAuthState(tx, s.input))).toEqual({
        connectionId: s.connectionId,
        binding: 'app-binding',
        ...(pkce ? { verifier: s.attempt.verifier } : {}),
      });
      expect(await s.row()).toEqual({ ...before, consumedAt: s.input.now, verifierEnc: null });
      await expect(t.db.tenant(s.ws, (tx) => consumeOAuthState(tx, s.input))).rejects.toThrow(
        'already used',
      );
    },
  );
  it('stores only the bare state hash and consumes a relayed attempt once', async () => {
    const redirectUri = 'https://login.example/connect/github/callback';
    const s = await setup(true, redirectUri);
    const vendorState = relayState('acme', s.attempt.state);
    expect((await s.row())?.stateHash).toBe(hashState(s.attempt.state));
    expect((await s.row())?.stateHash).not.toBe(hashState(vendorState));
    expect(() => stripRelayState(vendorState, 'other')).toThrowError(
      expect.objectContaining({ reason: 'not_found' }),
    );
    expect((await s.row())?.consumedAt).toBeNull();
    const input = { ...s.input, state: stripRelayState(vendorState, 'acme') };
    expect(await t.db.tenant(s.ws, (tx) => consumeOAuthState(tx, input))).toMatchObject({
      connectionId: s.connectionId,
      redirectUri,
    });
    await expect(t.db.tenant(s.ws, (tx) => consumeOAuthState(tx, input))).rejects.toMatchObject({
      reason: 'not_found',
    });
  });
  it('allows one concurrent consumption and leaves one scrubbed tombstone', async () => {
    const s = await setup();
    const results = await Promise.allSettled([
      t.db.tenant(s.ws, (tx) => consumeOAuthState(tx, s.input)),
      t.db.tenant(s.ws, (tx) => consumeOAuthState(tx, s.input)),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect(await s.row()).toMatchObject({ consumedAt: s.input.now, verifierEnc: null });
  });
  it('does not scrub on rejected session, tenant, kind or exact expiry', async () => {
    const s = await setup();
    const before = await s.row();
    const other = await seedWorkspace(t.system);
    for (const [ws, input] of [
      [s.ws, { ...s.input, sessionId: randomUUID() }],
      [other, s.input],
      [s.ws, { ...s.input, kind: 'slack' }],
      [s.ws, { ...s.input, now: new Date(s.input.now.getTime() + 600_000) }],
    ] as const) {
      await expect(t.db.tenant(ws, (tx) => consumeOAuthState(tx, input))).rejects.toThrow();
      expect(await s.row()).toEqual(before);
    }
  });
  it('rolls back the scrub with consumption if the transaction fails', async () => {
    const s = await setup();
    const before = await s.row();
    await expect(
      t.db.tenant(s.ws, async (tx) => {
        await consumeOAuthState(tx, s.input);
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(await s.row()).toEqual(before);
    await t.db.tenant(s.ws, (tx) => consumeOAuthState(tx, s.input));
    expect((await s.row())?.verifierEnc).toBeNull();
  });
  it('rotation preserves live verifiers and cannot restore consumed ciphertext', async () => {
    const s = await setup();
    const live = await t.db.tenant(s.ws, (tx) =>
      createOAuthState(tx, {
        connectionId: s.connectionId,
        kind: 'github',
        sessionId: s.input.sessionId,
        pkce: true,
        binding: 'live-binding',
      }),
    );
    await Promise.all([
      t.db.tenant(s.ws, (tx) => consumeOAuthState(tx, s.input)),
      t.db.tenant(s.ws, (tx) => rotateWorkspace(tx)),
    ]);
    await t.db.tenant(s.ws, (tx) => rotateWorkspace(tx));
    const rows = await t.db.tenant(s.ws, (tx) =>
      tx
        .select()
        .from(schema.oauthStates)
        .where(eq(schema.oauthStates.connectionId, s.connectionId)),
    );
    expect(rows.find((r) => r.consumedAt)?.verifierEnc).toBeNull();
    expect(
      await t.db.tenant(s.ws, (tx) => consumeOAuthState(tx, { ...s.input, state: live.state })),
    ).toEqual({ connectionId: s.connectionId, binding: 'live-binding', verifier: live.verifier });
  });
});
