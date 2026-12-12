import { startAuthentication, startRegistration } from '@simplewebauthn/browser';
import { call } from './auth.js';

export interface Passkey {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
  deviceType: string;
  backedUp: boolean;
}
export const passkeysSupported = () => typeof globalThis.PublicKeyCredential !== 'undefined';
export const listPasskeys = () => call<Passkey[]>('/passkey/list-user-passkeys');
export const renamePasskey = (id: string, name: string) =>
  call('/passkey/update-passkey', { id, name });
export const removePasskey = (id: string) => call('/passkey/delete-passkey', { id });
export async function addPasskey() {
  const optionsJSON = await call<Parameters<typeof startRegistration>[0]['optionsJSON']>(
    '/passkey/generate-register-options',
  );
  const response = await startRegistration({ optionsJSON });
  return call<{ passkey: Passkey; backupCodes?: string[] }>('/passkey/verify-registration', {
    response,
  });
}
export async function signInWithPasskey() {
  const optionsJSON = await call<Parameters<typeof startAuthentication>[0]['optionsJSON']>(
    '/passkey/generate-authenticate-options',
  );
  const response = await startAuthentication({ optionsJSON });
  return call('/passkey/verify-authentication', { response });
}
export async function verifyPasskeyFactor(trustDevice: boolean) {
  const optionsJSON = await call<Parameters<typeof startAuthentication>[0]['optionsJSON']>(
    '/two-factor/passkey/options',
    {},
  );
  const response = await startAuthentication({ optionsJSON });
  return call('/two-factor/passkey/verify', { response, trustDevice });
}
