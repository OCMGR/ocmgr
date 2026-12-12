import { PieceCredentialError } from '@ocmgr/core';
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
  if (!token)
    throw new PieceCredentialError(
      'Connect Calendly or add a personal access token to find your user and organisation.',
    );
  try {
    const response = await fetch('https://api.calendly.com/users/me', {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Account lookup failed');
    }
    const user = CurrentUser.parse(
      await readJsonBounded(response, { maxBytes: 256 * 1024, timeoutMs: 15000 }),
    ).resource;
    return {
      ...config,
      user: config.user || user.uri,
      organization: config.organization || user.current_organization,
    };
  } catch {
    // Do not reflect provider bodies, headers or tokens into errors or audit logs.
    throw new PieceCredentialError(
      'Could not find your Calendly account. Check the token and users:read permission, then retry. You can also enter the user and organisation URIs in advanced settings.',
    );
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
