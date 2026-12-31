import { clearUserTwoFactor } from '@ocmgr/auth';
/**
 * The bootstrap: handing a freshly installed instance to a human.
 *
 * An agent can install ocmgr end to end (ADR 0019) and then cannot sign
 * in, because signing in needs an inbox. This is the seam. It runs at a
 * terminal, where the person already has `DATABASE_URL` — strictly more
 * authority than the session it is about to mint — so it needs no session of
 * its own, and it is the only path that can make the *first* owner of a
 * workspace, since every other path requires an owner to invite you.
 *
 * Like `workspace.ts` beside it, this is allowlisted to use the no-RLS system
 * handle (AGENTS.md rule 3): it writes rows that belong to no tenant, in a
 * database where the tenant may not exist yet.
 */

import { randomUUID } from 'node:crypto';
import type { MagicLink, OcmgrAuth } from '@ocmgr/auth';
import { createAuth, createAuthPool, publicUrlProblem, writeScimAudit } from '@ocmgr/auth';
import { WorkspaceRole } from '@ocmgr/core';
import {
  APP_ROLE,
  AUTH_ROLE,
  createDb,
  endWorkspaceMembership,
  hostingAccess,
  joinDemoWorkspace,
  needsWorkspaceFactor,
  readHostingState,
  revokeKeysAboveRole,
  setRole,
  type TenantDb,
} from '@ocmgr/db';
import { createAdditionalWorkspace, createSystemDb, schema } from '@ocmgr/db/system';
import { initializeWorkspace } from '@ocmgr/engine';
import { and, asc, eq, gt, inArray } from 'drizzle-orm';
import type pg from 'pg';
import { z } from 'zod';
import { CliError } from '../errors.js';
import { isHosted } from '../runtime-env.js';

export const AdminEmail = z.string().trim().toLowerCase().pipe(z.email());
export const AdminRole = WorkspaceRole;
const AdminUserChange = z.discriminatedUnion('action', [
  z.object({ action: z.literal('invite'), email: AdminEmail, role: AdminRole.default('member') }),
  z.object({ action: z.literal('cancel-invite'), invitationId: z.string().min(1) }),
  z.object({ action: z.literal('reset-two-factor'), email: AdminEmail }),
  z.object({ action: z.literal('remove'), email: AdminEmail }),
  z.object({ action: z.literal('role'), email: AdminEmail, role: AdminRole }),
]);

