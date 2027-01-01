/**
 * `POST /webhooks/control/hosting`: the control plane telling this instance
 * what its hosted subscription allows.
 *
 * Billing lives in the control plane. It sends the status, the date writes stop
 * and the date ingest stops; this instance stores them and compares the dates
 * with its own clock. `packages/db/src/hosting.ts` says what each one does.
 *
 * Authentication is the per-cell forward secret the directory signs every
 * message with (`OCMGR_POLAR_FORWARD_SECRET`), over `<timestamp>.<id>.<body>`
 * with a five-minute window. The id starts with {@link CONTROL_HOSTING_PREFIX},
 * so no other signed control message can be replayed here. Replaying this one
 * changes nothing: a state is stored only when its `sentAt` is strictly newer than
 * the stored one.
 */
import { PolarSignatureError, verifyForward } from '@ocmgr/auth/polar-webhook';
import { HOSTING_STATUSES, type HostingWriter } from '@ocmgr/db';
import { Hono } from 'hono';
import { z } from 'zod';
import { readWebhookBody } from './body.js';
import { ApiError, badRequest } from './errors.js';
import type { ApiEnv } from './principal.js';
import { verifiedWebhook } from './rate-limit.js';

export const CONTROL_HOSTING_PREFIX = 'hosting:';

const Instant = z.iso.datetime({ offset: true }).transform((value) => new Date(value));
const Body = z
  .strictObject({
    status: z.enum(HOSTING_STATUSES),
    readOnlyAt: Instant.nullable(),
    pausedAt: Instant.nullable(),
    /** Absent from a control plane that predates it. */
    endsAt: Instant.nullable().default(null),
    manageUrl: z
      .url({ protocol: /^https$/ })
      .max(2048)
      .nullable(),
    sentAt: Instant,
  })
  .refine(
    ({ readOnlyAt, pausedAt }) =>
      pausedAt === null || (readOnlyAt !== null && pausedAt >= readOnlyAt),
  );

export function controlHostingRouter(deps: {
  writer: HostingWriter;
  controlSecret: string;
  /** Drop the cached answer, so paying unlocks this process at once. */
  onChange?: () => void;
  now?: () => number;
}): Hono<ApiEnv> {
  const app = new Hono<ApiEnv>();
  app.post('/webhooks/control/hosting', async (c) => {
    const raw = await readWebhookBody(c, 8192);
    const headers: Record<string, string> = {};
    for (const [name, value] of c.req.raw.headers) headers[name.toLowerCase()] = value;
    const now = deps.now?.() ?? Date.now();
    const id = headers['webhook-id'] ?? '';
    try {
      if (!id.startsWith(CONTROL_HOSTING_PREFIX) || id.length > 128)
        throw new PolarSignatureError('not a hosting state');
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
    let state: z.output<typeof Body>;
    try {
      state = Body.parse(JSON.parse(new TextDecoder().decode(raw)));
    } catch {
      throw badRequest('expected {status, readOnlyAt, pausedAt, endsAt, manageUrl, sentAt}');
    }
    if (state.sentAt.getTime() > now + 5 * 60_000)
      throw badRequest('sentAt must be at most five minutes ahead of the receiver clock');
    const stored = await deps.writer.write(state);
    if (stored) deps.onChange?.();
    return c.json({ stored }, 202);
  });
  return app;
}
