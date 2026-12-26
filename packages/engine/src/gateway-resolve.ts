import { createHash } from 'node:crypto';
import {
  MEMBER_REFERENCE_RE,
  memberLabel,
  memberRef,
  REFERENCE_FIELDS,
  referenceOccurrences,
} from '@ocmgr/core';
import { lockWorkspace, type TenantTx } from '@ocmgr/db';
import { lockWorkspace as lockVault } from '@ocmgr/vault';
import { type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import { chunk } from './chunk.js';
import { observationRetractedSql } from './crm-field-states.js';
import { erasedGuard, notErasedIdentitySql } from './erasedGuard.js';
import { RequestRefusedError } from './errors.js';
import { ephemeralRow, ephemeralValue } from './gateway-ephemeral.js';
import type { GatewayInjected } from './gateway-redact.js';
import { legacyGithubCommitLoginSql } from './github-commit-profile.js';
import { resolveMemberId, resolveMemberIds } from './member-resolution.js';

export const MAX_GATEWAY_REFERENCE_OCCURRENCES = 1000;
export const MAX_GATEWAY_RESOLVED_BYTES = 1024 * 1024;
export function checkReferenceCount(refs: readonly GatewayReference[]): void {
  if (refs.length > MAX_GATEWAY_REFERENCE_OCCURRENCES)
    throw new RequestRefusedError(
      'USAGE',
      'Gateway calls are limited to 1000 reference occurrences.',
    );
}
export function checkResolvedBytes(bytes: number, budget = MAX_GATEWAY_RESOLVED_BYTES): void {
  if (bytes > budget)
    throw new RequestRefusedError('USAGE', 'Resolved gateway arguments exceed 1 MiB.');
}
/** Serialized string content bytes, including JSON escaping but not the enclosing quotes. */
export function resolvedStringBytes(value: string): number {
  return Buffer.byteLength(JSON.stringify(value)) - 2;
}

export function isReferenceField(field: string): boolean {
  const match = MEMBER_REFERENCE_RE.exec(`{{datum:00000000-0000-0000-0000-000000000000.${field}}}`);
  return !!match?.[2] && (field.startsWith('custom.') || field === field.toLowerCase());
}
const PolicyField = z
  .string()
  .refine(
    (field) =>
      field === 'phone' ||
      isReferenceField(field) ||
      ['handle.*', 'external_id.*', 'custom.*'].includes(field),
    'Field must belong to the reference vocabulary',
  )
  .describe(
    `Allowed fields: ${REFERENCE_FIELDS.join(', ')}; phone (ephemeral only). Dynamic fields also accept handle.*, external_id.* and custom.*.`,
  );
export const GatewayRule = z.strictObject({
  tool: z.string().min(1).max(256),
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  inputs: z.record(
    z
      .string()
      .regex(/^(?:\/(?:[^~/]|~[01])+)+$/)
      .max(512),
    z
      .array(PolicyField.refine((s) => !s.endsWith('.*')))
      .min(1)
      .max(50),
  ),
});
export const GatewayPolicy = z
  .strictObject({
    version: z.literal(2).optional(),
    generation: z.int().nonnegative().optional(),
    rules: z.array(GatewayRule).max(100).optional(),
    fields: z.array(PolicyField).default([]),
    embed: z.boolean().default(false),
    tools: z.array(z.string().min(1).max(256)).default([]),
    max_members_per_call: z.int().min(1).max(1000).default(50),
    act_only: z.boolean().default(false),
    act_max_calls: z.int().min(25).max(100).optional(),
    act_max_members: z.int().min(100).max(1000).optional(),
    /** Members an unreviewed act run may resolve; 0 asks for a reviewed plan on every run. */
    require_plan_over: z.int().min(0).default(10),
  })
  .refine(
    (p) =>
      p.version === 2
        ? !p.embed &&
          !p.fields.length &&
          p.generation !== undefined &&
          p.rules !== undefined &&
          new Set(p.rules.map((r) => r.tool)).size === p.rules.length &&
          p.tools.length === p.rules.length &&
          p.rules.every((r) => p.tools.includes(r.tool))
        : p.generation === undefined && !p.rules,
    'Invalid protected policy',
  );
export type GatewayPolicy = z.infer<typeof GatewayPolicy>;
export function parseGatewayPolicy(input: unknown): GatewayPolicy {
  const parsed = GatewayPolicy.safeParse(input);
  if (!parsed.success)
    throw new RequestRefusedError(
      'USAGE',
      'Invalid gateway policy: use only the closed field vocabulary and supported policy keys.',
    );
  return parsed.data;
}
export interface GatewayReference {
  path: string;
  memberId?: string;
  token?: string;
  field: string;
  position?: { start: number; end: number };
}
/** Paths are JSON Pointers, with $ denoting the root. No argument values enter errors. */
export function findReferences(args: unknown, embed = false): GatewayReference[] {
  const refs: GatewayReference[] = [];
  const visit = (value: unknown, path: string, depth: number) => {
    if (depth > 100) throw new RequestRefusedError('USAGE', `${path}: JSON nesting exceeds 100.`);
    if (typeof value === 'string') {
      if (!/\{\{datum:/i.test(value)) return;
      let found: ReturnType<typeof referenceOccurrences>;
      try {
        found = referenceOccurrences(value);
      } catch {
        throw new RequestRefusedError(
          'USAGE',
          `${path}: a reference must be datum:<member id>.<field> in double braces, with a field the gateway policy can name, or a masked value this server returned.`,
        );
      }
      for (const { start, end, ...ref } of found) {
        const embedded = start !== 0 || end !== value.length;
        if (embedded && !embed)
          throw new RequestRefusedError(
            'USAGE',
            `${path}: embedded references require policy embed: true.`,
          );
        refs.push({ path, ...ref, ...(embedded ? { position: { start, end } } : {}) });
        checkReferenceCount(refs);
      }
    } else if (Array.isArray(value)) {
      value.forEach((item, i) => {
        visit(item, `${path}/${i}`, depth + 1);
      });
    } else if (value && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) {
        if (/\{\{datum:/i.test(key))
          throw new RequestRefusedError('USAGE', `${path}: references in object keys are refused.`);
        visit(item, `${path}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`, depth + 1);
      }
    }
  };
  visit(args, '$', 0);
  return refs;
}
export function checkPolicy(
  input: GatewayPolicy,
  tool: string,
  refs: readonly GatewayReference[],
): void {
  checkReferenceCount(refs);
  const policy = parseGatewayPolicy(input);
  const rule = policy.rules?.find((r) => r.tool === tool);
  if (policy.version === 2 && !rule)
    throw new RequestRefusedError('FORBIDDEN', 'This action has not been approved.');
  if (!policy.tools.includes(tool))
    throw new RequestRefusedError(
      'FORBIDDEN',
      `${refs[0]?.path ?? '$'}: ${refs[0]?.field ?? 'call'}: upstream tool is not in the policy tools allowlist.`,
    );
  if (
    new Set(refs.flatMap((r) => (r.memberId ? [r.memberId] : []))).size >
    policy.max_members_per_call
  )
    throw new RequestRefusedError(
      'FORBIDDEN',
      `${refs[0]?.path ?? '$'}: ${refs[0]?.field ?? 'call'}: max_members_per_call exceeded.`,
    );
  for (const ref of refs) {
    if (ref.position && !policy.embed)
      throw new RequestRefusedError(
        'FORBIDDEN',
        `${ref.path}: embedded references require policy embed: true.`,
      );
    // Ephemeral kinds are checked after the server-bound row has been read.
    if (ref.token && ref.field === 'ephemeral') continue;
    if (rule) {
      if (
        ref.position ||
        !ref.path.startsWith('$/') ||
        !rule.inputs[ref.path.slice(1)]?.includes(ref.field)
      )
        throw new RequestRefusedError('FORBIDDEN', 'This field is not approved for this input.');
      continue;
    }
    const wildcard = `${ref.field.split('.')[0]}.*`;
    if (
      !policy.fields.includes(ref.field) &&
      !(ref.field.includes('.') && policy.fields.includes(wildcard))
    )
      throw new RequestRefusedError(
        'FORBIDDEN',
        `${ref.path}: field ${ref.field} is not in the policy fields allowlist.`,
      );
  }
}

/** The same SQL expression serves resolution and boolean-only availability reads. */
function fieldExpression(member: string, field: string): SQL {
  if (!isReferenceField(field)) throw new RequestRefusedError('USAGE', 'Unknown reference field.');
  if (field === 'email' || field === 'email_sha256' || field === 'email_md5')
    return sql`(select nullif(btrim(o.value), '') from observations o join identities i on i.id=o.identity_id
      where i.member_id=${member}::uuid and ${notErasedIdentitySql(sql`i.id`)}
        and not ${observationRetractedSql(sql`o`)}
        and o.field in ('email', 'commit_email') and o.redacted_at is null and nullif(btrim(o.value), '') is not null
      order by o.verified desc, o.observed_at desc, o.value collate "C", o.id limit 1)`;
  if (field.startsWith('custom.'))
    return sql`(select nullif(v.value, '') from member_custom_values v join custom_fields f on f.id=v.field_id
      where v.member_id=${member}::uuid and f.key=${field.slice(7)} and f.agent_visible and f.archived_at is null)`;
  if (field.startsWith('handle.') || field.startsWith('external_id.')) {
    const [kind, source] = field.split('.');
    const account = sql`select i.id, i.external_id, i.source_kind, i.connection_id from identities i where i.member_id=${member}::uuid
      and i.source_kind::text=${source} and ${notErasedIdentitySql(sql`i.id`)}
      order by i.last_seen desc nulls last, i.id limit 1`;
    if (kind === 'external_id') return sql`(select nullif(a.external_id, '') from (${account}) a)`;
    return sql`(select nullif(o.value, '') from (${account}) a join observations o on o.identity_id=a.id
      where ${source === 'github' ? sql`not ${legacyGithubCommitLoginSql(sql`a`, sql`o`)}` : sql`true`}
      and not ${observationRetractedSql(sql`o`)}
      and o.field='handle' and o.redacted_at is null order by o.observed_at desc, o.value collate "C", o.id limit 1)`;
  }
  const nameField = field === 'first_name' || field === 'last_name';
  const value = sql`(select nullif(btrim(case when jsonb_typeof(attrs->${nameField ? 'name' : field})='string'
    then attrs->>${nameField ? 'name' : field} when jsonb_typeof(attrs->${nameField ? 'name' : field})='array' then attrs->${nameField ? 'name' : field}->>0 end), '') from member_profiles where member_id=${member}::uuid)`;
  if (!nameField) return value;
  const tokens = sql`regexp_split_to_array(nullif(regexp_replace(${value}, '^[[:space:]]+|[[:space:]]+$', '', 'g'), ''), '[[:space:]]+')`;
  return field === 'first_name'
    ? sql`(${tokens})[1]`
    : sql`case when cardinality(${tokens}) >= 2 then (${tokens})[cardinality(${tokens})] end`;
}
async function memberFor(tx: TenantTx, requested: string): Promise<string> {
  await erasedGuard(tx, [requested]);
  const resolved = await resolveMemberId(tx, requested);
  await erasedGuard(tx, [resolved]);
  return resolved;
}
/** Read only sizes before the graph fence; resolution rechecks the budget under that fence. */
async function preflightReferenceBytes(
  tx: TenantTx,
  refs: readonly GatewayReference[],
  serverId?: string,
  policy?: GatewayPolicy,
  tool = '',
  byteBudget = MAX_GATEWAY_RESOLVED_BYTES,
) {
  checkReferenceCount(refs);
  const tokens = new Map<string, { value: string; kind: 'email' | 'phone'; id: string }>();
  // Retain the vault fence until resolution finishes, so token values cannot cross erasure.
  if (refs.some((ref) => ref.token)) await lockVault(tx, 'shared');
  const members = await resolveMemberIds(tx, [
    ...new Set(refs.flatMap((ref) => (ref.memberId ? [ref.memberId] : []))),
  ]);
  const fields = new Map<string, { member: string; field: string; count: number }>();
  let bytes = 0;
  for (const ref of refs) {
    if (ref.token) {
      if (!serverId || !policy)
        throw new RequestRefusedError(
          'FORBIDDEN',
          'Ephemeral resolution requires a gateway server.',
        );
      let cached = tokens.get(ref.token);
      if (!cached) {
        const row = await ephemeralRow(tx, serverId, ref.token);
        checkPolicy(policy, tool, [{ ...ref, field: row.kind }]);
        cached = { value: await ephemeralValue(tx, row), kind: row.kind, id: row.id };
        tokens.set(ref.token, cached);
      }
      bytes += resolvedStringBytes(cached.value);
      checkResolvedBytes(bytes, byteBudget);
    } else {
      if (!ref.memberId) throw new RequestRefusedError('USAGE', 'Missing member reference.');
      const member = members.get(ref.memberId) as string;
      const key = JSON.stringify([member, ref.field]);
      const entry = fields.get(key) ?? { member, field: ref.field, count: 0 };
      entry.count++;
      fields.set(key, entry);
    }
  }
  for (const batch of chunk([...fields.values()], 100)) {
    const queries = batch.map(({ member, field, count }) => {
      const size =
        field === 'email_sha256'
          ? sql`64`
          : field === 'email_md5'
            ? sql`32`
            : sql`coalesce(octet_length(to_json(${fieldExpression(member, field)})::text) - 2, 0)`;
      return sql`select (${size})::bigint * ${count} as bytes`;
    });
    const [row] = (
      await tx.execute<{ bytes: string }>(
        sql`select sum(bytes)::text as bytes from (${sql.join(queries, sql` union all `)}) sizes`,
      )
    ).rows;
    bytes += Number(row?.bytes ?? 0);
    checkResolvedBytes(bytes, byteBudget);
  }
  return tokens;
}

export async function resolveReferences(
  tx: TenantTx,
  refs: readonly GatewayReference[],
  serverId?: string,
  policy?: GatewayPolicy,
  tool = '',
  byteBudget = MAX_GATEWAY_RESOLVED_BYTES,
) {
  checkReferenceCount(refs);
  const tokens = await preflightReferenceBytes(tx, refs, serverId, policy, tool, byteBudget);
  await lockWorkspace(tx, 'exclusive', 'gateway.resolve');
  const replacements = new Map<string, string>();
  const injected: GatewayInjected[] = [];
  // The graph wait can outlast a token or overlap its revocation. Check the
  // original rows together on the database clock without decrypting them again.
  if (tokens.size) {
    const tokenIds = [...tokens.values()].map((entry) => entry.id);
    const [row] = (
      await tx.execute<{ active: number }>(sql`
      select count(*)::integer as active from ephemeral_refs
      where server_id = ${serverId}::uuid and id = any(${sql.param(tokenIds)}::uuid[])
        and expires_at > clock_timestamp()`)
    ).rows;
    if (row?.active !== tokens.size)
      throw new RequestRefusedError('CONFLICT', 'Ephemeral reference is unavailable or expired.');
  }
  const members = new Map<string, string>();
  const values = new Map<string, string>();
  let bytes = 0;
  for (const ref of refs) {
    let item: GatewayInjected;
    if (ref.token) {
      const cached = tokens.get(ref.token);
      if (!cached)
        throw new RequestRefusedError('CONFLICT', 'Ephemeral reference is unavailable or expired.');
      item = { token: ref.token, field: cached.kind, value: cached.value };
    } else {
      if (!ref.memberId) throw new RequestRefusedError('USAGE', 'Missing member reference.');
      const memberId = members.get(ref.memberId) ?? (await memberFor(tx, ref.memberId));
      members.set(ref.memberId, memberId);
      const key = JSON.stringify([memberId, ref.field]);
      let value = values.get(key);
      if (value === undefined) {
        const expression = fieldExpression(memberId, ref.field);
        const [row] = (
          await tx.execute<{ value: string | null }>(sql`select ${expression} as value`)
        ).rows;
        if (!row?.value)
          throw new RequestRefusedError(
            'CONFLICT',
            `${ref.path}: field ${ref.field} is unavailable.`,
          );
        value =
          ref.field === 'email_sha256' || ref.field === 'email_md5'
            ? createHash(ref.field === 'email_md5' ? 'md5' : 'sha256')
                .update(row.value.trim().toLowerCase())
                .digest('hex')
            : row.value;
        values.set(key, value);
      }
      item = { memberId, field: ref.field, value };
    }
    bytes += resolvedStringBytes(item.value);
    checkResolvedBytes(bytes, byteBudget);
    replacements.set(referenceReplacementKey(ref), item.value);
    injected.push({ ...item, ...(ref.position ? { embedded: true } : {}) });
  }
  return {
    replacements,
    injected,
    ephemeral: [...tokens].map(([token, { kind }]) => ({ token, kind })),
    members: [...members].map(([requested, resolved]) => ({ requested, resolved })),
  };
}
/** Only booleans leave SQL. No resolved values, hashes, audit or upstream I/O. */
export async function previewReferences(
  tx: TenantTx,
  policy: GatewayPolicy,
  tool: string,
  refs: readonly GatewayReference[],
  serverId?: string,
) {
  checkReferenceCount(refs);
  await lockWorkspace(tx, 'exclusive', 'gateway.preview');
  let callReason: string | null = null;
  try {
    checkPolicy(policy, tool, refs);
  } catch (error) {
    if (!(error instanceof RequestRefusedError)) throw error;
    callReason = error.message;
  }
  const references = [];
  for (let ref of refs) {
    let reason: string | null = null;
    let allowed = true;
    let available = false;
    try {
      checkPolicy(policy, tool, [ref]);
    } catch (error) {
      if (!(error instanceof RequestRefusedError)) throw error;
      allowed = false;
      reason = error.message;
    }
    try {
      if (ref.token) {
        const row = await ephemeralRow(tx, serverId ?? '', ref.token);
        try {
          checkPolicy(policy, tool, [{ ...ref, field: row.kind }]);
        } catch (error) {
          if (!(error instanceof RequestRefusedError)) throw error;
          allowed = false;
          reason = error.message;
        }
        ref = { ...ref, field: row.kind };
        available = true;
      } else {
        const memberId = await memberFor(tx, ref.memberId as string);
        const expression = fieldExpression(memberId, ref.field);
        const [row] = (
          await tx.execute<{ available: boolean }>(
            sql`select ${expression} is not null as available`,
          )
        ).rows;
        available = row?.available === true;
      }
      if (!available) reason ??= `${ref.path}: field ${ref.field} is unavailable.`;
    } catch (error) {
      // Member lookup/erasure messages contain IDs, but expose only a fixed availability reason here.
      if (error instanceof RequestRefusedError) {
        reason ??= error.message;
      } else if (
        !(error instanceof Error) ||
        !['MemberNotFoundError', 'MemberErasedError', 'UnrecoverableMemberReferenceError'].includes(
          error.name,
        )
      )
        throw error;
      reason ??= `${ref.path}: member is missing, erased or cannot be resolved.`;
    }
    references.push({
      path: ref.path,
      ...(ref.memberId ? { memberId: ref.memberId } : ref.token ? { token: ref.token } : {}),
      ...(ref.position ? { position: ref.position } : {}),
      memberRef: ref.memberId ? memberRef(ref.memberId) : `{{datum:x_${ref.token}}}`,
      memberLabel: ref.memberId ? memberLabel(ref.memberId) : 'Ephemeral reference',
      field: ref.field,
      allowed,
      available,
      reason,
    });
  }
  return {
    references,
    would_call: !callReason && references.every((r) => r.allowed && r.available),
    distinct_members: new Set(refs.flatMap((r) => (r.memberId ? [r.memberId] : []))).size,
    reason: callReason,
  };
}

export function referenceReplacementKey(ref: GatewayReference): string {
  return ref.position
    ? `#${JSON.stringify([ref.path, ref.position.start, ref.position.end])}`
    : ref.path;
}
