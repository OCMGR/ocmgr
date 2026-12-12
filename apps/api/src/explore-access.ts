import { resolveSession } from '@ocmgr/auth';
import { grants, resolveApiKey } from '@ocmgr/db';
import { ExploreRateLimitError, ToolAccessError } from '@ocmgr/mcp';
import { bearerToken, type Principal, scopesForRole } from './principal.js';
import type { RateLimiter } from './rate-limit.js';
import type { ServerDeps } from './types.js';

/** Nested operations spend the same principal budget as direct requests. */
export function exploreAccess(
  deps: ServerDeps,
  request: Request,
  principal: Principal,
  limiter: RateLimiter,
) {
  return async (required?: 'write'): Promise<{ adminEnabled: boolean; writeEnabled: boolean }> => {
    chargeExplore(
      limiter,
      principal.kind === 'api_key' ? principal.keyId : `user:${principal.userId}`,
    );
    if (principal.kind === 'api_key') {
      const token = bearerToken(request.headers.get('authorization') ?? undefined);
      const resolved = token ? await resolveApiKey(deps.db, token) : null;
      if (
        resolved?.ok &&
        resolved.key.workspaceId === principal.workspaceId &&
        grants(resolved.key.scopes, required ?? 'read')
      )
        return {
          adminEnabled: grants(resolved.key.scopes, 'admin'),
          writeEnabled: grants(resolved.key.scopes, 'write'),
        };
    } else if (principal.kind === 'session' && deps.auth) {
      const session = await resolveSession(deps.auth, request.headers);
      if (
        session?.workspaceId === principal.workspaceId &&
        session.userId === principal.userId &&
        session.role
      ) {
        const scopes = scopesForRole(session.role);
        if (grants(scopes, required ?? 'read'))
          return { adminEnabled: grants(scopes, 'admin'), writeEnabled: grants(scopes, 'write') };
      }
    }
    throw new ToolAccessError('FORBIDDEN', 'Explore requires live read access to this workspace');
  };
}

export function chargeExplore(limiter: RateLimiter, bucket: string): void {
  if (!limiter.take(bucket).allowed)
    throw new ExploreRateLimitError('Explore nested operation exceeds the request rate limit');
}
