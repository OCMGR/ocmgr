import { randomUUID } from 'node:crypto';
import {
  type Actor,
  checkExpected,
  type Expected,
  expectedFields,
  preciseIsoTimestamp,
} from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { egressPolicy } from '@ocmgr/egress';
import { createVault, lockWorkspace } from '@ocmgr/vault';
import { and, asc, desc, eq, gt, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  MemberNotFoundError,
  RequestRefusedError,
  UniqueConflictError,
  uniqueViolation,
} from './errors.js';
import { expireGatewayReferences } from './gateway-ephemeral.js';
import {
  checkPieceReferenceProps,
  gatewayPieceAction,
  gatewayPieceConnection,
} from './gateway-piece.js';
import {
  findReferences,
  GatewayPolicy,
  GatewayRule,
  parseGatewayPolicy,
  previewReferences,
} from './gateway-resolve.js';
import { parseInstantBound } from './instant.js';

const AuthMode = z.enum(['none', 'oauth2', 'cimd']);
const Status = z.enum(['pending', 'connected', 'needs_auth', 'error']);
export const GatewayIdInput = z.strictObject({ id: z.uuid() });
const GatewayUrl = z.url().refine((value) => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  return (
    !url.username &&
    !url.password &&
    !url.hash &&
    !url.search &&
    (url.protocol === 'https:' ||
      (url.protocol === 'http:' && local && egressPolicy() === 'allow')) &&
    (!local || egressPolicy() === 'allow')
  );
}, 'Use an HTTPS MCP URL without credentials, query or fragment; loopback requires private egress permission.');
const Credentials = z.strictObject({
  clientId: z.string().min(1),
  clientSecret: z.string().min(1).optional(),
});
const GatewayConfiguration = z.strictObject({
  slug: z.string().regex(/^[a-z0-9-]{1,40}$/),
  display_name: z.string().trim().min(1).max(200),
  url: GatewayUrl.optional(),
  kind: z.enum(['mcp', 'piece']).default('mcp'),
  connection_id: z.uuid().optional(),
  mapping: z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,63}$/)
    .optional(),
  auth_mode: AuthMode.default('none'),
  policy: GatewayPolicy.default(() => parseGatewayPolicy({})),
  credentials: Credentials.optional(),
});
export const GatewayCreateInput = GatewayConfiguration.superRefine((input, ctx) => {
  if (
    input.kind === 'piece'
      ? !input.connection_id ||
        !input.mapping ||
        input.url !== undefined ||
        input.auth_mode !== 'none' ||
        input.credentials !== undefined
      : !input.url || input.connection_id !== undefined || input.mapping !== undefined
  )
    ctx.addIssue({
      code: 'custom',
      message:
        'MCP gateways require URL; piece gateways require connection_id and mapping and do not accept URL or OAuth credentials.',
    });
});
// Create defaults must never turn a partial update into a policy/auth reset.
const GatewayUpdateInputFields = GatewayConfiguration.omit({
  auth_mode: true,
  policy: true,
  kind: true,
})
  .partial()
  .extend({
    kind: z.enum(['mcp', 'piece']).optional(),
    id: z.uuid(),
    auth_mode: AuthMode.optional(),
    policy: GatewayPolicy.optional(),
  });
