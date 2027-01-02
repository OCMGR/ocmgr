/**
 * Workspace logos for the app: the address `/auth/context` gives for each
 * workspace, and the route that serves the picture.
 *
 * Under `/auth` because the workspace menu draws every workspace the person
 * belongs to, and a `/v1` request names one. Changing the logo is
 * `PATCH /v1/settings`.
 */
import { listMemberships, type Membership, type OcmgrAuth } from '@ocmgr/auth';
import type { TenantDb } from '@ocmgr/db';
import {
  refreshWorkspaceLogo,
  type WorkspaceLogoRuntime,
  workspaceLogo,
  workspaceLogoDue,
  workspaceLogoImage,
} from '@ocmgr/engine';
import type { Hono } from 'hono';
import { z } from 'zod';
import { unauthenticated } from './errors.js';
import { imageResponse } from './image-response.js';
import { type ApiEnv, browserSession } from './principal.js';

/** One lookup per workspace at a time in this process; the stored claim covers the others. */
const lookups = new Set<string>();

function lookUp(db: TenantDb, workspaceId: string, runtime: WorkspaceLogoRuntime): void {
  if (lookups.has(workspaceId)) return;
  lookups.add(workspaceId);
  refreshWorkspaceLogo(db, workspaceId, runtime)
    .catch(() => {
      // The claim already set when to try again; the logo on file stays.
      console.warn('workspace logo lookup failed', { workspaceId });
    })
    .finally(() => lookups.delete(workspaceId));
}

/**
 * Each workspace with its logo's address, starting a lookup for any whose
 * sources have changed. Never waits for one: the logo shows on the next read.
 */
export async function withLogos(
  db: TenantDb,
  memberships: readonly Membership[],
  runtime: WorkspaceLogoRuntime | undefined,
): Promise<(Membership & { logo: string | null })[]> {
  const result: (Membership & { logo: string | null })[] = [];
  // One at a time, so somebody in many workspaces does not take the whole pool.
  for (const membership of memberships) {
    const { workspaceId } = membership;
    const { digest, due } = await db.tenant(workspaceId, async (tx) => ({
      digest: (await workspaceLogo(tx)).digest,
      due: runtime !== undefined && (await workspaceLogoDue(tx, runtime)),
    }));
    if (due && runtime) lookUp(db, workspaceId, runtime);
    result.push({
      ...membership,
      logo: digest && `/auth/workspace-logo/${workspaceId}?v=${digest.slice(0, 16)}`,
    });
  }
  return result;
}

export function mountWorkspaceLogos(app: Hono<ApiEnv>, auth: OcmgrAuth, db: TenantDb): void {
  /**
   * For people in the workspace, whichever one is active. Everybody else gets
   * the 404 a workspace without a logo gives, so the route says nothing about
   * which workspaces exist.
   */
  app.get('/auth/workspace-logo/:workspaceId', async (c) => {
    const session = await browserSession(c, auth);
    if (session === null) throw unauthenticated('this endpoint needs a session');
    const id = z.uuid().safeParse(c.req.param('workspaceId')).data?.toLowerCase();
    const member =
      id !== undefined &&
      (await listMemberships(auth, session.userId)).some((w) => w.workspaceId === id);
    return imageResponse(c, member ? await db.tenant(id, workspaceLogoImage) : null);
  });
}