/** Auth writes and their tenant audit commit together, using each role only for its tables. */
export async function changeWorkspaceUser(
  pool: pg.Pool,
  workspaceId: string,
  raw: z.input<typeof AdminUserChange>,
  dryRun = false,
) {
  const input = AdminUserChange.parse(raw);
  return createDb(pool).tenant(workspaceId, async (tx) => {
    const [workspace] = await tx
      .select()
      .from(schema.workspaces)
      .where(eq(schema.workspaces.id, workspaceId));
    if (!workspace) throw new CliError('NOT_FOUND', `no workspace ${workspaceId}`);
    await setRole(tx, AUTH_ROLE);
    // Serialize operator changes before counting owners, including concurrent demotions.
    await tx
      .select({ id: schema.authOrganization.id })
      .from(schema.authOrganization)
      .where(eq(schema.authOrganization.id, workspaceId))
      .for('no key update');
    // A two-factor reset in the browser locks the person and then the memberships.
    if (input.action !== 'cancel-invite' && input.action !== 'invite')
      await tx
        .select({ id: schema.authUser.id })
        .from(schema.authUser)
        .where(eq(schema.authUser.email, input.email))
        .for('update');
    const members = await tx
      .select({
        id: schema.authMember.id,
        userId: schema.authMember.userId,
        email: schema.authUser.email,
        role: schema.authMember.role,
      })
      .from(schema.authMember)
      .innerJoin(schema.authUser, eq(schema.authUser.id, schema.authMember.userId))
      .where(eq(schema.authMember.organizationId, workspaceId))
      .orderBy(asc(schema.authMember.id))
      // An invitation only reads them, and then refers to its sender.
      .for(input.action === 'invite' ? 'share' : 'update', { of: schema.authMember });
    const audit = async (
      action: string,
      subjects: Record<string, string>,
      before: Record<string, string> | null,
      after: Record<string, string | number> | null,
    ) => {
      await setRole(tx, APP_ROLE);
      await tx
        .insert(schema.auditEvents)
        .values({ actorType: 'user', actorId: 'terminal', action, subjects, before, after });
    };
    if (input.action === 'invite') {
      if (members.some((m) => m.email === input.email))
        throw new CliError(
          'CONFLICT',
          'That address already belongs to this workspace.',
          'Use `ocmgr admin user role --email … --role member|owner|viewer` to change access.',
        );
      const owner = members.find((m) => m.role === 'owner');
      if (!owner)
        throw new CliError(
          'CONFLICT',
          'Create the first owner before inviting users.',
          'Run `ocmgr admin user create --email …`.',
        );
      const [pending] = await tx
        .select({ id: schema.authInvitation.id })
        .from(schema.authInvitation)
        .where(
          and(
            eq(schema.authInvitation.organizationId, workspaceId),
            eq(schema.authInvitation.email, input.email),
            eq(schema.authInvitation.status, 'pending'),
            gt(schema.authInvitation.expiresAt, new Date()),
          ),
        );
      if (pending)
        throw new CliError(
          'CONFLICT',
          'That address already has a pending invitation.',
          'List it with `ocmgr admin user list`, then use `ocmgr admin user cancel-invite <invitationId>`.',
        );
      const id = randomUUID();
      const expiresAt = new Date(Date.now() + 48 * 60 * 60 * 1000);
      if (!dryRun) {
        await tx.insert(schema.authInvitation).values({
          id,
          organizationId: workspaceId,
          email: input.email,
          role: input.role,
          expiresAt,
          inviterId: owner.userId,
        });
        await audit('workspace_user.invited', { invitationId: id }, null, {
          email: input.email,
          role: input.role,
          inviterId: owner.userId,
          expiresAt: expiresAt.toISOString(),
        });
      }
      return {
        action: input.action,
        workspaceId,
        workspaceName: workspace.name,
        email: input.email,
        role: input.role,
        invitationId: id,
        expiresAt: expiresAt.toISOString(),
        dryRun,
      };
    }
    if (input.action === 'cancel-invite') {
      const [invitation] = await tx
        .select()
        .from(schema.authInvitation)
        .where(
          and(
            eq(schema.authInvitation.organizationId, workspaceId),
            eq(schema.authInvitation.id, input.invitationId),
          ),
        )
        .for('update');
      if (!invitation)
        throw new CliError('NOT_FOUND', 'No invitation in this workspace has that ID.');
      if (invitation.status !== 'pending')
        throw new CliError('CONFLICT', `That invitation is ${invitation.status}.`);
      if (!dryRun) {
        await tx
          .update(schema.authInvitation)
          .set({ status: 'canceled' })
          .where(eq(schema.authInvitation.id, invitation.id));
        await audit(
          'workspace_user.invitation_canceled',
          { invitationId: invitation.id },
          { status: invitation.status },
          { status: 'canceled' },
        );
      }
      return {
        action: input.action,
        workspaceId,
        invitationId: invitation.id,
        canceled: true,
        dryRun,
      };
    }
    const member = members.find((m) => m.email === input.email);
    if (!member)
      throw new CliError(
        'NOT_FOUND',
        'That address is not a user in this workspace.',
        'Run `ocmgr admin user list`.',
      );
    if (input.action === 'reset-two-factor') {
      const passkeys = await tx
        .select({ id: schema.authPasskey.id })
        .from(schema.authPasskey)
        .where(eq(schema.authPasskey.userId, member.userId));
      const passkeysRemoved = passkeys.length;
      if (!dryRun) {
        await clearUserTwoFactor(tx, member.userId);
        await audit('workspace_user.two_factor_reset', { userId: member.userId }, null, {
          passkeysRemoved,
        });
      }
      return {
        action: input.action,
        workspaceId,
        userId: member.userId,
        reset: true,
        passkeysRemoved,
        dryRun,
      };
    }
    if (
      member.role === 'owner' &&
      (input.action === 'remove' || input.role !== 'owner') &&
      members.filter((m) => m.role === 'owner').length === 1
    )
      throw new CliError(
        'CONFLICT',
        'Cannot remove or demote the last owner.',
        'Add another owner first.',
      );
    if (!dryRun && (input.action === 'remove' || member.role !== input.role)) {
      if (input.action === 'remove')
        await endWorkspaceMembership(tx, {
          memberId: member.id,
          workspaceId,
          userId: member.userId,
          actor: { type: 'operator', id: 'terminal' },
        });
      else {
        await tx
          .update(schema.authMember)
          .set({ role: input.role })
          .where(eq(schema.authMember.id, member.id));
        await revokeKeysAboveRole(tx, {
          workspaceId,
          userId: member.userId,
          role: input.role,
          actor: { type: 'operator', id: 'terminal' },
        });
      }
      await audit(
        input.action === 'remove' ? 'workspace_user.removed' : 'workspace_user.role_changed',
        { userId: member.userId },
        { email: member.email, role: member.role },
        input.action === 'remove' ? null : { email: member.email, role: input.role },
      );
    }
    return {
      action: input.action,
      workspaceId,
      userId: member.userId,
      email: member.email,
      previousRole: member.role,
      role: input.action === 'role' ? input.role : null,
      removed: input.action === 'remove',
      dryRun,
    };
  });
}

