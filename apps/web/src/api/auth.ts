import type { WorkspaceRole } from '@ocmgr/core';

/**
 * Signing in, from the browser's side.
 *
 * These are plain `fetch` calls against `/auth/*` rather than Better Auth's own
 * client, and that is deliberate: ADR 0012 says every `better-auth` import in
 * the repository lives in `packages/auth`, keeping a version bump a
 * single-package concern. The endpoints are JSON POSTs; there is nothing a
 * client library would do for us that `fetch` does not.
 *
 * Cookies are not mentioned anywhere below, because there is nothing to
 * mention: the API is this origin (ADR 0013), so the session cookie rides along
 * on every request `fetch` makes, and the `httpOnly` flag means this code could
 * not read it if it tried.
 */

import { localCallback } from '../lib/redirect.js';
import { workspaceFetch } from './browser-session.js';
import { BASE_URL, hideErrorDetails, SERVER_ERROR } from './client.js';

/** What `/auth/context` answers. The only endpoint that is useful unauthenticated. */
export interface AuthContext {
  workflows?: boolean;
  attentionAlerts?: boolean;
  signedIn: boolean;
  methods: { magicLink: boolean; github: boolean; slack: boolean };
  user?: {
    id: string;
    email: string;
    name: string;
    /** Same-origin photo URL, or null to draw the initial. */
    image?: string | null;
    imageSource?: PhotoSource | null;
  };
  workspaces?: Workspace[];
  activeWorkspaceId?: string | null;
  twoFactorRequired?: boolean;
  twoFactorEnabled?: boolean;
}

/** Where the signed-in person's photo came from. */
export type PhotoSource = 'upload' | 'github' | 'slack' | 'google' | 'gravatar' | 'initials';

export interface Workspace {
  id: string;
  name: string;
  slug: string;
  role: WorkspaceRole;
  /** A same-origin `/auth/workspace-logo` URL, or nothing for initials. */
  logo?: string | null;
}

export interface WorkspaceMember {
  id: string;
  userId: string;
  role: string;
  createdAt: string;
  user: { id: string; email: string; name?: string | null };
}

export interface Invitation {
  id: string;
  email: string;
  role: string | null;
  status: string;
  expiresAt: string;
  /**
   * Only on the `invite-member` response, and only when the instance could not
   * email the invitation (no SMTP, or the send failed). The owner who sent it
   * shares it themselves; no list or log carries it.
   */
  inviteUrl?: string;
}

/**
 * Keep actionable sign-in errors from either response format. Production
 * server failures use the same generic message as the rest of the UI.
 */
export class AuthError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    const hide = hideErrorDetails(status, code);
    super(hide ? SERVER_ERROR : message);
    if (hide) this.code = 'INTERNAL';
    this.name = 'AuthError';
  }
}

