import { WorkspaceRole } from '@ocmgr/core';
import type { OrganisationRole } from '@ocmgr/db';
import { decodeJwt, decodeProtectedHeader, errors, type JWTPayload, jwtVerify } from 'jose';
import { z } from 'zod';
import { idpJwksCache } from './idp-assertion-jwks.js';
import {
  MCP_SCOPES,
  mcpResource,
  oauthScopesForRole,
  RESOURCE_SCOPES,
  trimSlash,
  workspaceInResource,
} from './mcp.js';

export const IDP_ASSERTION_ALGORITHMS = [
  'RS256',
  'RS384',
  'RS512',
  'PS256',
  'ES256',
  'ES384',
  'EdDSA',
] as const;
export const IDP_ASSERTION_SKEW_SECONDS = 60;
export type IdpGrantKind = 'jwt_bearer' | 'token_exchange';
export type IdpAssertionReason =
  | 'malformed_token'
  | 'algorithm'
  | 'resource'
  | 'issuer'
  | 'ambiguous_workspace'
  | 'jwks'
  | 'signature'
  | 'claims'
  | 'audience'
  | 'expired'
  | 'issued_at'
  | 'not_before'
  | 'jti'
  | 'typ'
  | 'client_id'
  | 'subject'
  | 'not_member'
  | 'empty_scope'
  | 'actor_not_allowed'
  | 'actor_chain'
  | 'actor_depth'
  | 'replay'
  | 'repository'
  | 'grant_policy'
  | 'client_registration';

export type AssertionStep =
  | 'grant_request'
  | 'assertion_validation'
  | 'member_lookup'
  | 'scope_validation'
  | 'grant_issuance';

/** Internal reason is safe for logs/tests, never the OAuth response. Even JSON
 * serialization uses the generic protocol body; neither causes nor JWTs attach.
 */
export class IdpAssertionRefusal extends Error {
  readonly reason!: IdpAssertionReason;
  readonly error: 'invalid_grant' | 'invalid_scope' | 'invalid_target' | 'unauthorized_client';
  readonly step!: AssertionStep;
  constructor(reason: IdpAssertionReason, step: AssertionStep = 'assertion_validation') {
    const message =
      reason === 'client_registration'
        ? 'This client is not authorized for enterprise grants in this workspace; register it or use CIMD.'
        : reason === 'empty_scope'
          ? 'No requested scope is permitted.'
          : reason === 'resource'
            ? 'The requested resource is not a valid target.'
            : 'The identity assertion could not be accepted.';
    super(message);
    this.name = 'IdpAssertionRefusal';
    Object.defineProperties(this, { reason: { value: reason }, step: { value: step } });
    this.error =
      reason === 'client_registration'
        ? 'unauthorized_client'
        : reason === 'empty_scope'
          ? 'invalid_scope'
          : reason === 'resource'
            ? 'invalid_target'
            : 'invalid_grant';
  }
  toOAuthError() {
    return { error: this.error, error_description: this.message };
  }
  toJSON() {
    return this.toOAuthError();
  }
}
function refuse(reason: IdpAssertionReason): never {
  throw new IdpAssertionRefusal(reason);
}

