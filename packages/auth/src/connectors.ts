/**
 * "Which agents are connected to this workspace, and how do I disconnect one?"
 *
 * Settings → Agents & connectors is the screen; this is the data behind it.
 *
 * The list is the **consent** rows, not the token rows, and that is forced by
 * how the tokens work: an access token is a signed JWT verified against the
 * JWKS, so nothing is written when one is issued — there is no row to count. A
 * refresh token *is* stored, but only a client that asked for `offline_access`
 * has one. The consent is the thing that exists for every grant, carries the
 * resources it was granted for, and is what the authorization server checks
 * before it will issue anything again.
 *
 * Two consequences that shape the screen and the API:
 *
 * 1. **Better Auth keeps one consent per `(client, user)`,** updated in place,
 *    and the resource server refuses a token whose workspace no consent covers.
 *    So this instance keeps one row per workspace instead: the provider's
 *    lookup is pointed at the row for the workspace being authorized
 *    ({@link findConsentForRequest}), and cleanup only subtracts superseded
 *    resources from older grants ({@link keepOtherWorkspaceConsents}). Somebody
 *    who connects Claude.ai to two workspaces holds two rows; the second does not
 *    disconnect the first. Nothing is granted silently — the provider
 *    re-prompts whenever the row it finds does not cover the request.
 * 2. **Revoking has to delete the consent**, because that is what the resource
 *    server checks on every request (`consentCovers`). A JWT cannot be recalled
 *    once issued; deleting the row is what makes "disconnect" mean disconnected
 *    now rather than within the hour.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { type OrganisationRole, schema } from '@ocmgr/db';
import type { Where } from 'better-auth/adapters';
import { APIError } from 'better-auth/api';
import { and, desc, eq, isNull, lt, notExists, type SQL, sql } from 'drizzle-orm';
import type { OcmgrAuth } from './config.js';
import { type enterpriseGrantAccess, listEnterpriseGrants } from './enterprise-grants.js';
import { GATEWAY_GRANT_SEGMENT, mcpResource } from './mcp.js';

/** How a client came to exist, which is the only trust signal there is. */
export type ConnectorKind = 'cimd' | 'registered';

export interface Connector {
  enterprise?: {
    issuerId: string;
    issuer: string;
    personName: string;
    disconnectedAt: string | null;
    revokedAt: string | null;
  };
  grantId: string;
  /** The `oauth_client.client_id`: a CIMD document URL, or a minted string. */
  clientId: string;
  /** `client_name` from the metadata document or the registration request. */
  name: string;
  /** The client's own home page, when it declared one. */
  uri: string | null;
  /**
   * `cimd` — the client id is an https URL and its metadata document is served
   * there, so the name is one somebody had to control a domain to claim.
   * `registered` — it registered itself at `/auth/oauth2/register` and every
   * word of its name is self-asserted (RFC 7591 §5).
   */
  kind: ConnectorKind;
  /** Whose account the agent acts as. Actions are attributed to them. */
  userId: string;
  email: string;
  /** What the person allowed. The live role narrows it again on every request. */
  scopes: string[];
  /** When they last said yes. */
  authorisedAt: Date;
  /**
   * When a token was last renewed, or null for a client that never asked to
   * stay connected. It is the closest thing to "last used" that exists without
   * writing a row on every request.
   */
  lastRenewedAt: Date | null;
  /** Whether the grant reaches the workspace's own MCP endpoint. */
  workspace: boolean;
  /**
   * The gateway slugs it reaches. Claude.ai can hold one grant per connector
   * from the same client URL, so this is what tells two of its rows apart.
   */
  gateways: string[];
}

const containsResource = (column: unknown, resource: string) =>
  sql`${column} @> ${JSON.stringify([resource])}::jsonb`;

/** Workspace administration includes its gateway grants, but never a neighbouring workspace. */
const workspaceResourceMatch = (value: unknown, resource: string) => sql`(${value} = ${resource} or
  (left(${value}, length(${`${resource}/gateway/`})) = ${`${resource}/gateway/`} and
  substring(${value} from length(${`${resource}/gateway/`}) + 1) ~ ${GATEWAY_GRANT_SEGMENT}))`;
type ResourceMatch = (value: SQL) => SQL;
const containsMatching = (column: unknown, match: ResourceMatch) =>
  sql`exists (select 1 from jsonb_array_elements_text(${column}) as r(value) where ${match(sql`r.value`)})`;
