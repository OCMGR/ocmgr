import { POSTHOG_CLIENT_PATH } from '@ocmgr/core';
import { z } from 'zod';
import { callbackUrl, endpoint } from './client.js';

export { POSTHOG_CLIENT_PATH } from '@ocmgr/core';

const PostHogClientMetadata = z.strictObject({
  client_id: z.url(),
  client_name: z.literal('Datum'),
  client_uri: z.url(),
  redirect_uris: z.array(z.url()).length(1),
  grant_types: z.tuple([z.literal('authorization_code'), z.literal('refresh_token')]),
  response_types: z.tuple([z.literal('code')]),
  token_endpoint_auth_method: z.literal('none'),
  'com.posthog': z.strictObject({ scopes: z.array(z.string()).min(1) }),
});

/** No registration or secret: PostHog fetches this HTTPS URL as the client identity. */
export function posthogClientMetadata(publicUrl: string) {
  if (new URL(publicUrl).protocol !== 'https:') return undefined;
  const base = endpoint(publicUrl);
  return PostHogClientMetadata.parse({
    client_id: new URL(POSTHOG_CLIENT_PATH, base).toString(),
    client_name: 'Datum',
    client_uri: publicUrl,
    redirect_uris: [callbackUrl(publicUrl, 'piece:posthog')],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    'com.posthog': { scopes: ['person:read', 'query:read', 'project:read'] },
  });
}

export function posthogCimdClient(
  kind: string,
  publicUrl: string,
  credentials: Readonly<Record<string, string>>,
): string | undefined {
  return kind === 'piece:posthog' && !credentials.apiKey
    ? posthogClientMetadata(publicUrl)?.client_id
    : undefined;
}