export const GatewayUpdateInput = GatewayUpdateInputFields.extend({
  expected: expectedFields(
    GatewayUpdateInputFields.shape,
    'slug',
    'display_name',
    'url',
    'connection_id',
    'mapping',
    'auth_mode',
    'policy',
  ),
});
const GatewayPolicyInputFields = GatewayIdInput.extend({ policy: GatewayPolicy });
export const GatewayPolicyInput = GatewayPolicyInputFields.extend({
  expected: expectedFields(GatewayPolicyInputFields.shape, 'policy'),
});
export const GatewayPageInput = z.strictObject({
  limit: z.int().min(1).max(200).default(50),
  cursor: z.uuid().optional(),
});
// Bound validation before recursive reference discovery, including direct engine callers.
function jsonArguments(input: unknown): boolean {
  const pending: { value: unknown; depth: number }[] = [{ value: input, depth: 0 }];
  while (pending.length) {
    const item = pending.pop();
    if (!item || item.depth > 100) return false;
    const { value, depth } = item;
    if (value === null || typeof value === 'string' || typeof value === 'boolean') continue;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) return false;
      continue;
    }
    if (
      typeof value !== 'object' ||
      (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype)
    )
      return false;
    for (const child of Object.values(value)) pending.push({ value: child, depth: depth + 1 });
  }
  return true;
}
export const GatewayPreviewInput = z.strictObject({
  draft: z.array(GatewayRule).max(100).optional(),
  server: z.uuid(),
  tool: z.string().min(1).max(256),
  arguments: z
    .union([
      z.string(),
      z.number(),
      z.boolean(),
      z.null(),
      z.array(z.unknown()),
      z.record(z.string(), z.unknown()),
    ])
    .refine(jsonArguments, 'Arguments must be JSON with at most 100 nesting levels'),
});
export const GatewayView = z.object({
  id: z.uuid(),
  slug: z.string(),
  display_name: z.string(),
  url: z.string().nullable(),
  kind: z.enum(['mcp', 'piece']),
  connection_id: z.uuid().nullable(),
  mapping: z.string().nullable(),
  auth_mode: AuthMode,
  status: Status,
  connected: z.boolean(),
  policy: GatewayPolicy,
  policy_revision: z.number().optional(),
  gateway_url: z.string().nullable(),
  created_at: z.iso.datetime(),
  updated_at: z.iso.datetime(),
  deleted_at: z.iso.datetime().nullable(),
});
export const GatewayPreviewOutput = z.object({
  references: z.array(
    z.object({
      path: z.string(),
      memberId: z.uuid().optional(),
      token: z.string().optional(),
      position: z.object({ start: z.int(), end: z.int() }).optional(),
      memberRef: z.string(),
      memberLabel: z.string(),
      field: z.string(),
      allowed: z.boolean(),
      available: z.boolean(),
      reason: z.string().nullable(),
    }),
  ),
  would_call: z.boolean(),
  distinct_members: z.int(),
  reason: z.string().nullable(),
});
export const ResolutionPageInput = GatewayPageInput.extend({
  server: z.uuid().optional(),
  member: z.uuid().optional(),
  since: z.iso.datetime().optional(),
});
export const ResolutionPage = z.object({
  resolutions: z.array(
    z.object({
      id: z.uuid(),
      ephemeral: z
        .array(z.object({ token: z.string(), kind: z.enum(['email', 'phone']) }))
        .default([]),
      members: z.array(z.object({ memberId: z.uuid(), fields: z.array(z.string()) })),
      server: z.uuid(),
      tool: z.string(),
      actor: z.object({ type: z.string(), id: z.string().nullable() }),
      surface: z.string(),
      time: z.iso.datetime(),
    }),
  ),
  nextCursor: z.uuid().nullable(),
});
const servers = schema.gatewayServers;
export async function gatewayServerRow(tx: TenantTx, id: string, lock?: 'share' | 'update') {
  const query = tx
    .select()
    .from(servers)
    .where(and(eq(servers.id, id), isNull(servers.deletedAt)));
  const [row] = await (lock ? query.for(lock) : query);
  if (!row) throw new RequestRefusedError('NOT_FOUND', 'Gateway server not found.');
  return row;
}
export function gatewayView(row: typeof servers.$inferSelect, publicUrl?: string) {
  return {
    id: row.id,
    slug: row.slug,
    display_name: row.displayName,
    url: row.kind === 'piece' ? null : row.url,
    kind: row.kind,
    connection_id: row.connectionId,
    mapping: row.mapping,
    auth_mode: row.authMode,
    status: row.status,
    connected: row.status === 'connected',
    policy: parseGatewayPolicy(row.policy),
    policy_revision: row.policyRevision,
    gateway_url: publicUrl
      ? `${publicUrl.replace(/\/+$/, '')}/mcp/${row.workspaceId}/gateway/${row.slug}~${row.id}${row.tokenVersion ? `.${row.tokenVersion}` : ''}`
      : null,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
    deleted_at: row.deletedAt?.toISOString() ?? null,
  };
}
export async function readGatewayCredentials(
  tx: TenantTx,
  row: typeof servers.$inferSelect,
): Promise<Record<string, string>> {
  if (!row.credentialsEnc) return {};
  // Vault fence shared (or held exclusive): only excludes erasure and rotation (ADR 0053).
  const vault = await createVault().forWorkspace(tx);
  return z
    .record(z.string(), z.string())
    .parse(
      JSON.parse(
        vault
          .decrypt('gateway_servers', 'credentials_enc', row.id, row.credentialsEnc)
          .toString('utf8'),
      ),
    );
}
/** Caller holds the workspace vault lock. Values never enter audits or public views. */
export async function saveGatewayCredentials(
  tx: TenantTx,
  id: string,
  credentials: Record<string, string>,
) {
  // Vault fence shared (or held exclusive): only excludes erasure and rotation (ADR 0053).
  const vault = await createVault().forWorkspace(tx);
  await tx
    .update(servers)
    .set({
      credentialsEnc: vault.encrypt(
        'gateway_servers',
        'credentials_enc',
        id,
        Buffer.from(JSON.stringify(credentials)),
      ),
      updatedAt: new Date(),
    })
    .where(eq(servers.id, id));
}
export async function auditGateway(
  tx: TenantTx,
  action: string,
  id: string,
  actor: Actor,
  changes?: { before: { fields: string[] }; after: { fields: string[] } },
) {
  await tx.insert(schema.auditEvents).values({
    action,
    actorType: actor.type,
    actorId: actor.id ?? null,
    subjects: { serverId: id },
    ...changes,
  });
}
export async function getGatewayServer(tx: TenantTx, id: string, publicUrl?: string) {
  return gatewayView(await gatewayServerRow(tx, id), publicUrl);
}
export async function listGatewayServers(
  tx: TenantTx,
  input: z.input<typeof GatewayPageInput>,
  publicUrl?: string,
) {
  const page = GatewayPageInput.parse(input);
  const rows = await tx
    .select()
    .from(servers)
    .where(and(isNull(servers.deletedAt), page.cursor ? gt(servers.id, page.cursor) : undefined))
    .orderBy(asc(servers.id))
    .limit(page.limit + 1);
  return {
    servers: rows.slice(0, page.limit).map((r) => gatewayView(r, publicUrl)),
    nextCursor: rows.length > page.limit ? (rows[page.limit - 1]?.id ?? null) : null,
  };
}
// Validate a proposed piece binding against a stable connection. Configuration
// and credential edits lock the connection before invalidating gateway rows.
async function lockPieceTarget(tx: TenantTx, connectionId: string) {
  const [target] = await tx
    .select({ id: schema.connections.id })
    .from(schema.connections)
    .where(eq(schema.connections.id, connectionId))
    .for('share');
  if (!target) throw new RequestRefusedError('USAGE', 'Gateway piece connection does not exist.');
}
/** Say which slug is taken; row-level security keeps the value out of Postgres' own error. */
function refuseTakenSlug(slug: string | undefined) {
  return (error: unknown): never => {
    const constraint = uniqueViolation(error)?.constraint;
    if (constraint !== 'gateway_servers_live_slug_idx') throw error;
    throw new UniqueConflictError(
      `A gateway server with the slug "${slug}" already exists.`,
      'Choose another slug, or update that server.',
      { columns: 'slug', constraint, table: 'gateway_servers' },
    );
  };
}
export async function createGatewayServer(
  tx: TenantTx,
  input: z.input<typeof GatewayCreateInput>,
  actor: Actor,
  publicUrl?: string,
) {
  if ('policy' in input) parseGatewayPolicy(input.policy);
  const parsed = GatewayCreateInput.parse(input);
  if (parsed.policy.version)
    throw new RequestRefusedError('FORBIDDEN', 'Use owner review for protected policies.');
  // Vault fence shared: only excludes erasure and rotation (ADR 0053).
  if (parsed.credentials) await lockWorkspace(tx, 'shared');
  if (parsed.kind === 'piece') {
    const target = parsed.connection_id as string;
    await lockPieceTarget(tx, target);
    await gatewayPieceConnection(tx, target, parsed.mapping as string);
  }
  const id = randomUUID();
  const created = tx.insert(servers).values({
    id,
    slug: parsed.slug,
    displayName: parsed.display_name,
    url: parsed.url ?? '',
    kind: parsed.kind,
    connectionId: parsed.connection_id,
    mapping: parsed.mapping,
    authMode: parsed.auth_mode,
    policy: parsed.policy,
    status: parsed.auth_mode === 'none' ? 'connected' : 'pending',
    createdByType: actor.type,
    createdById: actor.id ?? null,
  });
  await created.catch(refuseTakenSlug(parsed.slug));
  if (parsed.credentials)
    await saveGatewayCredentials(tx, id, {
      clientId: parsed.credentials.clientId,
      ...(parsed.credentials.clientSecret ? { clientSecret: parsed.credentials.clientSecret } : {}),
    });
  await auditGateway(tx, 'gateway_server.created', id, actor);
  return getGatewayServer(tx, id, publicUrl);
}
export async function updateGatewayServer(
  tx: TenantTx,
  input: z.input<typeof GatewayUpdateInput>,
  actor: Actor,
  publicUrl?: string,
) {
  if (input.policy !== undefined) parseGatewayPolicy(input.policy);
  const parsed = GatewayUpdateInput.parse(input);
  // Vault fence shared: only excludes erasure and rotation (ADR 0053).
  if (parsed.credentials || parsed.connection_id) await lockWorkspace(tx, 'shared');
  if (parsed.connection_id) await lockPieceTarget(tx, parsed.connection_id);
  const row = await gatewayServerRow(tx, parsed.id, 'update');
  if (parsed.expected) checkExpected(parsed.expected, gatewayView(row), policySets);
  if (parsed.kind && parsed.kind !== row.kind)
    throw new RequestRefusedError('USAGE', 'Gateway kind is immutable; register a new gateway.');
  if (row.kind === 'piece') {
    if (
      parsed.url !== undefined ||
      parsed.credentials !== undefined ||
      (parsed.auth_mode !== undefined && parsed.auth_mode !== 'none')
    )
      throw new RequestRefusedError(
        'USAGE',
        'Piece gateways use their connection credentials and have no URL.',
      );
    await gatewayPieceConnection(
      tx,
      parsed.connection_id ?? (row.connectionId as string),
      parsed.mapping ?? (row.mapping as string),
    );
  } else if (parsed.connection_id !== undefined || parsed.mapping !== undefined)
    throw new RequestRefusedError('USAGE', 'MCP gateways do not accept piece configuration.');
  const replace =
    parsed.credentials !== undefined ||
    (parsed.connection_id !== undefined && parsed.connection_id !== row.connectionId) ||
    (parsed.mapping !== undefined && parsed.mapping !== row.mapping) ||
    (parsed.url !== undefined && parsed.url !== row.url) ||
    (parsed.auth_mode !== undefined && parsed.auth_mode !== row.authMode);
  if (parsed.policy?.version || ((replace || parsed.policy) && row.policy.version === 2))
    throw new RequestRefusedError(
      'FORBIDDEN',
      'Use owner review for protected policies. Register a new connection to change the target.',
    );
  if (replace) await expireGatewayReferences(tx, row.id);
  const mode = parsed.auth_mode ?? row.authMode;
  await tx
    .update(servers)
    .set({
      ...(parsed.connection_id === undefined ? {} : { connectionId: parsed.connection_id }),
      ...(parsed.mapping === undefined ? {} : { mapping: parsed.mapping }),
      ...(parsed.slug === undefined ? {} : { slug: parsed.slug }),
      ...(parsed.display_name === undefined ? {} : { displayName: parsed.display_name }),
      ...(parsed.url === undefined ? {} : { url: parsed.url }),
      ...(parsed.auth_mode === undefined ? {} : { authMode: parsed.auth_mode }),
      ...(parsed.policy === undefined
        ? {}
        : { policy: parsed.policy, policyRevision: row.policyRevision + 1 }),
      ...(replace
        ? {
            credentialsEnc: null,
            tokenVersion: row.tokenVersion + 1,
            status: mode === 'none' ? ('connected' as const) : ('pending' as const),
          }
        : {}),
      updatedAt: new Date(),
    })
    .where(eq(servers.id, row.id))
    .catch(refuseTakenSlug(parsed.slug));
  if (parsed.credentials)
    await saveGatewayCredentials(tx, row.id, {
      clientId: parsed.credentials.clientId,
      ...(parsed.credentials.clientSecret ? { clientSecret: parsed.credentials.clientSecret } : {}),
    });
  await auditGateway(tx, 'gateway_server.updated', row.id, actor);
  if (parsed.policy)
    await auditGateway(tx, 'gateway_server.policy_updated', row.id, actor, {
      before: { fields: parseGatewayPolicy(row.policy).fields },
      after: { fields: parsed.policy.fields },
    });
  return getGatewayServer(tx, row.id, publicUrl);
}
const policySets = ['policy.tools', 'policy.fields', 'policy.rules', 'policy.rules[].inputs.*'];
export async function setGatewayPolicy(
  tx: TenantTx,
  id: string,
  policy: unknown,
  actor: Actor,
  publicUrl?: string,
  expected?: Expected,
) {
  const parsed = parseGatewayPolicy(policy);
  const row = await gatewayServerRow(tx, id, 'update');
  if (parsed.version || row.policy.version === 2)
    throw new RequestRefusedError('FORBIDDEN', 'Use owner review for protected policies.');
  if (expected) checkExpected(expected, gatewayView(row), policySets);
  await tx
    .update(servers)
    .set({ policy: parsed, policyRevision: row.policyRevision + 1, updatedAt: new Date() })
    .where(eq(servers.id, id));
  await auditGateway(tx, 'gateway_server.policy_updated', id, actor, {
    before: { fields: parseGatewayPolicy(row.policy).fields },
    after: { fields: parsed.fields },
  });
  return getGatewayServer(tx, id, publicUrl);
}
export async function deleteGatewayServer(tx: TenantTx, id: string, actor: Actor) {
  await gatewayServerRow(tx, id, 'update');
  await tx
    .update(servers)
    .set({
      deletedAt: new Date(),
      updatedAt: new Date(),
      credentialsEnc: null,
      tokenVersion: sql`${servers.tokenVersion} + 1`,
    })
    .where(eq(servers.id, id));
  await auditGateway(tx, 'gateway_server.deleted', id, actor);
  return { deleted: true };
}
export async function connectGatewayServer(tx: TenantTx, id: string, publicUrl?: string) {
  const row = await gatewayServerRow(tx, id);
  if (!publicUrl)
    throw new RequestRefusedError(
      'CONFIG',
      'Configure the instance public URL before connecting a gateway.',
    );
  if (row.authMode === 'none')
    throw new RequestRefusedError('USAGE', 'This gateway server does not use OAuth.');
  const url = new URL('/connect/gateway/start', publicUrl);
  url.searchParams.set('server', id);
  return {
    human_url: url.toString(),
    what_to_say:
      'Open this URL in your signed-in admin browser to authorize the gateway server. Credentials stay in the workspace vault.',
  };
}
export async function previewResolution(tx: TenantTx, input: z.infer<typeof GatewayPreviewInput>) {
  const parsed = GatewayPreviewInput.parse(input);
  const row = await gatewayServerRow(tx, parsed.server);
  const current = parseGatewayPolicy(row.policy);
  const policy = parsed.draft
    ? parseGatewayPolicy({
        ...current,
        fields: [],
        embed: false,
        version: 2,
        generation: row.tokenVersion,
        rules: parsed.draft,
        tools: parsed.draft.map((r) => r.tool),
      })
    : current;
  const references = findReferences(parsed.arguments, policy.embed);
  const preview = await previewReferences(tx, policy, parsed.tool, references, row.id);
  if (row.kind === 'piece') {
    try {
      await gatewayPieceConnection(tx, row.connectionId as string, row.mapping as string);
      const action = gatewayPieceAction(row, parsed.tool, parsed.arguments);
      checkPieceReferenceProps(
        action,
        references.map((ref, i) => ({ ...ref, field: preview.references[i]?.field ?? ref.field })),
      );
    } catch (error) {
      if (!(error instanceof RequestRefusedError)) throw error;
      preview.would_call = false;
      preview.reason = error.message;
    }
  }
  return preview;
}
/**
 * Audit shape: subjects {serverId, memberIds}; after {members:[{memberId,fields}], tool, surface}.
 *
 * A viewer (`viewer`, from `historyActor`) reads only their own resolutions, as
 * `listAudit` leaves out other people's `member.fields_resolved` rows: viewers
 * share the demo workspace with strangers.
 */