const withoutMatching = (column: unknown, match: ResourceMatch) =>
  sql`(select coalesce(jsonb_agg(r.value), '[]'::jsonb) from jsonb_array_elements_text(${column}) as r(value) where not ${match(sql`r.value`)})`;
const containsWorkspaceResource = (column: unknown, resource: string) =>
  containsMatching(column, (value) => workspaceResourceMatch(value, resource));
const withoutWorkspaceResource = (column: unknown, resource: string) =>
  withoutMatching(column, (value) => workspaceResourceMatch(value, resource));

/** What one grant reaches in a workspace, as the Access list shows it. */
interface EndpointTargets {
  /** The workspace's own MCP endpoint. */
  workspace: boolean;
  /** Gateway slugs, matched whatever registration or generation follows `~`. */
  gateways: string[];
}

export type GrantTargets = EndpointTargets | { grantId: string };

/**
 * Only the named targets, and still only inside this workspace: a gateway slug
 * matches through the same pattern as {@link workspaceResourceMatch}, so naming
 * one can never reach a neighbouring workspace's resources.
 */
const targetResourceMatch =
  (resource: string, only: EndpointTargets): ResourceMatch =>
  (value) => {
    const prefix = `${resource}/gateway/`;
    const parts: SQL[] = [];
    if (only.workspace) parts.push(sql`${value} = ${resource}`);
    if (only.gateways.length > 0)
      parts.push(sql`(${workspaceResourceMatch(value, resource)} and ${value} <> ${resource} and
        split_part(substring(${value} from length(${prefix}) + 1), '~', 1) in (${sql.join(
          only.gateways.map((slug) => sql`${slug}`),
          sql`, `,
        )}))`);
    return parts.length === 0 ? sql`false` : sql`(${sql.join(parts, sql` or `)})`;
  };

const gatewaySegment = new RegExp(GATEWAY_GRANT_SEGMENT);
function isWorkspaceAudience(audience: unknown, resource: string): audience is string {
  if (typeof audience !== 'string') return false;
  const prefix = `${resource}/gateway/`;
  return (
    audience === resource ||
    (audience.startsWith(prefix) && gatewaySegment.test(audience.slice(prefix.length)))
  );
}

/** What one consent reaches in this workspace: its own MCP endpoint and which gateways. */
export function grantedTargets(resources: unknown, resource: string) {
  const granted = Array.isArray(resources)
    ? resources.filter((value): value is string => typeof value === 'string')
    : [];
  const prefix = `${resource}/gateway/`;
  const gateways = new Set<string>();
  for (const value of granted) {
    if (!value.startsWith(prefix)) continue;
    const segment = value.slice(prefix.length);
    if (gatewaySegment.test(segment)) gateways.add(segment.split('~')[0] as string);
  }
  return { workspace: granted.includes(resource), gateways: [...gateways].sort() };
}

/**
 * Every agent connected to one workspace.
 *
 * A `member` sees their own connections; an `owner` sees the workspace's,
 * because "who else's agent can read our graph" is a question only an owner can
 * answer and only if they are shown the answer. It is the same asymmetry as the
 * members list, and the same reason addresses are not masked here: these are
 * the instance's operators rather than the community it holds.
 */
