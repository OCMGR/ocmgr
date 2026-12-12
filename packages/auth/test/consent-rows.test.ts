/**
 * One consent row per (client, person, workspace), and which one is read.
 *
 * `apps/api/test/oauth.test.ts` drives the consent flow end to end. These are
 * the two orderings it cannot reach without a race: what the bookkeeping after
 * a decision does when another tab's decision lands between the snapshot and
 * the write, and which row the resource server reads when one workspace has
 * more than one after a double-clicked Allow.
 */
import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  consentScopes,
  consentSnapshot,
  keepOtherWorkspaceConsents,
  listConnectors,
  revokeConnector,
} from '../src/index.js';
import { type AuthHarness, authHarness, databaseUrl, PUBLIC_URL } from './harness.js';

const A = `${PUBLIC_URL}/mcp/00000000-0000-4000-8000-0000000000aa`;
const B = `${PUBLIC_URL}/mcp/00000000-0000-4000-8000-0000000000bb`;

describe.skipIf(databaseUrl() === null)('consent rows', () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await authHarness();
  });
  afterAll(async () => {
    await h?.close();
  });

  /** A person and a client of their own, so every test starts with no rows. */
  async function personAndClient(): Promise<{ userId: string; clientId: string }> {
    const userId = `u-${randomUUID()}`;
    const clientId = `https://client.example/${randomUUID()}.json`;
    await h.t.system.insert(schema.authUser).values({
      id: userId,
      name: 'Consenting person',
      email: `${userId}@example.com`,
    });
    await h.t.system.insert(schema.oauthClient).values({ id: `c-${randomUUID()}`, clientId });
    return { userId, clientId };
  }

  async function rowsCovering(input: { userId: string; clientId: string }, resource: string) {
    const rows = await h.t.system
      .select({ id: schema.oauthConsent.id, resources: schema.oauthConsent.resources })
      .from(schema.oauthConsent)
      .where(
        and(
          eq(schema.oauthConsent.clientId, input.clientId),
          eq(schema.oauthConsent.userId, input.userId),
        ),
      );
    return rows.filter((row) => (row.resources ?? []).includes(resource));
  }

  it('revokes only the selected workspace from historical multi-resource grants', async () => {
    const who = await personAndClient();
    const refreshId = randomUUID();
    const accessId = randomUUID();
    const common = {
      ...who,
      resources: [A, B],
      scopes: ['read'],
      expiresAt: new Date(Date.now() + 60_000),
    };
    await h.t.system.insert(schema.oauthConsent).values({ id: randomUUID(), ...common });
    await h.t.system
      .insert(schema.oauthRefreshToken)
      .values({ id: refreshId, token: randomUUID(), ...common });
    await h.t.system
      .insert(schema.oauthAccessToken)
      .values({ id: accessId, token: randomUUID(), refreshId, ...common });
    const revoke = (resource: string) =>
      revokeConnector(h.auth, {
        ...who,
        publicUrl: PUBLIC_URL,
        workspaceId: resource.split('/').at(-1) as string,
      });
    expect((await revoke(A)).revoked).toBe(2);
    expect(await consentScopes(h.auth, { ...who, resource: A })).toBeNull();
    expect(await consentScopes(h.auth, { ...who, resource: B })).toEqual(['read']);
    for (const [table, id] of [
      [schema.oauthRefreshToken, refreshId],
      [schema.oauthAccessToken, accessId],
    ] as const) {
      const [row] = await h.t.system
        .select({ resources: table.resources, revoked: table.revoked })
        .from(table)
        .where(eq(table.id, id));
      expect(row).toEqual({ resources: [B], revoked: null });
    }
    expect((await revoke(A)).revoked).toBe(0);
    expect((await revoke(B)).revoked).toBe(2);
    expect(await consentScopes(h.auth, { ...who, resource: B })).toBeNull();
    const [refresh] = await h.t.system
      .select()
      .from(schema.oauthRefreshToken)
      .where(eq(schema.oauthRefreshToken.id, refreshId));
    expect(refresh?.revoked).toBeInstanceOf(Date);
  });

  it('disconnects one connector of a client that holds several in one workspace', async () => {
    // Claude.ai uses one client id for every connector: Datum's own MCP and a
    // gateway added beside it are two consents for one (client, person).
    const who = await personAndClient();
    const gateway = `${A}/gateway/notion~${randomUUID()}.1`;
    const neighbour = `${B}/gateway/notion`;
    const expiresAt = new Date(Date.now() + 60_000);
    const tokens: Record<string, string> = {};
    for (const resources of [[A], [gateway], [neighbour]]) {
      const key = resources[0] as string;
      const refreshId = randomUUID();
      tokens[key] = refreshId;
      const common = { ...who, resources, scopes: ['read'], expiresAt };
      await h.t.system.insert(schema.oauthConsent).values({ id: randomUUID(), ...common });
      await h.t.system
        .insert(schema.oauthRefreshToken)
        .values({ id: refreshId, token: randomUUID(), ...common });
    }
    const workspaceId = A.split('/').at(-1) as string;
    const revoke = (only: { workspace: boolean; gateways: string[] }) =>
      revokeConnector(h.auth, { ...who, publicUrl: PUBLIC_URL, workspaceId, only });
    const revokedAt = async (key: string) => {
      const [row] = await h.t.system
        .select({ revoked: schema.oauthRefreshToken.revoked })
        .from(schema.oauthRefreshToken)
        .where(eq(schema.oauthRefreshToken.id, tokens[key] as string));
      return row?.revoked ?? null;
    };

    expect((await revoke({ workspace: false, gateways: ['notion'] })).revoked).toBe(2);
    expect(await rowsCovering(who, gateway)).toEqual([]);
    expect(await revokedAt(gateway)).toBeInstanceOf(Date);
    // The Datum MCP connector is untouched, and so is B's gateway of the same name.
    expect(await consentScopes(h.auth, { ...who, resource: A })).toEqual(['read']);
    expect(await revokedAt(A)).toBeNull();
    expect(await rowsCovering(who, neighbour)).toHaveLength(1);
    expect(await revokedAt(neighbour)).toBeNull();

    expect((await revoke({ workspace: false, gateways: [] })).revoked).toBe(0);
    expect((await revoke({ workspace: true, gateways: [] })).revoked).toBe(2);
    expect(await consentScopes(h.auth, { ...who, resource: A })).toBeNull();
    expect(await rowsCovering(who, neighbour)).toHaveLength(1);
  });

  it('attributes renewals and disconnects the selected generation of a rotated gateway', async () => {
    const who = await personAndClient();
    const workspaceId = await h.workspace('Rotated gateway');
    await h.joinWorkspace(`${who.userId}@example.com`, workspaceId);
    const workspace = `${PUBLIC_URL}/mcp/${workspaceId}`;
    const original = `${workspace}/gateway/notion~${randomUUID()}`;
    const current = `${original}.1`;
    const oldGrant = randomUUID();
    const newGrant = randomUUID();
    const rootGrant = randomUUID();
    const common = { ...who, scopes: ['read'] };
    await h.t.system.insert(schema.oauthConsent).values([
      { ...common, id: oldGrant, resources: [original, B] },
      { ...common, id: newGrant, resources: [current] },
      { ...common, id: rootGrant, resources: [workspace] },
    ]);
    const day = 24 * 60 * 60 * 1000;
    const oldRenewal = new Date(Date.now() - 2 * day);
    const newRenewal = new Date(Date.now() - day);
    const expiresAt = new Date(Date.now() + 365 * day);
    for (const token of [
      { referenceId: null, resources: [original, B], createdAt: oldRenewal },
      { referenceId: newGrant, resources: [current], createdAt: newRenewal },
    ])
      await h.t.system.insert(schema.oauthRefreshToken).values({
        ...common,
        ...token,
        expiresAt,
        id: randomUUID(),
        token: randomUUID(),
      });
    const rows = await listConnectors(h.auth, {
      publicUrl: PUBLIC_URL,
      workspaceId,
      role: 'member',
      viewerId: who.userId,
    });
    expect(new Map(rows.map((row) => [row.grantId, row.lastRenewedAt]))).toEqual(
      new Map([
        [oldGrant, oldRenewal],
        [newGrant, newRenewal],
        [rootGrant, null],
      ]),
    );
    const revoke = (grantId: string) =>
      revokeConnector(h.auth, {
        ...who,
        publicUrl: PUBLIC_URL,
        workspaceId,
        only: { grantId },
      });
    // Consents for the identical audience disconnect together, even when a
    // historical duplicate exists. The same slug on a new generation survives.
    await h.t.system.insert(schema.oauthConsent).values({
      ...common,
      id: randomUUID(),
      resources: [original],
    });
    expect(await revoke(oldGrant)).toEqual({ revoked: 3 });
    expect(await revoke(oldGrant)).toEqual({ revoked: 0 });
    expect(await rowsCovering(who, original)).toHaveLength(0);
    for (const audience of [B, workspace, current])
      expect(await rowsCovering(who, audience)).toHaveLength(1);
    const remaining = await h.t.system
      .select({
        resources: schema.oauthRefreshToken.resources,
        revoked: schema.oauthRefreshToken.revoked,
      })
      .from(schema.oauthRefreshToken)
      .where(eq(schema.oauthRefreshToken.userId, who.userId));
    expect(remaining).toEqual(
      expect.arrayContaining([
        { resources: [B], revoked: null },
        { resources: [current], revoked: null },
      ]),
    );
  });

  it('cannot restore a resource revoked between cleanup reading and writing a legacy row', async () => {
    const who = await personAndClient();
    const legacyId = `legacy-${randomUUID()}`;
    await h.t.system.insert(schema.oauthConsent).values([
      {
        id: legacyId,
        ...who,
        resources: [A, B],
        scopes: ['read'],
        updatedAt: new Date(Date.now() - 60_000),
        createdAt: new Date(Date.now() - 60_000),
      },
      { id: `exact-${randomUUID()}`, ...who, resources: [B], scopes: ['read', 'write'] },
    ]);
    // Pause exactly after the cleanup's snapshot read. A real revocation
    // narrows the shared row before cleanup can acquire its write lock.
    const read = vi.spyOn(h.auth.db, 'select').mockImplementationOnce((() => ({
      from: () => ({
        where: async () => {
          const rows = await consentSnapshot(h.auth, who);
          await revokeConnector(h.auth, {
            ...who,
            publicUrl: PUBLIC_URL,
            workspaceId: A.split('/').at(-1) as string,
          });
          return rows;
        },
      }),
    })) as unknown as typeof h.auth.db.select);
    try {
      await keepOtherWorkspaceConsents(h.auth, { ...who, resources: [B] });
    } finally {
      read.mockRestore();
    }
    expect(await consentScopes(h.auth, { ...who, resource: A })).toBeNull();
    expect(await consentScopes(h.auth, { ...who, resource: B })).toEqual(['read', 'write']);
    expect((await consentSnapshot(h.auth, who)).some((row) => row.id === legacyId)).toBe(false);
  });

  it('keeps a re-consent to one workspace that races a first consent to another (A-L1)', async () => {
    const who = await personAndClient();
    const rowA = `consent-a-${randomUUID()}`;
    await h.t.system.insert(schema.oauthConsent).values({
      id: rowA,
      ...who,
      resources: [A],
      scopes: ['read'],
      createdAt: new Date(Date.now() - 60_000),
      updatedAt: new Date(Date.now() - 60_000),
    });
    // The provider updates A's row in place, scopes only…
    await h.t.system
      .update(schema.oauthConsent)
      .set({ scopes: ['read', 'write'], updatedAt: new Date() })
      .where(eq(schema.oauthConsent.id, rowA));
    // …while tab 2's consent POST for B creates B's first row.
    await h.t.system.insert(schema.oauthConsent).values({
      id: `consent-b-${randomUUID()}`,
      ...who,
      resources: [B],
      scopes: ['read'],
    });
    await keepOtherWorkspaceConsents(h.auth, { ...who, resources: [A] });

    // B's concurrent insert must not make cleanup discard A's decision.
    expect(await consentScopes(h.auth, { ...who, resource: A })).toEqual(['read', 'write']);
    expect(await consentScopes(h.auth, { ...who, resource: B })).toEqual(['read']);
  });

  it('reads the newest of two grants to one workspace, not whichever comes first (A-L2)', async () => {
    const who = await personAndClient();
    // The older, wider grant goes in first, so an unordered read finds it first.
    await h.t.system.insert(schema.oauthConsent).values({
      id: `consent-wide-${randomUUID()}`,
      ...who,
      resources: [A],
      scopes: ['read', 'write', 'admin'],
      createdAt: new Date(Date.now() - 120_000),
      updatedAt: new Date(Date.now() - 120_000),
    });
    await h.t.system.insert(schema.oauthConsent).values({
      id: `consent-narrow-${randomUUID()}`,
      ...who,
      resources: [A],
      scopes: ['read'],
    });
    expect(await consentScopes(h.auth, { ...who, resource: A })).toEqual(['read']);
  });

  it('collapses an older duplicate when a decision narrows the newest grant (A-L2)', async () => {
    const who = await personAndClient();
    const older = `consent-older-${randomUUID()}`;
    const newer = `consent-newer-${randomUUID()}`;
    await h.t.system.insert(schema.oauthConsent).values([
      {
        id: older,
        ...who,
        resources: [A],
        scopes: ['read', 'write', 'admin'],
        createdAt: new Date(Date.now() - 120_000),
        updatedAt: new Date(Date.now() - 120_000),
      },
      {
        id: newer,
        ...who,
        resources: [A],
        scopes: ['read', 'write', 'admin'],
        createdAt: new Date(Date.now() - 60_000),
        updatedAt: new Date(Date.now() - 60_000),
      },
      { id: `consent-b-${randomUUID()}`, ...who, resources: [B], scopes: ['read'] },
    ]);
    // The provider finds the newest covering row and narrows it in place.
    await h.t.system
      .update(schema.oauthConsent)
      .set({ scopes: ['read'], updatedAt: new Date() })
      .where(eq(schema.oauthConsent.id, newer));
    await keepOtherWorkspaceConsents(h.auth, { ...who, resources: [A] });

    expect((await rowsCovering(who, A)).map((row) => row.id)).toEqual([newer]);
    expect(await consentScopes(h.auth, { ...who, resource: A })).toEqual(['read']);
    // The other workspace's grant is not this decision's business.
    expect(await consentScopes(h.auth, { ...who, resource: B })).toEqual(['read']);
  });

  it('collapses the second row a double-clicked Allow creates (A-L2)', async () => {
    const who = await personAndClient();
    // Both POSTs snapshot an empty table, find no row, and each create one.
    const before = await consentSnapshot(h.auth, who);
    expect(before).toEqual([]);
    const first = `consent-first-${randomUUID()}`;
    const second = `consent-second-${randomUUID()}`;
    await h.t.system.insert(schema.oauthConsent).values([
      {
        id: first,
        ...who,
        resources: [A],
        scopes: ['read', 'write'],
        createdAt: new Date(Date.now() - 1000),
        updatedAt: new Date(Date.now() - 1000),
      },
      { id: second, ...who, resources: [A], scopes: ['read', 'write'] },
    ]);
    await keepOtherWorkspaceConsents(h.auth, { ...who, resources: [A] });
    await keepOtherWorkspaceConsents(h.auth, { ...who, resources: [A] });

    expect((await rowsCovering(who, A)).map((row) => row.id)).toEqual([second]);
  });
});
