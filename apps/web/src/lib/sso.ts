import { SSO_PRESET_NAMES } from '@ocmgr/core';

export const ssoPresets = {
  okta: {
    startInstructions:
      'Paste the Sign-in start URL as the Initiate login URI and set Login initiated by to Either Okta or App.',
    label: SSO_PRESET_NAMES.okta,
    name: SSO_PRESET_NAMES.okta,
    tile: 'O',
    instructions: 'In Okta, create an OIDC web app and paste this as its sign-in redirect URI.',
  },
  auth0: {
    startInstructions: 'Paste the Sign-in start URL as the Application Login URI.',
    label: SSO_PRESET_NAMES.auth0,
    name: SSO_PRESET_NAMES.auth0,
    tile: 'A',
    instructions:
      'In Auth0, create a Regular Web Application and paste this as an Allowed Callback URL. Keep the trailing slash in the issuer URL.',
  },
  entra: {
    startInstructions:
      'Paste the Sign-in start URL as the app’s Home page URL under Branding & properties so the My Apps tile starts sign-in at Datum.',
    label: SSO_PRESET_NAMES.entra,
    name: SSO_PRESET_NAMES.entra,
    tile: 'M',
    instructions:
      'In your app registration, add a Web platform and paste this as its redirect URI.',
  },
  google: {
    startInstructions:
      'Google Workspace OIDC has no tile setting. A SAML tile starts a fresh sign-in through Datum.',
    label: SSO_PRESET_NAMES.google,
    name: SSO_PRESET_NAMES.google,
    tile: 'G',
    instructions:
      'Create an OAuth client ID of type Web application and paste this as its authorised redirect URI.',
  },
  oidc: {
    startInstructions:
      'If your provider offers an Initiate login URI or Application login URI, paste the Sign-in start URL there.',
    label: 'Other (OIDC)',
    name: 'OIDC',
    tile: 'ID',
    instructions: 'Register a web application and paste this as its redirect URI.',
  },
} as const;
export type SsoPreset = keyof typeof ssoPresets;
export function ssoPreset(value: string): SsoPreset {
  return Object.hasOwn(ssoPresets, value) ? (value as SsoPreset) : 'oidc';
}

export function ssoProviderInfo(provider: { preset: string; displayName?: string | null }) {
  const info =
    provider.preset === 'saml'
      ? { name: 'SSO', tile: 'S' }
      : ssoPresets[ssoPreset(provider.preset)];
  return { name: provider.displayName ?? info.name, tile: info.tile };
}