export async function listConnectors(
  auth: OcmgrAuth,
  input: {
    publicUrl: string;
    workspaceId: string;
    viewerId: string;
    role: OrganisationRole;
    includeFormer?: boolean;
  },
): Promise<Connector[]> {
  const resource = mcpResource(input.publicUrl, input.workspaceId);
  const t = auth.tables;
  const rows = await auth.db
    .select({
      grantId: t.oauthConsent.id,
      clientId: t.oauthConsent.clientId,
      userId: t.oauthConsent.userId,
      scopes: t.oauthConsent.scopes,
      authorisedAt: t.oauthConsent.updatedAt,
      resources: t.oauthConsent.resources,
      name: t.oauthClient.name,
      uri: t.oauthClient.uri,
      discovery: t.oauthClient.clientDiscoveryId,
      email: t.user.email,
    })
    .from(t.oauthConsent)
    .innerJoin(t.oauthClient, eq(t.oauthClient.clientId, t.oauthConsent.clientId))
    .innerJoin(t.user, eq(t.user.id, t.oauthConsent.userId))
    /*
     * Only people who are still in this workspace. A consent outlives the
     * membership that allowed it — nothing deletes it when somebody is removed —
     * and the resource server already refuses that person's agent on every
     * request (`memberRole` in `apps/api/src/mcp.ts`). Listing it would show an
     * owner an agent that cannot act, beside a Disconnect button the revoke
     * route refuses with "that person is not a member of this workspace".
     */
    .leftJoin(
      t.member,
      and(
        eq(t.member.userId, t.oauthConsent.userId),
        eq(t.member.organizationId, input.workspaceId),
      ),
    )
    .where(
      and(
        containsWorkspaceResource(t.oauthConsent.resources, resource),
        input.includeFormer && input.role === 'owner' ? undefined : sql`${t.member.id} is not null`,
        input.role === 'owner' ? undefined : eq(t.oauthConsent.userId, input.viewerId),
      ),
    )
    .orderBy(desc(t.oauthConsent.updatedAt));

  const enterprise = await listEnterpriseGrants(auth, input);
  if (rows.length === 0) return enterprise;

  /*
   * One extra query rather than a correlated subquery per row: the renewals are
   * a small set, and a join would multiply the consents by their token history.
   */
  const renewals = await auth.db
    .select({
      grantId: t.oauthRefreshToken.referenceId,
      resources: t.oauthRefreshToken.resources,
      clientId: t.oauthRefreshToken.clientId,
      userId: t.oauthRefreshToken.userId,
      createdAt: t.oauthRefreshToken.createdAt,
    })
    .from(t.oauthRefreshToken)
    .where(
      and(
        containsWorkspaceResource(t.oauthRefreshToken.resources, resource),
        isNull(t.oauthRefreshToken.revoked),
        input.role === 'owner' ? undefined : eq(t.oauthRefreshToken.userId, input.viewerId),
      ),
    )
    .orderBy(desc(t.oauthRefreshToken.createdAt));
  // An older refresh family may lack its consent ID. Match those families
  // by their full audience, including a gateway registration and generation.
  const newest = new Map<string, Date>();
  const key = (client: string, user: string | null, grant: string | null, audience: string) =>
    JSON.stringify([client, user, grant, audience]);
  for (const row of renewals) {
    for (const audience of row.resources ?? []) {
      if (!isWorkspaceAudience(audience, resource)) continue;
      const k = key(row.clientId, row.userId, row.grantId, audience);
      if (!newest.has(k)) newest.set(k, row.createdAt);
    }
  }

  return [
    ...enterprise,
    ...rows.flatMap((row) =>
      row.userId === null
        ? []
        : [
            {
              grantId: row.grantId,
              clientId: row.clientId,
              name: row.name ?? row.clientId,
              uri: row.uri,
              kind: row.discovery === 'cimd' ? ('cimd' as const) : ('registered' as const),
              userId: row.userId,
              email: row.email,
              scopes: row.scopes ?? [],
              authorisedAt: row.authorisedAt,
              lastRenewedAt: (row.resources ?? []).reduce<Date | null>((last, audience) => {
                for (const binding of [row.grantId, null]) {
                  const date = newest.get(key(row.clientId, row.userId, binding, audience));
                  if (date && (!last || date > last)) last = date;
                }
                return last;
              }, null),
              ...grantedTargets(row.resources, resource),
            },
          ],
    ),
  ];
}

/**
 * The scopes this grant still permits, or null when it has been withdrawn.
 *
 * Asked by the resource server on every request, because an access token is a
 * JWT that cannot be recalled: without this, "disconnect" would mean
 * "disconnected within the hour". It is one probe of the consent table beside
 * the membership lookup that is already happening, and it is what makes the
 * button on the settings screen honest. Returning the live scopes also makes
 * a reduced consent take effect before an already-issued token expires.
 *
 * The newest covering row, in the order `findConsentForRequest` and
 * `keepOtherWorkspaceConsents` use: with two rows for one workspace (a
 * double-clicked Allow) a narrowing decision updates
 * the newest, and an unordered read could keep answering with the wider one,
 * leaving write or admin on tokens already issued until they expired.
 */
export async function consentScopes(
  auth: OcmgrAuth,
  input: { clientId: string; userId: string; resource: string },
): Promise<string[] | null> {
  return (await consentGrant(auth, input))?.scopes ?? null;
}