export interface AuthEnv {
  secret: string;
  publicUrl: string;
  smtpUrl?: string | undefined;
  mailFrom?: string | undefined;
}

/**
 * The two variables sign-in cannot work without, read once and refused loudly.
 *
 * `OCMGR_PUBLIC_URL` is not optional here even though it is elsewhere: a
 * magic link is an absolute URL, and one built from a guess is one that lands
 * on the wrong host or on nothing.
 */
export function authEnv(env: NodeJS.ProcessEnv = process.env): AuthEnv {
  const secret = env.OCMGR_AUTH_SECRET;
  if (secret === undefined || secret === '') {
    throw new CliError(
      'CONFIG',
      'OCMGR_AUTH_SECRET is not set, so this instance has no sign-in',
      'Run `ocmgr doctor --init` to generate one, put it in the environment the server reads, and restart. Until then the instance is reachable by API key alone.',
    );
  }
  const publicUrl = env.OCMGR_PUBLIC_URL;
  if (publicUrl === undefined || publicUrl === '') {
    throw new CliError(
      'CONFIG',
      'OCMGR_PUBLIC_URL is not set, so a sign-in link would have nowhere to point',
      'Set it to the URL people type, scheme included: OCMGR_PUBLIC_URL=https://ocmgr.example.com.',
    );
  }
  return {
    secret,
    publicUrl,
    ...(env.SMTP_URL !== undefined && env.SMTP_URL !== '' ? { smtpUrl: env.SMTP_URL } : {}),
    ...(env.OCMGR_MAIL_FROM !== undefined && env.OCMGR_MAIL_FROM !== ''
      ? { mailFrom: env.OCMGR_MAIL_FROM }
      : {}),
  };
}

export interface AuthHandle {
  auth: OcmgrAuth;
  /** Every link the mailer produced during this command. */
  links: MagicLink[];
  close(): Promise<void>;
}

/**
 * An auth instance for a one-shot command.
 *
 * The social providers are deliberately not configured: this command never
 * completes an OAuth round trip, and passing credentials it will not use would
 * only widen what a `ps` listing could show.
 */
/** `preview` leaves out the OAuth provider's start-up rows, so a dry run writes nothing. */
export function openAuth(env: AuthEnv, databaseUrl: string, preview = false): AuthHandle {
  const pool = createAuthPool(databaseUrl);
  const links: MagicLink[] = [];
  const auth = createAuth({
    onScimAudit: (event) => writeScimAudit(createDb(pool), event),
    pool,
    secret: env.secret,
    publicUrl: env.publicUrl,
    skipOAuthInit: preview,
    ...(env.smtpUrl !== undefined ? { smtpUrl: env.smtpUrl } : {}),
    ...(env.mailFrom !== undefined ? { mailFrom: env.mailFrom } : {}),
    createWorkspace: () => {
      throw new CliError(
        'INTERNAL',
        'a terminal command cannot create a workspace through Better Auth',
      );
    },
    // The command prints the link itself, in its own result. A second copy in
    // the log would be a credential written twice.
    log: () => undefined,
    onMagicLink: (link) => links.push(link),
    onSsoLink: (link) => links.push(link),
  });
  /*
   * The context is awaited before the pool is ended: the OAuth provider's
   * plugin init writes to the database, and `serve --dry-run` builds an
   * instance and shuts down immediately. See `auth.ready` in `packages/auth`.
   */
  return {
    auth,
    links,
    close: async () => {
      await auth.ready;
      await pool.end();
    },
  };
}

export interface AdminUserResult {
  userId: string;
  email: string;
  workspaceId: string;
  workspaceName: string;
  role: 'owner' | 'member' | 'viewer';
  /** True when this run created the account rather than finding it. */
  created: boolean;
  /** True when this run added the membership rather than finding it. */
  joined: boolean;
  signInUrl: string;
  emailed: boolean;
}

/**
 * Make `email` an owner of `workspaceId`, and produce a link they can use.
 *
 * Every step is idempotent, because the droplet installer and a re-run by a
 * confused operator are the same command: an existing account is reused, an
 * existing membership is left alone (including its role — this does not demote
 * or promote anybody silently), and a workspace without an organisation row
 * gets one.
 */