export async function listResolutions(
  tx: TenantTx,
  input: z.input<typeof ResolutionPageInput>,
  viewer?: Actor,
) {
  const page = ResolutionPageInput.parse(input);
  const a = schema.auditEvents;
  const own = viewer
    ? viewer.id
      ? and(eq(a.actorType, viewer.type), eq(a.actorId, viewer.id))
      : sql`false`
    : undefined;
  if (page.cursor) {
    // The cursor row supplies the position; a missing one would match nothing
    // and read as the end of the log.
    const [known] = await tx
      .select({ id: a.id })
      .from(a)
      .where(and(eq(a.id, page.cursor), eq(a.action, 'member.fields_resolved'), own));
    if (!known) throw new RequestRefusedError('USAGE', 'Unknown resolution cursor.');
  }
  // Compute the holder and all its aliases in the audit statement's snapshot.
  // Follow an anchor in preference to the old redirect, which survives undo.
  // Only older, unanchored redirects need a walk in either direction.
  const aliases =
    page.member &&
    sql`array(
    with recursive path(id) as (
      select ${page.member}::uuid
      union
      select coalesce(i.member_id, m.merged_into) from path p join members m on m.id = p.id
      left join identities i on i.id = m.anchor_identity_id
      where m.status = 'tombstone'
    ), holder as (
      select m.id from path p join members m on m.id = p.id where m.status = 'active'
    ), family(id) as (
      (select id from holder union all
       select t.id from holder h join identities i on i.member_id = h.id
       join members t on t.anchor_identity_id = i.id and t.status = 'tombstone')
      union
      select t.id from family f join members t on t.merged_into = f.id
      where t.anchor_identity_id is null
    ) select id::text from family)`;
  const rows = await tx
    .select({
      id: a.id,
      subjects: a.subjects,
      after: a.after,
      actorType: a.actorType,
      actorId: a.actorId,
      time: sql<string>`${a.createdAt}::text`,
    })
    .from(a)
    .where(
      and(
        eq(a.action, 'member.fields_resolved'),
        own,
        page.server ? sql`${a.subjects}->>'serverId' = ${page.server}` : undefined,
        aliases ? sql`${a.subjects}->'memberIds' ?| ${aliases}` : undefined,
        page.since
          ? sql`${a.createdAt} >= ${parseInstantBound('since', page.since)}::timestamptz`
          : undefined,
        // Newest first: ids are random, so the cursor row's own time is the key.
        page.cursor
          ? sql`(${a.createdAt}, ${a.id}) < (select c.created_at, c.id from audit_events c where c.id = ${page.cursor}::uuid)`
          : undefined,
      ),
    )
    .orderBy(desc(a.createdAt), desc(a.id))
    .limit(page.limit + 1);
  // An empty page still distinguishes an unknown id from no lookups.
  if (page.member && !rows.length) {
    const [found] = await tx
      .select({ id: schema.members.id })
      .from(schema.members)
      .where(eq(schema.members.id, page.member));
    if (!found) throw new MemberNotFoundError(page.member);
  }
  const resolutions = rows.slice(0, page.limit).map((row) => {
    const subjects = z.object({ serverId: z.uuid() }).parse(row.subjects);
    const after = z
      .object({
        ephemeral: z
          .array(z.object({ token: z.string(), kind: z.enum(['email', 'phone']) }))
          .default([]),
        members: z.array(z.object({ memberId: z.uuid(), fields: z.array(z.string()) })),
        tool: z.string(),
        surface: z.string(),
      })
      .parse(row.after);
    return {
      id: row.id,
      server: subjects.serverId,
      members: after.members,
      ephemeral: after.ephemeral,
      tool: after.tool,
      surface: after.surface,
      actor: { type: row.actorType, id: row.actorId },
      time: preciseIsoTimestamp(row.time),
    };
  });
  return {
    resolutions,
    nextCursor: rows.length > page.limit ? (rows[page.limit - 1]?.id ?? null) : null,
  };
}