/** The live grant identity as well as its current scope ceiling. */
export async function consentGrant(
  auth: OcmgrAuth,
  input: { clientId: string; userId: string; resource: string },
): Promise<{ id: string; scopes: string[]; clientName: string | null } | null> {
  const t = auth.tables;
  const [row] = await auth.db
    .select({
      id: t.oauthConsent.id,
      scopes: t.oauthConsent.scopes,
      clientName: t.oauthClient.name,
    })
    .from(t.oauthConsent)
    .leftJoin(t.oauthClient, eq(t.oauthClient.clientId, t.oauthConsent.clientId))
    .where(
      and(
        eq(t.oauthConsent.clientId, input.clientId),
        eq(t.oauthConsent.userId, input.userId),
        containsResource(t.oauthConsent.resources, input.resource),
      ),
    )
    .orderBy(
      // Match newestConsentFirst: JS Dates retain milliseconds, and IDs use
      // byte ordering rather than the database locale. DEFAULT now() rows may
      // retain finer timestamps than the provider currently writes.
      desc(sql`date_trunc('milliseconds', ${t.oauthConsent.updatedAt})`),
      desc(sql`date_trunc('milliseconds', ${t.oauthConsent.createdAt})`),
      desc(sql`${t.oauthConsent.id} collate "C"`),
    )
    .limit(1);
  return row === undefined
    ? null
    : { id: row.id, scopes: row.scopes ?? [], clientName: row.clientName };
}

/** The resources the authorization request being handled names. */
interface RequestedGrant {
  id: string;
  userId: string | null;
  clientId: string;
  resources: string[] | null;
  createdAt: Date;
  updatedAt: Date;
}
const requestedResources = new AsyncLocalStorage<{
  resources: readonly string[];
  reviewedConsent: boolean;
  grant?: RequestedGrant;
}>();

/** Bind a newly created code to the exact consent the provider authorized. */
export function bindAuthorizationCode(value: string): string {
  let record: Record<string, unknown>;
  try {
    record = JSON.parse(value) as Record<string, unknown>;
  } catch {
    return value;
  }
  if (record === null || typeof record !== 'object' || record.type !== 'authorization_code')
    return value;
  const grant = requestedResources.getStore()?.grant;
  const query = record.query as { client_id?: unknown } | undefined;
  if (
    grant === undefined ||
    record.userId !== grant.userId ||
    query?.client_id !== grant.clientId ||
    !Array.isArray(record.resource) ||
    record.resource.length === 0 ||
    !record.resource.every((resource) => grant.resources?.includes(resource))
  )
    throw new APIError('BAD_REQUEST', { error: 'invalid_grant' });
  return JSON.stringify({ ...record, referenceId: grant.id });
}

/**
 * The resources an authorization request names, for the two provider routes
 * that look a consent up: `/oauth2/authorize` carries them in its query, the
 * consent decision in the signed `oauth_query` of its JSON body. Empty for
 * every other request, and for one whose body is not that.
 */
export async function resourcesOfRequest(request: Request, basePath: string): Promise<string[]> {
  const url = new URL(request.url);
  if (url.pathname === `${basePath}/oauth2/authorize`) return url.searchParams.getAll('resource');
  if (url.pathname !== `${basePath}/oauth2/consent` || request.method !== 'POST') return [];
  try {
    const body = (await request.clone().json()) as { oauth_query?: unknown } | null;
    return typeof body?.oauth_query === 'string'
      ? new URLSearchParams(body.oauth_query).getAll('resource')
      : [];
  } catch {
    return [];
  }
}

/** Run a provider request knowing which resources it is about. */
export function withRequestedResources<T>(
  resources: readonly string[],
  fn: () => T,
  reviewedConsent = false,
): T {
  return requestedResources.run({ resources, reviewedConsent }, fn);
}

/** Only the server-side consent form handler can attest to its completed checks. */
export const hasReviewedConsent = () => requestedResources.getStore()?.reviewedConsent === true;

type ConsentLookup = {
  findOne: <T>(data: {
    model: string;
    where: never[];
    select?: string[] | undefined;
    join?: never;
  }) => Promise<T | null>;
  findMany: <T>(data: {
    model: string;
    where?: Where[] | undefined;
    limit?: number | undefined;
    sortBy?: { field: string; direction: 'asc' | 'desc' } | undefined;
  }) => Promise<T[]>;
};

