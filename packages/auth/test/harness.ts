/**
 * A real Better Auth over a real Postgres, driven the way a browser drives it.
 *
 * No socket and no mock: `auth.handler(request)` is the whole of `/auth/*`, so
 * a sign-in here is the sign-in that ships. The only thing standing in for the
 * outside world is the mailer, and it stands in by *also* handing us the link
 * rather than by replacing anything — the same `onMagicLink` hook
 * `ocmgr admin user create` uses to print one at a terminal.
 */
import { randomUUID } from 'node:crypto';
import {
  hostingAccess,
  joinDemoWorkspace,
  needsWorkspaceFactor,
  readHostingState,
  schema,
} from '@ocmgr/db';
import { eq } from 'drizzle-orm';
import type pg from 'pg';
import {
  freshDatabase,
  seedAdditionalWorkspace,
  seedWorkspaceWithOrganisation,
  type TestDatabase,
} from '../../db/test/harness.js';
import { createAuth, createAuthPool, type MagicLink } from '../src/config.js';
import { writeScimAudit } from '../src/scim.js';

export { databaseUrl } from '../../db/test/harness.js';

export const PUBLIC_URL = 'https://ocmgr.test';

export interface AuthHarness {
  t: TestDatabase;
  auth: ReturnType<typeof createAuth>;
  pool: pg.Pool;
  /** Every magic link the mailer produced, newest last. */
  links: MagicLink[];
  /** Workspaces created through Better Auth's own organisation route. */
  createdWorkspaces: { id: string; name: string; slug: string }[];
  /** One request at `/auth/...`, with a cookie jar the caller owns. */
  call(
    path: string,
    init?: { method?: string; body?: unknown; cookies?: string[]; origin?: string | null },
  ): Promise<{ status: number; body: unknown; cookies: string[]; location: string | null }>;
  /** Create a workspace and its organisation, as `workspace create` does. */
  workspace(name: string): Promise<string>;
  /**
   * Put an account that already exists into a workspace, the way accepting an
   * invitation or `ocmgr admin user create` does. Returns the user id.
   */
  joinWorkspace(
    email: string,
    workspaceId: string,
    role?: 'owner' | 'member' | 'viewer',
  ): Promise<string>;
  close(): Promise<void>;
}

/** Everything a `Set-Cookie` list contributes to the next request's `Cookie`. */
export function jar(previous: string[], setCookies: string[]): string[] {
  const byName = new Map(previous.map((c) => [c.split('=')[0] as string, c]));
  for (const raw of setCookies) {
    const pair = raw.split(';')[0] ?? '';
    const name = pair.split('=')[0] as string;
    const value = pair.slice(name.length + 1);
    if (value === '' || /expires=Thu, 01 Jan 1970/i.test(raw)) byName.delete(name);
    else byName.set(name, pair);
  }
  return [...byName.values()];
}

export async function authHarness(
  options: {
    workspaceEnv?: NodeJS.ProcessEnv;
    ssoTestTrustedOrigin?: string;
    demo?: boolean;
    smtpUrl?: string;
    github?: boolean;
    slack?: boolean;
    rateLimit?: boolean;
    /** Settings of the database, for a server somebody set up differently. */
    settings?: Readonly<Record<string, string>>;
    log?: (message: string, fields?: Record<string, unknown>) => void;
  } = {},
): Promise<AuthHarness> {
  const t = await freshDatabase(options.settings ? { settings: options.settings } : {});
  const pool = createAuthPool(t.url);
  const links: MagicLink[] = [];
  const createdWorkspaces: { id: string; name: string; slug: string }[] = [];
  const demoWorkspaceId = options.demo
    ? await seedWorkspaceWithOrganisation(t.system, 'Demo')
    : undefined;
  const auth = createAuth({
    onScimAudit: (event) => writeScimAudit(t.db, event),
    pool,
    ssoTestTrustedOrigin: options.ssoTestTrustedOrigin,
    needsWorkspaceFactor: needsWorkspaceFactor.bind(null, t.db),
    ...(options.workspaceEnv?.OCMGR_HOSTED === '1'
      ? {
          hostingAccess: (id: string) =>
            t.db.tenant(id, async (tx) => hostingAccess(await readHostingState(tx))),
        }
      : {}),
    ssoDefaultRole: (workspaceId) =>
      t.db.tenant(workspaceId, async (tx) => {
        const [row] = await tx
          .select({ role: schema.workspaceSettings.ssoDefaultRole })
          .from(schema.workspaceSettings)
          .limit(1);
        return row?.role ?? 'member';
      }),
    demoWorkspaceId,
    joinDemoWorkspace: (workspaceId, userId) => joinDemoWorkspace(t.db, workspaceId, userId),
    secret: `test-secret-${randomUUID()}`,
    publicUrl: PUBLIC_URL,
    ...(options.smtpUrl !== undefined ? { smtpUrl: options.smtpUrl } : {}),
    ...(options.github === true
      ? { github: { clientId: 'gh-client', clientSecret: 'gh-secret' } }
      : {}),
    ...(options.slack ? { slack: { clientId: 'sl-client', clientSecret: 'sl-secret' } } : {}),
    /*
     * Off unless a suite asks for it. Better Auth keeps its memory buckets in
     * one map for the whole process, keyed on the path and a client address it
     * cannot resolve here — so with it on, the twentieth sign-in in a file
     * fails because of the nineteen before it, whichever harness made them.
     * `rate-limit.test.ts` turns it on, alone, in a worker of its own.
     */
    rateLimit: options.rateLimit === true,
    createWorkspace: async (input) => {
      const workspace = await seedAdditionalWorkspace(
        t,
        { ...input, origin: 'served' },
        options.workspaceEnv,
        pool,
      );
      createdWorkspaces.push(workspace);
      return workspace;
    },
    // Silent: the banner is the point of `mailer.test.ts`, not of every sign-in.
    log: options.log ?? (() => undefined),
    onMagicLink: (link) => links.push(link),
  });

  return {
    t,
    auth,
    pool,
    links,
    createdWorkspaces,
    async call(path, init = {}) {
      const url = path.startsWith('http') ? path : `${PUBLIC_URL}${path}`;
      const headers = new Headers();
      if (init.origin !== null) headers.set('origin', init.origin ?? PUBLIC_URL);
      if (init.cookies !== undefined && init.cookies.length > 0) {
        headers.set('cookie', init.cookies.join('; '));
      }
      if (init.body !== undefined) headers.set('content-type', 'application/json');
      const response = await auth.handler(
        new Request(url, {
          method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
          headers,
          ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
          redirect: 'manual',
        }),
      );
      const text = await response.text();
      let body: unknown = text;
      try {
        body = text === '' ? null : JSON.parse(text);
      } catch {
        /* A redirect body, or an HTML error page. The status is what matters. */
      }
      return {
        status: response.status,
        body,
        cookies: response.headers.getSetCookie(),
        location: response.headers.get('location'),
      };
    },
    workspace: (name) => seedWorkspaceWithOrganisation(t.system, name),
    async joinWorkspace(email, workspaceId, role = 'owner') {
      const [user] = await t.system
        .select({ id: schema.authUser.id })
        .from(schema.authUser)
        .where(eq(schema.authUser.email, email));
      if (user === undefined) throw new Error(`no account for ${email}; sign in first`);
      await t.system
        .insert(schema.authMember)
        .values({ id: `m-${randomUUID()}`, organizationId: workspaceId, userId: user.id, role })
        .onConflictDoNothing();
      return user.id;
    },
    async close() {
      await auth.close();
      await pool.end();
      await t.close();
    },
  };
}