export async function createAdminUser(
  pool: pg.Pool,
  handle: AuthHandle,
  input: { email: string; workspaceId: string; role?: z.infer<typeof AdminRole> },
): Promise<AdminUserResult> {
  const email = AdminEmail.parse(input.email);
  const requestedRole = AdminRole.parse(input.role ?? 'owner');
  const outcome = await createDb(pool).tenant(input.workspaceId, async (tx) => {
    const [workspace] = await tx
      .select({
        id: schema.workspaces.id,
        name: schema.workspaces.name,
        slug: schema.workspaces.slug,
      })
      .from(schema.workspaces)
      .where(eq(schema.workspaces.id, input.workspaceId));
    if (workspace === undefined) {
      throw new CliError(
        'NOT_FOUND',
        `no workspace ${input.workspaceId}`,
        'Create one with `ocmgr workspace create --name …` (it prints the id), or check OCMGR_WORKSPACE.',
      );
    }

    /*
     * An organisation for a workspace that has none: without this row there is
     * nothing for a membership to reference, even if the tenant holds data.
     */
    await setRole(tx, AUTH_ROLE);
    await tx
      .insert(schema.authOrganization)
      .values({ id: workspace.id, name: workspace.name, slug: workspace.slug })
      .onConflictDoNothing();

    const [existing] = await tx
      .select({ id: schema.authUser.id })
      .from(schema.authUser)
      .where(eq(schema.authUser.email, email));
    const userId = existing?.id ?? randomUUID();
    if (existing === undefined) {
      await tx.insert(schema.authUser).values({
        id: userId,
        email,
        // Better Auth fills this in from the provider on a social sign-in; a
        // magic link has no name to offer, and the local part is a better first
        // guess than an empty string in a members list.
        name: email.split('@')[0] ?? email,
        emailVerified: false,
      });
    }

    const [member] = await tx
      .select({ id: schema.authMember.id, role: schema.authMember.role })
      .from(schema.authMember)
      .where(
        and(
          eq(schema.authMember.organizationId, workspace.id),
          eq(schema.authMember.userId, userId),
        ),
      );
    if (member === undefined) {
      await tx.insert(schema.authMember).values({
        id: randomUUID(),
        organizationId: workspace.id,
        userId,
        role: requestedRole,
      });
    }
    const role = AdminRole.parse(member?.role ?? requestedRole);
    await setRole(tx, APP_ROLE);
    await tx.insert(schema.auditEvents).values({
      actorType: 'user',
      actorId: 'terminal',
      action: member === undefined ? 'workspace_user.added' : 'workspace_user.sign_in_requested',
      subjects: { userId },
      after: { email, role },
    });
    return {
      workspace,
      userId,
      created: existing === undefined,
      joined: member === undefined,
      role,
    };
  });

  const before = handle.links.length;
  /*
   * `requireHeaders` is set on this endpoint, and rightly: over HTTP it is a
   * request from a browser and Better Auth wants its origin. Here there is no
   * browser — the caller is a shell on the machine the instance runs on — so
   * the headers are the empty set rather than a forged origin.
   */
  await handle.auth.api.signInMagicLink({
    body: { email, callbackURL: '/' },
    headers: new Headers(),
  });
  const link = handle.links[handle.links.length - 1];
  if (link === undefined || handle.links.length === before) {
    throw new CliError(
      'INTERNAL',
      'no sign-in link was produced',
      'This is a bug; please report it.',
    );
  }

  return {
    userId: outcome.userId,
    email,
    workspaceId: outcome.workspace.id,
    workspaceName: outcome.workspace.name,
    role: outcome.role,
    created: outcome.created,
    joined: outcome.joined,
    signInUrl: link.url,
    emailed: handle.auth.mailer.smtp,
  };
}

/**
 * The auth instance `ocmgr serve` gives the app, or `null`.
 *
 * `null` is a supported deployment rather than a broken one: without a signing
 * key there is no `/auth` surface, no session branch in the principal resolver,
 * and a web UI that says so instead of drawing a sign-in form nothing answers.
 * `doctor`'s `auth_secret` check reports the same thing as `skipped`.
 *
 * Unlike `openAuth` above, this one *can* create a workspace: a person signing
 * up on a hosted instance has no terminal to run `workspace create` at, and
 * Better Auth's `beforeCreateOrganization` hook is the only place that
 * ordering can be got right (see `packages/auth/src/config.ts`).
 *
 * A public URL the authorization server cannot live at — plain http on
 * anything but loopback (ADR 0009) — is the third way to get `null`, and it is
 * a *downgrade* rather than a refusal on purpose. `createAuth` throws on that
 * URL, and letting the throw out would stop the instance serving `/v1` too.
 * Turning sign-in off instead leaves the API working, makes the web UI say
 * sign-in is not configured, and leaves
 * `doctor`'s `cookie_security` and `agent_auth` checks to say exactly what to
 * change.
 */