/**
 * Point the provider's consent lookup at the row for the exact resource set.
 * Legacy combined rows must not be overwritten by a single-workspace decision:
 * restoring their other resources afterward can resurrect a concurrent revoke.
 *
 * The provider finds "the" consent by `(client, person)` and takes whatever
 * row the database returns first; with a row per workspace that is any of
 * them. Reading a different row after writing a consent decision could send
 * the browser back to consent because that row does not cover the request.
 * This lookup returns the newest row covering exactly the requested resources,
 * or none — so a decision for a workspace with no grant yet *creates* its row
 * rather than
 * overwriting another workspace's. The provider still checks the scopes and
 * resources of what it is given, so this decides which grant is read, never
 * what one allows. Outside an authorization request it is the provider's own
 * lookup, unchanged.
 */
export function findConsentForRequest<A extends ConsentLookup>(adapter: A): A {
  const findOne = adapter.findOne;
  adapter.findOne = (async (data: Parameters<A['findOne']>[0]) => {
    const request = requestedResources.getStore();
    if (data.model !== 'oauthConsent' || request === undefined || request.resources.length === 0)
      return findOne(data);
    // Better Auth caps findMany at 100 by default. Page by immutable unique ID:
    // timestamp ordering or offsets can skip grants when other tabs update or
    // remove earlier rows. Keep the same total-order winner as consent cleanup.
    const pageSize = 100;
    let after: string | undefined;
    let grant: RequestedGrant | undefined;
    for (;;) {
      const rows = await adapter.findMany<RequestedGrant>({
        model: 'oauthConsent',
        where: [
          ...data.where,
          ...(after === undefined
            ? []
            : [{ field: 'id', operator: 'gt' as const, value: after, connector: 'AND' as const }]),
        ],
        sortBy: { field: 'id', direction: 'asc' },
        limit: pageSize,
      });
      for (const row of rows) {
        if (
          row.resources?.length === request.resources.length &&
          request.resources.every((r) => row.resources?.includes(r)) &&
          (grant === undefined || newestConsentFirst(row, grant) < 0)
        )
          grant = row;
      }
      if (rows.length < pageSize) break;
      after = rows[rows.length - 1]?.id;
    }
    if (grant === undefined) delete request.grant;
    else request.grant = grant;
    return grant ?? null;
  }) as A['findOne'];
  return adapter;
}

/** One person's current consent rows for one client. */
export type ConsentSnapshot = {
  id: string;
  referenceId: string | null;
  resources: string[] | null;
  requestedUserInfoClaims: string[] | null;
  scopes: string[];
  createdAt: Date;
  updatedAt: Date;
}[];

/**
 * Every current consent this person has given this client, whatever it covers.
 * A snapshot is for inspection and cleanup, never authority to restore a grant.
 */
export async function consentSnapshot(
  auth: OcmgrAuth,
  input: { clientId: string; userId: string },
): Promise<ConsentSnapshot> {
  const t = auth.tables;
  return auth.db
    .select({
      id: t.oauthConsent.id,
      referenceId: t.oauthConsent.referenceId,
      resources: t.oauthConsent.resources,
      requestedUserInfoClaims: t.oauthConsent.requestedUserInfoClaims,
      scopes: t.oauthConsent.scopes,
      createdAt: t.oauthConsent.createdAt,
      updatedAt: t.oauthConsent.updatedAt,
    })
    .from(t.oauthConsent)
    .where(
      and(eq(t.oauthConsent.clientId, input.clientId), eq(t.oauthConsent.userId, input.userId)),
    );
}

/**
 * Remove superseded grants for the workspace just decided, preserving others.
 *
 * The provider only receives exact-resource rows from findConsentForRequest.
 * A legacy multi-resource grant therefore stays untouched while a new decision
 * creates a single-resource row. Cleanup subtracts the decided resource from
 * older rows; it never copies authority out of a stale pre-decision snapshot.
 * A concurrent revoke may have removed any of those resources already.
 *
 * Duplicate Allow requests converge on the same total-order winner.
 */
