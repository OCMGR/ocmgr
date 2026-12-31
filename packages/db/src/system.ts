/**
 * The no-RLS system handle. IMPORT-RESTRICTED.
 *
 * `createSystemDb(pool)` returns a drizzle instance bound to the pool's login
 * role, which owns the tables and is NOT subject to `ocmgr_app`'s grants.
 * Because the tables carry FORCE ROW LEVEL SECURITY, an unset GUC still yields
 * zero rows on a non-superuser owner — but a superuser sees everything, and the
 * owner can still write rows for any workspace by naming it. So:
 *
 * - tenant code never imports this module; it uses `db.tenant()`;
 * - the allowlist of modules that may import `@ocmgr/db/system` lives in
 *   the root `biome.json` (`noRestrictedImports` + `overrides`). Add a path
 *   there with a reason in the commit message, not here;
 * - legitimate uses: migrations, workspace creation, cross-workspace jobs
 *   (backups, `doctor`), and tests that set up two workspaces.
 *
 * `test/system-import-guard.test.ts` checks that nothing under `packages/`
 * outside the allowlist imports this file.
 */
import { randomUUID } from 'node:crypto';
import {
  MaxWorkspaces,
  RequestRefusedError,
  type WorkspaceCreation,
  workspaceSlug,
} from '@ocmgr/core';
import { and, eq, sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { PgTransactionConfig } from 'drizzle-orm/pg-core';
import type { Pool } from 'pg';
import { setRole } from './plan-recovery.js';
import { type ClientTx, inTransaction } from './pool-transaction.js';
import * as schema from './schema/index.js';
import {
  APP_ROLE,
  isWorkspaceId,
  SWEEPER_ROLE,
  type TenantDb,
  type TenantTx,
  type Tx,
  tolerateLostConnections,
} from './tenant.js';

export type WorkspaceInitializer = (db: Pick<TenantDb, 'tenant'>, id: string) => Promise<unknown>;
async function initializeInTransaction(
  tx: Tx,
  id: string,
  initialize?: WorkspaceInitializer,
  statementTimeout = '30s',
) {
  if (!initialize) return;
  const db: Pick<TenantDb, 'tenant'> = {
    async tenant(workspaceId, fn) {
      if (workspaceId !== id) throw new Error('Workspace initialization cannot switch tenant');
      await setRole(tx, APP_ROLE);
      await tx.execute(sql`select set_config('statement_timeout', ${statementTimeout}, true)`);
      return fn(Object.assign(tx, { workspaceId: id }) as TenantTx);
    },
  };
  await initialize(db, id);
}

export type SystemDb = NodePgDatabase<typeof schema>;

/** Shared by opted-in served processes; workspace creation probes it exclusively. */
export const ENVIRONMENT_CREDENTIALS_LOCK = [1868787058, 2] as const;

export function createSystemDb(pool: Pool): SystemDb {
  // The usage writer holds its own for a job's length (`createDb`).
  const db = drizzle(tolerateLostConnections(pool), { schema });
  /*
   * Transactions through the same checkout the tenant handle uses, not
   * drizzle's pool transaction, which leaks its client when `begin` fails on
   * a connection the server already ended. The pool here is not always the
   * handle's own: `serve` builds the hosting writer on its shared pool and
   * the sign-up path's workspace creation on Better Auth's, so every leaked
   * slot would leave one less for every request.
   */
  db.transaction = <T>(fn: (tx: ClientTx) => Promise<T>, config?: PgTransactionConfig) =>
    inTransaction(pool, undefined, fn, config);
  return db;
}

export { schema };

/**
 * Create a workspace with its settings row. The id is minted here and the GUC
 * set to it inside the transaction, because under FORCE ROW LEVEL SECURITY
 * even the owner can only insert rows for the current tenant.
 */
export async function createWorkspace(
  db: SystemDb,
  input: { name: string; slug: string; id?: string },
  initialize?: WorkspaceInitializer,
): Promise<string> {
  const id = input.id ?? randomUUID();
  if (!isWorkspaceId(id)) throw new TypeError(`workspace id must be a uuid, got ${id}`);
  await db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.workspace_id', ${id}, true)`);
    await tx.insert(schema.workspaces).values({ id, name: input.name, slug: input.slug });
    /*
     * Raw SQL, and only the key column.
     *
     * Drizzle's insert names *every* column with its default, which makes this
     * one statement depend on the schema being at head — so a workspace created
     * against a database migrated to an earlier version fails on a column that
     * does not exist there yet. `packages/db/test/drain.test.ts` deliberately
     * migrates to 0015. Every other column has a default;
     * naming none of them is both shorter and version-proof.
     */
    await tx.execute(sql`insert into workspace_settings (workspace_id) values (${id})`);
    await initializeInTransaction(tx, id, initialize);
  });
  return id;
}

