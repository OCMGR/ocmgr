/**
 * An OAuth harness with a real socket, a real port and a real second origin.
 *
 * `test/harness.ts` drives `app.request()`, which is enough for everything that
 * is a function of a request. The OAuth flow is not: the resource server
 * *fetches* the authorization server's JWKS over HTTP to verify a token, and a
 * CIMD client is discovered by fetching a metadata document from the client's
 * own origin. Both are network calls the app makes to somebody else, so both
 * need somebody else to be listening.
 *
 * Two consequences shape everything below.
 *
 * 1. **The public URL is `http://127.0.0.1:<port>`,** which the MCP
 *    specification and `@better-auth/mcp` both allow as the loopback exemption
 *    to "an authorization server is https". So the port has to be known before
 *    the auth instance is built — hence the indirection through `handler`: the
 *    socket is opened first, and the app is attached to it once its own address
 *    is a fact.
 * 2. **The CIMD client cannot live on loopback.** CIMD draft-02 §3 requires a
 *    public-routable https `client_id`, and the plugin enforces it before any
 *    fetch. So the client id is `https://client.ocmgr.test/…` and the
 *    injected `fetchClientMetadataResource` — the seam the plugin provides
 *    precisely because DNS pinning cannot be layered on top of `fetch` — serves
 *    it from a fixture server on 127.0.0.1. The document is real, the fetch is
 *    real, and only the name resolution is ours.
 */
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { createAuth, createAuthPool, type MagicLink, type OcmgrAuth } from '@ocmgr/auth';
import { type ApiScope, createApiKey, needsWorkspaceFactor, schema } from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import type pg from 'pg';
import {
  freshDatabase,
  seedAdditionalWorkspace,
  seedWorkspace,
  seedWorkspaceWithOrganisation,
  type TestDatabase,
} from '../../../packages/db/test/harness.js';
import { createApp } from '../src/app.js';
import { RateLimiter } from '../src/rate-limit.js';
import type { ServerDeps } from '../src/types.js';

/** The origin the CIMD document claims to live at. Never resolved for real. */
export const CIMD_ORIGIN = 'https://client.ocmgr.test';
export const IDP_ORIGIN = 'https://idp.ocmgr.test';

export interface OAuthHarness {
  t: TestDatabase;
  /** `http://127.0.0.1:<port>`; the issuer, and the base of every resource. */
  url: string;
  auth: OcmgrAuth;
  workspaceId: string;
  /** The MCP endpoint for `workspaceId`, and its RFC 8707 resource identifier. */
  resource: string;
  /** A `read,write` API key for `workspaceId`. */
  apiKey: string;
  /** Serve one more document from the fixture origin, at `path`. */
  publish(path: string, document: unknown): void;
  /** Sign somebody in and return their cookie jar. */
  signIn(
    email: string,
    options?: { workspaceId?: string; role?: 'owner' | 'member' | 'viewer' },
  ): Promise<string[]>;
  /** A second workspace with an organisation, for the wrong-audience test. */
  workspace(name: string): Promise<string>;
  mint(name: string, scopes: ApiScope[]): Promise<string>;
  /** What the auth instance logged, in order. */
  logs: { message: string; fields?: Record<string, unknown> | undefined }[];
  close(): Promise<void>;
}

