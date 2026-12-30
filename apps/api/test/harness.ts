/**
 * A running app over a real database, driven with `app.request()`.
 *
 * No socket: Hono's `fetch` is the app, so a test is a function call and the
 * whole suite runs in the time it takes Postgres to answer. `startServer` is
 * exercised separately in `serve.test.ts`, which is the only place a port is
 * worth binding.
 */

import { randomUUID } from 'node:crypto';
import { createAuth, createAuthPool, type MagicLink, type OcmgrAuth } from '@ocmgr/auth';
import {
  type ApiScope,
  createApiKey,
  createHostingWriter,
  needsWorkspaceFactor,
  schema,
} from '@ocmgr/db';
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
import { RateLimiter, type RateLimitPolicy } from '../src/rate-limit.js';
import type { TrustPolicy } from '../src/trusted-proxy.js';
import type { ServerDeps } from '../src/types.js';

export { databaseUrl } from '../../../packages/db/test/harness.js';

export interface ApiHarness {
  t: TestDatabase;
  workspaceId: string;
  /** A `read,write` key. */
  token: string;
  adminToken: string;
  readToken: string;
  limiter: RateLimiter;
  request(path: string, init?: Call): Promise<Response>;
  json<T = unknown>(path: string, init?: Call): Promise<T>;
  /** Better Auth when requested; absent by default for API-key-only suites. */
  auth?: OcmgrAuth;
  /**
   * Sign somebody in and return the cookie jar for their browser: a magic link
   * requested and followed, exactly as `packages/auth`'s own e2e does it.
   * `workspaceId` makes them a member of that workspace first.
   */
  signIn?(
    email: string,
    options?: { workspaceId?: string; role?: 'owner' | 'member' | 'viewer' },
  ): Promise<string[]>;
  /** A second workspace with an organisation, for the cross-tenant tests. */
  workspace?(name: string): Promise<string>;
  close(): Promise<void>;
}

/**
 * One request. `token` is a bearer credential, `cookies` a browser's jar; both
 * absent means the harness's default read/write key, and `token: null` with no
 * cookies means an anonymous caller.
 */
export interface Call extends RequestInit {
  token?: string | null;
  cookies?: string[];
  /**
   * The `Origin` header. Defaults to this instance's own, which is what a
   * browser on the app sends; `null` omits it, as `curl` does. The CSRF tests
   * are the only callers that pass either.
   */
  origin?: string | null;
}

export const PUBLIC_URL = 'https://ocmgr.test';

export interface HarnessOptions {
  oauthRelay?: ServerDeps['oauthRelay'];
  eventsClient?: ServerDeps['eventsClient'];
  enqueueInbound?: ServerDeps['enqueueInbound'];
  enqueueSinkBackfill?: ServerDeps['enqueueSinkBackfill'];
  relabel?: ServerDeps['relabel'];
  enqueueLinkIcons?: ServerDeps['enqueueLinkIcons'];
  enqueueSegmentRefresh?: ServerDeps['enqueueSegmentRefresh'];
  rateLimit?: RateLimitPolicy;
  now?: () => Date;
  /** Collect the structured request log; see `security.test.ts`. */
  requestLog?: ServerDeps['requestLog'];
  /**
   * Stand in for the database, for the failures a real one will not perform on
   * demand. The workspace and the keys are still minted against the real one,
   * so `request()` works as usual up to the point the fake is asked anything.
   */
  db?: ServerDeps['db'];
  /** Serve a built SPA from this directory, as `ocmgr serve` does. */
  webRoot?: string;
  /**
   * Give the app a real Better Auth over the same database, so cookies are a
   * credential. Off by default: a suite about API keys should be driving the
   * app an API-key-only deployment runs.
   */
  auth?: boolean;
  /**
   * What is in front of the app (ADR 0024). Absent means nothing is, which is
   * what every suite but `trusted-proxy-app.test.ts` wants: `app.request()` has
   * no socket, so with nothing trusted there is no client address at all and
   * the unauthenticated bucket is the single shared one those suites assert on.
   */
  trustProxy?: TrustPolicy;
  /**
   * A hosted instance: the read-only gate, the pause and the control plane's
   * `POST /webhooks/control/hosting`. Absent by default, as on a self-hosted
   * install. The gate asks the database on every request here, so a test sees a
   * new state at once.
   */
  hosted?: boolean;
  /** The secret that signs control plane messages. */
  controlSecret?: string;
  /**
   * The inline cap on an export, and where an explicitly downloaded export is
   * spooled before the response unlinks it. Both are `ocmgr serve` options.
   */
  inlineExportBytes?: number;
  exportDir?: string;
  importRoot?: string;
}

