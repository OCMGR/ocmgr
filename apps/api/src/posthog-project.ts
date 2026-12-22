import { endpoint, type OAuthRequestOptions } from '@ocmgr/connector-oauth';
import type { OAuth2Auth } from '@ocmgr/core';
import { policyFetch } from '@ocmgr/egress';
import { z } from 'zod';
import { ApiError } from './errors.js';

const ProjectId = z.union([
  z.string().regex(/^[0-9]+$/),
  z.number().int().positive().max(Number.MAX_SAFE_INTEGER).transform(String),
]);
const ProjectGrant = z.object({ scoped_teams: z.array(ProjectId).optional() });

/** Check the grant before entering the transaction that stores any credentials. */
export async function posthogGrantedProject(
  auth: OAuth2Auth,
  config: Record<string, unknown>,
  payload: unknown,
  accessToken: string,
  options: Pick<OAuthRequestOptions, 'fetch'> = {},
): Promise<string> {
  const grant = ProjectGrant.safeParse(payload);
  if (!grant.success)
    throw new ApiError(
      'CONFIG',
      'PostHog returned an invalid project grant. Reconnect the source.',
    );
  const projects = grant.data.scoped_teams;
  const configured = config.projectId;
  const project = configured === undefined && projects?.length === 1 ? projects[0] : configured;
  const parsed = ProjectId.safeParse(project);
  if (!parsed.success)
    throw new ApiError('CONFIG', 'Set the PostHog projectId and reconnect, choosing that project.');
  const id = parsed.data;
  if (projects !== undefined) {
    if (!projects.includes(id))
      throw new ApiError(
        'CONFIG',
        'The authorized PostHog project does not match this connection.',
      );
    return id;
  }
  // Cloud may omit scoped_teams. Its project API enforces the token's grant.
  const origin = endpoint(auth.tokenUrl, config, auth.endpointParams);
  let response: Response;
  try {
    response = await (options.fetch ?? policyFetch)(new URL(`/api/projects/${id}/`, origin), {
      headers: { authorization: `Bearer ${accessToken}` },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    void response.body?.cancel().catch(() => undefined);
  } catch {
    throw new ApiError('CONNECTOR', 'PostHog could not confirm project access. Retry connecting.');
  }
  if (response.status === 401 || response.status === 403 || response.status === 404)
    throw new ApiError('CONFIG', 'The authorized PostHog token cannot access this project.');
  if (!response.ok)
    throw new ApiError('CONNECTOR', 'PostHog could not confirm project access. Retry connecting.');
  return id;
}
