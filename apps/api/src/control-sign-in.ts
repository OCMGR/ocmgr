/**
 * `POST /webhooks/control/sign-in` — the hosted directory asking this cell to
 * send somebody its own magic link (ADR 0049's amendment).
 *
 * login.ocmgr.com knows which cell an address belongs to and nothing else. It
 * asks the cell, server to server, and the person gets one email: this cell's
 * ordinary sign-in link. The cell decides everything a sign-in decides;
 * the directory only names the address.
 *
 * Authentication is the per-cell forward secret the directory already signs
 * Polar deliveries with (`OCMGR_POLAR_FORWARD_SECRET`, `cells add`), over
 * `<timestamp>.<id>.<body>` with a five-minute window. A sign-in request's id
 * always starts with {@link CONTROL_SIGN_IN_PREFIX}, and the Polar route refuses
 * that prefix, so neither signed message can be replayed as the other. An id
 * is also accepted once per process, so a captured request resends nothing.
 *
 * Outside `/v1` and `/auth` on purpose: it is a delivery from the operator's
 * directory, like `/webhooks/polar`, not a capability of the graph.
 */
import type { OcmgrAuth } from '@ocmgr/auth';
import { PolarSignatureError, verifyForward } from '@ocmgr/auth/polar-webhook';
import { Hono } from 'hono';
import { z } from 'zod';
import { withClientIp } from './auth-mount.js';
import { readWebhookBody } from './body.js';
import { ApiError, badRequest } from './errors.js';
import type { ApiEnv } from './principal.js';
import { verifiedWebhook } from './rate-limit.js';

export const CONTROL_SIGN_IN_PREFIX = 'sign-in:';
const Body = z.strictObject({ email: z.string().trim().toLowerCase().pipe(z.email().max(254)) });
/** Longer than the signature window, so an id cannot outlive its memory. */
const SEEN_FOR_MS = 10 * 60_000;

export function controlSignInRouter(deps: {
  auth: OcmgrAuth;
  controlSecret: string;
  log?: (message: string, fields: Record<string, unknown>) => void;
  now?: () => number;
}): Hono<ApiEnv> {
  const app = new Hono<ApiEnv>();
  const seen = new Map<string, number>();
  app.post('/webhooks/control/sign-in', async (c) => {
    const now = deps.now?.() ?? Date.now();
    for (const [id, at] of seen) if (now - at > SEEN_FOR_MS) seen.delete(id);
    const raw = await readWebhookBody(c, 4096);
    const headers: Record<string, string> = {};
    for (const [name, value] of c.req.raw.headers) headers[name.toLowerCase()] = value;
    const id = headers['webhook-id'] ?? '';
    try {
      if (!id.startsWith(CONTROL_SIGN_IN_PREFIX) || id.length > 128)
        throw new PolarSignatureError('not a sign-in request');
      verifyForward(raw, headers, deps.controlSecret, now);
    } catch (error) {
      if (!(error instanceof PolarSignatureError)) throw error;
      throw new ApiError(
        'UNAUTHENTICATED',
        'the control signature did not verify',
        'Check OCMGR_POLAR_FORWARD_SECRET against the control plane cell secret.',
      );
    }
    verifiedWebhook(c);
    if (seen.has(id)) return c.json({ sent: false, duplicate: true }, 202);
    seen.set(id, now);
    let email: string;
    try {
      email = Body.parse(JSON.parse(new TextDecoder().decode(raw))).email;
    } catch {
      throw badRequest('expected {"email": "<address>"}');
    }
    // The same call the sign-in page makes, so the same rules, budget and mail.
    const response = await deps.auth.handler(
      withClientIp(
        new Request(`${deps.auth.publicUrl}/auth/sign-in/magic-link`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: deps.auth.publicUrl },
          body: JSON.stringify({ email, callbackURL: '/' }),
        }),
        null,
      ),
    );
    if (!response.ok) {
      // Never the address: the directory falls back to its own email.
      deps.log?.('control sign-in link not sent', { status: response.status });
      return c.json({ sent: false }, 503);
    }
    return c.json({ sent: true }, 202);
  });
  return app;
}