export async function call<T>(path: string, body?: unknown): Promise<T> {
  // Only session creation can redirect to the local SSO-required page.
  const challenge = [
    '/passkey/verify-authentication',
    '/two-factor/passkey/verify',
    '/two-factor/verify-totp',
    '/two-factor/verify-backup-code',
  ].includes(path);
  const request = new Request(new URL(`auth${path}`, BASE_URL), {
    mode: 'same-origin',
    // See workspaceFetch: without it the page's no-referrer policy sends Origin: null.
    referrerPolicy: 'same-origin',
    redirect: challenge ? 'follow' : 'error',
    cache: 'no-store',
    method: body === undefined ? 'GET' : 'POST',
    ...(body === undefined
      ? {}
      : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  // Only discovery and starting sign-in are independent of the displayed
  // session. Account and factor operations inherit the same binding as /v1.
  const publicRequest =
    path === '/context' || path.startsWith('/sign-in/') || path.startsWith('/sso/lookup?');
  const response = await (publicRequest ? fetch(request) : workspaceFetch(request));
  // A policy change during a factor challenge redirects the POST to the SSO
  // sign-in page. Fetch followed it in the background; navigate the browser too.
  if (response.redirected) {
    const target = URL.parse(response.url);
    if (
      challenge &&
      target &&
      target.origin === globalThis.location.origin &&
      target.pathname === '/' &&
      target.searchParams.get('error') === 'SSO_REQUIRED'
    ) {
      globalThis.location.assign(target.href);
      throw new AuthError(403, 'Sign in with your workspace SSO provider.', 'SSO_REQUIRED');
    }
    throw new AuthError(502, 'Unexpected sign-in redirect.');
  }
  const text = await response.text();
  let parsed: unknown = null;
  try {
    parsed = text === '' ? null : JSON.parse(text);
  } catch {
    if (response.ok) throw new AuthError(502, 'Unexpected sign-in response.');
  }
  if (!response.ok) {
    const envelope = parsed as { error?: { message?: string; code?: string } } | null;
    const problem = envelope?.error ?? (parsed as { message?: string; code?: string } | null);
    throw new AuthError(
      response.status,
      typeof problem?.message === 'string' ? problem.message : `${response.status} request failed`,
      typeof problem?.code === 'string' ? problem.code : undefined,
    );
  }
  return parsed as T;
}

export async function authContext(): Promise<AuthContext> {
  const context = await call<AuthContext>('/context');
  if (typeof context?.signedIn !== 'boolean' || !context.methods)
    throw new AuthError(502, 'Unexpected session response.');
  return context;
}

/** What the photo routes answer: the same two fields `/auth/context` carries. */
export interface PhotoState {
  image: string | null;
  imageSource: PhotoSource | null;
}

async function photoRequest(method: 'POST' | 'DELETE', path: string, file?: File) {
  const response = await workspaceFetch(
    new Request(new URL(`auth${path}`, BASE_URL), {
      method,
      ...(file ? { headers: { 'content-type': file.type }, body: file } : {}),
    }),
  );
  const parsed = (await response.json().catch(() => null)) as
    | (PhotoState & { error?: { message?: string; code?: string } })
    | null;
  if (!response.ok)
    throw new AuthError(
      response.status,
      parsed?.error?.message ?? `${response.status} request failed`,
      parsed?.error?.code,
    );
  return parsed as PhotoState;
}

/** Upload a photo; the server keeps a 256px copy it encoded itself. */
export const uploadPhoto = (file: File): Promise<PhotoState> =>
  photoRequest('POST', '/avatar', file);
/** Show the initial instead of any found photo. */
export const chooseInitials = (): Promise<PhotoState> => photoRequest('POST', '/avatar/initials');
/** Drop an upload or the initials choice; Datum looks for a photo again. */
export const removePhoto = (): Promise<PhotoState> => photoRequest('DELETE', '/avatar');
/** Change the signed-in person's display name (Better Auth's own endpoint). */
export const updateName = (name: string): Promise<unknown> => call('/update-user', { name });

/**
 * Ask for a magic link.
 *
 * The answer is the same whether or not the address has an account, and that is
 * the endpoint's design rather than an omission here: a sign-in form that says
 * "no such user" is an account-enumeration oracle for anybody who wants the
 * membership list of somebody's community.
 */
export const sendMagicLink = (email: string, callbackURL = '/'): Promise<{ status: boolean }> =>
  call('/sign-in/magic-link', { email, callbackURL: localCallback(callbackURL) });

/** Start a social round trip; the caller sends the browser to `url`. */
export const socialSignIn = (
  provider: 'github' | 'slack',
  callbackURL = '/',
): Promise<{ url: string }> =>
  call('/sign-in/social', { provider, callbackURL: localCallback(callbackURL) });

export const signOut = (): Promise<unknown> => call('/sign-out', {});

/** Switch the session's active workspace. Everything `/v1` then answers moves. */
export const setActiveWorkspace = (organizationId: string): Promise<unknown> =>
  call('/organization/set-active', { organizationId });

export const listWorkspaceMembers = (organizationId: string): Promise<WorkspaceMember[]> =>
  call<{ members: WorkspaceMember[] }>(
    `/organization/list-members?organizationId=${encodeURIComponent(organizationId)}`,
  ).then((r) => r.members ?? []);

export const listInvitations = (organizationId: string): Promise<Invitation[]> =>
  call<Invitation[]>(
    `/organization/list-invitations?organizationId=${encodeURIComponent(organizationId)}`,
  );

export const inviteMember = (input: {
  organizationId: string;
  email: string;
  role: WorkspaceRole;
}): Promise<Invitation> => call('/organization/invite-member', input);

export const cancelInvitation = (invitationId: string): Promise<unknown> =>
  call('/organization/cancel-invitation', { invitationId });

export const removeMember = (input: {
  organizationId: string;
  memberIdOrEmail: string;
}): Promise<unknown> => call('/organization/remove-member', input);

export const acceptInvitation = (invitationId: string): Promise<unknown> =>
  call('/organization/accept-invitation', { invitationId });

/**
 * What an invitation link resolves to, for the person holding it.
 *
 * Answered only to a session whose address *is* the one invited, which is why
 * the screen signs somebody in before asking: an endpoint that described an
 * invitation to anybody holding its id would name a workspace and the colleague
 * who sent it to whoever guessed a uuid.
 */
export interface PendingInvitation {
  id: string;
  email: string;
  role: string | null;
  status: string;
  expiresAt: string;
  organizationId: string;
  organizationName: string;
  organizationSlug: string;
  inviterEmail: string;
}

export const getInvitation = (invitationId: string): Promise<PendingInvitation> =>
  call<PendingInvitation>(`/organization/get-invitation?id=${encodeURIComponent(invitationId)}`);

// ---------------------------------------------------------------------------
// Agents and connectors (ADR 0009)
// ---------------------------------------------------------------------------

/**
 * An agent somebody connected over OAuth: which client, whose account it acts
 * as, what it may do, and when.
 *
 * `kind` is the only trust signal there is, and it is why the screen shows it.
 * `cimd` means the client id is an https URL and its metadata document is
 * served there, so the name is one somebody had to control that domain to
 * claim. `registered` means it filled in a registration form and chose its own
 * name.
 */
export interface Connector {
  enterprise?: {
    issuerId: string;
    issuer: string;
    personName: string;
    disconnectedAt: string | null;
    revokedAt: string | null;
  };
  grantId: string;
  clientId: string;
  name: string;
  uri: string | null;
  kind: 'cimd' | 'registered';
  userId: string;
  email: string;
  scopes: string[];
  authorisedAt: string;
  lastRenewedAt: string | null;
  /** Whether it reaches the workspace's own MCP endpoint. */
  workspace: boolean;
  /** The gateway slugs it reaches. */
  gateways: string[];
  mine: boolean;
}

export interface ConnectorsResponse {
  /** The URL to paste into Claude.ai, ChatGPT, Cursor or Claude Code. */
  mcpUrl: string;
  oauth: boolean;
  connectors: Connector[];
}

export const listConnectors = (): Promise<ConnectorsResponse> =>
  call<ConnectorsResponse>('/oauth/connectors');

export const revokeConnector = (input: {
  clientId: string;
  userId?: string;
  /** What the row reaches; without it every grant from this client goes. */
  only?: { grantId: string } | { workspace: boolean; gateways: string[] };
}): Promise<{ revoked: number }> => call('/oauth/connectors/revoke', input);

export const updateMemberRole = (input: {
  organizationId: string;
  memberId: string;
  role: Workspace['role'];
}): Promise<unknown> => call('/organization/update-member-role', input);

/** Public, domain-only lookup: never asks whether the address has an account. */
export type SsoLookup =
  | { sso: false }
  | {
      sso: true;
      required: boolean;
      providerId: string;
      preset: string;
      displayName?: string | null;
    };
export const lookupSso = (email: string): Promise<SsoLookup> =>
  call(`/sso/lookup?domain=${encodeURIComponent(email.slice(email.lastIndexOf('@') + 1))}`);
export const ssoLookupOptions = (domain: string) => ({
  queryKey: ['auth', 'sso-lookup', domain],
  queryFn: () => lookupSso(domain),
  staleTime: 60_000,
  retry: false as const,
  refetchOnWindowFocus: false,
});
export const ssoSignInUrl = (providerId: string, callbackURL = '/'): string => {
  const url = new URL(`auth/sso/start?providerId=${encodeURIComponent(providerId)}`, BASE_URL);
  const callback = localCallback(callbackURL);
  if (callback !== '/') url.searchParams.set('callbackURL', callback);
  return url.toString();
};

export interface TwoFactorSetup {
  totpURI: string;
  backupCodes: string[];
}
export const enableTwoFactor = (): Promise<TwoFactorSetup> => call('/two-factor/enable', {});
export const disableTwoFactor = (): Promise<unknown> => call('/two-factor/disable', {});
export const verifyTwoFactor = (
  code: string,
  backup = false,
  trustDevice = false,
): Promise<unknown> =>
  call(backup ? '/two-factor/verify-backup-code' : '/two-factor/verify-totp', {
    code,
    trustDevice,
  });
export const twoFactorStatus = (): Promise<{
  enabled: boolean;
  totpEnabled: boolean;
  passkeys: number;
  passkeysAllowed: boolean;
  backupCodesRemaining: number;
}> => call('/two-factor/status');
export const viewBackupCodes = (): Promise<{ backupCodes: string[] }> =>
  call('/two-factor/view-backup-codes', {});
export const regenerateBackupCodes = (): Promise<{ backupCodes: string[] }> =>
  call('/two-factor/generate-backup-codes', {});
export const resetTwoFactor = (userId: string): Promise<unknown> =>
  call('/two-factor/reset', { userId });
