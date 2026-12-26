/**
 * Provider tenants held through an instance app (ADR 0026's amendment).
 *
 * An instance app is installed in many customers' provider tenants. Webhook
 * providers share an address; Discord instead shares one bot credential. `instance_app_installations` records which
 * connection holds each tenant, and its partial unique index is the rule that a
 * tenant belongs to one workspace at a time.
 */
import { createHash } from 'node:crypto';
import { lockWorkspace, schema, type TenantTx, type Tx } from '@ocmgr/db';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { connectionNeedsReauth } from './connection-activation.js';
import { RequestRefusedError, uniqueViolation } from './errors.js';

/** The connection kinds that can be connected through an instance app. */
export type InstanceAppKind = 'github' | 'slack' | 'piece:hubspot' | 'discord';

const RELEASE_HINT: Record<InstanceAppKind, string> = {
  discord:
    'Remove the bot from the server and verify that connection to release it. Each Discord server feeds one connection at a time.',
  github:
    'Ask whoever connected it to reconnect that connection elsewhere, or uninstall the app from the organisation on GitHub to release it. Each installation feeds one connection at a time.',
  slack:
    'Ask whoever connected it to reconnect that connection elsewhere, or remove the app from the Slack workspace to release it. Each Slack workspace feeds one connection at a time.',
  'piece:hubspot':
    'Ask whoever connected it to reconnect that connection elsewhere, or uninstall the app from the HubSpot account: HubSpot sends no uninstall notice, so the account is released when that connection next refreshes its token and is refused. Each HubSpot account feeds one connection at a time.',
};

export function instanceAppConflict(kind: InstanceAppKind) {
  return new RequestRefusedError(
    'CONFLICT',
    kind === 'discord'
      ? 'This Discord server is already connected to another Datum connection.'
      : kind === 'slack'
        ? 'This Slack workspace is already connected to another Datum connection.'
        : kind === 'piece:hubspot'
          ? 'This HubSpot account is already connected to another Datum connection.'
          : 'This installation is already connected to another Datum connection.',
    RELEASE_HINT[kind],
  );
}

/**
 * Bind a provider tenant to this connection, releasing any other tenant it held.
 *
 * Refused `CONFLICT` when another live connection, in this workspace or any
 * other, already holds the tenant. The message names neither: which workspace
 * has installed an app in an organisation is not this caller's to learn.
 */
export async function claimInstanceAppTenant(
  tx: TenantTx,
  input: {
    kind: InstanceAppKind;
    tenantId: string;
    connectionId: string;
    now?: Date;
    grantCheckStartedAt?: Date;
  },
): Promise<void> {
  const now = input.now ?? new Date();
  const [held] = await tx
    .select({ id: schema.instanceAppInstallations.id })
    .from(schema.instanceAppInstallations)
    .where(
      and(
        eq(schema.instanceAppInstallations.connectionId, input.connectionId),
        eq(schema.instanceAppInstallations.kind, input.kind),
        eq(schema.instanceAppInstallations.tenantId, input.tenantId),
        isNull(schema.instanceAppInstallations.releasedAt),
      ),
    )
    .limit(1);
  if (held) {
    if (input.grantCheckStartedAt)
      await tx
        .update(schema.instanceAppInstallations)
        .set({
          // Two successful checks of the same grant may finish out of order.
          grantCheckStartedAt: sql`greatest(${schema.instanceAppInstallations.grantCheckStartedAt}, ${input.grantCheckStartedAt.toISOString()}::timestamptz)`,
        })
        .where(eq(schema.instanceAppInstallations.id, held.id));
    return;
  }
  await releaseInstanceAppTenants(tx, { connectionId: input.connectionId, now });
  try {
    await tx.transaction(async (savepoint) => {
      await savepoint.insert(schema.instanceAppInstallations).values({
        connectionId: input.connectionId,
        kind: input.kind,
        tenantId: input.tenantId,
        createdAt: now,
        grantCheckStartedAt: input.grantCheckStartedAt,
      });
    });
  } catch (error) {
    if (uniqueViolation(error)?.constraint === 'instance_app_installations_live_key')
      throw instanceAppConflict(input.kind);
    throw error;
  }
}

