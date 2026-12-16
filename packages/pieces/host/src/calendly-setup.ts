import { accountLookupFailure, PieceCredentialError } from '@ocmgr/core';
import { policyFetch, readJsonBounded } from '@ocmgr/egress';
import { z } from 'zod';

const CurrentUser = z.object({
  resource: z.object({
    uri: z.string().regex(/^https:\/\/api\.calendly\.com\/users\/[A-Za-z0-9-]{1,64}$/),
    current_organization: z
      .string()
      .regex(/^https:\/\/api\.calendly\.com\/organizations\/[A-Za-z0-9-]{1,64}$/),
  }),
});

/** The provider owns these IDs. Never ask people to find them in an API explorer. */
export async function resolveCalendlySetup(
  config: Record<string, unknown>,
  credentials: Readonly<Record<string, string>>,
  fetch: typeof globalThis.fetch = policyFetch,
): Promise<Record<string, unknown>> {
  if (config.user && config.organization) return config;
  const token = credentials.apiKey || credentials.access_token;
  if (!token) throw new PieceCredentialError(accountLookupFailure('piece:calendly', 'missing'));
  let response: Response;
  try {
    response = await fetch('https://api.calendly.com/users/me', {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
  } catch (error) {
    throw new PieceCredentialError(
      accountLookupFailure(
        'piece:calendly',
        error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'network',
      ),
    );
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new PieceCredentialError(accountLookupFailure('piece:calendly', response.status));
  }
  try {
    const user = CurrentUser.parse(
      await readJsonBounded(response, { maxBytes: 256 * 1024, timeoutMs: 15000 }),
    ).resource;
    return {
      ...config,
      user: config.user || user.uri,
      organization: config.organization || user.current_organization,
    };
  } catch {
    throw new PieceCredentialError(accountLookupFailure('piece:calendly', 'response'));
  }
}

/** Pending consent is valid stored config, but cannot read or subscribe yet. */
export function requireCalendlyAccount(
  config: Readonly<Record<string, unknown>>,
  credentials: Readonly<Record<string, string>>,
): void {
  if (
    config.app === 'instance' &&
    (!config.user ||
      !config.organization ||
      (!credentials.apiKey && !credentials.access_token && !credentials.accessToken))
  )
    throw new PieceCredentialError(
      'Complete Calendly authorization with Connect before verifying, importing or receiving webhooks. Personal-token connections must supply their user and organization URIs.',
    );
}
