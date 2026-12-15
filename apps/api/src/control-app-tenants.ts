/** Bounded pre-tenant discovery for control's vendor webhook routing. */
import { type OcmgrAuth, reserveSsoDomainRequest } from '@ocmgr/auth';
import { verifyForward } from '@ocmgr/auth/polar-webhook';
import { schema, type TenantDb } from '@ocmgr/db';
import { and, inArray, isNull } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { readWebhookBody } from './body.js';
import { ApiError, badRequest } from './errors.js';
import type { ApiEnv } from './principal.js';
import { verifiedWebhook } from './rate-limit.js';

export const MAX_APP_TENANTS = 10_000;
const responseSchema = z.strictObject({
  tenants: z
    .array(
      z.strictObject({
        vendor: z.enum(['github', 'discord', 'slack', 'hubspot']),
        tenantId: z.string().min(1).max(256),
      }),
    )
    .max(MAX_APP_TENANTS),
});
export function controlAppTenantsRouter(deps: {
  db: TenantDb;
  auth: OcmgrAuth;
  controlSecret: string;
  now?: () => number;
}): Hono<ApiEnv> {
  const app = new Hono<ApiEnv>();
  app.post('/webhooks/control/app-tenants', async (c) => {
    c.header('cache-control', 'private, no-store');
    const now = deps.now?.() ?? Date.now();
    const raw = await readWebhookBody(c, 4096);
    const headers = Object.fromEntries(c.req.raw.headers);
    const id = headers['webhook-id'] ?? '';
    try {
      if (!deps.controlSecret || !id.startsWith('app-tenants:') || id.length > 128)
        throw new Error();
      verifyForward(raw, headers, deps.controlSecret, now);
    } catch {
      throw new ApiError('UNAUTHENTICATED', 'the control signature did not verify');
    }
    try {
      z.strictObject({}).parse(JSON.parse(raw.toString('utf8')));
    } catch {
      throw badRequest('expected {}');
    }
    verifiedWebhook(c);
    // Same durable ten-minute receipt store; the signed prefix separates the operation.
    if (!(await reserveSsoDomainRequest(deps.auth, id, now)))
      throw new ApiError('UNAUTHENTICATED', 'duplicate control request');
    const t = schema.instanceAppInstallations;
    const rows = await deps.db.sweeper((tx) =>
      tx
        .select({ kind: t.kind, tenantId: t.tenantId })
        .from(t)
        .where(
          and(
            isNull(t.releasedAt),
            inArray(t.kind, ['github', 'discord', 'slack', 'piece:hubspot']),
          ),
        )
        .orderBy(t.kind, t.tenantId)
        .limit(MAX_APP_TENANTS + 1),
    );
    const parsed = responseSchema.safeParse({
      tenants: rows.map(({ kind, tenantId }) => ({
        vendor: kind === 'piece:hubspot' ? 'hubspot' : kind,
        tenantId,
      })),
    });
    if (!parsed.success)
      throw new ApiError('CONFIG', 'The app routing snapshot exceeds the discovery contract.');
    const body = JSON.stringify(parsed.data);
    if (Buffer.byteLength(body) > 4_194_304)
      throw new ApiError('CONFIG', 'The app routing snapshot exceeds the discovery byte limit.');
    return c.body(body, 200, { 'content-type': 'application/json; charset=UTF-8' });
  });
  return app;
}
