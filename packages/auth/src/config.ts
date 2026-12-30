/**
 * The Better Auth instance. Library imports stay in this package (ADR 0012).
 *
 * What is configured here, and why each choice is the one it is:
 *
 * - **Magic links, passkeys and configured social/SSO providers.** There
 *   is no password sign-in, so there is no password to store, reset, leak or
 *   rate-limit. The `password` column exists because Better Auth's schema has
 *   it; nothing writes it.
 * - **An organisation is a workspace, by id.** `beforeCreateOrganization` mints
 *   the workspace and organisation together through the injected system path.
 *   The same transaction adds the owner. The adapter returns both committed rows.
 * - **Owner, member and viewer; every other role is refused.** Better Auth
 *   ships `admin` and validates an invitation's role against its own defaults
 *   *unioned* with ours, so passing a role map is not enough on its own:
 *   every hook that can set a role rejects anything outside these three, and the
 *   database has a check constraint besides. A role the principal resolver
 *   cannot map to scopes is worse than no role at all.
 * - **Its own pool, as `ocmgr_auth`.** Better Auth runs before a workspace
 *   is known, so it cannot borrow `db.tenant()`; instead it gets a connection
 *   that can reach the `auth_*` tables and nothing else at all (ADR 0012,
 *   ADR 0009). One misrouted query cannot read a community member, an
 *   observation or a vault key.
 */

import { createHash, randomUUID } from 'node:crypto';
import { cimd } from '@better-auth/cimd';
import type { AuthContext, GenericEndpointContext } from '@better-auth/core';
import { defineRequestState, tryGetCurrentAuthEndpointContext } from '@better-auth/core/context';
import { mcp } from '@better-auth/mcp';
import type { ClientMetadataResourceFetch } from '@better-auth/oauth-provider';
import { sso } from '@better-auth/sso';
import { CreateWorkspaceInput, RequestRefusedError } from '@ocmgr/core';
import {
  AUTH_ROLE,
  HOSTING_HINT,
  type HostingAccess,
  isWorkspaceId,
  ORGANISATION_ROLES,
  type OrganisationRole,
  poolTransaction,
  type SessionFactorEvidence,
  schema,
  tolerateLostConnections,
} from '@ocmgr/db';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { APIError, createAuthMiddleware, getSessionFromCtx } from 'better-auth/api';
import { createDpopReplayStore, type DpopReplayStore } from 'better-auth/oauth2';
import { jwt, magicLink, organization } from 'better-auth/plugins';
import { resolveSigningKey } from 'better-auth/plugins/jwt';
import { defaultAc, memberAc, ownerAc } from 'better-auth/plugins/organization/access';
import type { BetterAuthPlugin } from 'better-auth/types';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { fetchClientMetadataResource } from './cimd-transport.js';
import {
  bindAuthorizationCode,
  findConsentForRequest,
  hasReviewedConsent,
  pruneUnusedClients,
  resourcesOfRequest,
  withRequestedResources,
} from './connectors.js';
import { type AssertionRefusalLogger, enterpriseOAuth } from './enterprise-oauth.js';
import { createFormCsrf } from './form-csrf.js';
import { requireConsentAccess, requireInviterOwner } from './live-access.js';
import { authLogger } from './logger.js';
import { createMailer, type LogFn, type MagicLink } from './mailer.js';
import {
  AS_SCOPES,
  defaultLoopbackApplicationType,
  gatewayRegistrationInResource,
  gatewaySlugInResource,
  mcpResource,
  publicUrlProblem,
  REGISTRATION_DEFAULT_SCOPES,
  REGISTRATION_STEP_UP_SCOPES,
  resourceValues,
  trimSlash,
  workspaceInResource,
} from './mcp.js';
import {
  assertedPasskeyExists,
  datumPasskeys,
  guardPasskey,
  PASSKEY_OPERATIONS,
} from './passkeys.js';
import { scopeRefreshFamilies, withRefreshFamily } from './refresh-family.js';
import { acceptsSamlIdentity, isSsoCallback, samlTransport, samlWeakAlgorithm } from './saml.js';
import { authSchema } from './schema.js';
import { createScimRuntime, type ScimAudit } from './scim.js';
import {
  acceptsOidcIdentity,
  oidcEndpointAllowed,
  oidcTransport,
  ssoPolicyEmailDomain,
  ssoRequirement,
} from './sso.js';
import { sealSsoConfig, ssoSecretAdapter } from './sso-secrets.js';
import {
  datumTwoFactor,
  guardTwoFactor,
  TWO_FACTOR_SESSION_FIELDS,
  twoFactorSessionOrigin,
} from './two-factor.js';

export type { MagicLink } from './mailer.js';
export { MAGIC_LINK_MARKER } from './mailer.js';

/** Where the handler is mounted. Reserved by the static mount. */
export const AUTH_BASE_PATH = '/auth';

/**
 * Where the browser is sent to sign in, and to approve an agent (ADR 0009).
 *
 * `/` is the SPA, which draws the sign-in form and, when it is carrying a
 * signed authorization query, returns to `/auth/oauth2/authorize` afterwards.
 * `/consent` is server-rendered by `apps/api`: it has to name the client, the
 * workspace, the scopes and the person actions will be attributed to, and a
 * page that cannot say those things because a JavaScript bundle failed to load
 * is a page nobody should be clicking "Allow" on.
 */
export const OAUTH_LOGIN_PATH = '/';
export const OAUTH_CONSENT_PATH = '/consent';

/** Fixed lifetime. Reading the session must never extend a browser credential. */
const SESSION_EXPIRY_SECONDS = 60 * 60 * 24 * 30;
/** A magic link is a credential in an inbox; it should not be one for long. */
const MAGIC_LINK_EXPIRY_SECONDS = 60 * 15;
/**
 * How many sign-in emails this instance will send in a minute, in total.
 *
 * The one endpoint here that spends somebody else's resource: every request to
 * it puts a message in an inbox the sender does not have to own. Better Auth's
 * own `/sign-in*` default is three in ten seconds, which is tighter and too
 * tight — with no client address resolvable behind a reverse proxy the bucket
 * is shared by everybody, and a team signing in on a Monday morning would lock
 * each other out.
 */
export const MAGIC_LINKS_PER_MINUTE = 30;

/**
 * How many clients may register themselves in a minute (ADR 0009).
 *
 * The same argument as the one above it, applied to the other unauthenticated
 * write. `@better-auth/oauth-provider` defaults `/oauth2/register` to five a
 * minute, which reads as a per-client budget and is not one: with no client
 * address resolvable behind a reverse proxy — which this deployment does not
 * attempt to resolve, for the reason given at `rateLimit` below — that five is
 * the *whole instance's*.
 *
 * Five is too few for what actually happens. Dynamic client registration is how
 * Claude Code, Cursor and the MCP Inspector connect, and every one of them
 * registers afresh; three people connecting two agents each on the morning
 * somebody announces the workspace is six, and the sixth is told "Too many
 * requests" by a client that will render it as an opaque registration failure.
 *
 * Thirty keeps the endpoint bounded without that. What bounds the *abuse* case
 * is not this number anyway: a registration is a small row, it grants nothing
 * until somebody signs in and presses Allow, and {@link pruneUnusedClients}
 * deletes any that never reached consent (see `connectors.ts`).
 */
export const CLIENT_REGISTRATIONS_PER_MINUTE = 30;

/**
 * The one header Better Auth is allowed to believe about who is calling
 * (ADR 0024).
 *
 * Better Auth resolves a client address for its own per-path budgets, and by
 * default it reads `X-Forwarded-For` — a header anybody can send, and one this
 * process only knows how to interpret once `OCMGR_TRUST_PROXY` says what
 * is in front. So the library is pointed at a header no client can set instead:
 * `apps/api` resolves the address at the edge and writes it here, or removes it
 * when it cannot honestly name one, before the request reaches `auth.handler`.
 *
 * Whatever a caller sends under this name is therefore always overwritten or
 * deleted, never read.
 */
export const CLIENT_IP_HEADER = 'x-ocmgr-client-ip';

export interface OAuthApp {
  clientId: string;
  clientSecret: string;
}