/**
 * The same, plus the Better Auth organisation that *is* it (ADR 0012).
 *
 * One transaction, so the pair either both exist or neither does. This is the
 * bootstrap path a person takes at a terminal. Additional workspaces use
 * `createAdditionalWorkspace` below, including Better Auth's organisation
 * hook, which reuses the organisation already committed by that function.
 *
 * `createWorkspace` on its own remains the right call for a workspace nobody
 * signs in to — a test fixture, a spike, an import target.
 */
export async function createWorkspaceWithOrganisation(
  db: SystemDb,
  input: { name: string; slug: string; id?: string },
  initialize?: WorkspaceInitializer,
): Promise<string> {
  const id = input.id ?? randomUUID();
  if (!isWorkspaceId(id)) throw new TypeError(`workspace id must be a uuid, got ${id}`);
  await db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.workspace_id', ${id}, true)`);
    await tx.insert(schema.workspaces).values({ id, name: input.name, slug: input.slug });
    // Raw, for the reason `createWorkspace` gives above.
    await tx.execute(sql`insert into workspace_settings (workspace_id) values (${id})`);
    await tx.insert(schema.authOrganization).values({ id, name: input.name, slug: input.slug });
    await initializeInTransaction(tx, id, initialize);
  });
  return id;
}

/** Served callers must supply both identities; only a terminal may create a root. */
export type AdditionalWorkspaceInput = WorkspaceCreation & {
  /** Terminal preview executes every check and initialization, then rolls back. */
  dryRun?: boolean;
} & (
    | {
        origin: 'served';
        creatorUserId: string;
        fromWorkspaceId: string;
        addOwnerMember: true;
        logo?: string;
        metadata?: string;
      }
    | {
        origin: 'terminal';
        addOwnerMember: boolean;
        creatorUserId?: string;
        fromWorkspaceId?: string;
        actor?: { type: 'operator'; id: string };
      }
  );

/**
 * One creation transaction for Better Auth and the future tool/terminal bindings.
 * Advisory key (1868787058, 1) is reserved for instance workspace creation.
 * It serializes the sweeper's instance count and the insert across processes.
 * Initialization runs last, under the app role, and failure rolls everything back.
 */
