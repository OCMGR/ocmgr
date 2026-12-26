import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { schema } from '@ocmgr/db';
import { directContext, TOOL_DEFINITIONS } from '@ocmgr/mcp';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedConnection, seedIdentity } from '../../../packages/db/test/harness.js';
import { exemptToolCall } from '../src/mcp.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';
import { OAuthClient, pkce } from './oauth-client.js';
import { CIMD_ORIGIN, type OAuthHarness, oauthHarness } from './oauth-harness.js';

it('keeps exports available on a read-only hosted instance to callers with write scope', () => {
  expect(exemptToolCall({ method: 'tools/call', params: { name: 'export_members' } })).toBe(true);
});

describe.skipIf(databaseUrl() === null)('scoped member exports', () => {
  let h: ApiHarness;
  let dir: string;
  let viewer: string[];
  let writer: string[];
  const email = 'export.person@example.com';
  const receipts = () =>
    h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.action, 'member.emails_revealed')),
    );
  const rpc = (token: string, format: 'csv' | 'json') =>
    h.request(`/mcp/${h.workspaceId}`, {
      method: 'POST',
      token,
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'export_members', arguments: { format } },
      }),
    });
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'member-export-'));
    h = await apiHarness({ auth: true, exportDir: dir, inlineExportBytes: 2_000_000 });
    if (!h.signIn) throw new Error('Missing auth fixture');
    viewer = await h.signIn('export-viewer@example.com', { role: 'viewer' });
    writer = await h.signIn('export-writer@example.com', { role: 'member' });
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      const connection = await seedConnection(tx);
      // More than one page proves the receipt remains one row for the call.
      for (let i = 0; i < 501; i++) {
        const identity = await seedIdentity(tx, connection, { externalId: `${i}:${email}` });
        await tx.insert(schema.memberProfiles).values({
          memberId: identity.memberId,
          attrs: { name: 'Export Person', email: [email] },
        });
      }
    });
  });
  afterAll(async () => {
    await h?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });
  it('does not create an export or disclosure receipt for HEAD', async () => {
    const before = await receipts();
    const response = await h.request('/v1/export', { method: 'HEAD', cookies: writer });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET');
    expect(await receipts()).toEqual(before);
    expect(await readdir(dir)).toEqual([]);
  });
  it.each(['csv', 'json'] as const)(
    'refuses read keys and viewers before a %s export',
    async (format) => {
      const before = (await receipts()).length;
      for (const caller of [{ token: h.readToken }, { cookies: viewer }]) {
        const response = await h.request(`/v1/export?format=${format}&download=1`, caller);
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
      }
      const mcp = await rpc(h.readToken, format);
      expect(mcp.status).toBe(403);
      expect(mcp.headers.get('www-authenticate')).toContain('scope="write"');
      expect((await receipts()).length).toBe(before);
      expect(await readdir(dir)).toEqual([]);
    },
  );
  it.each(['csv', 'json'] as const)(
    'audits each permitted %s export once across pages and surfaces',
    async (format) => {
      for (const surface of ['rest', 'web', 'mcp'] as const) {
        const before = await receipts();
        const response =
          surface === 'mcp'
            ? await rpc(h.token, format)
            : await h.request(
                `/v1/export?format=${format}`,
                surface === 'web' ? { cookies: writer } : {},
              );
        expect(response.status).toBe(200);
        const body = await response.json();
        const result = TOOL_DEFINITIONS.export_members.output.parse(
          surface === 'mcp'
            ? (body as { result: { structuredContent: unknown } }).result.structuredContent
            : body,
        );
        if (result.content === undefined) throw new Error('Expected inline export');
        expect(result.members).toBe(501);
        expect(result.content).toContain(email);
        if (format === 'json') {
          const member = JSON.parse(result.content).members[0];
          expect(member.attrs.email).toEqual([email]);
          expect(member.identities[0].externalId).toContain(email);
        }
        const added = (await receipts()).filter((r) => !before.some((old) => old.id === r.id));
        expect(added).toHaveLength(1);
        expect(added[0]).toMatchObject({
          subjects: { memberCount: 501 },
          after: { surface },
          actorType: surface === 'web' ? 'user' : 'api',
          actorId: expect.any(String),
        });
        expect(JSON.stringify(added)).not.toContain(email);
      }
    },
  );
  it('audits a spilled export and refuses disclosure when the receipt cannot commit', async () => {
    const ctx = {
      ...directContext({ db: h.t.db, workspaceId: h.workspaceId, writeEnabled: true }),
      inlineExportBytes: 1,
      exportDir: dir,
    };
    const before = (await receipts()).length;
    const result = await TOOL_DEFINITIONS.export_members.handler(ctx, { format: 'json' });
    expect(result.path).toBeDefined();
    expect(await readFile(result.path as string, 'utf8')).toContain(email);
    expect((await receipts()).length).toBe(before + 1);
    await rm(result.path as string);
    await h.t.superuser.query(`create function refuse_export_audit() returns trigger language plpgsql as $$
      begin if NEW.action = 'member.emails_revealed' then raise exception 'audit unavailable'; end if;
      return NEW; end $$;
      create trigger refuse_export_audit before insert on audit_events
      for each row execute function refuse_export_audit()`);
    try {
      for (const inlineExportBytes of [1, 2_000_000]) {
        await expect(
          TOOL_DEFINITIONS.export_members.handler(
            { ...ctx, inlineExportBytes },
            { format: 'json' },
          ),
        ).rejects.toThrow();
        expect(await readdir(dir)).toEqual([]);
      }
      expect((await receipts()).length).toBe(before + 1);
    } finally {
      await h.t.superuser.query(
        'drop trigger refuse_export_audit on audit_events; drop function refuse_export_audit()',
      );
    }
  });
});

describe.skipIf(databaseUrl() === null)('member export OAuth scopes', () => {
  let h: OAuthHarness;
  beforeAll(async () => {
    h = await oauthHarness();
  });
  afterAll(async () => {
    await h?.close();
  });
  it.each(['viewer', 'member'] as const)('refuses a read-scoped %s agent', async (role) => {
    const cookies = await h.signIn(`export-${role}@example.com`, { role });
    const redirect = 'http://127.0.0.1:8765/callback';
    const clientId = `${CIMD_ORIGIN}/export-${role}.json`;
    h.publish(`/export-${role}.json`, {
      client_id: clientId,
      client_name: 'Export scope fixture',
      redirect_uris: [redirect],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code'],
      response_types: ['code'],
      scope: 'read',
    });
    const client = new OAuthClient(h.resource, redirect);
    client.clientId = clientId;
    client.useCookies(cookies);
    const { server } = await client.discover();
    const proof = pkce();
    const grant = await client.authorize(server, {
      resource: h.resource,
      scope: 'read',
      challenge: proof.challenge,
    });
    const token = await client.token(server, {
      grant_type: 'authorization_code',
      code: grant.url.searchParams.get('code') as string,
      redirect_uri: redirect,
      code_verifier: proof.verifier,
      resource: h.resource,
    });
    expect(token.status).toBe(200);
    for (const format of ['csv', 'json']) {
      const response = await fetch(h.resource, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${token.body.access_token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'export_members', arguments: { format } },
        }),
      });
      expect(response.status).toBe(403);
      expect(response.headers.get('www-authenticate')).toContain('scope="write"');
    }
  });
});