export interface AssertionIssuer {
  id: string;
  workspaceId: string;
  issuer: string;
  jwksUri: string;
  enabled: boolean;
  allowedGrants: string[];
  acceptedAudiences: string[];
}
export interface AssertionMember {
  userId: string;
  role: OrganisationRole;
}
export interface AssertionSubject {
  workspaceId: string;
  issuer: string;
  subject: string;
  saml?: { issuer: string; nameid: string };
  email?: string;
  emailVerified: boolean;
}
export interface AssertionReceipt {
  issuerId: string;
  jti: string;
  expiresAt: Date;
}
/** Signed inputs that must still match the locked issuer policy when minting. */
export interface VerifiedReceipt extends AssertionReceipt {
  grant: IdpGrantKind;
  audiences: string[];
}
export interface IdpAssertionRepository {
  workspaceExists(workspaceId: string): Promise<boolean>;
  /** Only enabled issuers allowing this grant; two matches suffice for ambiguity. */
  findTrustedIssuers(input: {
    issuer: string;
    grant: IdpGrantKind;
    workspaceId?: string;
  }): Promise<AssertionIssuer[]>;
  resolveMember(input: AssertionSubject): Promise<AssertionMember | null>;
  /** All-or-nothing, including subject + actor: conflict must roll back both. */
  consumeJtis(receipts: AssertionReceipt[]): Promise<boolean>;
}
export interface IdpActor {
  [claim: string]: unknown;
  sub: string;
  iss?: string;
  client?: true;
  act?: IdpActor;
}
export interface ValidateIdpAssertionInput {
  token: string;
  grant: IdpGrantKind;
  resource?: string;
  clientId: string;
  /** The client's display name, recorded on the act chain so History can say who acted. */
  clientName?: string;
  /** Absent request scope lets ID-JAG use its signed scope claim. */
  requestedScopes?: readonly string[];
  actorToken?: string;
}
export interface ValidatedIdpAssertion {
  workspaceId: string;
  issuerId: string;
  userId: string;
  role: OrganisationRole;
  scopes: string[];
  subject: string;
  claims: JWTPayload & { act?: IdpActor };
  /** Retain the actor's exact trust identity as provenance too. */
  actorIssuerId?: string;
}
export type IdpAssertionResult = ValidatedIdpAssertion | IdpAssertionRefusal;

const Claims = z
  .object({
    iss: z.string().min(1),
    sub: z.string().min(1),
    exp: z.number().finite(),
    iat: z.number().finite(),
    nbf: z.number().finite().optional(),
    jti: z.string().min(1),
    aud: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
  })
  .passthrough();
// Okta documents both spellings for its SAML NameID subject format.
const SamlFormat = z.object({ format: z.enum(['saml_nameid', 'saml-nameid']) });
const SamlIdentifier = z.object({ issuer: z.string().min(1), nameid: z.string().min(1) });
function samlIdentifier(raw: unknown): AssertionSubject['saml'] {
  if (!SamlFormat.safeParse(raw).success) return undefined;
  const parsed = SamlIdentifier.safeParse(raw);
  if (!parsed.success) refuse('subject');
  return parsed.data;
}
// These identity fields can be copied into access tokens and permanent audit rows.
const Actor = z.object({
  sub: z.string().min(1),
  iss: z.string().min(1).optional(),
  name: z.string().optional(),
  client: z.literal(true).optional(),
});
function actorChain(raw: unknown, depth = 1): IdpActor | undefined {
  if (raw === undefined) return undefined;
  if (depth > 4) refuse('actor_depth');
  const parsed = Actor.safeParse(raw);
  if (!parsed.success) refuse('actor_chain');
  const prior = actorChain((raw as Record<string, unknown>).act, depth + 1);
  const { sub, name, iss, client } = parsed.data;
  return {
    sub,
    ...(name !== undefined ? { name } : {}),
    ...(iss !== undefined ? { iss } : {}),
    ...(client !== undefined ? { client } : {}),
    ...(prior ? { act: prior } : {}),
  };
}

/** Unverified claims are routing hints only; verify against the selected trust
 * before accepting identity, scopes or consuming a receipt. */
function decodeAssertion(token: string) {
  if (typeof token !== 'string' || token.length > 65_536) refuse('malformed_token');
  let header: ReturnType<typeof decodeProtectedHeader>;
  let unverified: JWTPayload;
  try {
    header = decodeProtectedHeader(token);
    unverified = decodeJwt(token);
  } catch {
    return refuse('malformed_token');
  }
  // Refuse symmetric/unsigned algorithms before any trust/key lookup.
  if (!(IDP_ASSERTION_ALGORITHMS as readonly string[]).includes(header.alg ?? ''))
    refuse('algorithm');
  return { header, unverified };
}

/** Construct once per auth instance to share a small JWKS cache. No token endpoint
 * or grant-row writes here. Successful validation consumes assertion receipts;
 * callers must authenticate/check client eligibility first and coordinate grant
 * eligibility (including Disconnect) with receipt consumption. They must also
 * check live membership/trust when minting/serving a grant.
 */
