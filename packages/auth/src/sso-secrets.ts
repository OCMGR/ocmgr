import type { DBAdapter, DBTransactionAdapter } from 'better-auth';
import { symmetricDecrypt, symmetricEncrypt } from 'better-auth/crypto';

import { currentSamlConfig } from './saml.js';

const PREFIX = 'ocmgr-sso-v1:';
/** Same primitive and instance key as auth_jwks; no tenant vault dependency. */
export async function sealSsoConfig(config: string, secret: string): Promise<string> {
  const value = JSON.parse(config);
  if (typeof value.clientSecret === 'string') {
    value.clientSecret =
      PREFIX + (await symmetricEncrypt({ key: secret, data: value.clientSecret }));
  }
  return JSON.stringify(value);
}
async function openRow<T>(row: T, secret: string): Promise<T> {
  if (row && typeof row === 'object' && 'samlConfig' in row && typeof row.samlConfig === 'string')
    return { ...row, samlConfig: currentSamlConfig(row.samlConfig) };
  if (
    !row ||
    typeof row !== 'object' ||
    !('oidcConfig' in row) ||
    typeof row.oidcConfig !== 'string'
  )
    return row;
  const config = JSON.parse(row.oidcConfig);
  if (config.clientSecret !== undefined) {
    if (typeof config.clientSecret !== 'string' || !config.clientSecret.startsWith(PREFIX)) {
      throw new Error('SSO client secret is not encrypted');
    }
    config.clientSecret = await symmetricDecrypt({
      key: secret,
      data: config.clientSecret.slice(PREFIX.length),
    });
  }
  return { ...row, oidcConfig: JSON.stringify(config) };
}
const WRAPPED = [
  'findOne',
  'findMany',
  'create',
  'update',
  'updateMany',
  'incrementOne',
  'consumeOne',
] as const;
/**
 * Wrap transaction adapters too: the callback re-reads and locks its provider.
 *
 * A copy rather than a Proxy: other wrappers (refresh-family) reassign
 * `findOne` on the adapter they are handed, and a Proxy's `get` would wrap
 * their replacement a second time, decrypting an already-plain secret.
 */
export function ssoSecretAdapter<T extends DBAdapter | DBTransactionAdapter>(
  adapter: T,
  secret: string,
): T {
  const wrapped: Record<string, unknown> = Object.create(Object.getPrototypeOf(adapter));
  Object.assign(wrapped, adapter);
  for (const key of WRAPPED) {
    const method = (adapter as unknown as Record<string, unknown>)[key];
    if (typeof method !== 'function') continue;
    wrapped[key] = async (args: Record<string, unknown>) => {
      if (args.model !== 'ssoProvider') return method.call(adapter, args);
      const next = { ...args };
      for (const field of ['data', 'update', 'set']) {
        const data = next[field] as Record<string, unknown> | undefined;
        if (data && typeof data.oidcConfig === 'string')
          next[field] = { ...data, oidcConfig: await sealSsoConfig(data.oidcConfig, secret) };
      }
      const result = await method.call(adapter, next);
      return Array.isArray(result)
        ? Promise.all(result.map((row) => openRow(row, secret)))
        : openRow(result, secret);
    };
  }
  if ('transaction' in adapter && typeof adapter.transaction === 'function') {
    const transaction = adapter.transaction.bind(adapter);
    wrapped.transaction = (fn: (tx: DBTransactionAdapter) => Promise<unknown>) =>
      transaction((tx: DBTransactionAdapter) => fn(ssoSecretAdapter(tx, secret)));
  }
  return wrapped as T;
}
