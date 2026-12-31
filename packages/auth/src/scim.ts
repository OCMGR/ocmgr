import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, hkdfSync, randomUUID, timingSafeEqual } from 'node:crypto';
import { runWithTransaction, tryGetCurrentAuthEndpointContext } from '@better-auth/core/context';
import type { BetterAuthPluginDBSchema } from '@better-auth/core/db';
import { type SCIMPlugin, scim } from '@better-auth/scim';
import {
  cancelInvitations,
  endWorkspaceAgentGrants,
  endWorkspaceMembership,
  recordWorkspaceUserChange,
  revokeKeysAboveRole,
  schema,
  type TenantDb,
  type Tx,
} from '@ocmgr/db';
import type { DBAdapter, DBTransactionAdapter } from 'better-auth';
import { APIError } from 'better-auth/api';
import { and, count, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { OcmgrAuth } from './config.js';
import { requireConsentAccess, requireInviterOwner, requireOwner } from './live-access.js';
import { authSchema as t } from './schema.js';
import { SsoError } from './sso.js';

export type ScimDb = NodePgDatabase<typeof t>;
type Transaction = Parameters<Parameters<ScimDb['transaction']>[0]>[0];
type PluginOptions = Parameters<typeof scim>[0];
export interface ScimAudit {
  workspaceId: string;
  connectionId: string;
  action: string;
  email?: string;
  userId?: string;
  role?: string;
  sessionsEnded?: number;
  agentConnectionsEnded?: number;
  credentialId?: string;
}
const LAST_USED_INTERVAL_SECONDS = 300;
const memberWhere = (member: Record<string, unknown>) =>
  ['organizationId', 'userId'].map((field) => ({ field, value: String(member[field]) }));
/** Requests that only an owner may make. Each is refused before it gets here, too. */
const OWNER_PATHS = new Set([
  '/organization/invite-member',
  '/organization/cancel-invitation',
  '/organization/update-member-role',
  '/organization/remove-member',
  '/organization/update',
]);

export interface ScimOptions {
  secret: string;
  publicUrl: string;
  ssoDefaultRole?: ((workspaceId: string) => Promise<'member' | 'viewer'>) | undefined;
  onScimAudit?: ((event: ScimAudit) => Promise<void>) | undefined;
}
export const SCIM_LAST_OWNER =
  'This person is the last owner of the workspace. Add another owner in Datum first.';
export function scimCredentialSecret(secret: string): string {
  return Buffer.from(hkdfSync('sha256', secret, '', 'datum-scim-credential-v1', 32)).toString(
    'base64url',
  );
}
export function scimError(
  status: 'BAD_REQUEST' | 'CONFLICT' | 'UNAUTHORIZED' | 'TOO_MANY_REQUESTS',
  detail: string,
  scimType?: string,
) {
  return new APIError(status, {
    schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'],
    status: String(
      { BAD_REQUEST: 400, CONFLICT: 409, UNAUTHORIZED: 401, TOO_MANY_REQUESTS: 429 }[status],
    ),
    detail,
    ...(scimType ? { scimType } : {}),
  });
}
export function scimAddress(value: string, domain: string): string {
  const email = value.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+$/u.test(email) || email.split('@')[1] !== domain)
    throw scimError(
      'BAD_REQUEST',
      'Only addresses on the verified SSO domain are accepted.',
      'invalidValue',
    );
  return email;
}
export function refuseScimEmailChange(previous: string, next: string) {
  if (previous.toLowerCase() !== next.trim().toLowerCase())
    throw scimError(
      'BAD_REQUEST',
      'Email addresses cannot be changed. Deprovision and provision the person again.',
      'mutability',
    );
}
export function refuseLastScimOwner(role: string, owners: number): void {
  if (role === 'owner' && owners <= 1) throw scimError('CONFLICT', SCIM_LAST_OWNER, 'mutability');
}
export function scimName(
  resource: {
    displayName?: string;
    name?: { formatted?: string; givenName?: string; familyName?: string };
  },
  managed = true,
): string | undefined {
  if (!managed) return undefined;
  return (
    resource.displayName?.trim() ||
    resource.name?.formatted?.trim() ||
    [resource.name?.givenName, resource.name?.familyName].filter(Boolean).join(' ').trim()
  );
}
/** Exact verified-domain lookup; a linked profile is always preserved. */
export async function resolveScimIdentity(
  resource: { primaryEmail: string; userName: string },
  domain: string,
  findByEmail: (email: string) => Promise<{ id: string } | null>,
) {
  const email = scimAddress(resource.primaryEmail, domain);
  scimAddress(resource.userName, domain);
  const user = await findByEmail(email);
  return user
    ? { action: 'link' as const, userId: user.id, profile: 'preserve' as const }
    : { action: 'create' as const };
}
const maskEmail = (email: string) => email.replace(/^(.).*@/, '$1•••@');
export interface RequestState {
  workspaceId: string;
  connectionId: string;
  credentialId?: string;
  refusal?: ScimAudit;
  admin?: { userId?: string; operator?: boolean };
}
interface TransactionState {
  tx: Transaction;
  audits: ScimAudit[];
}

