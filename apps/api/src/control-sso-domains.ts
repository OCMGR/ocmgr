/** Signed, pre-tenant discovery for the hosted directory (ADR 0050). */
import { listEnabledSsoDomains, type OcmgrAuth, reserveSsoDomainRequest } from '@ocmgr/auth';
import { PolarSignatureError, verifyForward } from '@ocmgr/auth/polar-webhook';
import {
  CONTROL_SSO_DOMAINS_PREFIX,
  MAX_SSO_ROUTING_BYTES,
  SsoDomainsRequest,
  SsoDomainsResponse,
} from '@ocmgr/auth/sso-routing';
import { Hono } from 'hono';
import { readWebhookBody } from './body.js';
import { ApiError, badRequest } from './errors.js';
import type { ApiEnv } from './principal.js';
import { verifiedWebhook } from './rate-limit.js';

export function controlSsoDomainsRouter(deps: {
  auth: OcmgrAuth;
  controlSecret: string;
  now?: () => number;
}): Hono<ApiEnv> {
  const app = new Hono<ApiEnv>();
  app.post('/webhooks/control/sso-domains', async (c) => {
    c.header('cache-control', 'private, no-store');
    const now = deps.now?.() ?? Date.now();
    const raw = await readWebhookBody(c, 4096);
    const headers = Object.fromEntries(c.req.raw.headers);
    const id = headers['webhook-id'] ?? '';
    try {
      if (!id.startsWith(CONTROL_SSO_DOMAINS_PREFIX) || id.length > 128)
        throw new PolarSignatureError('not an SSO domains request');
      verifyForward(raw, headers, deps.controlSecret, now);
    } catch (error) {
      if (!(error instanceof PolarSignatureError)) throw error;
      throw new ApiError('UNAUTHENTICATED', 'the control signature did not verify');
    }
    try {
      SsoDomainsRequest.parse(JSON.parse(new TextDecoder().decode(raw)));
    } catch {
      throw badRequest('expected {}');
    }
    verifiedWebhook(c);
    if (!(await reserveSsoDomainRequest(deps.auth, id, now)))
      throw new ApiError('UNAUTHENTICATED', 'duplicate control request');
    const snapshot = SsoDomainsResponse.safeParse({
      domains: await listEnabledSsoDomains(deps.auth),
    });
    if (!snapshot.success)
      throw new ApiError('CONFIG', 'The routing snapshot exceeds the discovery contract.');
    const body = JSON.stringify(snapshot.data);
    if (Buffer.byteLength(body) > MAX_SSO_ROUTING_BYTES)
      throw new ApiError('CONFIG', 'The routing snapshot exceeds the discovery byte limit.');
    return c.body(body, 200, { 'content-type': 'application/json; charset=UTF-8' });
  });
  return app;
}