export interface CreateAuthOptions {
  /** Terminal previews read configuration without seeding OAuth resources. */
  skipOAuthInit?: boolean;
  /** Test-only transport for locally served IdP JWKS. Never a runtime setting. */
  idpAssertionTestFetch?: typeof fetch;
  /**
   * The Postgres to use. A pool is created from it that becomes
   * `ocmgr_auth` on connect; pass `pool` instead to supply your own (the
   * tests do, so one container serves the whole suite).
   */
  databaseUrl?: string | undefined;
  pool?: pg.Pool | undefined;
  /** `OCMGR_AUTH_SECRET`. Signs cookies and tokens. */
  secret: string;
  /** `OCMGR_PUBLIC_URL`. The only trusted origin, and the cookie's scope. */
  publicUrl: string;
  demoWorkspaceId?: string | undefined;
  joinDemoWorkspace?: ((workspaceId: string, userId: string) => Promise<void>) | undefined;
  smtpUrl?: string | undefined;
  mailFrom?: string | undefined;
  github?: OAuthApp | undefined;
  slack?: OAuthApp | undefined;
  /**
   * Commit the workspace, settings and organisation through the shared system
   * path, including its owner membership.
   * Injected so this package never reaches tenant tables directly.
   */
  createWorkspace: (input: {
    name: string;
    slug: string;
    creatorUserId: string;
    fromWorkspaceId: string;
    addOwnerMember: true;
    logo?: string;
    metadata?: string;
  }) => Promise<{ id: string }>;
  /** Hosted org creation observes the same write gate as the REST and MCP routes. */
  hostingAccess?: (workspaceId: string) => Promise<HostingAccess>;
  log?: LogFn | undefined;
  assertionRefusalLog?: AssertionRefusalLogger | undefined;
  onMagicLink?: ((link: MagicLink) => void) | undefined;
  onSsoLink?: ((link: MagicLink) => void) | undefined;
  /**
   * Better Auth's per-path budget. On everywhere except the test harnesses,
   * which drive dozens of sign-ins in a second against a bucket the library
   * keeps in one process-wide map — so leaving it on there would make one
   * suite's sign-ins fail because another suite had signed in first.
   * `test/rate-limit.test.ts` is where it is exercised with it on.
   */
  rateLimit?: boolean | undefined;
  /** The served runtime supplies a tenant-scoped policy check for organization endpoints. */
  needsWorkspaceFactor?: (session: SessionFactorEvidence, workspaceId: string) => Promise<boolean>;
  /** Tenant-scoped read supplied by the runtime; auth's pool cannot read settings. */
  ssoDefaultRole?: ((workspaceId: string) => Promise<'member' | 'viewer'>) | undefined;
  onScimAudit?: ((event: ScimAudit) => Promise<void>) | undefined;
  /** Test seam only. Production rejects this option. */
  ssoTestTrustedOrigin?: string | undefined;
  /**
   * How a Client ID Metadata Document is fetched (ADR 0009).
   *
   * `@better-auth/cimd` will not do this itself, and says why: the transport
   * must resolve the hostname once, refuse RFC 6890 special-use addresses, pin
   * the resolved address for the connection and follow no redirects, and none
   * of that can be bolted onto `fetch` after DNS. Our default transport keeps
   * those checks and uses the shared cancellable c-ares resolver so the CIMD
   * deadline also stops DNS work (rather than waiting for OS getaddrinfo).
   *
   * The seam exists because the CIMD rules make a loopback client id
   * unrepresentable, so `test/oauth.test.ts` swaps in a transport that answers
   * a public-looking hostname from a fixture server on 127.0.0.1. Nothing else
   * should pass this.
   */
  fetchClientMetadataResource?: ClientMetadataResourceFetch | undefined;
}

/**
 * The instance `apps/api` and the CLI hold.
 *
 * Inferred rather than declared: `auth.api` gains an endpoint for every plugin
 * enabled above, and writing the type out by hand would either lose those or
 * have to be rewritten on every version bump.
 */
export type OcmgrAuth = ReturnType<typeof createAuth>;

/**
 * A pool whose every connection is `ocmgr_auth`.
 *
 * `SET ROLE` on connect rather than per statement, because the adapter issues
 * statements we do not wrap and a role set for the session survives every one
 * of them. A connection that cannot become the role is destroyed rather than
 * handed out: falling back to the owner's rights would be exactly the failure
 * this pool exists to prevent, and it would be silent.
 *
 * pg-pool's `onConnect` hook is awaited before the connection is handed to
 * its first caller, and a rejection ends the connection and fails that
 * caller. The `connect` event is not awaited, so using it would queue the
 * caller's first statement behind `set role` on the same client: pg 8 warns
 * about that ("client.query() when the client is already executing a query")
 * and pg 9 refuses it.
 */
export function createAuthPool(databaseUrl: string): pg.Pool {
  // It lives as long as the server: a database restart must not end that.
  return tolerateLostConnections(
    new pg.Pool({
      connectionString: databaseUrl,
      max: 5,
      // Refuse a stalled startup handshake instead of occupying an auth slot forever.
      connectionTimeoutMillis: 5_000,
      // SET ROLE does not apply the role’s login defaults (migration 0021).
      // Send its intended query budget in startup so every auth statement is bounded.
      statement_timeout: 10_000,
      onConnect: async (client) => {
        await client.query(`set role ${AUTH_ROLE}`);
      },
    }),
  );
}

/** `Acme Community` → `acme-community`; the slug Better Auth requires. */
export function slugify(name: string): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return slug === '' ? `workspace-${Date.now().toString(36)}` : slug;
}

function isRole(value: unknown): value is OrganisationRole {
  return typeof value === 'string' && (ORGANISATION_ROLES as readonly string[]).includes(value);
}

/**
 * Refuse anything that is not `owner`, `member` or `viewer`.
 *
 * Called from every hook that can set a role. Better Auth's own validation
 * accepts its default vocabulary *plus* whatever we configure, so `admin` gets
 * through the route's check even when it is absent from `roles` below — and an
 * `admin` row would then reach the principal resolver, which has no scope
 * mapping for it. Three roles, everywhere, or a 400 that says so.
 */
function requireKnownRole(role: unknown): OrganisationRole {
  const first = Array.isArray(role) ? role[0] : role;
  if (Array.isArray(role) && role.length > 1) {
    throw new APIError('BAD_REQUEST', {
      message: 'a Datum membership carries exactly one role',
    });
  }
  if (!isRole(first)) {
    throw new APIError('BAD_REQUEST', {
      message: `role must be one of ${ORGANISATION_ROLES.join(', ')}; Datum has no others`,
    });
  }
  return first;
}

/**
 * Add an invitation's link to the `invite-member` response when it was not
 * emailed. The endpoint's result is either the invitation itself or, when the
 * call wants a `Response`, better-call's `{ body, _flag: 'json' }` wrapper.
 */
function attachUnsentInvitation(
  context: { returned?: unknown },
  unsent: Map<string, string>,
): void {
  const returned = context.returned;
  if (returned === null || typeof returned !== 'object') return;
  const wrapped = (returned as { _flag?: unknown })._flag === 'json';
  const body = wrapped ? (returned as { body?: unknown }).body : returned;
  if (body === null || typeof body !== 'object') return;
  const id = (body as { id?: unknown }).id;
  if (typeof id !== 'string') return;
  const inviteUrl = unsent.get(id);
  unsent.delete(id);
  if (inviteUrl === undefined) return;
  const withLink = { ...(body as Record<string, unknown>), inviteUrl };
  context.returned = wrapped ? { ...(returned as object), body: withLink } : withLink;
}