export function openServerAuth(
  databaseUrl: string,
  tenantDb: TenantDb,
  options: {
    publicUrl?: string | undefined;
    env?: NodeJS.ProcessEnv;
    /** Reports startup failures and bounded enterprise assertion refusal diagnostics. */
    log?: (message: string, fields?: Record<string, unknown>) => void;
  } = {},
): AuthHandle | null {
  const env = options.env ?? process.env;
  const secret = env.OCMGR_AUTH_SECRET;
  const publicUrl = options.publicUrl ?? env.OCMGR_PUBLIC_URL;
  if (secret === undefined || secret === '' || publicUrl === undefined || publicUrl === '') {
    return null;
  }
  const problem = publicUrlProblem(publicUrl);
  if (problem !== null) {
    options.log?.(`sign-in: off — ${problem}`);
    return null;
  }
  const pool = createAuthPool(databaseUrl);
  const system = createSystemDb(pool);
  const links: MagicLink[] = [];
  const auth = createAuth({
    onScimAudit: (event) => writeScimAudit(tenantDb, event),
    pool,
    secret,
    publicUrl,
    assertionRefusalLog: options.log,
    needsWorkspaceFactor: needsWorkspaceFactor.bind(null, tenantDb),
    ...(isHosted(env)
      ? {
          hostingAccess: (id: string) =>
            tenantDb.tenant(id, async (tx) => hostingAccess(await readHostingState(tx))),
        }
      : {}),
    // SCIM requests already hold an auth connection while projecting membership.
    ssoDefaultRole: (workspaceId) =>
      tenantDb.tenant(workspaceId, async (tx) => {
        const [row] = await tx
          .select({ role: schema.workspaceSettings.ssoDefaultRole })
          .from(schema.workspaceSettings)
          .limit(1);
        return row?.role ?? 'member';
      }),
    demoWorkspaceId: env.OCMGR_DEMO_WORKSPACE,
    joinDemoWorkspace: (workspaceId, userId) => joinDemoWorkspace(tenantDb, workspaceId, userId),
    ...(env.SMTP_URL !== undefined && env.SMTP_URL !== '' ? { smtpUrl: env.SMTP_URL } : {}),
    ...(env.OCMGR_MAIL_FROM !== undefined && env.OCMGR_MAIL_FROM !== ''
      ? { mailFrom: env.OCMGR_MAIL_FROM }
      : {}),
    ...(oauthApp(env, 'GITHUB') !== undefined ? { github: oauthApp(env, 'GITHUB') } : {}),
    ...(oauthApp(env, 'SLACK') !== undefined ? { slack: oauthApp(env, 'SLACK') } : {}),
    createWorkspace: (input) =>
      createAdditionalWorkspace(system, { ...input, origin: 'served' }, initializeWorkspace, env),
    onMagicLink: (link) => links.push(link),
  });
  return { auth, links, close: async () => void (await pool.end()) };
}

/** `<VENDOR>_OAUTH_CLIENT_ID` + `_SECRET`, or undefined when either is missing. */
function oauthApp(
  env: NodeJS.ProcessEnv,
  vendor: 'GITHUB' | 'SLACK',
): { clientId: string; clientSecret: string } | undefined {
  const clientId = env[`${vendor}_OAUTH_CLIENT_ID`];
  const clientSecret = env[`${vendor}_OAUTH_CLIENT_SECRET`];
  // Half a pair is a misconfiguration that would otherwise show up as a button
  // that opens a vendor page saying "invalid client_id"; the button is simply
  // not drawn instead, and `/auth/context` says which methods exist.
  if (
    clientId === undefined ||
    clientId === '' ||
    clientSecret === undefined ||
    clientSecret === ''
  ) {
    return undefined;
  }
  return { clientId, clientSecret };
}

/** Creator attribution without requiring sign-in or SMTP configuration. */
export async function apiKeyCreatorEmails(
  pool: pg.Pool,
  ids: string[],
): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  return createSystemDb(pool).transaction(async (tx) => {
    await setRole(tx, AUTH_ROLE);
    const rows = await tx
      .select({ id: schema.authUser.id, email: schema.authUser.email })
      .from(schema.authUser)
      .where(inArray(schema.authUser.id, [...new Set(ids)]));
    return new Map(rows.map((row) => [row.id, row.email]));
  });
}
