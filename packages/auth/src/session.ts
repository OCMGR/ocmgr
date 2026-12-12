/**
 * Turning a cookie into "who, in which workspace, as what".
 *
 * This is the third branch of the principal resolver, and it is deliberately the only thing `apps/api` needs from Better
 * Auth: a couple of plain functions over plain shapes, with no plugin types
 * leaking into the API package.
 *
 * The two failure modes it distinguishes are the two a person can act on. No
 * session at all is "sign in". A session with no active workspace is "you are
 * signed in and belong to none of this instance's workspaces, or you belong to
 * several and have not picked one" — which reads as a broken app if it is
 * reported as 401, because the browser *is* signed in and says so.
 */
import type { OrganisationRole } from '@ocmgr/db';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { OcmgrAuth } from './config.js';

export interface SessionPrincipal {
  sessionId: string;
  authMethod: 'magic_link' | 'social' | 'sso' | 'passkey' | null;
  createdAt: Date;
  ssoWorkspaceId: string | null;
  factorVerified: boolean;
  twoFactorEnabled: boolean;
  userId: string;
  email: string;
  /** The name on the account, when the person has given one. */
  name: string;
  /** The active workspace, or null when the session has not settled on one. */
  workspaceId: string | null;
  /** The membership role in that workspace; null whenever `workspaceId` is. */
  role: OrganisationRole | null;
}

export interface Membership {
  workspaceId: string;
  name: string;
  slug: string;
  role: OrganisationRole;
}

/**
 * Resolve the session cookies on `headers`.
 *
 * Returns `null` when there is no valid session — an expired one, a forged one
 * and none at all are the same answer, for the same reason the API key resolver
 * gives one message for three rejections.
 *
 * A session whose active workspace the user is no longer a member of comes back
 * with `workspaceId` set and `role` null. That is not something to smooth over:
 * somebody was removed while their tab was open, and the honest answer is the
 * same 403 as "no active workspace" rather than a silent slide into another
 * workspace they happen to be in.
 */
export async function resolveSession(
  auth: OcmgrAuth,
  headers: Headers,
): Promise<SessionPrincipal | null> {
  /*
   * Report the class of failure before returning the same `null` to every
   * caller. Without this log, an expired cookie, a forged one and a throw
   * from inside the library would all look like the same unexplained 401.
   *
   * The name and status only. Driver messages can embed the session token as
   * a SQL parameter, and upstream errors can include headers or response bodies.
   */
  const result = await auth.api.getSession({ headers }).catch((err: unknown) => {
    auth.log('session lookup failed', {
      error: err instanceof Error ? err.name : typeof err,
      status: (err as { status?: unknown } | null)?.status ?? null,
    });
    return null;
  });
  if (result === null || result === undefined) return null;
  const { session, user } = result as {
    session: {
      id: string;
      createdAt: Date;
      ssoWorkspaceId?: string | null;
      factorVerified?: boolean;
      activeOrganizationId?: string | null;
      authMethod?: 'magic_link' | 'social' | 'sso' | 'passkey' | null;
    };
    user: { id: string; email: string; name?: string | null; twoFactorEnabled?: boolean };
  };
  const workspaceId = session.activeOrganizationId ?? null;
  return {
    sessionId: session.id,
    authMethod: session.authMethod ?? null,
    createdAt: new Date(session.createdAt),
    ssoWorkspaceId: session.ssoWorkspaceId ?? null,
    factorVerified: session.factorVerified === true,
    twoFactorEnabled: user.twoFactorEnabled === true,
    userId: user.id,
    email: user.email,
    name: user.name ?? '',
    workspaceId,
    role: workspaceId === null ? null : await memberRole(auth, user.id, workspaceId),
  };
}

/**
 * One membership, straight from the table.
 *
 * Better Auth has an endpoint for this (`getActiveMemberRole`), and going
 * through it would mean synthesising a request and paying a second session
 * lookup on every API call. The row is ours, the query is one probe of
 * `auth_member_organization_user_key`, and it runs on the same restricted
 * connection as everything else in this package.
 *
 * A role the database somehow holds that is not one of ours comes back null,
 * not as itself: the check constraint says it cannot happen, and if it does the
 * caller must refuse rather than guess which scopes it meant.
 */
export async function memberRole(
  auth: OcmgrAuth,
  userId: string,
  workspaceId: string,
): Promise<OrganisationRole | null> {
  const [row] = await auth.db
    .select({ role: auth.tables.member.role })
    .from(auth.tables.member)
    .where(
      and(
        eq(auth.tables.member.userId, userId),
        eq(auth.tables.member.organizationId, workspaceId),
      ),
    )
    .limit(1);
  if (row === undefined) return null;
  return row.role === 'owner' || row.role === 'member' || row.role === 'viewer' ? row.role : null;
}

