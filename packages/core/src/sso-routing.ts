/** Public discovery names shared by cell and central sign-in. */
export const SSO_PRESET_NAMES = {
  okta: 'Okta',
  entra: 'Microsoft Entra ID',
  google: 'Google Workspace',
  auth0: 'Auth0',
} as const;
export function ssoPresetName(preset: string): string {
  return Object.hasOwn(SSO_PRESET_NAMES, preset)
    ? SSO_PRESET_NAMES[preset as keyof typeof SSO_PRESET_NAMES]
    : 'SSO';
}
