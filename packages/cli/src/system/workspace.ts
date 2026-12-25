/**
 * A CLI module allowed to touch the no-RLS system handle (AGENTS.md rule
 * 3; allowlisted in biome.json and packages/db/test/system-import-guard.test.ts):
 * workspace creation happens before a tenant exists to scope to.
 */
import { servedCredentialEnv, type CredentialEnv } from '@ocmgr/connectors';
import { CreateWorkspaceInput, type ServedWorkspaceCreator } from '@ocmgr/core';
import { createDb, schema, type TenantDb } from '@ocmgr/db';
import {
  createAdditionalWorkspace,
  createSystemDb,
  ENVIRONMENT_CREDENTIALS_LOCK,
} from '@ocmgr/db/system';
import { initializeWorkspace } from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import type pg from 'pg';
import { terminalActor } from '../actor.js';
import { CliError } from '../errors.js';
import { AdminEmail } from './auth.js';

export { workspaceSlug as slugify } from '@ocmgr/core';

/** The served capability always supplies both identities and adds the human owner. */
export function servedWorkspaceCreator(
  pool: pg.Pool,
  env: NodeJS.ProcessEnv = process.env,
): ServedWorkspaceCreator {
  return (input) =>
    createAdditionalWorkspace(
      createSystemDb(pool),
      { ...input, origin: 'served' },
      initializeWorkspace,
      env,
    );
}

/**
 * Process credentials have no tenant identity of their own, so a served
 * runtime may receive them only after proving this database has at most one
 * workspace. Database failures reject startup instead of guessing that the
 * instance is single-tenant.
 */
export async function openCheckedServedCredentialEnv(
  pool: pg.Pool,
  db: TenantDb,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ credentialEnv: CredentialEnv; close(): Promise<void> }> {
  const credentialEnv = servedCredentialEnv(env);
  if (env.OCMGR_ENV_CREDENTIALS !== '1')
    return { credentialEnv, close: async () => undefined };
  const client = await pool.connect();
  let locked = false;
  try {
    await client.query(
      'select pg_advisory_lock_shared($1, $2)',
      [...ENVIRONMENT_CREDENTIALS_LOCK],
    );
    locked = true;
    const workspaces = await db.sweeper((tx) =>
      tx.select({ id: schema.workspaces.id }).from(schema.workspaces).limit(2),
    );
    if (workspaces.length > 1)
      throw new CliError(
        'CONFIG',
        'OCMGR_ENV_CREDENTIALS=1 requires a single-workspace instance. Unset it and store connector credentials on each connection.',
      );
    let closed = false;
    return {
      credentialEnv,
      close: async () => {
        if (closed) return;
        closed = true;
        try {
          await client.query(
            'select pg_advisory_unlock_shared($1, $2)',
            [...ENVIRONMENT_CREDENTIALS_LOCK],
          );
        } finally {
          client.release();
        }
      },
    };
  } catch (error) {
    if (locked)
      await client
        .query('select pg_advisory_unlock_shared($1, $2)', [...ENVIRONMENT_CREDENTIALS_LOCK])
        .catch(() => undefined);
    client.release();
    throw error;
  }
}

export async function createWorkspace(
  pool: pg.Pool,
  input: { name: string; slug?: string; from?: string; ownerEmail?: string; dryRun?: boolean },
) {
  const details = CreateWorkspaceInput.parse({
    name: input.name,
    ...(input.slug === undefined ? {} : { slug: input.slug }),
  });
  const system = createSystemDb(pool);
  let creatorUserId: string | undefined;
  if (input.ownerEmail !== undefined) {
    const email = AdminEmail.parse(input.ownerEmail);
    const [user] = await system
      .select({ id: schema.authUser.id })
      .from(schema.authUser)
      .where(eq(schema.authUser.email, email));
    if (!user) throw new CliError('NOT_FOUND', `no user with email "${email}"`);
    creatorUserId = user.id;
  }
  let fromWorkspaceId: string | undefined;
  if (input.from !== undefined) {
    const workspace = (await listWorkspaces(pool)).find(
      (w) => w.id === input.from || w.slug === input.from,
    );
    if (!workspace) throw new CliError('NOT_FOUND', `no workspace "${input.from}"`);
    fromWorkspaceId = workspace.id;
  }
  return createAdditionalWorkspace(
    system,
    {
      ...details,
      origin: 'terminal',
      actor: terminalActor(),
      addOwnerMember: creatorUserId !== undefined,
      ...(creatorUserId === undefined ? {} : { creatorUserId }),
      ...(fromWorkspaceId === undefined ? {} : { fromWorkspaceId }),
      ...(input.dryRun === undefined ? {} : { dryRun: input.dryRun }),
    },
    initializeWorkspace,
  );
}

/** Enumerate ids through the restricted sweeper, then read each tenant normally. */
export async function listWorkspaces(pool: pg.Pool) {
  const db = createDb(pool);
  const ids = await db.sweeper((tx) =>
    tx.select({ id: schema.workspaces.id }).from(schema.workspaces),
  );
  const rows = [];
  for (const { id } of ids) {
    const [row] = await db.tenant(id, (tx) =>
      tx
        .select({
          id: schema.workspaces.id,
          name: schema.workspaces.name,
          slug: schema.workspaces.slug,
          createdAt: schema.workspaces.createdAt,
        })
        .from(schema.workspaces)
        .where(eq(schema.workspaces.id, id)),
    );
    if (row) rows.push(row);
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}