export async function oauthHarness(
  options: {
    secret?: string;
    /** Extra fixture-only origins; all fetches still go to the local fixture server. */
    clientMetadataOrigins?: readonly string[];
    eventsClient?: ServerDeps['eventsClient'];
    requestLog?: ServerDeps['requestLog'];
  } = {},
): Promise<OAuthHarness> {
  const t = await freshDatabase();

  /* The fixture origin: the CIMD documents a client would serve for itself. */
  const documents = new Map<string, unknown>();
  const fixture = createServer((req, res) => {
    const document = documents.get(req.url ?? '');
    if (document === undefined) {
      res.writeHead(404).end('{}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(document));
  });
  await new Promise<void>((resolve) => fixture.listen(0, '127.0.0.1', resolve));
  const fixturePort = (fixture.address() as AddressInfo).port;
  const fixtureBase = `http://127.0.0.1:${fixturePort}`;

  /*
   * The app's own socket, opened before the app exists so the port can be part
   * of the public URL the auth instance is configured with.
   */
  let handler: (request: Request) => Response | Promise<Response> = () =>
    new Response('not ready', { status: 503 });
  const server: Server = await new Promise((resolve) => {
    const s = serve({ fetch: (request) => handler(request), port: 0, hostname: '127.0.0.1' }, () =>
      resolve(s as unknown as Server),
    );
  });
  const port = (server.address() as AddressInfo).port;
  const url = `http://127.0.0.1:${port}`;

  const links: MagicLink[] = [];
  const logs: OAuthHarness['logs'] = [];
  const authPool: pg.Pool = createAuthPool(t.url);
  const auth = createAuth({
    pool: authPool,
    needsWorkspaceFactor: needsWorkspaceFactor.bind(null, t.db),
    secret: options.secret ?? `test-secret-${randomUUID()}`,
    publicUrl: url,
    rateLimit: false,
    createWorkspace: (input) => seedAdditionalWorkspace(t, { ...input, origin: 'served' }),
    log: (message, fields) => {
      logs.push({ message, fields });
    },
    onMagicLink: (link) => links.push(link),
    /**
     * The seam. Everything with the fixture origin's prefix is answered from
     * 127.0.0.1; anything else is refused rather than reaching the network,
     * because a test that quietly makes an outbound request is a test that
     * fails in CI for a reason nobody can see.
     */
    idpAssertionTestFetch: async (input, init) => {
      const requested = String(input);
      if (!requested.startsWith(`${IDP_ORIGIN}/`))
        throw new Error('Unexpected IdP test destination');
      return fetch(`${fixtureBase}${new URL(requested).pathname}`, init);
    },
    fetchClientMetadataResource: async (input, init) => {
      const requested = typeof input === 'string' ? input : input.toString();
      if (
        ![CIMD_ORIGIN, ...(options.clientMetadataOrigins ?? [])].includes(new URL(requested).origin)
      ) {
        throw new Error(`refusing to fetch ${requested} from a test`);
      }
      return fetch(`${fixtureBase}${new URL(requested).pathname}`, init);
    },
  });

  const workspaceId = await seedWorkspace(t.system, `oauth-${Date.now()}`);
  await t.system
    .insert(schema.authOrganization)
    .values({
      id: workspaceId,
      name: 'Harness Community',
      slug: `oauth-${workspaceId.slice(0, 8)}`,
    })
    .onConflictDoNothing();

  const app = createApp({
    createWorkspace: (input) =>
      seedAdditionalWorkspace(t, { ...input, origin: 'served' }, process.env),
    db: t.db,
    auth,
    publicUrl: url,
    limiter: new RateLimiter(),
    // Tests sign the same people in many times; production keeps the default budget.
    signInEmailRateLimit: { limit: 100_000, intervalSeconds: 3600 },
    ...(options.eventsClient ? { eventsClient: options.eventsClient } : {}),
    ...(options.requestLog ? { requestLog: options.requestLog } : {}),
  });
  handler = app.fetch;

  const mint = async (name: string, scopes: ApiScope[]): Promise<string> => {
    const key = await t.db.tenant(workspaceId, (tx) =>
      createApiKey(tx, { name, scopes, createdBy: { type: 'user' } }),
    );
    return key.token;
  };

  return {
    t,
    url,
    auth,
    workspaceId,
    resource: `${url}/mcp/${workspaceId}`,
    logs,
    apiKey: await mint('harness', ['read', 'write']),
    publish(path, document) {
      documents.set(path, document);
    },
    /**
     * Two round trips, for the reason `test/harness.ts` gives: a session takes
     * its active workspace when it is created, so the membership must exist
     * first — and the membership needs a user id, which exists only once the
     * person has signed in once.
     */
    async signIn(email, options = {}) {
      const ws = options.workspaceId ?? workspaceId;
      const jarFor = async (): Promise<string[]> => {
        const asked = await fetch(`${url}/auth/sign-in/magic-link`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: url },
          body: JSON.stringify({ email, callbackURL: '/' }),
        });
        if (!asked.ok) throw new Error(`sign-in failed: ${asked.status} ${await asked.text()}`);
        const link = links.at(-1);
        if (link === undefined) throw new Error('no magic link was produced');
        const followed = await fetch(link.url, { redirect: 'manual' });
        const jar = followed.headers
          .getSetCookie()
          .map((c) => c.split(';')[0] as string)
          .filter((c) => !c.endsWith('='));
        if (jar.length === 0) throw new Error('the magic link set no cookie');
        return jar;
      };
      await jarFor();
      const [user] = await t.system
        .select({ id: schema.authUser.id })
        .from(schema.authUser)
        .where(eq(schema.authUser.email, email));
      if (user === undefined) throw new Error(`no account for ${email}`);
      await t.system
        .insert(schema.authMember)
        .values({
          id: `m-${randomUUID()}`,
          organizationId: ws,
          userId: user.id,
          role: options.role ?? 'owner',
        })
        .onConflictDoNothing();
      return jarFor();
    },
    workspace: (name: string) => seedWorkspaceWithOrganisation(t.system, name),
    mint,
    async close() {
      await new Promise<void>((resolve) => fixture.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await auth.close();
      await authPool.end();
      await t.close();
    },
  };
}
