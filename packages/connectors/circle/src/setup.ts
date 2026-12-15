import { accountLookupFailure, ConnectorSetupError } from '@ocmgr/core';
import { policyFetch, readJsonBounded } from '@ocmgr/egress';
import { z } from 'zod';
import { CircleConfig } from './config.js';

const Community = z.object({ id: z.number().int().positive().safe() });

/** Pin the token's community before create validation; no profile or secret is retained. */
export async function resolveCircleSetup(
  config: Record<string, unknown>,
  credentials: Readonly<Record<string, string>>,
  fetch: typeof globalThis.fetch = policyFetch,
): Promise<Record<string, unknown>> {
  // An explicit ID is an intentional boundary, checked by normal verification.
  if (config.communityId !== undefined) return config;
  // Validate every other setting before spending a provider request; the real
  // community ID below replaces this placeholder before the connection saves.
  CircleConfig.parse({ ...config, communityId: '1' });
  if (!credentials.token) throw new ConnectorSetupError(accountLookupFailure('circle', 'missing'));
  let response: Response;
  try {
    response = await fetch('https://app.circle.so/api/admin/v2/community', {
      headers: { Authorization: `Token ${credentials.token}`, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
  } catch (error) {
    throw new ConnectorSetupError(
      accountLookupFailure(
        'circle',
        error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'network',
      ),
    );
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new ConnectorSetupError(accountLookupFailure('circle', response.status));
  }
  try {
    const community = Community.parse(
      await readJsonBounded(response, { maxBytes: 256 * 1024, timeoutMs: 15000 }),
    );
    return { ...config, communityId: String(community.id) };
  } catch {
    throw new ConnectorSetupError(accountLookupFailure('circle', 'response'));
  }
}