/** Every workspace this user can reach, for the picker and for `/v1/workspaces`. */
export async function listMemberships(auth: OcmgrAuth, userId: string): Promise<Membership[]> {
  const rows = await auth.db
    .select({
      workspaceId: auth.tables.organization.id,
      name: auth.tables.organization.name,
      slug: auth.tables.organization.slug,
      role: auth.tables.member.role,
    })
    .from(auth.tables.member)
    .innerJoin(
      auth.tables.organization,
      eq(auth.tables.organization.id, auth.tables.member.organizationId),
    )
    .where(eq(auth.tables.member.userId, userId))
    .orderBy(asc(auth.tables.organization.name));
  return rows.flatMap((r) =>
    r.role === 'owner' || r.role === 'member' || r.role === 'viewer'
      ? [{ workspaceId: r.workspaceId, name: r.name, slug: r.slug, role: r.role }]
      : [],
  );
}

/**
 * The people in a workspace, with the email addresses the members list shows.
 *
 * Reads addresses on purpose, and is the only thing in ocmgr that does so
 * without a `fields` opt-in: these are the instance's operators rather than the
 * community it holds, and "who else can see our graph" is unanswerable if the
 * answer is masked.
 */
export async function listWorkspaceMembers(auth: OcmgrAuth, workspaceId: string, userId?: string) {
  const rows = await auth.db
    .select({
      userId: auth.tables.user.id,
      email: auth.tables.user.email,
      name: auth.tables.user.name,
      role: auth.tables.member.role,
      joinedAt: auth.tables.member.createdAt,
      twoFactorEnabled: auth.tables.user.twoFactorEnabled,
      passkeys: sql<number>`(select count(*)::int from auth_passkey p where p.user_id = ${auth.tables.user.id})`,
      provisioned: sql<boolean>`exists (select 1 from auth_scim_user su
        join auth_scim_managed_connection sc on sc.connection_id = su.connection_id
        where su.user_id = ${auth.tables.user.id} and su.provisioning_domain_id = ${workspaceId}
        and su.active and sc.status = 'active')`,
      lastSignInMethod: sql<'sso' | 'two_factor' | 'email_link' | 'social' | 'passkey' | null>`(
        select case when s.auth_method = 'sso' then 'sso'
          when s.auth_method = 'passkey' then 'passkey'
          when s.factor_verified then 'two_factor' when s.auth_method = 'magic_link' then 'email_link'
          when s.auth_method = 'social' then 'social' end
        from auth_session s where s.user_id = ${auth.tables.user.id}
        order by s.created_at desc, s.id desc limit 1
      )`,
    })
    .from(auth.tables.member)
    .innerJoin(auth.tables.user, eq(auth.tables.user.id, auth.tables.member.userId))
    .where(
      and(
        eq(auth.tables.member.organizationId, workspaceId),
        userId ? eq(auth.tables.member.userId, userId) : undefined,
      ),
    )
    .orderBy(asc(auth.tables.member.createdAt));
  return rows;
}

/** The email addresses behind a set of user ids, for "who issued this key". */
export async function emailsForUsers(
  auth: OcmgrAuth,
  userIds: readonly string[],
): Promise<Map<string, string>> {
  const wanted = [...new Set(userIds)];
  if (wanted.length === 0) return new Map();
  const rows = await auth.db
    .select({ id: auth.tables.user.id, email: auth.tables.user.email })
    .from(auth.tables.user)
    .where(inArray(auth.tables.user.id, wanted));
  return new Map(rows.map((r) => [r.id, r.email]));
}

/**
 * The name and email of one current member of a workspace, for the Reply-To on
 * feedback they sent. Undefined once they are no longer a member there.
 */
export async function workspaceMemberContact(
  auth: OcmgrAuth,
  workspaceId: string,
  userId: string,
): Promise<{ name: string | null; email: string } | undefined> {
  const { user, member } = auth.tables;
  const [row] = await auth.db
    .select({ name: user.name, email: user.email })
    .from(user)
    .innerJoin(member, eq(member.userId, user.id))
    .where(and(eq(member.organizationId, workspaceId), eq(user.id, userId)))
    .limit(1);
  return row ? { name: row.name || null, email: row.email } : undefined;
}

/** Audit display names are limited to current members of the requested workspace. */
export async function auditActorNames(
  auth: OcmgrAuth,
  workspaceId: string,
  ids: string[],
  viewerId?: string,
): Promise<Map<string, string>> {
  if (viewerId) {
    const role = await memberRole(auth, viewerId, workspaceId);
    if (role !== 'owner' && role !== 'member') ids = ids.filter((id) => id === viewerId);
  }
  if (!ids.length) return new Map();
  const { user, member } = auth.tables;
  const rows = await auth.db
    .select({ id: user.id, name: user.name })
    .from(user)
    .innerJoin(member, eq(member.userId, user.id))
    .where(and(eq(member.organizationId, workspaceId), inArray(user.id, ids)));
  return new Map(rows.filter((row) => row.name).map((row) => [row.id, row.name as string]));
}
