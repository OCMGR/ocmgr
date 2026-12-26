import { randomBytes } from 'node:crypto';

/** Only secrets OCMGR chooses, never provider-issued credentials. Never rotates a supplied value. */
export function initialSetupCredentials(kind: string, supplied: Record<string, string> = {}) {
  const keys = ['piece:hubspot', 'circle', 'discourse'].includes(kind)
    ? [kind === 'discourse' ? 'webhookUrlSecret' : 'secret']
    : ['piece:calendly', 'piece:typeform'].includes(kind)
      ? ['secret', 'webhookSigningKey']
      : [];
  const credentials = { ...supplied };
  for (const key of keys) {
    // An explicit empty/short value is a validation error, not permission to rotate it.
    if (credentials[key] === undefined) credentials[key] = randomBytes(32).toString('hex');
  }
  return credentials;
}