export async function createAdditionalWorkspace(
  db: SystemDb,
  input: AdditionalWorkspaceInput,
  initialize?: WorkspaceInitializer,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ id: string; name: string; slug: string; billingWorkspaceId: string | null }> {
  if (
    (input.origin !== 'terminal' && (!input.fromWorkspaceId || !input.creatorUserId)) ||
    (input.addOwnerMember && !input.creatorUserId)
  ) {
    throw new RequestRefusedError(
      'FORBIDDEN',
      'A workspace needs a human owner and an active workspace.',
    );
  }
  const limit = MaxWorkspaces.safeParse(env.OCMGR_MAX_WORKSPACES);
  if (!limit.success)
    throw new RequestRefusedError('CONFIG', 'OCMGR_MAX_WORKSPACES must be a positive integer.');
  const environmentCredentials = env.OCMGR_ENV_CREDENTIALS === '1';
  const slug = input.slug ?? workspaceSlug(input.name);
  const id = randomUUID();
  const preview = new Error('Workspace creation preview');
  let previewResult:
    | { id: string; name: string; slug: string; billingWorkspaceId: string | null }
    | undefined;
  try {
    return await db.transaction(async (tx) => {
      // The auth pool normally runs as ocmgr_auth. This allowlisted operation
      // uses the login owner only in this transaction; the pool keeps its role.
      await setRole(tx, 'none');
      if (input.fromWorkspaceId && input.creatorUserId) {
        // The lock order of a removal: the workspace, the person, the membership.
        await tx
          .select({ id: schema.authOrganization.id })
          .from(schema.authOrganization)
          .where(eq(schema.authOrganization.id, input.fromWorkspaceId))
          .for('share');
        await tx
          .select({ id: schema.authUser.id })
          .from(schema.authUser)
          .where(eq(schema.authUser.id, input.creatorUserId))
          .for('key share');
        const [owner] = await tx
          .select({ id: schema.authMember.id })
          .from(schema.authMember)
          .where(
            and(
              eq(schema.authMember.organizationId, input.fromWorkspaceId),
              eq(schema.authMember.userId, input.creatorUserId as string),
              eq(schema.authMember.role, 'owner'),
            ),
          )
          .for('share')
          .limit(1);
        if (!owner)
          throw new RequestRefusedError(
            'FORBIDDEN',
            'Only an owner of the current workspace can create another workspace.',
          );
      }
      // Better Auth's pool defaults to 10s. Give both the serialized creation
      // and its initializer room to finish; LOCAL resets on commit/rollback.
      await tx.execute(sql`set local statement_timeout = '60s'`);
      await tx.execute(sql`select pg_advisory_xact_lock(1868787058, 1)`);
      const environmentLock = await tx.execute<{ available: boolean }>(
        sql`select pg_try_advisory_xact_lock(${ENVIRONMENT_CREDENTIALS_LOCK[0]}, ${ENVIRONMENT_CREDENTIALS_LOCK[1]}) as available`,
      );
      await setRole(tx, SWEEPER_ROLE);
      const [count] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(schema.workspaces);
      const workspaceCount = count?.count ?? 0;
      if (environmentLock.rows[0]?.available !== true && workspaceCount >= 1) {
        throw new RequestRefusedError(
          'CONFLICT',
          'A served process has OCMGR_ENV_CREDENTIALS=1, which restricts this instance to one workspace.',
          'Stop that process, unset OCMGR_ENV_CREDENTIALS, and store connector credentials on each connection before creating another workspace.',
        );
      }
      if (environmentCredentials && workspaceCount >= 1) {
        throw new RequestRefusedError(
          'CONFLICT',
          'OCMGR_ENV_CREDENTIALS=1 restricts this instance to one workspace.',
          'Unset OCMGR_ENV_CREDENTIALS and store connector credentials on each connection before creating another workspace.',
        );
      }
      if (limit.data !== undefined && workspaceCount >= limit.data) {
        throw new RequestRefusedError(
          'CONFLICT',
          'This instance has reached its workspace limit.',
          `OCMGR_MAX_WORKSPACES is ${limit.data}. Raise OCMGR_MAX_WORKSPACES to add more workspaces.`,
        );
      }
      await setRole(tx, 'none');
      let billingWorkspaceId: string | null = null;
      if (input.fromWorkspaceId) {
        await tx.execute(
          sql`select set_config('app.workspace_id', ${input.fromWorkspaceId}, true)`,
        );
        const [parent] = await tx
          .select({ billingWorkspaceId: schema.workspaceSettings.billingWorkspaceId })
          .from(schema.workspaceSettings)
          .where(eq(schema.workspaceSettings.workspaceId, input.fromWorkspaceId));
        if (!parent)
          throw new RequestRefusedError('NOT_FOUND', 'The current workspace has no settings.');
        billingWorkspaceId = parent.billingWorkspaceId ?? input.fromWorkspaceId;
      }
      await tx.execute(sql`select set_config('app.workspace_id', ${id}, true)`);
      await tx.insert(schema.workspaces).values({ id, name: input.name, slug });
      // Inserted bare, then the family root is set by UPDATE: the restrictive
      // INSERT policy (0043, 0091, 0303) is scoped to ocmgr_app, and the login
      // role here can be a member of it, so a settings row is never inserted
      // with billing columns filled. The owner role holds UPDATE on them.
      await tx.execute(sql`insert into workspace_settings (workspace_id) values (${id})`);
      if (billingWorkspaceId !== null) {
        await tx
          .update(schema.workspaceSettings)
          .set({ billingWorkspaceId })
          .where(eq(schema.workspaceSettings.workspaceId, id));
      }
      await tx.insert(schema.authOrganization).values({
        id,
        name: input.name,
        slug,
        ...(input.origin === 'served' ? { logo: input.logo, metadata: input.metadata } : {}),
      });
      if (input.creatorUserId && (input.origin === 'served' || input.addOwnerMember)) {
        await tx.insert(schema.authMember).values({
          id: randomUUID(),
          organizationId: id,
          userId: input.creatorUserId,
          role: 'owner',
        });
      }
      const source = input.fromWorkspaceId ?? id;
      const actor =
        input.origin === 'served'
          ? { type: 'user' as const, id: input.creatorUserId }
          : (input.actor ?? { type: 'operator' as const });
      await tx.execute(sql`select set_config('app.workspace_id', ${source}, true)`);
      await tx.insert(schema.auditEvents).values({
        workspaceId: source,
        actorType: actor.type,
        actorId: 'id' in actor ? actor.id : null,
        action: 'workspace.created',
        subjects: { workspaceId: id },
        after: { id, name: input.name, slug, billingWorkspaceId },
      });
      await tx.execute(sql`select set_config('app.workspace_id', ${id}, true)`);
      await initializeInTransaction(tx, id, initialize, '60s');
      const result = { id, name: input.name, slug, billingWorkspaceId };
      if (input.dryRun) {
        previewResult = result;
        throw preview;
      }
      return result;
    });
  } catch (error) {
    if (error === preview && previewResult) return previewResult;
    // Drizzle wraps the driver's SQLSTATE in cause. Match the terminal path's
    // slug collision wording, without exposing the driver's SQL or parameters.
    for (
      let cause: unknown = error, depth = 0;
      cause && typeof cause === 'object' && depth < 8;
      cause = (cause as { cause?: unknown }).cause, depth++
    ) {
      const pg = cause as { code?: string; constraint?: string };
      if (pg.code === '23505' && pg.constraint?.includes('slug')) {
        throw new RequestRefusedError(
          'CONFLICT',
          `a workspace with the slug "${slug}" already exists`,
          input.slug === undefined
            ? 'Pick a different --name, or pass --slug <slug> to choose the slug yourself.'
            : 'Pass a different --slug.',
        );
      }
    }
    throw error;
  }
}