export function createIdpAssertionValidator(options: {
  publicUrl: string;
  repository: IdpAssertionRepository;
  fetch?: typeof fetch;
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  const getKey = idpJwksCache(options.fetch, now);
  const repository = options.repository;
  async function verify(token: string, grant: IdpGrantKind, workspaceId?: string) {
    const { header, unverified } = decodeAssertion(token);
    if (typeof unverified.iss !== 'string' || !unverified.iss) refuse('issuer');
    const matches = (
      await repository.findTrustedIssuers({
        issuer: unverified.iss,
        grant,
        ...(workspaceId ? { workspaceId } : {}),
      })
    ).filter(
      (row) =>
        row.enabled &&
        row.issuer === unverified.iss &&
        row.allowedGrants.includes(grant) &&
        (!workspaceId || row.workspaceId === workspaceId),
    );
    if (matches.length === 0) refuse('issuer');
    if (matches.length !== 1) refuse('ambiguous_workspace');
    const trust = matches[0] as AssertionIssuer;
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(
        token,
        async (protectedHeader) => {
          try {
            const key = await getKey(trust.jwksUri, protectedHeader);
            if (!key) refuse('jwks');
            return key;
          } catch {
            return refuse('jwks');
          }
        },
        {
          algorithms: [...IDP_ASSERTION_ALGORITHMS],
          issuer: trust.issuer,
          audience: trust.acceptedAudiences,
          requiredClaims: ['exp', 'iat', 'jti', 'sub'],
          clockTolerance: IDP_ASSERTION_SKEW_SECONDS,
          currentDate: new Date(now()),
        },
      ));
    } catch (error) {
      if (error instanceof IdpAssertionRefusal) throw error;
      if (error instanceof errors.JWTExpired) refuse('expired');
      if (error instanceof errors.JWTClaimValidationFailed) {
        const reason: Partial<Record<string, IdpAssertionReason>> = {
          aud: 'audience',
          exp: 'expired',
          iat: 'issued_at',
          nbf: 'not_before',
          jti: 'jti',
          sub: 'subject',
        };
        refuse(reason[error.claim] ?? 'claims');
      }
      refuse('signature');
    }
    const parsed = Claims.safeParse(payload);
    if (!parsed.success) refuse('claims');
    const claims = parsed.data;
    if (claims.iat > Math.floor(now() / 1000) + IDP_ASSERTION_SKEW_SECONDS) refuse('issued_at');
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    const authorizationServer = trimSlash(options.publicUrl);
    if (
      grant === 'jwt_bearer' &&
      (!audiences.includes(authorizationServer) ||
        !trust.acceptedAudiences.includes(authorizationServer))
    )
      refuse('audience');
    // This endpoint verifies bearer inputs. Client authentication alone does
    // not prove possession of the key named by an input's confirmation claim.
    if (claims.cnf !== undefined) refuse('claims');
    if (
      grant === 'token_exchange' &&
      header.typ !== undefined &&
      !['jwt', 'at+jwt', 'application/jwt', 'application/at+jwt'].includes(header.typ.toLowerCase())
    )
      refuse('typ');
    // Keep the receipt representable in Postgres/JS and below its B-tree key limit.
    const expiresAt = new Date((claims.exp + IDP_ASSERTION_SKEW_SECONDS) * 1000);
    if (!Number.isFinite(expiresAt.getTime())) refuse('expired');
    if (Buffer.byteLength(claims.jti, 'utf8') > 1024) refuse('jti');
    return {
      trust,
      claims,
      header,
      receipt: {
        issuerId: trust.id,
        jti: claims.jti,
        expiresAt,
        grant,
        audiences: grant === 'jwt_bearer' ? [authorizationServer] : audiences,
      },
    };
  }
  return async (
    input: ValidateIdpAssertionInput,
    commit?: (result: ValidatedIdpAssertion, receipts: VerifiedReceipt[]) => Promise<boolean>,
  ): Promise<IdpAssertionResult> => {
    let step: AssertionStep = 'assertion_validation';
    try {
      if (!input.clientId) refuse('client_id');
      if (input.grant !== 'jwt_bearer' && input.grant !== 'token_exchange') refuse('claims');
      let workspaceId: string | undefined;
      const claimResource =
        input.grant === 'jwt_bearer' ? decodeAssertion(input.token).unverified.resource : undefined;
      if (claimResource !== undefined && typeof claimResource !== 'string') refuse('resource');
      if (
        input.resource !== undefined &&
        claimResource !== undefined &&
        input.resource !== claimResource
      )
        refuse('resource');
      const resource = input.resource ?? claimResource;
      if (resource !== undefined) {
        const workspace = workspaceInResource(options.publicUrl, resource);
        // Only canonical workspace MCP resources, not aliases or gateway URLs.
        if (
          !workspace ||
          resource !== mcpResource(options.publicUrl, workspace) ||
          !(await repository.workspaceExists(workspace))
        )
          refuse('resource');
        workspaceId = workspace;
      } else if (input.grant === 'token_exchange') refuse('resource');
      const subject = await verify(input.token, input.grant, workspaceId);
      workspaceId = subject.trust.workspaceId;
      if (input.grant === 'jwt_bearer') {
        if (input.actorToken !== undefined) refuse('actor_not_allowed');
        if (subject.header.typ !== 'oauth-id-jag+jwt') refuse('typ');
        if (subject.claims.client_id !== input.clientId) refuse('client_id');
      }
      const receipts = [subject.receipt];
      let act = actorChain(subject.claims.act);
      let actorIssuerId: string | undefined;
      if (input.grant === 'token_exchange') {
        let current: IdpActor;
        if (input.actorToken !== undefined) {
          const actor = await verify(input.actorToken, 'token_exchange', workspaceId);
          if (actor.claims.act !== undefined) refuse('actor_chain');
          actorIssuerId = actor.trust.id;
          receipts.push(actor.receipt);
          current = { sub: actor.claims.sub, iss: actor.claims.iss };
        } else
          current = {
            sub: input.clientId,
            client: true,
            ...(input.clientName ? { name: input.clientName } : {}),
          };
        act = actorChain({ ...current, ...(act ? { act } : {}) });
      }
      step = 'member_lookup';
      const saml = input.grant === 'jwt_bearer' ? samlIdentifier(subject.claims.sub_id) : undefined;
      const member = await repository.resolveMember({
        ...(saml ? { saml } : {}),
        workspaceId,
        issuer: subject.claims.iss,
        subject: subject.claims.sub,
        ...(typeof subject.claims.email === 'string' ? { email: subject.claims.email } : {}),
        emailVerified: subject.claims.email_verified === true,
      });
      if (!member || !WorkspaceRole.safeParse(member.role).success) refuse('not_member');
      step = 'scope_validation';
      const allowed = new Set<string>(oauthScopesForRole(member.role));
      let requested = input.requestedScopes ?? [];
      let ceiling: string[] | undefined;
      if (input.grant === 'jwt_bearer') {
        const claimScope = subject.claims.scope;
        if (claimScope !== undefined && typeof claimScope !== 'string') refuse('claims');
        const datum = new Set<string>(MCP_SCOPES);
        const claimScopes = (claimScope?.split(/\s+/) ?? []).filter((scope) => datum.has(scope));
        requested = (input.requestedScopes ?? claimScopes).filter((scope) => datum.has(scope));
        if (!requested.length) requested = RESOURCE_SCOPES;
        if (claimScopes.length) ceiling = claimScopes;
      }
      const scopes = [
        ...new Set(
          requested.filter((scope) => allowed.has(scope) && (!ceiling || ceiling.includes(scope))),
        ),
      ];
      if (!scopes.length) refuse('empty_scope');
      if (
        receipts.some((receipt) => receipt.expiresAt.getTime() <= Math.floor(now() / 1000) * 1000)
      )
        refuse('expired');
      const { act: _oldAct, nbf, ...claims } = subject.claims;
      const result: ValidatedIdpAssertion = {
        workspaceId,
        issuerId: subject.trust.id,
        userId: member.userId,
        role: member.role,
        scopes,
        subject: subject.claims.sub,
        claims: { ...claims, ...(nbf !== undefined ? { nbf } : {}), ...(act ? { act } : {}) },
        ...(actorIssuerId ? { actorIssuerId } : {}),
      };
      step = 'grant_issuance';
      if (!(await (commit ? commit(result, receipts) : repository.consumeJtis(receipts))))
        refuse('replay');
      return result;
    } catch (error) {
      return new IdpAssertionRefusal(
        error instanceof IdpAssertionRefusal ? error.reason : 'repository',
        step,
      );
    }
  };
}
