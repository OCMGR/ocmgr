/**
 * @ocmgr/auth — Better Auth for humans (ADR 0012).
 *
 * Every `better-auth` import in the repository is under `src/`; nothing else
 * depends on the library, so a version bump is read here and nowhere else.
 */

export {
  BILLING_HINT,
  BILLING_MODES,
  BILLING_OFF,
  type BillingAccess,
  type BillingConfig,
  type BillingMode,
  type BillingPolar,
  type BillingState,
  billingConfigProblem,
  billingFromEnv,
  createCheckout,
  createPolarClient,
  GRACE_DAYS,
  ingestUsageEvent,
  isPlanEventType,
  listSubscriptions,
  POLAR_SERVERS,
  POLAR_VERSION,
  type PolarLike,
  type PolarServer,
  PolarSignatureError,
  type PolarUsageLike,
  type PolarWebhook,
  planAccess,
  planFromSubscription,
  planStatusFor,
  portalUrl,
  readProductAllowance,
  readWebhook,
  tierForProduct,
  usageMeterConfigProblem,
  validateUsageMeters,
  type WorkspacePlan,
  workspaceOfSubscription,
} from './billing.js';
export {
  AUTH_BASE_PATH,
  CLIENT_IP_HEADER,
  CLIENT_REGISTRATIONS_PER_MINUTE,
  type CreateAuthOptions,
  createAuth,
  createAuthPool,
  MAGIC_LINK_MARKER,
  MAGIC_LINKS_PER_MINUTE,
  type MagicLink,
  OAUTH_CONSENT_PATH,
  OAUTH_LOGIN_PATH,
  type OAuthApp,
  type OcmgrAuth,
  slugify,
} from './config.js';
export {
  type Connector,
  type ConnectorKind,
  type ConsentSnapshot,
  consentCovers,
  consentGrant,
  consentScopes,
  consentSnapshot,
  type GrantTargets,
  keepOtherWorkspaceConsents,
  listConnectors,
  pruneUnusedClients,
  revokeConnector,
  UNUSED_CLIENT_TTL_MS,
} from './connectors.js';
export * from './enterprise-clients.js';
export { enterpriseGrantAccess, enterpriseTokenGrant } from './enterprise-grants.js';
export { createFormCsrf, type FormCsrf } from './form-csrf.js';
export {
  createIdpAssertionValidator,
  type IdpActor,
  type IdpAssertionReason,
  IdpAssertionRefusal,
  type IdpAssertionRepository,
  type IdpAssertionResult,
  type IdpGrantKind,
  type ValidatedIdpAssertion,
  type ValidateIdpAssertionInput,
} from './idp-assertion.js';
export { idpAssertionRepository } from './idp-assertion-repository.js';
export type { LogFn, Mailer } from './mailer.js';
export { createMailer } from './mailer.js';
export {
  AS_SCOPES,
  DPOP_ALGORITHMS,
  gatewayRegistrationInResource,
  gatewayResource,
  gatewaySlugInResource,
  grantableScopes,
  IDENTITY_SCOPES,
  isLoopback,
  MCP_DOCS,
  MCP_SCOPES,
  type McpScope,
  mcpResource,
  oauthScopesForRole,
  protectedResourceMetadata,
  publicUrlOriginProblem,
  publicUrlProblem,
  resourceValues,
  trimSlash,
  workspaceInResource,
} from './mcp.js';
export * from './note-mentions.js';
export {
  type AccessTokenClaims,
  createMcpGuard,
  insufficientScope,
  type McpGuard,
} from './resource.js';
export { type ScimAudit, scimAccess, writeScimAudit } from './scim.js';
export { scopesForRole } from './scopes.js';
export {
  auditActorNames,
  emailsForUsers,
  listMemberships,
  listWorkspaceMembers,
  type Membership,
  memberRole,
  resolveSession,
  type SessionPrincipal,
  workspaceMemberContact,
} from './session.js';
export {
  hasSamlProvider,
  listEnabledSsoDomains,
  lookupSso,
  reserveSsoDomainRequest,
  type SsoAccess,
  SsoError,
  ssoAccess,
  ssoRequirement,
} from './sso.js';
export {
  AddTrustedIssuerInput,
  CopyTrustedIssuerInput,
  type TrustedIssuer,
  type TrustedIssuerAccess,
  TrustedIssuerGrant,
  TrustedIssuerView,
  trustedIssuerAccess,
  UpdateTrustedIssuerInput,
} from './trusted-issuers.js';
export { TWO_FACTOR_FRESH_MS } from './two-factor.js';
export { clearUserTwoFactor, resetUserTwoFactor } from './two-factor-reset.js';
export * from './usage-notifications.js';
export {
  canSeeUserPhoto,
  clearUserPhoto,
  FOUND_PHOTO_REFRESH_MS,
  type FoundPhotoOrigin,
  setFoundUserPhoto,
  setUserPhoto,
  signInPhotoUrl,
  type UserPhotoRow,
  type UserPhotoSource,
  userPhotoBytes,
  userPhotoState,
} from './user-photo.js';
export { workspaceAccess } from './workspace-access.js';