export async function apiHarness(options: HarnessOptions = {}): Promise<ApiHarness> {
  const t = await freshDatabase();
  const workspaceId = await seedWorkspace(t.system, `api-${Date.now()}`);
  const mint = (name: string, scopes: ApiScope[]) =>
    t.db.tenant(workspaceId, (tx) =>
      createApiKey(tx, { name, scopes, createdBy: { type: 'user' } }),
    );
  const write = await mint('rw', ['read', 'write']);
  const admin = await mint('admin', ['admin']);
  const read = await mint('ro', ['read']);
  const limiter = new RateLimiter(options.rateLimit);

  let authPool: pg.Pool | undefined;
  let auth: OcmgrAuth | undefined;
  const links: MagicLink[] = [];
  if (options.auth === true) {
    authPool = createAuthPool(t.url);
    auth = createAuth({
      pool: authPool,
      needsWorkspaceFactor: needsWorkspaceFactor.bind(null, t.db),
      secret: `test-secret-${randomUUID()}`,
      publicUrl: PUBLIC_URL,
      // Off here for the reason `packages/auth/test/harness.ts` gives: the
      // library's memory buckets are process-wide, so a suite that signs six
      // people in would start failing because of the suite before it.
      // `packages/auth/test/rate-limit.test.ts` exercises it with it on.
      rateLimit: false,
      createWorkspace: (input) => seedAdditionalWorkspace(t, { ...input, origin: 'served' }),
      log: () => undefined,
      onMagicLink: (link) => links.push(link),
    });
    // The workspace the keys belong to has to be an organisation too, or there
    // is nothing for a session to be active in.
    await t.system
      .insert(schema.authOrganization)
      .values({ id: workspaceId, name: 'harness', slug: `harness-${workspaceId.slice(0, 8)}` })
      .onConflictDoNothing();
  }

  const app = createApp({
    createWorkspace: (input) =>
      seedAdditionalWorkspace(t, { ...input, origin: 'served' }, process.env),
    db: options.db ?? t.db,
    ...(options.eventsClient ? { eventsClient: options.eventsClient } : {}),
    limiter,
    publicUrl: PUBLIC_URL,
    ...(options.oauthRelay ? { oauthRelay: options.oauthRelay } : {}),
    // Tests sign the same people in many times; production keeps the default budget.
    signInEmailRateLimit: { limit: 100_000, intervalSeconds: 3600 },
    ...(auth !== undefined ? { auth } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.requestLog !== undefined ? { requestLog: options.requestLog } : {}),
    ...(options.webRoot !== undefined ? { webRoot: options.webRoot } : {}),
    ...(options.trustProxy !== undefined ? { trustProxy: options.trustProxy } : {}),
    ...(options.hosted === true
      ? { hosted: true, hostingWriter: createHostingWriter(t.pool), hostingCacheMs: 0 }
      : {}),
    ...(options.controlSecret !== undefined ? { controlSecret: options.controlSecret } : {}),
    ...(options.enqueueSinkBackfill ? { enqueueSinkBackfill: options.enqueueSinkBackfill } : {}),
    ...(options.relabel ? { relabel: options.relabel } : {}),
    ...(options.enqueueInbound ? { enqueueInbound: options.enqueueInbound } : {}),
    ...(options.enqueueLinkIcons ? { enqueueLinkIcons: options.enqueueLinkIcons } : {}),
    ...(options.enqueueSegmentRefresh
      ? { enqueueSegmentRefresh: options.enqueueSegmentRefresh }
      : {}),
    ...(options.inlineExportBytes !== undefined
      ? { inlineExportBytes: options.inlineExportBytes }
      : {}),
    ...(options.importRoot !== undefined ? { importRoot: options.importRoot } : {}),
    ...(options.exportDir !== undefined ? { exportDir: options.exportDir } : {}),
  });

  const request = (path: string, init: Call = {}) => {
    const { token, cookies, origin, ...rest } = init;
    const headers = new Headers(rest.headers);
    // A jar and no explicit token means a browser: the default key would make
    // every session assertion pass for the wrong reason.
    const bearer = token === undefined ? (cookies === undefined ? write.token : null) : token;
    if (bearer !== null) headers.set('authorization', `Bearer ${bearer}`);
    if (cookies !== undefined && cookies.length > 0) headers.set('cookie', cookies.join('; '));
    if (rest.body !== undefined && !headers.has('content-type')) {
      headers.set('content-type', 'application/json');
    }
    if (origin !== null) headers.set('origin', origin ?? PUBLIC_URL);
    return Promise.resolve(app.request(`${PUBLIC_URL}${path}`, { ...rest, headers }));
  };

  return {
    t,
    workspaceId,
    token: write.token,
    adminToken: admin.token,
    readToken: read.token,
    limiter,
    request,
    async json<T>(path: string, init?: Call) {
      const res = await request(path, init);
      return (await res.json()) as T;
    },
    ...(auth === undefined
      ? {}
      : {
          auth,
          /**
           * Sign somebody in, as a member of `workspaceId`.
           *
           * Two round trips on purpose. A session takes its active workspace at
           * the moment it is created, so the membership has to exist first —
           * and the membership needs a user id, which only exists once the
           * person has signed in once. The first session is discarded; the
           * second is the one a browser would hold.
           */
          async signIn(
            email: string,
            opts: { workspaceId?: string; role?: 'owner' | 'member' | 'viewer' } = {},
          ) {
            const ws = opts.workspaceId ?? workspaceId;
            const jarFor = async (): Promise<string[]> => {
              const asked = await app.request(`${PUBLIC_URL}/auth/sign-in/magic-link`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', origin: PUBLIC_URL },
                body: JSON.stringify({ email, callbackURL: '/' }),
              });
              if (asked.status !== 200) {
                throw new Error(`sign-in failed: ${asked.status} ${await asked.text()}`);
              }
              const link = links.at(-1);
              if (link === undefined) throw new Error('no magic link was produced');
              const followed = await app.request(link.url, { redirect: 'manual' });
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
            if (user === undefined) throw new Error(`no account for ${email} after sign-in`);
            await t.system
              .insert(schema.authMember)
              .values({
                id: `m-${randomUUID()}`,
                organizationId: ws,
                userId: user.id,
                role: opts.role ?? 'owner',
              })
              .onConflictDoNothing();
            return jarFor();
          },
          workspace: (name: string) => seedWorkspaceWithOrganisation(t.system, name),
        }),
    async close() {
      await auth?.close();
      await authPool?.end();
      await t.close();
    },
  };
}

/** `POST` with a JSON body, the shape almost every compat test needs. */
export const post = (body: unknown, token?: string): RequestInit & { token?: string | null } => ({
  method: 'POST',
  body: JSON.stringify(body),
  ...(token !== undefined ? { token } : {}),
});
