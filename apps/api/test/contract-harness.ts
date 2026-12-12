import type { TenantDb } from '@ocmgr/db';
import { Hono } from 'hono';
import { toApiError } from '../src/errors.js';
import type { ApiEnv } from '../src/principal.js';
import { RateLimiter } from '../src/rate-limit.js';
import { v1Router } from '../src/v1/router.js';

const id = '00000000-0000-4000-8000-000000000001';
export function contractRouter(db: TenantDb) {
  const app = new Hono<ApiEnv>();
  app.use('*', async (c, next) => {
    c.set('principal', {
      kind: 'api_key',
      workspaceId: id,
      scopes: ['read', 'write', 'admin'],
      keyId: id,
    } as never);
    await next();
  });
  app.onError((error, c) => {
    const api = toApiError(error);
    return c.json(api.body, api.status);
  });
  app.route('/v1', v1Router({ db, limiter: new RateLimiter() }));
  return app;
}