export function createAuth(options: CreateAuthOptions) {
  /*
   * Before anything is constructed, because the failure otherwise is a
   * `TypeError` thrown from inside `@better-auth/mcp` naming neither the
   * variable nor the file. An instance on plain http can still serve `/v1` with
   * an API key — but it cannot be an OAuth authorization server, and pretending
   * otherwise would mean issuing bearer tokens over the wire in clear.
   */
  if (
    options.ssoTestTrustedOrigin &&
    (process.env.NODE_ENV !== 'test' ||
      new URL(options.ssoTestTrustedOrigin).hostname !== '127.0.0.1')
  ) {
    throw new Error('SSO test origin requires NODE_ENV=test and loopback');
  }
  if (options.idpAssertionTestFetch && process.env.NODE_ENV !== 'test')
    throw new Error('IdP test transport requires NODE_ENV=test');
  const problem = publicUrlProblem(options.publicUrl);
  if (problem !== null) throw new Error(problem);

  const ownPool =
    options.pool === undefined ? createAuthPool(options.databaseUrl as string) : undefined;
  const pool = options.pool ?? (ownPool as pg.Pool);
  const db = drizzle(pool, { schema: authSchema });
  /*
   * Better Auth's adapter runs its transactions through this handle
   * (`transaction: true` below). drizzle's own pool transaction sends `begin`
   * before the try/finally that releases its client. A `begin` on a session
   * ended by a Postgres restart could therefore leak a checked-out connection;
   * this wrapper releases the client even when `begin` fails.
   */
  db.transaction = poolTransaction(pool, authSchema);
  const scimRuntime = createScimRuntime(db, options, requireKnownRole);
  const rawAdapter = drizzleAdapter(db, { provider: 'pg', schema: authSchema, transaction: true });
  // Better Auth asks to insert both records after the system transaction commits.
  // Match that request's organisation and owner exactly before reusing either.
  const createdOrganization = defineRequestState<{ id: string; userId: string } | null>(() => null);
  const adapter: typeof rawAdapter = (opts) => {
    const base = scimRuntime.wrapAdapter(ssoSecretAdapter(rawAdapter(opts), options.secret));
    // A consent decision can overlap sign-out. Lock its live session until the
    // provider writes the grant, so Require SSO either removes it afterwards
    // or has already removed the session and this decision is refused.
    // The membership comes first, in the lock order of a removal.
    function writeConsent<T>(
      resourcesOf: (adapter: ReturnType<typeof rawAdapter>) => Promise<unknown>,
      write: (adapter: ReturnType<typeof rawAdapter>) => Promise<T>,
    ) {
      const session = tryGetCurrentAuthEndpointContext()?.context.session?.session;
      return db.transaction(async (tx) => {
        const writer = drizzleAdapter(tx, { provider: 'pg', schema: authSchema })(opts);
        if (session)
          await requireConsentAccess(tx, options.publicUrl, {
            userId: session.userId,
            resources: await resourcesOf(writer),
          });
        const [live] = session
          ? await tx
              .select({ id: authSchema.session.id })
              .from(authSchema.session)
              .where(
                and(
                  eq(authSchema.session.id, session.id),
                  eq(authSchema.session.userId, session.userId),
                  sql`${authSchema.session.expiresAt} > now()`,
                ),
              )
              .for('share')
          : [];
        if (!live)
          throw new APIError('UNAUTHORIZED', { message: 'Sign in again to connect an agent.' });
        return write(writer);
      });
    }
    return {
      ...base,
      create: async <T extends Record<string, unknown>, R = T>(args: {
        model: string;
        data: Omit<T, 'id'>;
        select?: string[] | undefined;
        forceAllowId?: boolean | undefined;
      }): Promise<R> => {
        if (args.model === 'organization' || args.model === 'member') {
          const created = await createdOrganization.get();
          if (created) {
            const organization =
              args.model === 'organization' && args.forceAllowId && args.data.id === created.id;
            const owner =
              args.model === 'member' &&
              args.data.organizationId === created.id &&
              args.data.userId === created.userId &&
              args.data.role === 'owner';
            if (organization || owner) {
              const record = await base.findOne<R>({
                model: args.model,
                where: organization
                  ? [{ field: 'id', value: created.id }]
                  : [
                      { field: 'organizationId', value: created.id },
                      { field: 'userId', value: created.userId },
                      { field: 'role', value: 'owner' },
                    ],
                select: args.select,
              });
              if (!record) throw new APIError('INTERNAL_SERVER_ERROR');
              if (owner) await createdOrganization.set(null);
              return record;
            }
          }
        }
        return args.model === 'oauthConsent' && hasReviewedConsent()
          ? writeConsent(
              async () => args.data.resources,
              (tx) => tx.create<T, R>(args),
            )
          : base.create<T, R>(args);
      },
      update: (args) =>
        args.model === 'oauthConsent' && hasReviewedConsent()
          ? writeConsent(
              async (tx) =>
                args.update.resources ??
                (
                  await tx.findOne<{ resources: string[] | null }>({
                    model: args.model,
                    where: args.where,
                  })
                )?.resources,
              (tx) => tx.update(args),
            )
          : base.update(args),
    };
  };
  const secure = new URL(options.publicUrl).protocol === 'https:';
  const mailer = createMailer({
    smtpUrl: options.smtpUrl,
    from: options.mailFrom,
    publicUrl: options.publicUrl,
    log: options.log,
    onLink: options.onMagicLink,
    onSsoLink: options.onSsoLink,
  });

  const assertLiveGateway = async (workspaceId: string, resource: string) => {
    const registration = gatewayRegistrationInResource(options.publicUrl, resource);
    if (registration) {
      const probe = await db.execute<{ live: boolean }>(
        sql`select public.gateway_server_is_live(${workspaceId}::uuid, ${registration.slug}, ${registration.id}::uuid, ${registration.generation}::integer) as live`,
      );
      if (probe.rows[0]?.live === true) return;
    }
    throw new APIError('BAD_REQUEST', {
      error: 'invalid_target',
      error_description: 'Gateway registration is unavailable. Reconnect using its current URL.',
    });
  };

  /**
   * Mint the `oauthResource` row for a workspace the moment somebody asks for a
   * token bound to it, and not before.
   *
   * `@better-auth/oauth-provider` refuses a `resource` parameter with no row
   * (`invalid_target`), and its `resources` option is a boot-time seed — but a
   * workspace is created while the process is running, by three different
   * writers, and the one place all three converge is a client asking to be
   * authorised for one. So this is the ensure, and it runs from a `before` hook
   * on `/oauth2/authorize`.
   *
   * The existence check is `auth_organization`, not `workspaces`: this pool is
   * `ocmgr_auth`, which has no privilege on a tenant table at all, and an
   * organisation *is* a workspace (ADR 0012, amended). It is also what stops an
   * unauthenticated request minting a row per uuid it invents — a resource
   * exists only for a workspace somebody can already sign in to.
   *
   * Only the canonical spelling is accepted. RFC 8707 §2 asks clients for the
   * canonical URI, and taking a second spelling would mean two rows, two
   * `aud` values and a token that works at a URL nobody publishes.
   */
  const ensureResource = async (resource: string): Promise<void> => {
    const workspaceId = workspaceInResource(options.publicUrl, resource);
    if (workspaceId === null) return;
    if (resource !== mcpResource(options.publicUrl, workspaceId))
      await assertLiveGateway(workspaceId, resource);
    const [organisation] = await db
      .select({ id: authSchema.organization.id, name: authSchema.organization.name })
      .from(authSchema.organization)
      .where(eq(authSchema.organization.id, workspaceId))
      .limit(1);
    if (organisation === undefined) return;
    // One row per identifier, not per workspace: the identifier carries the
    // public URL, so an instance that moves to a new domain needs a new row
    // for the same workspace. A fixed `mcp-<workspace>` id would make the insert
    // a silent no-op after a move and every authorization `invalid_target`.
    // DO NOTHING without a target also absorbs the unique identifier, so an
    // existing install's `mcp-<workspace>` row for this URL is reused.
    const suffix = createHash('sha256').update(resource).digest('hex').slice(0, 16);
    await db
      .insert(authSchema.oauthResource)
      .values({ id: `mcp-${workspaceId}-${suffix}`, identifier: resource, name: organisation.name })
      .onConflictDoNothing();
  };

  /**
   * Set once `auth` exists, because the sweep is written against the instance
   * this call is in the middle of building. The hook that calls it cannot run
   * before then either, so the `undefined` window is not reachable.
   */
  let prune: () => Promise<unknown> = async () => undefined;

  /**
   * Invitation links that were not emailed, keyed by invitation id, between
   * `sendInvitationEmail` and the `after` hook of the same `invite-member`
   * request (the plugin awaits the send before it answers). The hook takes the
   * entry out and adds it to that response as `inviteUrl`, so the owner who
   * sent the invitation is the only person who sees it, once.
   */
  const unsentInvitations = new Map<string, string>();

  /**
   * The JWT plugin's options, named rather than inlined because
   * {@link OcmgrAuth.oauth.signingKeyProblem} has to resolve the signing
   * key with *exactly* the options it was minted under. Two spellings of the
   * same object would make the check answer a slightly different question from
   * the one the token endpoint asks, which is the failure a health check must
   * not have.
   */
  const jwtOptions = { jwt: { issuer: trimSlash(options.publicUrl) } };

  const magicRequirement = defineRequestState<Awaited<ReturnType<typeof ssoRequirement>>>(
    () => null,
  );
  function requiredSignInUrl(requirement: { providerId: string; domain: string }) {
    const destination = new URL('/', options.publicUrl);
    destination.searchParams.set('error', 'SSO_REQUIRED');
    destination.searchParams.set('providerId', requirement.providerId);
    destination.searchParams.set('ssoDomain', requirement.domain);
    return destination.href;
  }
  const ssoWorkspace = defineRequestState<string | null>(() => null);
  const fetchOidc = oidcTransport(options.ssoTestTrustedOrigin);

  /** Better Auth reads these paths' workspace from the body or the active one, never the query. */
  const BODY_ONLY_ORGANIZATION_PATHS = [
    '/organization/invite-member',
    '/organization/remove-member',
    '/organization/update-member-role',
    '/organization/update',
    '/organization/has-permission',
  ];
  async function guardOrganization(ctx: GenericEndpointContext) {
    if (
      !ctx.path.startsWith('/organization/') ||
      ['/organization/list', '/organization/set-active'].includes(ctx.path)
    )
      return;
    const human = await getSessionFromCtx(ctx);
    if (!human) return;
    const active = human.session.activeOrganizationId;
    // Match Better Auth's own precedence, or a viewer reaches the directory
    // through a spelling the plugin reads differently. It treats an empty id as
    // absent (`||`, so the active workspace), and its membership and
    // invitation writes read the body only.
    const named: unknown = BODY_ONLY_ORGANIZATION_PATHS.includes(ctx.path)
      ? ctx.body?.organizationId
      : ctx.body?.organizationId || ctx.query?.organizationId;
    // Postgres reads a uuid in any case, without hyphens or in braces. Accept
    // only the canonical form, so a check below cannot compare one spelling
    // while the plugin queries another.
    if (named !== undefined && named !== null && named !== '') {
      if (typeof named !== 'string' || !isWorkspaceId(named.toLowerCase()))
        throw new APIError('BAD_REQUEST', { message: 'Unknown workspace id.' });
    }
    let target: unknown = (named || active || undefined) as unknown;
    if (typeof target === 'string') target = target.toLowerCase();
    // Use Better Auth's lookup precedence. Invitation cancellation names the
    // invitation directly, and list-invitations only supports the workspace ID.
    if (
      [
        '/organization/get-organization',
        '/organization/get-full-organization',
        '/organization/list-members',
        '/organization/get-active-member-role',
      ].includes(ctx.path) &&
      typeof ctx.query?.organizationSlug === 'string' &&
      ctx.query.organizationSlug
    ) {
      const [org] = await db
        .select({ id: authSchema.organization.id })
        .from(authSchema.organization)
        .where(eq(authSchema.organization.slug, ctx.query.organizationSlug))
        .limit(1);
      target = org?.id;
    }
    if (
      ctx.path === '/organization/cancel-invitation' &&
      typeof ctx.body?.invitationId === 'string'
    ) {
      const [invite] = await db
        .select({ id: authSchema.invitation.organizationId })
        .from(authSchema.invitation)
        .where(eq(authSchema.invitation.id, ctx.body.invitationId))
        .limit(1);
      target = invite?.id;
    }
    const ids = [active, target].filter(
      (id): id is string => typeof id === 'string' && isWorkspaceId(id),
    );
    // Check the target's live role before the plugin reads or changes another
    // person's membership. Cancellation takes its target from the invitation.
    const manageAccess = [
      '/organization/invite-member',
      '/organization/cancel-invitation',
      '/organization/update-member-role',
      '/organization/remove-member',
    ].includes(ctx.path);
    if (!ids.length) {
      if (manageAccess)
        throw new APIError('FORBIDDEN', { message: 'A workspace is required to manage access.' });
      return;
    }
    const memberships = await db
      .select({ id: authSchema.member.organizationId, role: authSchema.member.role })
      .from(authSchema.member)
      .where(
        and(
          eq(authSchema.member.userId, human.user.id),
          inArray(authSchema.member.organizationId, ids),
        ),
      );
    if (manageAccess && !memberships.some((m) => m.id === target && m.role === 'owner'))
      throw new APIError('FORBIDDEN', {
        message: 'Only a workspace owner can manage members and invitations.',
      });
    const evidence = { ...human.session, twoFactorEnabled: human.user.twoFactorEnabled };
    for (const member of memberships) {
      // Nonmembers are rejected by Better Auth without disclosing workspace policy.
      if (
        !options.needsWorkspaceFactor ||
        (await options.needsWorkspaceFactor(evidence, member.id))
      )
        throw new APIError('FORBIDDEN', {
          code: 'TWO_FACTOR_REQUIRED',
          message: 'Complete two-factor sign-in to continue.',
        });
      if (
        member.id === target &&
        member.role === 'viewer' &&
        ([
          '/organization/list-members',
          '/organization/get-full-organization',
          '/organization/list-invitations',
        ].includes(ctx.path) ||
          // Another person's role, by their user id: viewers read only their own.
          (ctx.path === '/organization/get-active-member-role' &&
            typeof ctx.query?.userId === 'string' &&
            ctx.query.userId !== '' &&
            ctx.query.userId.toLowerCase() !== human.user.id.toLowerCase()))
      )
        throw new APIError('FORBIDDEN', {
          message: 'Viewers cannot list workspace members or invitations.',
        });
    }
  }

  /**
   * A person who already consented is sent straight back to the client with a
   * code, never through the consent page that enforces the workspace's
   * two-factor requirement. Apply it here as well, before a code is minted: to
   * the workspace the resource names and to the browser's active one, as the
   * consent page does, and send the person to enroll and then back here.
   */
  async function guardAuthorizeFactor(ctx: GenericEndpointContext, resource: string | undefined) {
    if (!options.needsWorkspaceFactor) return;
    const human = await getSessionFromCtx(ctx);
    if (!human) return;
    const named = resource === undefined ? null : workspaceInResource(options.publicUrl, resource);
    const ids = [...new Set([named, human.session.activeOrganizationId])].filter(
      (id): id is string => typeof id === 'string' && isWorkspaceId(id),
    );
    if (!ids.length) return;
    const memberships = await db
      .select({ id: authSchema.member.organizationId })
      .from(authSchema.member)
      .where(
        and(
          eq(authSchema.member.userId, human.user.id),
          inArray(authSchema.member.organizationId, ids),
        ),
      );
    const evidence = { ...human.session, twoFactorEnabled: human.user.twoFactorEnabled };
    for (const member of memberships) {
      if (!(await options.needsWorkspaceFactor(evidence, member.id))) continue;
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(
        (ctx.query as Record<string, unknown> | undefined) ?? {},
      ))
        for (const item of Array.isArray(value) ? value : [value])
          if (typeof item === 'string') query.append(key, item);
      const back = `${AUTH_BASE_PATH}/oauth2/authorize?${query}`;
      throw ctx.redirect(
        new URL(`/two-factor/setup?callbackURL=${encodeURIComponent(back)}`, options.publicUrl)
          .href,
      );
    }
  }

  function provider(config: Parameters<typeof mcp>[0]) {
    const plugin = mcp(config);
    if (!options.skipOAuthInit) return plugin;
    const { init, ...withoutInit } = plugin;
    return withoutInit;
  }

  const auth = betterAuth({
    appName: 'Datum',
    // Endpoint-local catches log before the router's error handler. Sanitize
    // the dependency logger itself, including calls with an Error as message.
    logger: authLogger(options.log),
    secret: options.secret,
    baseURL: options.publicUrl,
    basePath: AUTH_BASE_PATH,
    /**
     * The one hook that is not about a person. See `ensureResource`: an
     * authorization request naming a workspace is the event that makes that
     * workspace's protected resource exist.
     *
     * Workspace bootstrap failures are swallowed on purpose. Gateway probes fail
     * closed, including for a deleted server with an existing resource row. The next thing that happens is the
     * provider looking the row up and answering `invalid_target` if it is
     * missing, which is a better error than a 500 from a hook — and a
     * concurrent duplicate insert is exactly the case `onConflictDoNothing`
     * already covers.
     */
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        await guardTwoFactor(ctx);
        await guardPasskey(ctx);
        // Public clients select a configured provider. The workspace controls scopes
        // and authorization parameters, including when a client calls this route directly.
        if (
          ctx.path === '/sign-in/sso' &&
          (!ctx.body?.providerId ||
            ctx.body.scopes !== undefined ||
            ctx.body.additionalParams !== undefined)
        )
          throw new APIError('BAD_REQUEST', {
            message: 'Use the configured provider ID and scopes.',
          });
        // Without an explicit error destination the plugin uses /auth/error,
        // its own HTML page. Send ordinary SSO failures to our AuthErrorPage.
        if (ctx.path === '/sign-in/sso' && ctx.body)
          ctx.body.errorCallbackURL ??= new URL('/', options.publicUrl).href;
        // Only the OIDC callback, SAML metadata and provider-specific ACS are public.
        // The wrapper owns authorization, encrypted writes and audit attribution.
        const samlMetadata = ctx.path === '/sso/saml2/sp/metadata' && ctx.method === 'GET';
        const samlAcs =
          /^\/sso\/saml2\/sp\/acs\/[^/]+$/.test(ctx.path ?? '') && ctx.method === 'POST';
        if (samlAcs) {
          const posted = (ctx.body as { SAMLResponse?: unknown } | undefined)?.SAMLResponse;
          if (typeof posted === 'string' && samlWeakAlgorithm(posted))
            throw ctx.redirect(
              new URL('/?error=SAML_DEPRECATED_ALGORITHM', options.publicUrl).href,
            );
        }
        if (samlMetadata) {
          const providerId = ctx.query?.providerId;
          const [provider] =
            typeof providerId === 'string'
              ? await db
                  .select({ samlConfig: authSchema.ssoProvider.samlConfig })
                  .from(authSchema.ssoProvider)
                  .where(eq(authSchema.ssoProvider.providerId, providerId))
                  .limit(1)
              : [];
          if (!provider?.samlConfig)
            throw new APIError('NOT_FOUND', { message: 'No SAML provider found.' });
        }
        if (
          ctx.path?.startsWith('/sso/') &&
          !/^\/sso\/callback(?:\/[^/]+)?$/.test(ctx.path) &&
          !samlMetadata &&
          !samlAcs
        ) {
          throw new APIError('FORBIDDEN', { message: 'Use the owner-checked SSO management API.' });
        }
        // A domain revoked during sign-in fails the plugin's provider fingerprint
        // before resolveUser runs. Give that refusal the same local error page.
        // ctx.path is the route template here (/sso/callback/:providerId), so
        // the provider comes from the matched params, not the path.
        const callbackProvider = isSsoCallback(ctx.path)
          ? (ctx.params as { providerId?: string } | undefined)?.providerId
          : undefined;
        if (callbackProvider) {
          const [provider] = await db
            .select({ domainVerified: authSchema.ssoProvider.domainVerified })
            .from(authSchema.ssoProvider)
            .where(eq(authSchema.ssoProvider.providerId, callbackProvider))
            .limit(1);
          if (provider && !provider.domainVerified)
            throw ctx.redirect(new URL('/?error=UNVERIFIED_SSO_DOMAIN', options.publicUrl).href);
        }
        await guardOrganization(ctx);

        if (ctx.path === '/oauth2/register' && ctx.body) defaultLoopbackApplicationType(ctx.body);
        // The provider accepts several resources; our ownership and revocation
        // model grants one workspace at a time. Enforce this before persistence,
        // including direct JSON consent calls and previously signed requests.
        if (ctx.path === '/oauth2/consent' && ctx.body?.accept === true) {
          if (!hasReviewedConsent())
            throw new APIError('FORBIDDEN', {
              error: 'access_denied',
              error_description: 'Review and approve this authorization on the consent page.',
            });
          const requested = new URLSearchParams(
            typeof ctx.body.oauth_query === 'string' ? ctx.body.oauth_query : '',
          ).getAll('resource');
          const workspaceId =
            requested.length === 1
              ? workspaceInResource(options.publicUrl, requested[0] as string)
              : null;
          if (
            workspaceId === null ||
            (requested[0] !== mcpResource(options.publicUrl, workspaceId) &&
              gatewaySlugInResource(options.publicUrl, requested[0] as string) === null)
          ) {
            throw new APIError('BAD_REQUEST', {
              error: 'invalid_target',
              error_description: 'Authorize exactly one canonical workspace resource at a time.',
            });
          }
          if (gatewaySlugInResource(options.publicUrl, requested[0] as string) !== null)
            await ensureResource(requested[0] as string);
        }
        if (ctx.path !== '/oauth2/authorize') return;
        const requested = resourceValues(
          (ctx.query as Record<string, unknown> | undefined)?.resource,
        );
        // Existing multi-resource grants must not silently skip consent and
        // mint another combined token either.
        if (requested.length > 1) {
          throw new APIError('BAD_REQUEST', {
            error: 'invalid_target',
            error_description: 'Authorize exactly one workspace resource at a time.',
          });
        }
        for (const resource of requested) {
          const workspaceId = workspaceInResource(options.publicUrl, resource);
          if (workspaceId && resource !== mcpResource(options.publicUrl, workspaceId))
            await ensureResource(resource);
          else await ensureResource(resource).catch(() => undefined);
        }
        await guardAuthorizeFactor(ctx, requested[0]);
      }),
      /**
       * Dynamic client registration is the one write on this instance a
       * stranger can perform, so registering pays for the cleanup: a
       * registration that never reached consent is deleted a day later. See
       * `pruneUnusedClients`, and ADR 0009's amendment for why DCR is enabled
       * at all when the MCP spec deprecates it.
       */
      after: createAuthMiddleware(async (ctx) => {
        // The SSO plugin provisions membership after creating the session.
        // Repeat the sole-workspace selection once JIT has finished.
        if (isSsoCallback(ctx.path) && ctx.context.newSession) {
          const created = ctx.context.newSession;
          const memberships = await db
            .select({ organizationId: authSchema.member.organizationId })
            .from(authSchema.member)
            .where(eq(authSchema.member.userId, created.user.id))
            .limit(2);
          const only = memberships.length === 1 ? memberships[0] : undefined;
          if (only)
            await db
              .update(authSchema.session)
              .set({ activeOrganizationId: only.organizationId })
              .where(
                and(
                  eq(authSchema.session.id, created.session.id),
                  isNull(authSchema.session.activeOrganizationId),
                ),
              );
        }
        if (ctx.path === '/organization/invite-member') {
          attachUnsentInvitation(ctx.context, unsentInvitations);
          return;
        }
        if (ctx.path !== '/oauth2/register') return;
        await prune().catch(() => undefined);
      }),
    },
    /**
     * Exactly the public URL, and nothing derived from a request header. A
     * trusted origin is what CSRF protection compares the `Origin` against, so
     * a wildcard here would be the whole of it.
     */
    trustedOrigins: [options.publicUrl],
    /*
     * The provider looks a consent up by (client, person) and takes the first
     * row; this instance keeps one per workspace, so the lookup is pointed at
     * the requested workspace's (`findConsentForRequest`, in `connectors.ts`).
     */
    database: (betterAuthOptions: Parameters<typeof adapter>[0]) =>
      scopeRefreshFamilies(
        findConsentForRequest(adapter(betterAuthOptions)),
        async (family) => {
          const ended = await db
            .delete(authSchema.oauthConsent)
            .where(
              and(
                eq(authSchema.oauthConsent.id, family.referenceId),
                eq(authSchema.oauthConsent.clientId, family.clientId),
                eq(authSchema.oauthConsent.userId, family.userId),
              ),
            )
            .returning({ id: authSchema.oauthConsent.id });
          // A replayed refresh token is the one sign a token may have been
          // stolen; the connector otherwise just vanishes from Settings.
          if (ended.length > 0)
            options.log?.('oauth refresh token replay ended a connector grant', {
              client_id: family.clientId,
              user_id: family.userId,
              grant_id: family.referenceId,
            });
        },
        async (family) => {
          // The access row's copy of referenceId is nullable. Follow the actual
          // parent before ON DELETE SET NULL clears refreshId.
          const { oauthAccessToken: access, oauthRefreshToken: refresh } = authSchema;
          const parents = db
            .select({ id: refresh.id })
            .from(refresh)
            .where(
              and(
                eq(refresh.clientId, family.clientId),
                eq(refresh.userId, family.userId),
                eq(refresh.referenceId, family.referenceId),
              ),
            );
          const result = await db
            .delete(access)
            .where(
              and(
                eq(access.clientId, family.clientId),
                eq(access.userId, family.userId),
                inArray(access.refreshId, parents),
              ),
            );
          return result.rowCount ?? 0;
        },
      ),
    // No password sign-in: see the header comment.
    emailAndPassword: { enabled: false },
    // Account deletion cascades memberships and nulls API-key issuers. Keep
    // this explicit: membership endings must use the revocation helper.
    user: { deleteUser: { enabled: false } },
    session: {
      additionalFields: TWO_FACTOR_SESSION_FIELDS,
      expiresIn: SESSION_EXPIRY_SECONDS,
      disableSessionRefresh: true,
      cookieCache: { enabled: false },
    },
    /**
     * On, always, rather than "on when `NODE_ENV` says production".
     *
     * That is Better Auth's default and it is the wrong default for something
     * shipped as a self-host image: `ocmgr serve` from a checkout, from a
     * systemd unit, or from any process manager that does not set the variable
     * would run the sign-in routes with no per-path budget at all, and the
     * failure is invisible until somebody uses it.
     *
     * The rule that is ours rather than the library's is the one on the route
     * that *sends mail*. Every request to it puts a message in somebody else's
     * inbox — an address the sender does not have to own — so it is the one
     * endpoint here that spends a resource belonging to a stranger. Better
     * Auth's own `/sign-in*` default (three in ten seconds) is tighter, and too
     * tight: with no client IP resolvable behind a reverse proxy the bucket is
     * shared by everybody, and a team signing in on a Monday morning would
     * lock each other out. Thirty a minute bounds the mail and leaves that
     * morning alone.
     *
     * The bucket is shared only where the deployment cannot resolve a client
     * address. Under ADR 0024, `apps/api` reads
     * `OCMGR_TRUST_PROXY`, works out who is calling, and writes the answer
     * into {@link CLIENT_IP_HEADER}, which is the only header `ipAddress` below
     * lets this library read. On an instance with nothing configured it stays
     * global to bound unauthenticated traffic. The tighter limit on the same
     * endpoint is `apps/api`'s own, charged before the request arrives here.
     */
    rateLimit: {
      enabled: options.rateLimit ?? true,
      customRules: {
        '/passkey/generate-authenticate-options': { window: 60, max: 5 },
        '/passkey/verify-authentication': { window: 60, max: 5 },
        '/two-factor/passkey/options': { window: 60, max: 5 },
        '/two-factor/passkey/verify': { window: 60, max: 5 },
        '/scim/v2/*': false, // The HTTP mount applies the per-connection 600/minute budget.
        '/two-factor/verify-totp': { window: 60, max: 5 },
        '/two-factor/verify-backup-code': { window: 60, max: 5 },
        '/sign-in/magic-link': { window: 60, max: MAGIC_LINKS_PER_MINUTE },
        // Opening a link mails nobody and its token cannot be guessed. The
        // plugin's own five a minute refuses the sixth colleague behind one
        // office address, or on the whole instance where no address resolves.
        '/magic-link/verify': { window: 60, max: MAGIC_LINKS_PER_MINUTE },
        // The other unauthenticated write, and the other shared bucket. See
        // CLIENT_REGISTRATIONS_PER_MINUTE for why the provider's five is not a
        // per-client five.
        '/oauth2/register': { window: 60, max: CLIENT_REGISTRATIONS_PER_MINUTE },
      },
    },
    advanced: {
      // SCIM strips cookie, origin and fetch-metadata headers at its bearer boundary.
      disableOriginCheck: false,
      /**
       * Where the client's address comes from: one header, written by this
       * instance's own edge and by nothing else (ADR 0024). Without it the
       * library reads `X-Forwarded-For` directly, which behind a proxy is a
       * budget every client shares and in front of one is a budget a header
       * escapes.
       */
      ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
      /**
       * `ocmgr.session_token`, not `better-auth.session_token`.
       *
       * A cookie in somebody's browser inspector should say whose it is: the
       * library's own name tells an operator debugging a sign-in loop nothing
       * about which application set it, and on a host that ever runs a second
       * Better Auth application the two would collide by default.
       */
      cookiePrefix: 'ocmgr',
      // The public origin determines Secure even behind a TLS terminator.
      // Only HTTP loopback development can omit it. Keep the session on this
      // host, with Lax for top-level sign-in and connector callbacks.
      useSecureCookies: secure,
      crossSubDomainCookies: { enabled: false },
      defaultCookieAttributes: { path: '/', httpOnly: true, sameSite: 'lax', secure },
    },
    socialProviders: {
      ...(options.github !== undefined ? { github: options.github } : {}),
      ...(options.slack !== undefined ? { slack: options.slack } : {}),
    },
    databaseHooks: {
      user: {
        create: {
          async before(user, ctx) {
            if (
              (ctx?.path?.startsWith('/callback/') || ctx?.path === '/sign-in/social') &&
              user.emailVerified !== true
            )
              throw new APIError('FORBIDDEN', {
                message: 'Social sign-in requires a verified email.',
              });
            return { data: user };
          },
        },
      },
      verification: {
        create: {
          async before(verification, ctx) {
            if (
              ctx?.path === '/sign-in/magic-link' &&
              verification.identifier.startsWith('magic-link:')
            ) {
              const { email } = JSON.parse(verification.value) as { email: string };
              const requirement = await ssoRequirement(db, email);
              await magicRequirement.set(requirement);
              // Let the normal endpoint finish, including its mail callback and rate budget,
              // but never store a usable token for an affected address. Refusing the write
              // would fail the request, and so tell a stranger which addresses use SSO. The
              // row stored instead matches no link, names nobody and has already expired.
              if (requirement)
                return {
                  data: {
                    ...verification,
                    identifier: `sso-required:${randomUUID()}`,
                    value: '{}',
                    expiresAt: new Date(0),
                  },
                };
            }
            return { data: { ...verification, value: bindAuthorizationCode(verification.value) } };
          },
          async after(verification, ctx) {
            if (
              ctx?.path !== '/two-factor/passkey/verify' ||
              !verification.identifier.startsWith('trust-device-')
            )
              return;
            const valid = await db.transaction(async (tx) => {
              if (await assertedPasskeyExists(tx, verification.value)) return true;
              await tx
                .delete(authSchema.verification)
                .where(eq(authSchema.verification.id, verification.id));
              return false;
            });
            if (!valid) throw new APIError('UNAUTHORIZED');
          },
        },
      },
      session: {
        create: {
          /**
           * Land in a workspace rather than nowhere.
           *
           * A session with no active organisation is refused by the principal
           * resolver, correctly — but "you belong to exactly one workspace and
           * are not in it" is not a state worth showing anybody. Two or more
           * memberships stay unset on purpose: that is what the picker is for,
           * and choosing for somebody is how you end up deciding a review queue
           * in the wrong community.
           */
          async before(session, ctx) {
            const previous = ctx?.context.session?.session as
              | { authMethod?: string; ssoWorkspaceId?: string; activeOrganizationId?: string }
              | undefined;
            const verifying =
              ctx?.path === '/two-factor/verify-totp' ||
              ctx?.path === '/two-factor/verify-backup-code' ||
              ctx?.path === '/two-factor/passkey/verify';
            const replacing = verifying || ctx?.path === '/two-factor/disable';
            let authMethod =
              ctx?.path === '/passkey/verify-authentication'
                ? 'passkey'
                : isSsoCallback(ctx?.path)
                  ? 'sso'
                  : ctx?.path.startsWith('/callback/')
                    ? 'social'
                    : ctx?.path === '/magic-link/verify'
                      ? 'magic_link'
                      : replacing
                        ? (previous?.authMethod ?? 'magic_link')
                        : 'magic_link';
            let challengeWorkspace = (replacing && previous?.activeOrganizationId) || null;
            if (verifying && ctx && !ctx.context.session) {
              const origin = await twoFactorSessionOrigin(ctx, session.userId);
              authMethod = origin.authMethod;
              challengeWorkspace = origin.activeOrganizationId;
            }
            const ssoWorkspaceId =
              authMethod === 'sso'
                ? ((await ssoWorkspace.get()) ?? previous?.ssoWorkspaceId ?? null)
                : null;
            // Use the transaction-bound adapter: a social/SSO callback may
            // have just inserted this user inside its linking transaction.
            const user = ctx
              ? await ctx.context.internalAdapter.findUserById(session.userId)
              : (
                  await db
                    .select({ email: authSchema.user.email })
                    .from(authSchema.user)
                    .where(eq(authSchema.user.id, session.userId))
                    .limit(1)
                )[0];
            const requirement = user ? await ssoRequirement(db, user.email, session.userId) : null;
            if (
              requirement &&
              (authMethod !== 'sso' || ssoWorkspaceId !== requirement.workspaceId)
            ) {
              if (ctx) throw ctx.redirect(requiredSignInUrl(requirement));
              return false;
            }
            session = {
              ...session,
              authMethod,
              factorVerified: verifying || authMethod === 'passkey',
              ssoWorkspaceId,
            } as typeof session;
            if (challengeWorkspace) {
              const [member] = await db
                .select({ id: authSchema.member.id })
                .from(authSchema.member)
                .where(
                  and(
                    eq(authSchema.member.userId, session.userId),
                    eq(authSchema.member.organizationId, challengeWorkspace),
                  ),
                );
              if (member) return { data: { ...session, activeOrganizationId: challengeWorkspace } };
            }
            // SSO JIT can add a second membership after session creation.
            // The callback selects the workspace from the final membership set.
            if (isSsoCallback(ctx?.path)) return { data: session };
            // The plugin has already atomically consumed and validated the normal
            // magic link before creating a session. A query parameter alone cannot
            // supply this companion record, which was stored before sending mail.
            const token = ctx?.path === '/magic-link/verify' ? ctx.query?.token : undefined;
            if (typeof token === 'string') {
              const identifier = `demo:${createHash('sha256').update(token).digest('base64url')}`;
              const [intent] = await db
                .select()
                .from(authSchema.verification)
                .where(eq(authSchema.verification.identifier, identifier))
                .limit(1);
              if (intent) {
                if (
                  !options.demoWorkspaceId ||
                  intent.value !== options.demoWorkspaceId ||
                  intent.expiresAt <= new Date() ||
                  !options.joinDemoWorkspace
                )
                  throw new APIError('FORBIDDEN', {
                    message: 'This demo invitation is no longer available',
                  });
                await options.joinDemoWorkspace(options.demoWorkspaceId, session.userId);
                await db
                  .delete(authSchema.verification)
                  .where(eq(authSchema.verification.id, intent.id));
                return { data: { ...session, activeOrganizationId: options.demoWorkspaceId } };
              }
            }
            const memberships = await db
              .select({ organizationId: authSchema.member.organizationId })
              .from(authSchema.member)
              .where(eq(authSchema.member.userId, session.userId))
              .limit(2);
            const only = memberships.length === 1 ? memberships[0]?.organizationId : undefined;
            return only === undefined
              ? { data: session }
              : { data: { ...session, activeOrganizationId: only } };
          },
          async after(session, ctx) {
            const evidence = session as typeof session & {
              authMethod?: string;
              ssoWorkspaceId?: string | null;
            };
            // The session is committed. Wait for any policy activation already
            // sweeping this domain, then read its committed result. An activation
            // that takes the lock afterwards will see and sweep this session.
            const refused = await db.transaction(async (tx) => {
              if (
                (ctx?.path === '/passkey/verify-authentication' ||
                  ctx?.path === '/two-factor/passkey/verify') &&
                !(await assertedPasskeyExists(tx, session.userId))
              ) {
                await tx.delete(authSchema.session).where(eq(authSchema.session.id, session.id));
                return 'passkey_removed' as const;
              }
              const [user] = await tx
                .select({ email: authSchema.user.email })
                .from(authSchema.user)
                .where(eq(authSchema.user.id, session.userId));
              if (!user) return null;
              const [verified] = await tx
                .select({ id: schema.authSsoDomain.id })
                .from(schema.authSsoDomain)
                .where(
                  and(
                    eq(schema.authSsoDomain.domainVerified, true),
                    eq(schema.authSsoDomain.domain, ssoPolicyEmailDomain(user.email)),
                  ),
                )
                .for('share');
              const requirement = verified
                ? await ssoRequirement(tx, user.email, session.userId)
                : null;
              if (
                !requirement ||
                (evidence.authMethod === 'sso' &&
                  evidence.ssoWorkspaceId === requirement.workspaceId)
              )
                return null;
              await tx.delete(authSchema.session).where(eq(authSchema.session.id, session.id));
              return requirement;
            });
            if (!refused) return;
            if (refused === 'passkey_removed') throw new APIError('UNAUTHORIZED');
            if (ctx) throw ctx.redirect(requiredSignInUrl(refused));
            throw new APIError('FORBIDDEN', {
              code: 'SSO_REQUIRED',
              message: 'Sign in with your workspace SSO provider.',
            });
          },
        },
      },
    },
    plugins: [
      scimRuntime.plugin as BetterAuthPlugin,
      datumTwoFactor(options.publicUrl, db),
      datumPasskeys(db, options.publicUrl),
      sso({
        saml: {
          enableInResponseToValidation: true,
          allowIdpInitiated: false,
          requestTTL: 15 * 60 * 1000,
          requireTimestamps: true,
          // The plugin's default accepts an assertion for five minutes after it expires.
          clockSkew: 0,
          algorithms: { onDeprecated: 'reject' },
          enableSingleLogout: false,
        },
        oidcFetch: fetchOidc,
        isTrustedOidcEndpoint: (url) => oidcEndpointAllowed(url, options.ssoTestTrustedOrigin),
        provisionOnSocialCallback: false,
        domainVerification: { enabled: true },
        trustEmailVerified: false,
        disableImplicitSignUp: false,
        providersLimit: 1,
        organizationProvisioning: {
          disabled: false,
          defaultRole: 'member',
          getRole: async ({ provider }) => {
            if (!provider.organizationId) throw new APIError('FORBIDDEN');
            const role = requireKnownRole(
              (await options.ssoDefaultRole?.(provider.organizationId)) ?? 'member',
            );
            if (role !== 'member' && role !== 'viewer') throw new APIError('FORBIDDEN');
            // 1.7.31 types list member|admin, but its implementation stores this
            // string unchanged. Viewer is validated here and by our DB constraint.
            return role as 'member';
          },
        },
        resolveUser: async (identity, { database }) => {
          const provider = await database.findOne<{
            domain: string;
            domainVerified: boolean;
            organizationId: string;
          }>({
            model: 'ssoProvider',
            where: [{ field: 'providerId', value: identity.providerId }],
          });
          if (!provider) return { action: 'reject', code: 'invalid_provider' };
          if (!provider.domainVerified) return { action: 'reject', code: 'UNVERIFIED_SSO_DOMAIN' };
          const rejection =
            identity.protocol === 'saml'
              ? acceptsSamlIdentity(provider.domain, identity.providerUser.email)
              : acceptsOidcIdentity(provider.domain, identity);
          if (rejection) return { action: 'reject', code: rejection };
          await ssoWorkspace.set(provider.organizationId);
          return { action: 'continue' };
        },
        // All provider mutations go through ssoAccess, including owner requests.
        guardProviderMutation: async () => {
          throw new APIError('FORBIDDEN');
        },
      }),
      magicLink({
        expiresIn: MAGIC_LINK_EXPIRY_SECONDS,
        /**
         * Hashed at rest. The row in `auth_verification` is then not a
         * credential, so a database dump, a backup or a support query cannot
         * be used to sign in as anybody.
         */
        storeToken: 'hashed',
        sendMagicLink: async ({ email, url, token, metadata }) => {
          // Validate the same inputs before either mail path, so malformed demo
          // metadata cannot distinguish an affected address from an owner.
          if (
            metadata?.demoWorkspaceId !== undefined &&
            (!options.demoWorkspaceId ||
              metadata.demoWorkspaceId !== options.demoWorkspaceId ||
              !options.joinDemoWorkspace)
          )
            throw new APIError('FORBIDDEN', { message: 'Demo workspace is unavailable' });
          const requirement = await magicRequirement.get();
          if (requirement) {
            const start = new URL('/auth/sso/start', options.publicUrl);
            start.searchParams.set('providerId', requirement.providerId);
            await mailer.sendSsoLink({
              email,
              url: start.href,
              domain: requirement.domain,
              label: requirement.label,
            });
            return;
          }
          if (metadata?.demoWorkspaceId !== undefined && options.demoWorkspaceId) {
            // A second verification row keeps the upstream record's strict shape.
            // Only a hash of the credential is stored; it shares the link's expiry.
            await db.insert(authSchema.verification).values({
              id: randomUUID(),
              identifier: `demo:${createHash('sha256').update(token).digest('base64url')}`,
              value: options.demoWorkspaceId,
              expiresAt: new Date(Date.now() + MAGIC_LINK_EXPIRY_SECONDS * 1000),
            });
          }
          await mailer.sendMagicLink({ email, url });
        },
      }),
      organization({
        /**
         * A workspace is a tenant, and a tenant is not something a stranger
         * gets to mint.
         *
         * Anybody who can receive mail can become an *account* here — that is
         * what a magic link is, and closing it would leave an invited person
         * with no way to accept. An account alone reaches nothing: the
         * principal resolver answers 403 to a session that belongs to no
         * workspace. Creating an organisation is the step that would turn one
         * into a tenant with rows, an owner and a place in the database, and on
         * a self-host instance open to the internet that is unbounded writes by
         * people nobody invited.
         *
         * So the first owner comes from `ocmgr admin user create` at a
         * terminal and everybody after them is invited, exactly as the docs
         * say — and this route is for another workspace of an existing owner.
         * The shared creation path checks ownership of the active workspace.
         */
        allowUserToCreateOrganization: async (user) => {
          const active =
            tryGetCurrentAuthEndpointContext()?.context.session?.session.activeOrganizationId;
          if (!active)
            throw new APIError('FORBIDDEN', {
              code: 'FORBIDDEN',
              message: 'Select an active workspace before creating another workspace.',
            });
          const [existing] = await db
            .select({ id: authSchema.member.id })
            .from(authSchema.member)
            .where(
              and(
                eq(authSchema.member.organizationId, active),
                eq(authSchema.member.userId, user.id),
                eq(authSchema.member.role, 'owner'),
              ),
            )
            .limit(1);
          if (!existing)
            throw new APIError('FORBIDDEN', {
              code: 'FORBIDDEN',
              message: 'Only a workspace owner can create another workspace.',
            });
          return true;
        },
        creatorRole: 'owner',
        /**
         * Off. The plugin's `/organization/delete` is on by default and the
         * stock owner role may call it; it cascades every `auth_member` and
         * `auth_invitation` row away and leaves the workspace — its graph, its
         * API keys, a live subscription — with nobody who can sign in to it,
         * from one request no screen, command or tool offers. Nothing in OCMGR
         * deletes a workspace (AGENTS.md, ground rule 2).
         */
        disableOrganizationDeletion: true,
        roles: { owner: ownerAc, member: memberAc, viewer: defaultAc.newRole({}) },
        sendInvitationEmail: async (data) => {
          const url = `${options.publicUrl}/invitations/${data.id}`;
          const { emailed } = await mailer.sendInvitation({
            email: data.email,
            url,
            workspaceName: data.organization.name,
            invitedBy: data.inviter.user.email,
          });
          if (!emailed) unsentInvitations.set(data.id, url);
        },
        organizationHooks: {
          /** The system path commits workspace, settings and organisation together. */
          async beforeCreateOrganization({ organization: org, user }) {
            const fromWorkspaceId =
              tryGetCurrentAuthEndpointContext()?.context.session?.session.activeOrganizationId;
            if (!fromWorkspaceId)
              throw new APIError('FORBIDDEN', {
                code: 'FORBIDDEN',
                message: 'Select an active workspace before creating another workspace.',
              });
            const details = CreateWorkspaceInput.safeParse({ name: org.name, slug: org.slug });
            if (!details.success)
              throw new APIError('BAD_REQUEST', {
                code: 'USAGE',
                message: 'Workspace name and slug must contain 1 to 80 characters.',
              });
            const { name } = details.data;
            const slug = details.data.slug ?? slugify(name);
            if (options.hostingAccess) {
              const access = await options.hostingAccess(fromWorkspaceId);
              if (!access.writes)
                throw new APIError('PAYMENT_REQUIRED', {
                  code: 'PAYMENT_REQUIRED',
                  message: access.message ?? 'Workspace writes are paused.',
                  hint: HOSTING_HINT,
                });
            }
            try {
              const workspace = await options.createWorkspace({
                name,
                slug,
                creatorUserId: user.id,
                fromWorkspaceId,
                addOwnerMember: true,
                ...(typeof org.logo === 'string' ? { logo: org.logo } : {}),
                ...(org.metadata == null ? {} : { metadata: JSON.stringify(org.metadata) }),
              });
              await createdOrganization.set({ id: workspace.id, userId: user.id });
              return { data: { ...org, id: workspace.id, name, slug } };
            } catch (error) {
              if (!(error instanceof RequestRefusedError)) throw error;
              throw new APIError(
                error.code === 'CONFLICT'
                  ? 'CONFLICT'
                  : error.code === 'FORBIDDEN'
                    ? 'FORBIDDEN'
                    : error.code === 'NOT_FOUND'
                      ? 'NOT_FOUND'
                      : error.code === 'CONFIG'
                        ? 'INTERNAL_SERVER_ERROR'
                        : 'BAD_REQUEST',
                {
                  code: error.code,
                  message: error.message,
                  ...(error.hint ? { hint: error.hint } : {}),
                },
              );
            }
          },
          async beforeAddMember({ member }) {
            return { data: { ...member, role: requireKnownRole(member.role) } };
          },
          async beforeAcceptInvitation({ invitation }) {
            await requireInviterOwner(db, invitation.organizationId, invitation.inviterId);
          },
          async beforeCreateInvitation({ invitation }) {
            return { data: { ...invitation, role: requireKnownRole(invitation.role) } };
          },
          async beforeUpdateMemberRole({ newRole }) {
            return { data: { role: requireKnownRole(newRole) } };
          },
        },
      }),
      /**
       * The signing keys `/mcp/{workspace}` verifies against, and the issuer
       * every token carries.
       *
       * The issuer is the public URL rather than Better Auth's own base URL
       * (`<public>/auth`), and that is a deliberate difference from the
       * library's default. RFC 8414 §3.3 makes a client check that the
       * `issuer` in the metadata document is the identifier whose well-known
       * URI it fetched, so an issuer with a `/auth` path moves discovery to
       * `/.well-known/oauth-authorization-server/auth` — legal, and a place
       * several MCP clients do not look. A path-less issuer puts the document
       * at the root, where every client looks, and keeps the two consistent.
       * The endpoints stay under `/auth`; nothing requires an issuer to be a
       * prefix of them.
       */
      jwt(jwtOptions),
      provider({
        extensions: [
          enterpriseOAuth({
            db,
            publicUrl: options.publicUrl,
            ensureResource,
            ...(options.idpAssertionTestFetch ? { fetch: options.idpAssertionTestFetch } : {}),
            log: options.assertionRefusalLog ?? options.log,
          }),
        ],
        loginPage: OAUTH_LOGIN_PATH,
        consentPage: OAUTH_CONSENT_PATH,
        /**
         * The plugin takes one canonical resource and ocmgr has one per
         * workspace, so this is the instance-wide identifier: it seeds a row,
         * it is what `/.well-known/oauth-protected-resource/mcp` describes,
         * and no token our resource server accepts is bound to it. The ones
         * that matter are `<public>/mcp/<workspace>`, minted by
         * `ensureResource` and served by `apps/api`.
         */
        resource: `${trimSlash(options.publicUrl)}/mcp`,
        scopes: AS_SCOPES as never,
        /**
         * CIMD first (MCP 2026-07-28 SHOULD), DCR as the fallback the same
         * spec deprecates but every older client still uses. Unauthenticated,
         * because a client registering itself has nobody to authenticate as —
         * which is exactly why it is bounded: a registration rate limit, and
         * `pruneUnusedClients` sweeps the ones that never came back.
         */
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        /**
         * A registered client may ask for any workspace's resource; whether it
         * *gets* one is decided by whether the person consenting is a member.
         * The alternative — RFC 8707 §3's per-client linkage — would mean
         * writing a join row every time somebody connected a client to a
         * second workspace, to express a rule the membership check already
         * expresses, in a table that would then be the one thing standing
         * between an owner and their own graph if it ever went stale.
         */
        enforcePerClientResources: false,
        /**
         * The two halves of what a self-registered or CIMD-discovered client
         * may ever ask for, and the split is the point.
         *
         * The provider takes the *union* of these as the client's capability
         * set and refuses a registration or an authorization naming anything
         * outside it (`cannot request scope …`). Putting `admin` in the
         * baseline would make it a scope every client carries from the moment
         * it registers. Putting it in the second list keeps it requestable —
         * the option is documented as exactly this, "so a later
         * user authorization can step up within the operator-approved
         * capability set" — while `read`/`write` remain what a client that
         * asked for nothing in particular gets.
         *
         * Neither list is a grant. What a token actually carries is decided by
         * the consent page's role ceiling and its `admin` checkbox, and then
         * again by the resource server against the live role.
         */
        clientRegistrationDefaultScopes: REGISTRATION_DEFAULT_SCOPES as never,
        clientRegistrationAllowedScopes: REGISTRATION_STEP_UP_SCOPES as never,
        /** Hashed, so the value shown once at registration exists nowhere else. */
        storeClientSecret: 'hashed',
        /**
         * Public clients — every MCP client that is a desktop app or a browser
         * — always require PKCE regardless; this says a confidential one does
         * too. MCP 2026-07-28 requires S256 of every client, and the provider
         * supports no other method.
         */
        clientRegistrationRequirePKCE: true,
        customAccessTokenClaims: async ({ user, referenceId, resources }) => {
          // referenceId was captured when the authorization code was created,
          // and the provider carries it unchanged through refresh rotation.
          // Never look up a replacement grant by client/user at mint time.
          const [grant] =
            referenceId && user?.id && resources?.length
              ? await db
                  .select({ id: authSchema.oauthConsent.id })
                  .from(authSchema.oauthConsent)
                  .where(
                    and(
                      eq(authSchema.oauthConsent.id, referenceId),
                      eq(authSchema.oauthConsent.userId, user.id),
                      sql`${authSchema.oauthConsent.resources} @> ${JSON.stringify(resources)}::jsonb`,
                    ),
                  )
                  .limit(1)
              : [];
          if (grant === undefined)
            throw new APIError('BAD_REQUEST', {
              error: 'invalid_grant',
              error_description: 'This authorization has ended; connect the agent again.',
            });
          for (const resource of resources ?? []) {
            const workspaceId = workspaceInResource(options.publicUrl, resource);
            if (workspaceId && resource !== mcpResource(options.publicUrl, workspaceId))
              await assertLiveGateway(workspaceId, resource);
          }
          return { ocmgr_grant: grant.id };
        },
      }),
      cimd({
        fetchClientMetadataResource:
          options.fetchClientMetadataResource ?? fetchClientMetadataResource,
        /**
         * MCP 2026-07-28 pins CIMD draft-00, which the plugin applies as a
         * profile over its draft-02 validation: `client_name` and
         * `redirect_uris` become required. Both are what the consent page
         * shows, so the profile is also the thing that stops a client
         * appearing there with no name.
         */
        metadataProfile: 'mcp-2026-07-28',
      }),
    ],
  });

  const handle = async (request: Request, reviewedConsent = false): Promise<Response> => {
    // Unknown raw plugin paths must fail closed even before Better Auth routes them.
    const rawPath = new URL(request.url).pathname;
    if (
      rawPath.startsWith('/auth/passkey/') &&
      !(PASSKEY_OPERATIONS as readonly string[]).includes(rawPath.slice('/auth/passkey/'.length))
    )
      return Response.json({ code: 'FORBIDDEN' }, { status: 403 });
    const response = await withRequestedResources(
      await resourcesOfRequest(request, AUTH_BASE_PATH),
      () => withRefreshFamily(() => auth.handler(request)),
      reviewedConsent,
    );
    const path = new URL(request.url).pathname;
    const callback = /^\/auth\/sso\/(callback|saml2\/sp\/acs)\/([A-Za-z0-9_-]{1,128})$/.exec(path);
    const location = response.headers.get('location');
    if (!callback || !location) return response;
    const errorUrl = URL.parse(location, options.publicUrl);
    if (!errorUrl || errorUrl.origin !== new URL(options.publicUrl).origin) return response;
    const code = errorUrl.searchParams.get('error');
    const description = errorUrl.searchParams.get('error_description') ?? '';
    const expired =
      callback[1] === 'saml2/sp/acs' &&
      (code === 'invalid_state' ||
        (code === 'invalid_saml_response' && description === 'Unknown or expired request ID') ||
        description.toLowerCase().includes('failed to validate relay state'));
    if (!expired && code !== 'SSO_DOMAIN_MISMATCH') return response;
    const destination = new URL('/', options.publicUrl);
    destination.searchParams.set('error', expired ? 'sso_request_expired' : 'SSO_DOMAIN_MISMATCH');
    const providerId = callback[2] as string;
    destination.searchParams.set('providerId', providerId);
    if (code === 'SSO_DOMAIN_MISMATCH') {
      const [provider] = await db
        .select({
          domain: authSchema.ssoProvider.domain,
          domainVerified: authSchema.ssoProvider.domainVerified,
        })
        .from(authSchema.ssoProvider)
        .where(eq(authSchema.ssoProvider.providerId, providerId))
        .limit(1);
      if (
        provider?.domainVerified &&
        provider.domain.length <= 253 &&
        /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(provider.domain)
      )
        destination.searchParams.set('ssoDomain', provider.domain);
    }
    const headers = new Headers(response.headers);
    headers.set('location', destination.href);
    headers.set('cache-control', 'private, no-store');
    return new Response(null, { status: response.status, headers });
  };

  const instance = {
    handler: (request: Request) => scimRuntime.handle(request, handle),
    scim: scimRuntime,
    scimContext: async (): Promise<AuthContext> => (await auth.$context) as unknown as AuthContext,
    fetchOidc,
    fetchSamlMetadata: samlTransport(options.ssoTestTrustedOrigin),
    ssoTestTrustedOrigin: options.ssoTestTrustedOrigin,
    sealSsoConfig: (config: string) => sealSsoConfig(config, options.secret),
    api: auth.api,
    /**
     * The one origin this instance trusts, exactly as configured.
     *
     * Better Auth compares it against the `Origin` of every state-changing
     * request to `/auth/*`; `apps/api` needs the same string to do the same
     * thing for the `/v1` routes a session cookie reaches, which the
     * library never sees (`apps/api/src/principal.ts`).
     */
    publicUrl: options.publicUrl,
    demoWorkspaceId: options.demoWorkspaceId,
    /**
     * Where this package says something went wrong, when the caller wanted to
     * be told. `resolveSession` is the one that needs it: it answers `null` for
     * every failure, which is right for the caller and hides the difference
     * between "no cookie" and "the library threw" from whoever is debugging.
     *
     * A no-op by default, so a caller that passes no `log` stays quiet.
     */
    log: options.log ?? ((): void => undefined),
    /**
     * The hidden field on the consent form (see `form-csrf.ts`). Bound to this
     * instance's secret here so the secret itself never leaves this package —
     * `apps/api` mints and checks tokens without ever holding it.
     */
    formCsrf: createFormCsrf(options.secret),
    /**
     * The restricted handle and the tables it may touch, so `session.ts` can
     * read a membership without synthesising an HTTP request to do it. Exposed
     * rather than exported, because the handle is per-instance.
     */
    db,
    tables: authSchema,
    methods: {
      magicLink: true,
      github: options.github !== undefined,
      slack: options.slack !== undefined,
    },
    /**
     * The authorization server, as much of it as anything outside this package
     * needs (ADR 0009). `apps/api` mounts the two discovery documents at the
     * root and verifies tokens against `jwksUrl`; nothing else here leaks a
     * plugin type.
     */
    oauth: {
      /** Called after the consent page checked the session, role and requested scopes. */
      submitReviewedConsent: (request: Request) => handle(request, true),
      /** The `iss` on every token, and the identifier discovery is keyed on. */
      issuer: trimSlash(options.publicUrl),
      /** Where the resource server fetches the verification keys. */
      jwksUrl: `${trimSlash(options.publicUrl)}${AUTH_BASE_PATH}/jwks`,
      /**
       * RFC 8414 and its OIDC twin, both answered by handing the request
       * straight to Better Auth.
       *
       * The provider serves them from an `onRequest` hook that reads the raw
       * pathname, *before* the base path is stripped and before routing — so a
       * request for `/.well-known/oauth-authorization-server` is answered even
       * though the handler is mounted at `/auth`. Forwarding the caller's own
       * `Request` rather than calling the endpoint function keeps the document
       * the plugin's to build, headers and cache-control included.
       */
      authorizationServerMetadata: (request: Request): Promise<Response> => auth.handler(request),
      /** The OIDC spelling of the same thing; `openid` is in `AS_SCOPES`. */
      openIdConfiguration: (request: Request): Promise<Response> => auth.handler(request),
      /**
       * Anti-replay for DPoP proofs, shared across processes because it is the
       * same single-use reservation primitive `auth_verification` already uses
       * for magic links. Without it a proof could be replayed by anybody who
       * saw one, which is most of what DPoP is for.
       */
      async dpopReplayStore(): Promise<DpopReplayStore> {
        const { internalAdapter } = await auth.$context;
        return createDpopReplayStore(internalAdapter as never);
      },
      /**
       * Can this instance still *sign* a token? A sentence saying why not, or
       * null.
       *
       * The one thing about the authorization server that cannot be seen from
       * outside it, and the reason this exists. `/auth/jwks` publishes the
       * *public* half of the signing key, and that column is stored in the
       * clear — so it keeps answering 200 with a key in it long after the
       * private half has become unreadable. The private half is encrypted with
       * `OCMGR_AUTH_SECRET`, and the moment that value changes,
       * `resolveSigningKey` throws "Failed to decrypt private key" on every
       * attempt to mint a token.
       *
       * What that looks like without this check is the thing worth preventing:
       * the container boots, `/healthz` is green, the two discovery documents
       * answer, `/auth/jwks` has a key, `ocmgr doctor` reports every check
       * green — and nobody can sign in or connect an agent, because the token
       * endpoint fails inside a dependency and the reason is one line in the
       * server log.
       *
       * A workspace with **no** key at all is not a failure and returns null:
       * the plugin mints one on first use, so a fresh instance nobody has
       * signed into yet is simply early. That is also why the row is looked up
       * before `resolveSigningKey` is called rather than after — the function
       * mints a key when it finds none, and a health check must not be the
       * thing that creates the state it is reporting on.
       */
      async signingKeyProblem(): Promise<string | null> {
        const [existing] = await db
          .select({ id: authSchema.jwks.id })
          .from(authSchema.jwks)
          .limit(1);
        if (existing === undefined) return null;
        try {
          await resolveSigningKey({ context: await auth.$context } as never, jwtOptions);
          return null;
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      },
    },
    mailer,
    /**
     * Settled once every plugin's `init` has finished.
     *
     * Better Auth builds its context eagerly and asynchronously, and the OAuth
     * provider's `init` writes to the database (it seeds the resource rows).
     * So a caller that constructs an instance and immediately ends the pool —
     * `ocmgr serve --dry-run` is exactly that — kills a query the library
     * is still running, and the rejection is unhandled because nobody is
     * holding that promise. Awaiting this before closing prevents that race;
     * `close()` does it for the pool it owns.
     *
     * A rejection is swallowed rather than propagated: the caller is trying to
     * *shut down*, and a failed seed will fail again, loudly, on the first
     * request the handler serves.
     */
    ready: auth.$context.then(
      () => undefined,
      () => undefined,
    ),
    async close() {
      await auth.$context.catch(() => undefined);
      await mailer.close();
      await ownPool?.end();
    },
  };

  prune = () => pruneUnusedClients(instance as OcmgrAuth);
  return instance;
}
