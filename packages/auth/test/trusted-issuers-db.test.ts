import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { trustedIssuerAccess } from '../src/trusted-issuers.js';
import { type AuthHarness, authHarness, databaseUrl } from './harness.js';

const issuer = 'https://idp.example.com';
const key = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' });
const fetcher = vi.fn<typeof fetch>(async (url) =>
  Response.json(
    String(url).endsWith('/jwks') ? { keys: [key] } : { issuer, jwks_uri: `${issuer}/jwks` },
  ),
);
const input = {
  issuer,
  allowedGrants: ['jwt_bearer', 'token_exchange'] as ['jwt_bearer', 'token_exchange'],
};

describe.skipIf(databaseUrl() === null)('trusted issuer management with Postgres', () => {
  let h: AuthHarness;
  let ownerId: string;
  beforeAll(async () => {
    h = await authHarness();
    ownerId = randomUUID();
    await h.auth.db.insert(schema.authUser).values({
      id: ownerId,
      name: 'Owner',
      email: 'owner@trust.example.com',
      emailVerified: true,
    });
  });
  afterAll(async () => {
    await h?.close();
  });
  async function workspace() {
    const workspaceId = await h.workspace(`Issuer ${randomUUID()}`);
    await h.auth.db
      .insert(schema.authMember)
      .values({ id: randomUUID(), organizationId: workspaceId, userId: ownerId, role: 'owner' });
    const access = (extra = {}) =>
      trustedIssuerAccess(
        h.auth,
        h.t.db,
        { workspaceId, userId: ownerId, ...extra },
        { fetch: fetcher },
      );
    return { workspaceId, access };
  }

  it('scopes every operation, rejects duplicate trust, and persists audit rows for the real owner', async () => {
    const a = await workspace();
    const b = await workspace();
    const first = await a.access().add(input);
    await expect(a.access().add(input)).rejects.toMatchObject({ code: 'CONFLICT' });
    const second = await b.access().add(input);
    expect((await a.access().list()).map((row) => row.id)).toEqual([first.id]);
    expect((await b.access().list()).map((row) => row.id)).toEqual([second.id]);
    for (const operation of [
      () => b.access().enable(first.id),
      () => b.access().disable(first.id),
      () => b.access().remove(first.id),
    ])
      await expect(operation()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect((await a.access().enable(first.id)).enabled).toBe(true);
    expect((await a.access().disable(first.id)).enabled).toBe(false);
    await a.access().remove(first.id);
    expect(await a.access().list()).toEqual([]);
    const audit = await h.t.db.tenant(a.workspaceId, (tx) =>
      tx.select().from(schema.auditEvents).orderBy(schema.auditEvents.createdAt),
    );
    expect(audit.map((row) => row.action)).toEqual([
      'idp.add_trusted_issuer',
      'idp.enable_trusted_issuer',
      'idp.disable_trusted_issuer',
      'idp.remove_trusted_issuer',
    ]);
    expect(audit.every((row) => row.actorType === 'user' && row.actorId === ownerId)).toBe(true);
    expect(audit.every((row) => row.subjects.trustedIssuerId === first.id)).toBe(true);
    expect(JSON.stringify(audit)).not.toContain(issuer);
  });

  it('refuses another workspace owner and a demoted owner', async () => {
    const a = await workspace();
    const stranger = randomUUID();
    await h.auth.db
      .insert(schema.authUser)
      .values({ id: stranger, name: 'Stranger', email: `${stranger}@example.com` });
    const elsewhere = await h.workspace(`Elsewhere ${randomUUID()}`);
    await h.auth.db
      .insert(schema.authMember)
      .values({ id: randomUUID(), organizationId: elsewhere, userId: stranger, role: 'owner' });
    await expect(a.access({ userId: stranger }).add(input)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await h.auth.db
      .update(schema.authMember)
      .set({ role: 'member' })
      .where(
        and(
          eq(schema.authMember.organizationId, a.workspaceId),
          eq(schema.authMember.userId, ownerId),
        ),
      );
    await expect(a.access().list()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(a.access().add(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('rolls dry-run mutations back without audit rows and never reuses removed trust ids', async () => {
    const a = await workspace();
    const preview = await a.access({ dryRun: true }).add(input);
    expect(preview.issuer).toBe(issuer);
    expect(await a.access().list()).toEqual([]);
    const first = await a.access().add(input);
    await a.access({ dryRun: true }).enable(first.id);
    expect((await a.access().list())[0]?.enabled).toBe(false);
    await a.access({ dryRun: true }).remove(first.id);
    expect(await a.access().list()).toHaveLength(1);
    const audit = await h.t.db.tenant(a.workspaceId, (tx) => tx.select().from(schema.auditEvents));
    expect(audit).toHaveLength(1);
    await a.access().remove(first.id);
    expect((await a.access().add(input)).id).not.toBe(first.id);
  });

  it('copies this workspace OIDC issuer without decrypting or inheriting SSO configuration', async () => {
    const a = await workspace();
    await h.auth.db.insert(schema.authSsoProvider).values({
      id: randomUUID(),
      providerId: randomUUID(),
      organizationId: a.workspaceId,
      issuer,
      domain: 'trust.example.com',
      domainVerified: true,
      enabled: true,
      oidcConfig: JSON.stringify({ clientSecret: 'deliberately-not-decryptable' }),
    });
    const copied = await a.access().copyFromSsoProvider({ allowedGrants: ['token_exchange'] });
    expect(copied).toMatchObject({
      issuer,
      jwksUri: `${issuer}/jwks`,
      enabled: false,
      allowedGrants: ['token_exchange'],
    });
    const b = await workspace();
    await expect(
      b.access().copyFromSsoProvider({ allowedGrants: ['jwt_bearer'] }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('updates policies without disabling trust, scopes updates, and rolls previews back', async () => {
    const a = await workspace();
    const b = await workspace();
    const trust = await a.access().add({ ...input, enabled: true });
    await expect(b.access().update(trust.id, { enabled: false })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await a
      .access({ dryRun: true })
      .update(trust.id, { acceptedAudiences: ['preview'], enabled: false });
    expect((await a.access().list())[0]).toMatchObject({
      enabled: true,
      acceptedAudiences: [h.auth.publicUrl.replace(/\/$/, '')],
    });
    expect(
      await a.access().update(trust.id, {
        acceptedAudiences: ['new-audience'],
        allowedGrants: ['token_exchange'],
      }),
    ).toMatchObject({
      enabled: true,
      acceptedAudiences: ['new-audience'],
      allowedGrants: ['token_exchange'],
    });
    const audit = await h.t.db.tenant(a.workspaceId, (tx) => tx.select().from(schema.auditEvents));
    expect(audit.map((row) => row.action).sort()).toEqual([
      'idp.add_trusted_issuer',
      'idp.update_trusted_issuer',
    ]);
  });

  it('keeps the doctor/ops auth allowlist boundary: exactly AUTH_TABLES, no tenant reads', async () => {
    const result = await h.auth.db.execute<{ relname: string }>(sql`
      select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r' and has_table_privilege(current_user, c.oid, 'SELECT')
    `);
    expect(result.rows.map((row) => row.relname).sort()).toEqual([...schema.AUTH_TABLES].sort());
    await expect(h.auth.db.select().from(schema.auditEvents)).rejects.toThrow();
  });
});