type ConfiguredPlugin = Omit<SCIMPlugin, 'schema'> & {
  schema: { [K in keyof SCIMPlugin['schema']]-?: NonNullable<SCIMPlugin['schema'][K]> };
};
export interface ScimRuntime {
  plugin: ConfiguredPlugin;
  wrapAdapter<A extends DBAdapter | DBTransactionAdapter>(base: A): A;
  handle(request: Request, next: (request: Request) => Promise<Response>): Promise<Response>;
  setAudit(sink: (event: ScimAudit) => Promise<void>): void;
  recordAudit(event: ScimAudit): void;
  setTransport(
    throttle: (connectionId: string) => { allowed: boolean; waitMs: number },
    reconcile?: ((workspaceId: string) => Promise<void>) | undefined,
  ): void;
  withConnection<T>(state: RequestState, fn: () => Promise<T>): Promise<T>;
  currentTransaction(): Transaction;
  baseUrl: string;
}
/** Plugin transactions retain the restricted Drizzle handle for projection and grant revocation. */
export function createScimRuntime(
  db: ScimDb,
  options: ScimOptions,
  knownRole: (role: unknown) => string,
): ScimRuntime {
  const requests = new AsyncLocalStorage<RequestState>();
  const transactions = new AsyncLocalStorage<TransactionState>();
  const secret = scimCredentialSecret(options.secret);
  const originalTransaction = db.transaction.bind(db);
  let audit = options.onScimAudit;
  async function emit(event: ScimAudit) {
    try {
      await audit?.(event);
    } catch {
      // The auth change already committed. In particular, an issued token cannot be read again.
      console.error('[ocmgr] SCIM audit write failed', {
        action: event.action,
        workspaceId: event.workspaceId,
        connectionId: event.connectionId,
      });
    }
  }
  db.transaction = async (fn, config) => {
    const audits: ScimAudit[] = [];
    const result = await originalTransaction(async (tx) => {
      const request = requests.getStore();
      if (request)
        await tx.execute(
          sql`select id from auth_organization where id = ${request.workspaceId}::uuid for no key update`,
        );
      // Recheck after acquiring the workspace lock: revoke/decommission may have
      // committed after bearer middleware authenticated the request.
      if (request && !request.admin) {
        const [connection] = await tx
          .select()
          .from(t.scimManagedConnection)
          .where(
            and(
              eq(t.scimManagedConnection.connectionId, request.connectionId),
              eq(t.scimManagedConnection.status, 'active'),
            ),
          );
        const [credential] = request.credentialId
          ? await tx
              .select()
              .from(t.scimManagedCredential)
              .where(
                and(
                  eq(t.scimManagedCredential.credentialId, request.credentialId),
                  eq(t.scimManagedCredential.status, 'active'),
                ),
              )
          : [];
        if (!connection || !credential || credential.expiresAt.getTime() <= Date.now())
          throw scimError('UNAUTHORIZED', 'The SCIM bearer token is invalid or expired.');
      }
      if (request?.admin && !request.admin.operator) {
        const [owner] = request.admin.userId
          ? await tx
              .select({ role: t.member.role })
              .from(t.member)
              .where(
                and(
                  eq(t.member.organizationId, request.workspaceId),
                  eq(t.member.userId, request.admin.userId),
                ),
              )
              .for('share')
          : [];
        if (owner?.role !== 'owner')
          throw new SsoError('FORBIDDEN', 'SCIM administration requires a workspace owner.');
      }
      return transactions.run({ tx, audits }, () => fn(tx));
    }, config);
    for (const event of audits) await emit(event);
    return result;
  };
  function transaction(): TransactionState {
    const state = transactions.getStore();
    if (!state) throw new Error('SCIM projection requires the native auth transaction');
    return state;
  }
  async function provider(workspaceId: string, tx: ScimDb | Transaction = db) {
    const [row] = await tx
      .select()
      .from(t.ssoProvider)
      .where(
        and(eq(t.ssoProvider.organizationId, workspaceId), eq(t.ssoProvider.domainVerified, true)),
      )
      .limit(1);
    if (!row)
      throw scimError('BAD_REQUEST', 'SCIM requires SSO on a verified domain.', 'invalidValue');
    return row;
  }
  const projection: NonNullable<PluginOptions['projection']> = {
    async reconcileUser(state, { database }) {
      const { tx, audits } = transaction();
      const request = requests.getStore();
      if (!request || request.workspaceId !== state.provisioningDomainId)
        throw new Error('SCIM projection has no matching request boundary');
      const workspaceId = state.provisioningDomainId;
      await provider(workspaceId, tx);
      const [user] = await tx
        .select()
        .from(t.user)
        .where(eq(t.user.id, state.userId))
        .for('update');
      if (!user) throw scimError('CONFLICT', 'The linked user no longer exists.');
      const [member] = await tx
        .select()
        .from(t.member)
        .where(and(eq(t.member.organizationId, workspaceId), eq(t.member.userId, state.userId)))
        .for('update');
      if (state.active) {
        if (member) return;
        const role = knownRole((await options.ssoDefaultRole?.(workspaceId)) ?? 'member');
        if (role !== 'member' && role !== 'viewer')
          throw scimError('BAD_REQUEST', 'Invalid provisioning role.', 'invalidValue');
        await database.create({
          model: 'member',
          data: { organizationId: workspaceId, userId: state.userId, role, createdAt: new Date() },
        });
        audits.push({
          ...request,
          action: 'scim.person.provisioned',
          userId: user.id,
          email: maskEmail(user.email),
          role,
        });
        return;
      }
      if (!member) {
        // An owner removal may win the membership race. Still retire any
        // remaining workspace grant so later re-provisioning cannot revive it.
        await endWorkspaceAgentGrants(tx as unknown as Tx, { workspaceId, userId: user.id });
        // Nor may they join with an invitation from before they were turned off.
        await cancelInvitations(
          tx as unknown as Tx,
          {
            workspaceId,
            userId: user.id,
            actor: { type: 'scim', id: request.connectionId },
          },
          'invitee_turned_off_in_directory',
        );
        return;
      }
      if (member.role === 'owner') {
        const [owners] = await tx
          .select({ n: count() })
          .from(t.member)
          .where(and(eq(t.member.organizationId, workspaceId), eq(t.member.role, 'owner')));
        if ((owners?.n ?? 0) <= 1) {
          request.refusal = {
            ...request,
            action: 'scim.deprovision.refused',
            userId: user.id,
            email: maskEmail(user.email),
          };
          refuseLastScimOwner(member.role, owners?.n ?? 0);
        }
      }
      const sessions = await tx
        .select({ n: count() })
        .from(t.session)
        .where(and(eq(t.session.userId, user.id), eq(t.session.activeOrganizationId, workspaceId)));
      // Preserve the OAuth session-delete hook's revocation before the member
      // trigger ends sessions. Await each write on this transaction client;
      // offline_access refresh tokens survive logout (workspace grants below do not).
      const sessionIds = tx
        .select({ id: t.session.id })
        .from(t.session)
        .where(and(eq(t.session.userId, user.id), eq(t.session.activeOrganizationId, workspaceId)));
      for (const table of [t.oauthAccessToken, t.oauthRefreshToken])
        await tx
          .update(table)
          .set({ revoked: new Date() })
          .where(
            and(
              inArray(table.sessionId, sessionIds),
              isNull(table.revoked),
              table === t.oauthRefreshToken
                ? sql`not (${table.scopes} @> '["offline_access"]'::jsonb)`
                : undefined,
            ),
          );
      // The existing auth_member trigger ends this workspace's sessions atomically;
      // the helper ends the person's agents and API keys here in the same transaction.
      const { agentConnectionsEnded } = await endWorkspaceMembership(tx as unknown as Tx, {
        memberId: member.id,
        workspaceId,
        userId: user.id,
        actor: { type: 'scim', id: request.connectionId },
      });
      audits.push({
        ...request,
        action: 'scim.person.deprovisioned',
        userId: user.id,
        email: maskEmail(user.email),
        sessionsEnded: sessions[0]?.n ?? 0,
        agentConnectionsEnded,
      });
    },
  };
  const plugin = scim({
    connections: [],
    managedConnections: {
      credentialHashSecret: secret,
      maxActiveCredentials: 2,
      lastUsedWriteIntervalSeconds: LAST_USED_INTERVAL_SECONDS,
    },
    compatibility: { microsoftEntra: { acceptLegacyGroupSchema: true } },
    identity: {
      async resolveUser(input, { database }) {
        const sso = await provider(input.provisioningDomainId);
        return resolveScimIdentity(input.resource, sso.domain, (email) =>
          database.findOne<{ id: string }>({
            model: 'user',
            where: [{ field: 'email', value: email }],
          }),
        );
      },
      // Global enabled state belongs to memberships. Only the plugin's claimed
      // profile source may synchronize a name; linking an account never claims it.
      async reconcileUser(state, { database }) {
        if (!state.profileSourceId) return;
        const source = await database.findOne<{
          connectionId: string;
          displayName: string;
          formattedName: string;
          givenName?: string;
          familyName?: string;
        }>({ model: 'scimUser', where: [{ field: 'id', value: state.profileSourceId }] });
        if (!source || source.connectionId !== requests.getStore()?.connectionId) return;
        const name = scimName({
          displayName: source.displayName,
          name: {
            formatted: source.formattedName,
            ...(source.givenName ? { givenName: source.givenName } : {}),
            ...(source.familyName ? { familyName: source.familyName } : {}),
          },
        });
        const user = await database.findOne<{ name: string }>({
          model: 'user',
          where: [{ field: 'id', value: state.userId }],
        });
        if (name && user && user.name !== name)
          await database.update({
            model: 'user',
            where: [{ field: 'id', value: state.userId }],
            update: { name },
          });
      },
    },
    projection,
  });

  /** Includes transaction adapters: the plugin's global session deletion must stay workspace-scoped. */
  function wrapAdapter<A extends DBAdapter | DBTransactionAdapter>(base: A): A {
    const wrapped = { ...base };
    /**
     * Take the workspace lock, then check again that the person who asked still
     * owns the workspace. `guardOrganization` checked before the lock, so a
     * removal or demotion of that person may have committed since. `no key
     * update` lets a sign-in refer to the workspace while a removal waits for
     * the person who signs in.
     */
    async function lockOrganization(workspaceId: string) {
      const { tx } = transaction();
      await tx.execute(
        sql`select id from auth_organization where id = ${workspaceId}::uuid for no key update`,
      );
      const context = tryGetCurrentAuthEndpointContext();
      if (requests.getStore() || !OWNER_PATHS.has(context?.path ?? '')) return;
      await requireOwner(
        tx,
        workspaceId,
        context?.context.session?.user.id,
        context?.path === '/organization/update'
          ? 'Only a workspace owner can change its details.'
          : undefined,
      );
    }
    async function lockMember(
      member: { organizationId: string; userId: string },
      losingOwner: boolean,
    ) {
      const { tx } = transaction();
      await lockOrganization(member.organizationId);
      await tx.execute(sql`select id from auth_user where id = ${member.userId} for update`);
      if (!losingOwner) return;
      const [current] = await tx
        .select()
        .from(t.member)
        .where(
          and(
            eq(t.member.organizationId, member.organizationId),
            eq(t.member.userId, member.userId),
          ),
        );
      if (current?.role !== 'owner') return;
      const [owners] = await tx
        .select({ n: count() })
        .from(t.member)
        .where(and(eq(t.member.organizationId, member.organizationId), eq(t.member.role, 'owner')));
      refuseLastScimOwner(current.role, owners?.n ?? 0);
    }
    const personActor = (fallback?: string) => {
      const id = tryGetCurrentAuthEndpointContext()?.context.session?.user.id ?? fallback;
      return id ? { type: 'user' as const, id } : { type: 'system' as const };
    };
    async function emailOf(userId: string): Promise<{ email?: string }> {
      const user = await base.findOne<{ email: string }>({
        model: 'user',
        where: [{ field: 'id', value: userId }],
      });
      return user ? { email: maskEmail(user.email) } : {};
    }
    /**
     * History for changes a person makes in the app, in the transaction that
     * makes them. SCIM requests write their own `scim.person.*` rows.
     */
    async function record(
      change: Omit<Parameters<typeof recordWorkspaceUserChange>[1], 'actor'> & {
        actor?: ReturnType<typeof personActor>;
      },
    ) {
      if (requests.getStore()) return;
      await recordWorkspaceUserChange(transaction().tx as unknown as Tx, {
        actor: personActor(),
        ...change,
      });
    }
    wrapped.delete = (async (args: Parameters<A['delete']>[0]) => {
      if (args.model === 'member') {
        if (!transactions.getStore() && 'transaction' in base)
          return base.transaction((tx) => wrapAdapter(tx).delete(args));
        const member = await base.findOne<{
          id: string;
          organizationId: string;
          userId: string;
        }>({
          model: 'member',
          where: args.where,
        });
        if (!member) return;
        await lockMember(member, true);
        // Remove-member and leave: one helper ends every membership, so the
        // person's API keys in this workspace go in this same transaction.
        const { ended, role } = await endWorkspaceMembership(transaction().tx as unknown as Tx, {
          memberId: member.id,
          workspaceId: member.organizationId,
          userId: member.userId,
          actor: personActor(),
        });
        if (ended)
          await record({
            workspaceId: member.organizationId,
            action: 'workspace_user.removed',
            subjects: { userId: member.userId },
            before: { ...(await emailOf(member.userId)), role },
          });
        return;
      }
      return base.delete(args);
    }) as A['delete'];
    wrapped.create = (async (args: Parameters<A['create']>[0]) => {
      const request = requests.getStore();
      if (request && args.model === 'scimManagedConnection')
        await provider(request.workspaceId, transaction().tx);
      if (request && args.model === 'scimManagedCredential') {
        const { tx } = transaction();
        // The native catalog enforces the two-active-token cap before insertion.
        await tx.execute(sql`update auth_scim_managed_credential set expires_at = least(expires_at, now() + interval '7 days')
          where connection_record_id = ${String(args.data.connectionRecordId)} and status = 'active'`);
      }
      if (request && args.model === 'scimManagedConnectionEvent') {
        const { tx, audits } = transaction();
        const [connection] = await tx
          .select()
          .from(t.scimManagedConnection)
          .where(eq(t.scimManagedConnection.id, String(args.data.connectionRecordId)));
        if (connection)
          audits.push({
            workspaceId: request.workspaceId,
            connectionId: connection.connectionId,
            action: `scim.${String(args.data.type).replace('credential.', 'token.')}`,
            ...(typeof args.data.credentialId === 'string'
              ? { credentialId: args.data.credentialId }
              : {}),
          });
      }
      if (request && args.model === 'user') {
        const sso = await provider(request.workspaceId, transaction().tx);
        return base.create({
          ...args,
          data: {
            ...args.data,
            email: scimAddress(String(args.data.email), sso.domain),
            emailVerified: true,
          },
        });
      }
      if (request && args.model === 'scimUser') {
        const sso = await provider(request.workspaceId, transaction().tx);
        const data = {
          ...args.data,
          userName: scimAddress(String(args.data.userName), sso.domain),
          primaryEmail: scimAddress(String(args.data.primaryEmail), sso.domain),
        };
        const user = await base.findOne<{ email: string }>({
          model: 'user',
          where: [{ field: 'id', value: String(args.data.userId) }],
        });
        if (!user || user.email !== data.primaryEmail)
          throw scimError(
            'BAD_REQUEST',
            'The linked account must have the exact verified-domain email.',
            'invalidValue',
          );
        return base.create({ ...args, data });
      }
      if (args.model === 'member') {
        if (!transactions.getStore() && 'transaction' in base)
          return base.transaction((tx) => wrapAdapter(tx).create(args));
        knownRole(args.data.role);
        const workspaceId = String(args.data.organizationId);
        const userId = String(args.data.userId);
        await lockMember({ organizationId: workspaceId, userId }, false);
        // Joined another way, such as by the company's directory, since the
        // invitation was sent. Without this the unique index answers, as a 500.
        if (!request && (await base.findOne({ model: 'member', where: memberWhere(args.data) })))
          throw new APIError('CONFLICT', { message: 'You are already a user of this workspace.' });
        const context = tryGetCurrentAuthEndpointContext();
        const path = context?.path;
        if (path === '/organization/accept-invitation') {
          // The hook checked the inviter before the lock. A refusal here makes
          // the organization plugin put the invitation back to pending.
          const invitation = await base.findOne<{ inviterId: string; status: string }>({
            model: 'invitation',
            where: [
              { field: 'id', value: String(context?.body?.invitationId) },
              { field: 'organizationId', value: workspaceId },
            ],
          });
          // Whoever was removed since they pressed Accept stays out.
          if (invitation?.status !== 'accepted')
            throw new APIError('CONFLICT', { message: 'This invitation is no longer pending.' });
          await requireInviterOwner(transaction().tx, workspaceId, invitation.inviterId);
        }
        const created = await base.create(args);
        await record({
          workspaceId,
          // Joining by single sign-on has no earlier session: the person acts.
          actor: personActor(userId),
          action: 'workspace_user.added',
          subjects: { userId },
          after: {
            ...(await emailOf(userId)),
            role: String(args.data.role),
            ...(path === '/organization/accept-invitation'
              ? { source: 'invitation' }
              : path?.startsWith('/sso/')
                ? { source: 'sso' }
                : {}),
          },
        });
        return created;
      }
      if (args.model === 'invitation') {
        if (!transactions.getStore() && 'transaction' in base)
          return base.transaction((tx) => wrapAdapter(tx).create(args));
        await lockOrganization(String(args.data.organizationId));
        const created = await base.create<Record<string, unknown>, { id: string }>(args);
        await record({
          workspaceId: String(args.data.organizationId),
          action: 'workspace_user.invited',
          subjects: { invitationId: created.id },
          after: {
            email: maskEmail(String(args.data.email)),
            role: String(args.data.role),
            inviterId: String(args.data.inviterId),
            expiresAt: new Date(args.data.expiresAt as string | Date).toISOString(),
          },
        });
        return created;
      }
      if (args.model === 'oauthConsent') {
        if (!transactions.getStore() && 'transaction' in base)
          return base.transaction((tx) => wrapAdapter(tx).create(args));
        await requireConsentAccess(transaction().tx, options.publicUrl, args.data);
      }
      return base.create(args);
    }) as A['create'];
    wrapped.update = (async (args: Parameters<A['update']>[0]) => {
      if (args.model === 'member') {
        if (!transactions.getStore() && 'transaction' in base)
          return base.transaction((tx) => wrapAdapter(tx).update(args));
        if (args.update.role !== undefined) knownRole(args.update.role);
        const target = { model: 'member', where: args.where };
        type Member = { organizationId: string; userId: string; role: string };
        const member = await base.findOne<Member>(target);
        if (member) {
          await lockMember(member, args.update.role !== undefined && args.update.role !== 'owner');
          // Read again under the lock: a concurrent change may have set the role.
          const before = (await base.findOne<Member>(target))?.role;
          const updated = await base.update(args);
          if (updated && args.update.role !== undefined && args.update.role !== before) {
            const email = await emailOf(member.userId);
            await record({
              workspaceId: member.organizationId,
              action: 'workspace_user.role_changed',
              subjects: { userId: member.userId },
              before: { ...email, role: String(before) },
              after: { ...email, role: String(args.update.role) },
            });
            await revokeKeysAboveRole(transaction().tx as unknown as Tx, {
              workspaceId: member.organizationId,
              userId: member.userId,
              role: knownRole(args.update.role),
              actor: personActor(),
            });
          }
          return updated;
        }
      }
      // Sending an invitation again extends it; the settings page renames the workspace.
      if (args.model === 'invitation' || args.model === 'organization') {
        if (!transactions.getStore() && 'transaction' in base)
          return base.transaction((tx) => wrapAdapter(tx).update(args));
        const target = await base.findOne<{ id: string; organizationId?: string }>({
          model: args.model,
          where: args.where,
        });
        if (target) await lockOrganization(target.organizationId ?? target.id);
        if (tryGetCurrentAuthEndpointContext()?.path === '/organization/invite-member') {
          const invitation = await base.findOne<{ status: string }>({
            model: 'invitation',
            where: args.where,
          });
          if (invitation?.status !== 'pending')
            throw new APIError('CONFLICT', { message: 'This invitation is no longer pending.' });
        }
      }
      if (args.model === 'oauthConsent') {
        if (!transactions.getStore() && 'transaction' in base)
          return base.transaction((tx) => wrapAdapter(tx).update(args));
        const stored = await base.findOne<{ userId: string; resources: string[] | null }>({
          model: 'oauthConsent',
          where: args.where,
        });
        if (stored)
          await requireConsentAccess(transaction().tx, options.publicUrl, {
            ...stored,
            ...args.update,
          });
      }
      if (requests.getStore() && (args.model === 'user' || args.model === 'scimUser')) {
        const before = await base.findOne<Record<string, unknown>>({
          model: args.model,
          where: args.where,
        });
        for (const field of args.model === 'user' ? ['email'] : ['userName', 'primaryEmail']) {
          if (before && typeof args.update[field] === 'string') {
            refuseScimEmailChange(String(before[field]), args.update[field] as string);
            args = {
              ...args,
              update: {
                ...args.update,
                [field]: String(before[field]).toLowerCase(),
                ...(args.model === 'user' ? { emailVerified: before.emailVerified } : {}),
              },
            };
          }
        }
      }
      return base.update(args);
    }) as A['update'];
    // How the organization plugin writes an invitation's status.
    wrapped.incrementOne = (async (args: Parameters<A['incrementOne']>[0]) => {
      if (args.model !== 'invitation' || args.set?.status !== 'canceled')
        return base.incrementOne(args);
      if (!transactions.getStore() && 'transaction' in base)
        return base.transaction((tx) => wrapAdapter(tx).incrementOne(args));
      const target = await base.findOne<{ organizationId: string }>({
        model: 'invitation',
        where: args.where,
      });
      if (target) await lockOrganization(target.organizationId);
      const updated = await base.incrementOne<{ id: string; organizationId: string }>({
        ...args,
        where: [...args.where, { field: 'status', value: 'pending' }],
      });
      if (!updated) {
        const invitation = await base.findOne<{ status: string }>({
          model: 'invitation',
          where: args.where,
        });
        if (!invitation || invitation.status === 'canceled') return invitation;
        throw new APIError('CONFLICT', { message: 'This invitation is no longer pending.' });
      }
      await record({
        workspaceId: updated.organizationId,
        action: 'workspace_user.invitation_canceled',
        subjects: { invitationId: updated.id },
        before: { status: 'pending' },
        after: { status: 'canceled' },
      });
      return updated;
    }) as A['incrementOne'];
    function scopeSessions<T extends Parameters<A['findMany']>[0]>(args: T): T {
      const request = requests.getStore();
      return request && args.model === 'session'
        ? {
            ...args,
            where: [
              ...(args.where ?? []),
              { field: 'activeOrganizationId', value: request.workspaceId },
            ],
          }
        : args;
    }
    // Better Auth 1.7.31 snapshots sessions with findMany before deleteMany.
    // Scope both: projection already deleted ours, and an unscoped snapshot
    // runs OAuth's parallel token lookups (and logout hooks) for other workspaces.
    wrapped.findMany = ((args) => base.findMany(scopeSessions(args))) as A['findMany'];
    wrapped.deleteMany = (async (args) => {
      // Bulk membership deletes bypass the per-person revocation and owner
      // checks above. No supported endpoint needs them; fail closed if a plugin
      // or a non-endpoint caller introduces one.
      if (args.model === 'member')
        throw new APIError('BAD_REQUEST', {
          message: 'Remove workspace memberships individually.',
        });
      return base.deleteMany(scopeSessions(args));
    }) as A['deleteMany'];
    if ('transaction' in base)
      Object.assign(wrapped, {
        transaction: ((fn) =>
          base.transaction((tx) => fn(wrapAdapter(tx)))) as DBAdapter['transaction'],
      });
    return wrapped;
  }

  let throttle: ((connectionId: string) => { allowed: boolean; waitMs: number }) | undefined;
  let reconciler: ((workspaceId: string) => Promise<void>) | undefined;
  function errorResponse(status: number, detail: string, scimType?: string) {
    return Response.json(
      {
        schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'],
        status: String(status),
        detail,
        ...(scimType ? { scimType } : {}),
      },
      {
        status,
        headers: { 'content-type': 'application/scim+json', 'cache-control': 'private, no-store' },
      },
    );
  }
  async function handle(request: Request, next: (request: Request) => Promise<Response>) {
    const path = new URL(request.url).pathname;
    if (path !== '/auth/scim/v2' && !path.startsWith('/auth/scim/v2/')) return next(request);
    const token = /^Bearer (ba_scim_credential_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(
      request.headers.get('authorization') ?? '',
    )?.[1];
    if (!token) return errorResponse(401, 'A SCIM bearer token is required.');
    const [row] = await db
      .select({ credential: t.scimManagedCredential, connection: t.scimManagedConnection })
      .from(t.scimManagedCredential)
      .innerJoin(
        t.scimManagedConnection,
        eq(t.scimManagedConnection.id, t.scimManagedCredential.connectionRecordId),
      )
      .where(eq(t.scimManagedCredential.credentialId, token.split('.')[0] as string))
      .limit(1);
    const digest = createHmac('sha256', secret).update(token).digest('base64url');
    if (
      row?.credential.hashVersion !== 'v1' ||
      row.credential.status !== 'active' ||
      row.connection.status !== 'active' ||
      row.credential.expiresAt.getTime() <= Date.now() ||
      Buffer.byteLength(digest) !== Buffer.byteLength(row.credential.tokenDigest) ||
      !timingSafeEqual(Buffer.from(digest), Buffer.from(row.credential.tokenDigest))
    )
      return errorResponse(401, 'The SCIM bearer token is invalid or expired.');
    const verdict = throttle?.(row.connection.connectionId);
    if (verdict && !verdict.allowed) {
      const response = errorResponse(429, 'Too many requests.');
      response.headers.set('retry-after', String(Math.ceil(verdict.waitMs / 1000)));
      return response;
    }
    // Discovery endpoints skip the plugin's bearer middleware. Count their use too,
    // with the same write interval and compare-and-set as the native verifier.
    const now = new Date();
    const previous = row.credential.lastUsedAt;
    if (!previous || now.getTime() - previous.getTime() >= LAST_USED_INTERVAL_SECONDS * 1000)
      await db
        .update(t.scimManagedCredential)
        .set({ lastUsedAt: now })
        .where(
          and(
            eq(t.scimManagedCredential.id, row.credential.id),
            eq(t.scimManagedCredential.status, 'active'),
            previous
              ? eq(t.scimManagedCredential.lastUsedAt, previous)
              : isNull(t.scimManagedCredential.lastUsedAt),
          ),
        );
    const state: RequestState = {
      workspaceId: row.connection.provisioningDomainId,
      connectionId: row.connection.connectionId,
      credentialId: row.credential.credentialId,
    };
    const headers = new Headers(request.headers);
    for (const field of [
      'cookie',
      'origin',
      'referer',
      'sec-fetch-site',
      'sec-fetch-mode',
      'sec-fetch-dest',
    ])
      headers.delete(field);
    const response = await requests.run(state, () => next(new Request(request, { headers })));
    if (response.status === 409) {
      const body = (await response
        .clone()
        .json()
        .catch(() => null)) as { detail?: string } | null;
      if (body?.detail === SCIM_LAST_OWNER)
        await emit(
          state.refusal ?? {
            workspaceId: state.workspaceId,
            connectionId: state.connectionId,
            action: 'scim.deprovision.refused',
          },
        );
    }
    // Committed revocation must still return success if subscription cleanup is unavailable.
    // The existing periodic MCP reconciliation retries it.
    if (response.ok && request.method !== 'GET')
      await reconciler?.(state.workspaceId).catch(() => undefined);
    return response;
  }
  // The plugin adds these three tables only for managed connections, so its
  // schema type leaves them out.
  const tables = plugin.schema as BetterAuthPluginDBSchema;
  if (
    !tables.scimManagedConnection ||
    !tables.scimManagedCredential ||
    !tables.scimManagedConnectionEvent
  )
    throw new Error('SCIM managed connection schema is unavailable');
  return {
    plugin,
    wrapAdapter,
    handle,
    setAudit(sink: (event: ScimAudit) => Promise<void>) {
      audit = sink;
    },
    recordAudit(event: ScimAudit) {
      transaction().audits.push(event);
    },
    setTransport(throttleConnection: NonNullable<typeof throttle>, reconcile?: typeof reconciler) {
      throttle = throttleConnection;
      reconciler = reconcile;
    },
    withConnection<T>(state: RequestState, fn: () => Promise<T>) {
      return requests.run(state, fn);
    },
    currentTransaction: () => transaction().tx,
    baseUrl: `${options.publicUrl.replace(/\/$/, '')}/auth/scim/v2`,
  };
}

const scopes = [
  'scim.users.read',
  'scim.users.write',
  'scim.groups.read',
  'scim.groups.write',
] as const;
/** Owner-checked management; bearer credentials are issued by the native managed catalog. */
export function scimAccess(
  auth: OcmgrAuth,
  input: { workspaceId: string; userId?: string; operator?: boolean },
) {
  const workspaceId = input.workspaceId;
  async function owner() {
    if (input.operator) return;
    const [row] = input.userId
      ? await auth.db
          .select({ role: t.member.role })
          .from(t.member)
          .where(and(eq(t.member.organizationId, workspaceId), eq(t.member.userId, input.userId)))
      : [];
    if (row?.role !== 'owner')
      throw new SsoError('FORBIDDEN', 'SCIM administration requires a workspace owner.');
  }
  async function current() {
    const [row] = await auth.db
      .select()
      .from(t.scimManagedConnection)
      .where(eq(t.scimManagedConnection.provisioningDomainId, workspaceId))
      .orderBy(desc(t.scimManagedConnection.createdAt))
      .limit(1);
    return row;
  }
  async function mutate<T>(connectionId: string, fn: () => Promise<T>) {
    await owner();
    try {
      return await auth.scim.withConnection({ workspaceId, connectionId, admin: input }, async () =>
        runWithTransaction((await auth.scimContext()).adapter, fn),
      );
    } catch (error) {
      if (error instanceof APIError)
        throw new SsoError(
          error.statusCode === 409 ? 'CONFLICT' : error.statusCode === 404 ? 'NOT_FOUND' : 'USAGE',
          typeof error.body?.detail === 'string'
            ? error.body.detail
            : error.message || 'SCIM operation refused.',
        );
      throw error;
    }
  }
  const actorId = input.userId ?? 'terminal';
  async function live() {
    await owner();
    const connection = await current();
    if (connection?.status !== 'active')
      throw new SsoError('NOT_FOUND', 'No active SCIM connection.');
    return connection;
  }
  return {
    async status() {
      await owner();
      const connection = await current();
      const credentials = connection
        ? await auth.db
            .select({
              id: t.scimManagedCredential.credentialId,
              createdAt: t.scimManagedCredential.createdAt,
              expiresAt: t.scimManagedCredential.expiresAt,
              lastUsedAt: t.scimManagedCredential.lastUsedAt,
              status: t.scimManagedCredential.status,
            })
            .from(t.scimManagedCredential)
            .where(eq(t.scimManagedCredential.connectionRecordId, connection.id))
            .orderBy(desc(t.scimManagedCredential.createdAt))
        : [];
      const [people] =
        connection?.status === 'active'
          ? await auth.db
              .select({ n: count() })
              .from(t.scimUser)
              .where(
                and(
                  eq(t.scimUser.connectionId, connection.connectionId),
                  eq(t.scimUser.active, true),
                ),
              )
          : [];
      const [groups] =
        connection?.status === 'active'
          ? await auth.db
              .select({ n: count() })
              .from(t.scimGroup)
              .where(eq(t.scimGroup.connectionId, connection.connectionId))
          : [];
      const events = connection
        ? await auth.db
            .select({
              id: t.scimManagedConnectionEvent.id,
              type: t.scimManagedConnectionEvent.type,
              createdAt: t.scimManagedConnectionEvent.createdAt,
              credentialId: t.scimManagedConnectionEvent.credentialId,
            })
            .from(t.scimManagedConnectionEvent)
            .where(eq(t.scimManagedConnectionEvent.connectionRecordId, connection.id))
            .orderBy(desc(t.scimManagedConnectionEvent.sequence))
            .limit(20)
        : [];
      const lastUsed = credentials.flatMap((c) => (c.lastUsedAt ? [c.lastUsedAt.getTime()] : []));
      return {
        state: connection?.status === 'active' ? ('connected' as const) : ('disconnected' as const),
        baseUrl: auth.scim.baseUrl,
        connectionId: connection?.connectionId ?? null,
        credentials: credentials.map((c) => ({
          ...c,
          createdAt: c.createdAt.toISOString(),
          expiresAt: c.expiresAt.toISOString(),
          lastUsedAt: c.lastUsedAt?.toISOString() ?? null,
          status:
            c.status === 'active' && c.expiresAt.getTime() <= Date.now() ? 'expired' : c.status,
        })),
        activeUsers: people?.n ?? 0,
        groups: groups?.n ?? 0,
        lastRequestAt: lastUsed.length ? new Date(Math.max(...lastUsed)).toISOString() : null,
        events: events.map((e) => ({ ...e, createdAt: e.createdAt.toISOString() })),
      };
    },
    async create(days = 365) {
      if (!Number.isInteger(days) || days < 30 || days > 730)
        throw new SsoError('USAGE', 'Token lifetime must be 30 to 730 days.');
      return mutate('new', async () => {
        const [existing] = await auth.scim
          .currentTransaction()
          .select({ id: t.scimManagedConnection.id })
          .from(t.scimManagedConnection)
          .where(
            and(
              eq(t.scimManagedConnection.provisioningDomainId, workspaceId),
              eq(t.scimManagedConnection.status, 'active'),
            ),
          );
        if (existing)
          throw new SsoError('CONFLICT', 'This workspace already has an active SCIM connection.');
        const result = await auth.scim.plugin.endpoints.createSCIMManagedConnection({
          context: await auth.scimContext(),
          body: {
            creationRequestId: randomUUID(),
            provisioningDomainId: workspaceId,
            actorId,
            scopes,
            expiresAt: new Date(Date.now() + days * 86400000),
          },
        });
        return {
          baseUrl: auth.scim.baseUrl,
          token: result.token,
          credentialId: result.credential.credentialId,
          expiresAt: result.credential.expiresAt.toISOString(),
        };
      });
    },
    async rotate() {
      const connection = await live();
      return mutate(connection.connectionId, async () => {
        const result = await auth.scim.plugin.endpoints.rotateSCIMManagedCredential({
          context: await auth.scimContext(),
          body: {
            connectionId: connection.connectionId,
            provisioningDomainId: workspaceId,
            actorId,
            scopes,
            expiresAt: new Date(Date.now() + 365 * 86400000),
          },
        });
        return {
          baseUrl: auth.scim.baseUrl,
          token: result.token,
          credentialId: result.credential.credentialId,
          expiresAt: result.credential.expiresAt.toISOString(),
        };
      });
    },
    async revoke(credentialId: string) {
      const connection = await live();
      await mutate(connection.connectionId, async () =>
        auth.scim.plugin.endpoints.revokeSCIMManagedCredential({
          context: await auth.scimContext(),
          body: {
            connectionId: connection.connectionId,
            provisioningDomainId: workspaceId,
            credentialId,
            actorId,
          },
        }),
      );
      return { revoked: true };
    },
    async remove() {
      const connection = await live();
      await mutate(connection.connectionId, async () => {
        const tx = auth.scim.currentTransaction();
        // Another owner may have replaced this connection while we waited for the workspace lock.
        const [active] = await tx
          .select({ id: t.scimManagedConnection.id })
          .from(t.scimManagedConnection)
          .where(
            and(
              eq(t.scimManagedConnection.id, connection.id),
              eq(t.scimManagedConnection.status, 'active'),
            ),
          )
          .for('update');
        if (!active) throw new SsoError('NOT_FOUND', 'This SCIM connection is no longer active.');
        await tx.execute(sql`select decommission_scim_workspace(${workspaceId}::uuid, ${actorId})`);
        auth.scim.recordAudit({
          workspaceId,
          connectionId: connection.connectionId,
          action: 'scim.connection.removed',
        });
      });
      return { removed: true };
    },
  };
}

/** Auth owns mutations; the supplied tenant handle owns audit rows. Never include credentials. */
export async function writeScimAudit(db: TenantDb, event: ScimAudit): Promise<void> {
  const { workspaceId, connectionId, action, ...details } = event;
  await db.tenant(workspaceId, async (tx) => {
    await tx.insert(schema.auditEvents).values({
      actorType: 'scim',
      actorId: connectionId,
      action,
      subjects: { connectionId, ...(event.userId ? { userId: event.userId } : {}) },
      after: details,
    });
  });
}