/** Apply one authenticated lifecycle event to the grant its provider revoked. */
export async function revokeInstanceAppGrant(
  tx: TenantTx,
  input: {
    kind: 'github' | 'slack';
    tenantId: string;
    connectionId: string;
    action: 'connection.app_uninstalled' | 'connection.app_suspended' | 'connection.tokens_revoked';
    signedEventKey: string | Uint8Array;
    eventSecond?: number;
    now: Date;
  },
): Promise<boolean> {
  // Consent and reassignment can finish after the cross-tenant routing lookup.
  await lockWorkspace(tx, 'exclusive', 'instance.grant.revoke');
  const installations = schema.instanceAppInstallations;
  const [claim] = await tx
    .select({ grantCheckStartedAt: installations.grantCheckStartedAt })
    .from(installations)
    .where(
      and(
        eq(installations.connectionId, input.connectionId),
        eq(installations.kind, input.kind),
        eq(installations.tenantId, input.tenantId),
        isNull(installations.releasedAt),
      ),
    )
    .for('no key update');
  if (
    !claim ||
    (claim.grantCheckStartedAt &&
      input.eventSecond !== undefined &&
      input.eventSecond < Math.floor(claim.grantCheckStartedAt.getTime() / 1000))
  )
    return false;

  // The immutable audit row is the receipt. Its global key survives a move to a
  // different workspace without granting either owner a read of the other's log.
  // RFC 9562 UUIDv8, from a domain-separated SHA-256 of the signed event identity.
  const digest = createHash('sha256')
    .update(JSON.stringify(['instance-app-lifecycle', input.kind, input.tenantId]))
    .update('\0')
    .update(input.signedEventKey)
    .digest();
  digest[6] = ((digest[6] ?? 0) & 0x0f) | 0x80;
  digest[8] = ((digest[8] ?? 0) & 0x3f) | 0x80;
  const receipt = await tx
    .insert(schema.auditEvents)
    .values({
      id: digest.toString('hex', 0, 16),
      actorType: 'system',
      action: input.action,
      subjects: { connectionId: input.connectionId, kind: input.kind, app: 'instance' },
    })
    .onConflictDoNothing({ target: schema.auditEvents.id })
    .returning({ id: schema.auditEvents.id });
  if (!receipt.length) return false;
  if (input.action !== 'connection.app_suspended') await releaseInstanceAppTenants(tx, input);
  await connectionNeedsReauth(tx, input.connectionId);
  return true;
}

/** Release every live tenant a connection holds, or only the one named. */
export async function releaseInstanceAppTenants(
  tx: TenantTx,
  input: { connectionId: string; tenantId?: string; now?: Date },
): Promise<number> {
  const released = await tx
    .update(schema.instanceAppInstallations)
    .set({ releasedAt: input.now ?? new Date() })
    .where(
      and(
        eq(schema.instanceAppInstallations.connectionId, input.connectionId),
        isNull(schema.instanceAppInstallations.releasedAt),
        ...(input.tenantId !== undefined
          ? [eq(schema.instanceAppInstallations.tenantId, input.tenantId)]
          : []),
      ),
    )
    .returning({ id: schema.instanceAppInstallations.id });
  return released.length;
}

/**
 * Which connection holds a provider tenant, read before any workspace is known.
 * Pass the transaction from `db.sweeper()`; it can read nothing else here.
 */
export async function findInstanceAppTenant(
  tx: Tx,
  kind: InstanceAppKind,
  tenantId: string,
): Promise<{ workspaceId: string; connectionId: string } | undefined> {
  const [row] = await tx
    .select({
      workspaceId: schema.instanceAppInstallations.workspaceId,
      connectionId: schema.instanceAppInstallations.connectionId,
    })
    .from(schema.instanceAppInstallations)
    .where(
      and(
        eq(schema.instanceAppInstallations.kind, kind),
        eq(schema.instanceAppInstallations.tenantId, tenantId),
        isNull(schema.instanceAppInstallations.releasedAt),
      ),
    )
    .limit(1);
  return row;
}

/** Live tenants a connection holds, for its summary and its tests. */
export async function instanceAppTenants(
  tx: TenantTx,
  connectionId: string,
): Promise<{ kind: string; tenantId: string }[]> {
  return tx
    .select({
      kind: schema.instanceAppInstallations.kind,
      tenantId: schema.instanceAppInstallations.tenantId,
    })
    .from(schema.instanceAppInstallations)
    .where(
      and(
        eq(schema.instanceAppInstallations.connectionId, connectionId),
        isNull(schema.instanceAppInstallations.releasedAt),
      ),
    );
}