export async function keepOtherWorkspaceConsents(
  auth: OcmgrAuth,
  input: { clientId: string; userId: string; resources: readonly string[] },
): Promise<void> {
  if (input.resources.length === 0) return;
  const t = auth.tables;
  const decided = new Set(input.resources);
  const after = await consentSnapshot(auth, input);
  /*
   * The row this decision was written to: the newest covering exactly the decided
   * resource, which is the row the provider's lookup found and updated
   * (`findConsentForRequest`), or the one it created. An in-place update need
   * not change resources, so looking only for new or changed rows could select
   * another tab's grant for another workspace and delete this decision's row.
   */
  const written = [...after]
    .sort(newestConsentFirst)
    .find(
      (row) =>
        row.resources?.length === input.resources.length &&
        input.resources.every((r) => row.resources?.includes(r)),
    );
  if (written === undefined) return;
  for (const row of after) {
    if (row.id === written.id || !(row.resources ?? []).some((r) => decided.has(r))) continue;
    // Compute from the locked row's current value, never the read snapshot:
    // revocation can have removed another resource since that snapshot.
    const remaining = [...decided].reduce(
      (value, resource) => sql`${value} - ${resource}`,
      sql`${t.oauthConsent.resources}`,
    );
    await auth.db.transaction(async (tx) => {
      await tx
        .update(t.oauthConsent)
        .set({ resources: remaining })
        .where(eq(t.oauthConsent.id, row.id));
      await tx
        .delete(t.oauthConsent)
        .where(
          and(
            eq(t.oauthConsent.id, row.id),
            sql`jsonb_array_length(${t.oauthConsent.resources}) = 0`,
          ),
        );
    });
  }
}

/** Newest first, with a total order so two readers of a tie agree on one row. */
function newestConsentFirst(
  a: { id: string; createdAt: Date; updatedAt: Date },
  b: { id: string; createdAt: Date; updatedAt: Date },
): number {
  return (
    b.updatedAt.getTime() - a.updatedAt.getTime() ||
    b.createdAt.getTime() - a.createdAt.getTime() ||
    (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
  );
}

/** Whether a grant still covers this resource, including a grant with no scopes. */
export async function consentCovers(
  auth: OcmgrAuth,
  input: { clientId: string; userId: string; resource: string },
): Promise<boolean> {
  return (await consentScopes(auth, input)) !== null;
}

/**
 * Disconnect one agent from one workspace.
 *
 * Consent, refresh tokens and stored access tokens all lose this resource in
 * one transaction. The live consent check stops already-issued JWTs; refresh
 * narrowing prevents another token being minted for the revoked workspace.
 *
 * A single-workspace consent is deleted and its tokens revoked. Historical
 * multi-resource rows retain their other resources, so this workspace's owner
 * cannot disconnect the person's agent from another workspace.
 *
 * `only` narrows it to what one row of the Access list reaches. Claude.ai uses
 * one client id for every connector, so a person with the workspace's MCP and a
 * gateway added as two connectors holds two consents for one (client, user);
 * without `only`, disconnecting either would take out both. Grants are told
 * apart by their resources and nothing else, so two connectors for the very
 * same endpoint still go together.
 */
export async function revokeConnector(
  auth: OcmgrAuth,
  input: {
    publicUrl: string;
    workspaceId: string;
    clientId: string;
    userId: string;
    only?: GrantTargets | undefined;
    enterpriseAccess?: ReturnType<typeof enterpriseGrantAccess>;
  },
): Promise<{ revoked: number }> {
  const resource = mcpResource(input.publicUrl, input.workspaceId);
  const only = input.only;
  const t = auth.tables;
  const now = new Date();
  const enterprise = await input.enterpriseAccess?.disconnect(
    input.clientId,
    input.userId,
    input.only,
  );
  const regular = await auth.db.transaction(async (tx) => {
    let match: ResourceMatch = (value) => workspaceResourceMatch(value, resource);
    if (only && 'grantId' in only) {
      // A gateway's slug survives credential changes and deletion/recreation.
      // The selected row identifies the full audiences, including generation.
      const [grant] = await tx
        .select({ resources: t.oauthConsent.resources })
        .from(t.oauthConsent)
        .where(
          and(
            eq(t.oauthConsent.id, only.grantId),
            eq(t.oauthConsent.userId, input.userId),
            eq(t.oauthConsent.clientId, input.clientId),
            containsWorkspaceResource(t.oauthConsent.resources, resource),
          ),
        );
      if (!grant?.resources?.length) return { revoked: 0 };
      const audiences = JSON.stringify(grant.resources);
      match = (value) => sql`(${workspaceResourceMatch(value, resource)}
        and ${audiences}::jsonb @> jsonb_build_array(${value}))`;
    } else if (only) {
      match = targetResourceMatch(resource, only);
    }
    // Older raw OAuth grants could cover several workspaces. Removing A must
    // leave B's consent and refresh capability intact; the live consent check
    // also stops A on already-issued JWTs immediately.
    const narrowTokens = (table: typeof t.oauthAccessToken | typeof t.oauthRefreshToken) => {
      const remaining = withoutMatching(table.resources, match);
      return tx
        .update(table)
        .set({
          resources: sql`case when jsonb_array_length(${remaining}) = 0 then ${table.resources} else ${remaining} end`,
          revoked: sql`case when jsonb_array_length(${remaining}) = 0 then ${now}::timestamptz else ${table.revoked} end`,
        })
        .where(
          and(
            eq(table.clientId, input.clientId),
            eq(table.userId, input.userId),
            isNull(table.revoked),
            containsMatching(table.resources, match),
          ),
        )
        .returning({ id: table.id });
    };
    await narrowTokens(t.oauthAccessToken);
    const refresh = await narrowTokens(t.oauthRefreshToken);
    /*
     * Scoped by the resource like the two updates above it, and that is an
     * authorization check rather than tidiness. The caller has proved they are an
     * owner of *this* workspace and that the target is a member of it; nothing
     * has proved the named client was ever connected here. Without the predicate,
     * an owner of one workspace could name any client id and destroy that
     * person's grant in another — and since the resource server treats a missing
     * consent as "withdrawn", the victim's live token there would stop working
     * immediately.
     */
    const remaining = withoutMatching(t.oauthConsent.resources, match);
    const consent = await tx
      .delete(t.oauthConsent)
      .where(
        and(
          eq(t.oauthConsent.clientId, input.clientId),
          eq(t.oauthConsent.userId, input.userId),
          containsMatching(t.oauthConsent.resources, match),
          sql`jsonb_array_length(${remaining}) = 0`,
        ),
      )
      .returning({ id: t.oauthConsent.id });
    const narrowed = await tx
      .update(t.oauthConsent)
      .set({ resources: sql`${remaining}` })
      .where(
        and(
          eq(t.oauthConsent.clientId, input.clientId),
          eq(t.oauthConsent.userId, input.userId),
          containsMatching(t.oauthConsent.resources, match),
        ),
      )
      .returning({ id: t.oauthConsent.id });
    return { revoked: consent.length + narrowed.length + refresh.length };
  });
  return { revoked: regular.revoked + (enterprise?.revoked ?? 0) };
}

/**
 * Disconnect every agent a set of people has connected, in every workspace.
 *
 * Require SSO (ADR 0050) calls this inside the restricted transaction that
 * ends the same people's sessions. A grant does not record how the session that
 * consented was signed in, so the only grant known to have come through the
 * IdP is one made after the switch; the person reconnects once through SSO.
 * The rows are the ones `revokeConnector` touches (consent deleted, refresh and
 * access tokens marked revoked), without narrowing to one workspace's resource:
 * like sessions, the policy belongs to the address, not to a workspace. API keys
 * are workspace credentials and are not touched.
 */
export async function revokeUserGrants(
  tx: Pick<OcmgrAuth['db'], 'update' | 'delete'>,
  tables: OcmgrAuth['tables'],
  userIds: ReturnType<typeof sql>,
  workspace?: { publicUrl: string; workspaceId: string },
): Promise<{ connections: number }> {
  const now = new Date();
  if (workspace) {
    const resource = mcpResource(workspace.publicUrl, workspace.workspaceId);
    for (const table of [tables.oauthAccessToken, tables.oauthRefreshToken]) {
      const remaining = withoutWorkspaceResource(table.resources, resource);
      await tx
        .update(table)
        .set({
          resources: sql`case when jsonb_array_length(${remaining}) = 0 then ${table.resources} else ${remaining} end`,
          revoked: sql`case when jsonb_array_length(${remaining}) = 0 then ${now}::timestamptz else ${table.revoked} end`,
        })
        .where(
          and(
            sql`${table.userId} in ${userIds}`,
            isNull(table.revoked),
            containsWorkspaceResource(table.resources, resource),
          ),
        );
    }
    const remaining = withoutWorkspaceResource(tables.oauthConsent.resources, resource);
    const deleted = await tx
      .delete(tables.oauthConsent)
      .where(
        and(
          sql`${tables.oauthConsent.userId} in ${userIds}`,
          containsWorkspaceResource(tables.oauthConsent.resources, resource),
          sql`jsonb_array_length(${remaining}) = 0`,
        ),
      );
    const narrowed = await tx
      .update(tables.oauthConsent)
      .set({ resources: remaining })
      .where(
        and(
          sql`${tables.oauthConsent.userId} in ${userIds}`,
          containsWorkspaceResource(tables.oauthConsent.resources, resource),
        ),
      );
    // Enterprise grants are fenced by generation, as an issuer disable fences
    // them: tokens and subscriptions minted before this cannot revive when the
    // person is re-provisioned. Not a Disconnect; a fresh assertion may mint.
    const enterprise = schema.authEnterpriseGrant;
    const fenced = await tx
      .update(enterprise)
      .set({ revokedAt: now, generation: sql`${enterprise.generation} + 1` })
      .where(
        and(
          eq(enterprise.organizationId, workspace.workspaceId),
          sql`${enterprise.userId} in ${userIds}`,
          isNull(enterprise.revokedAt),
        ),
      );
    return {
      connections: (deleted.rowCount ?? 0) + (narrowed.rowCount ?? 0) + (fenced.rowCount ?? 0),
    };
  }
  await tx
    .update(tables.oauthAccessToken)
    .set({ revoked: now })
    .where(
      and(
        sql`${tables.oauthAccessToken.userId} in ${userIds}`,
        isNull(tables.oauthAccessToken.revoked),
      ),
    );
  await tx
    .update(tables.oauthRefreshToken)
    .set({ revoked: now })
    .where(
      and(
        sql`${tables.oauthRefreshToken.userId} in ${userIds}`,
        isNull(tables.oauthRefreshToken.revoked),
      ),
    );
  const consents = await tx
    .delete(tables.oauthConsent)
    .where(sql`${tables.oauthConsent.userId} in ${userIds}`);
  return { connections: consents.rowCount ?? 0 };
}

/** How long a dynamically registered client that never came back is kept. */
export const UNUSED_CLIENT_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Delete registered clients nobody ever used.
 *
 * `POST /auth/oauth2/register` is unauthenticated — it has to be, since a client
 * registering itself has nobody to authenticate as — so it is the one write on
 * this instance a stranger can perform. Two things bound it: the configured
 * registration rate limit, and this, which removes a day-old registration
 * that never reached consent.
 *
 * CIMD clients are exempt and are not really registrations: their row is a
 * cache of a document served at the client id's own URL, re-fetched when it
 * goes stale, and deleting one only means fetching it again.
 *
 * Called after a registration succeeds, so the cost falls on the activity that
 * creates the rows. Best effort: a failure here must not fail somebody's
 * registration.
 */
export async function pruneUnusedClients(
  auth: OcmgrAuth,
  options: { now?: Date; ttlMs?: number } = {},
): Promise<{ deleted: number }> {
  const t = auth.tables;
  const cutoff = new Date(
    (options.now ?? new Date()).getTime() - (options.ttlMs ?? UNUSED_CLIENT_TTL_MS),
  );
  const used = auth.db
    .select({ clientId: t.oauthConsent.clientId })
    .from(t.oauthConsent)
    .where(eq(t.oauthConsent.clientId, t.oauthClient.clientId));
  const deleted = await auth.db
    .delete(t.oauthClient)
    .where(
      and(
        isNull(t.oauthClient.clientDiscoveryId),
        lt(t.oauthClient.createdAt, cutoff),
        notExists(used),
        notExists(
          auth.db
            .select({ id: schema.authEnterpriseClient.id })
            .from(schema.authEnterpriseClient)
            .where(eq(schema.authEnterpriseClient.oauthClientId, t.oauthClient.id)),
        ),
        notExists(
          auth.db
            .select({ id: schema.authEnterpriseGrant.id })
            .from(schema.authEnterpriseGrant)
            .where(eq(schema.authEnterpriseGrant.clientId, t.oauthClient.clientId)),
        ),
      ),
    )
    .returning({ id: t.oauthClient.id });
  return { deleted: deleted.length };
}
