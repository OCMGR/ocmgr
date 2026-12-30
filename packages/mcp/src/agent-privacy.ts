import {
  agentTextScrubber,
  maskEmailsIn,
  maskEmailValues,
  maskPhonesIn,
  memberLabel,
  memberRef,
} from '@ocmgr/core';
import { classifyError } from '@ocmgr/engine';
import { recordTool, telemetryEnabled, withSpan } from '@ocmgr/telemetry';

export { MEMBER_REFERENCE_RE, REFERENCE_FIELDS } from '@ocmgr/core';

import {
  type AgentPrivacyMode,
  agentPrivacyMode,
  personalOrganisationReferences,
  withPseudonymousSelection,
} from '@ocmgr/engine';
import { agentGraph, ORGANISATION_IDENTITY_KEYS } from '@ocmgr/events';
import { z } from 'zod';
import { cursorInput, cursorScopes, privateCursor } from './agent-cursor.js';
import { ToolAccessError, type ToolContext, ToolLimitError } from './context.js';
import {
  type AgentRefusal,
  MEMBER_IDENTITY_KEYS,
  MEMBER_REFERENCE_KEYS,
  ORGANISATION_PRIVATE_KEYS,
  pathOf,
  pathParts,
  type ToolPrivacy,
} from './privacy-schema.js';
import type { ToolDefinition } from './tools/shared.js';

/** Input capabilities, declared per tool so new field groups need no handler branches. */
export const AGENT_PRIVACY_INPUTS: Readonly<
  Record<
    string,
    {
      memberFields?: string;
      unmask?: string;
      /** Inputs an agent channel in masked or pseudonymous mode gets when it omits them. */
      defaults?: Readonly<Record<string, unknown>>;
    }
  >
> = {
  get_member: { memberFields: 'fields' },
  get_review_queue: { unmask: 'unmask' },
  list_crm_assertions: { unmask: 'unmask' },
  // createApiKey already defaults to agent outside standard; saying so here
  // means a mode change between the read and the insert cannot mint an integration key.
  create_api_key: { defaults: { purpose: 'agent' } },
};
const REFUSED_FIELDS: Record<Exclude<AgentPrivacyMode, 'standard'>, readonly string[]> = {
  masked: ['emails'],
  pseudonymous: ['emails', 'emails_masked', 'masked_emails', 'urls', 'profile', 'provenance'],
};

export function checkAgentPrivacyInput(
  mode: Exclude<AgentPrivacyMode, 'standard'>,
  tool: { name: string },
  args: unknown,
): void {
  if (mode === 'pseudonymous' && args && typeof args === 'object') {
    const input = args as Record<string, unknown>;
    const personalCondition = (value: unknown, parent = ''): boolean => {
      if (!value || typeof value !== 'object') return false;
      if (Array.isArray(value)) return value.some((entry) => personalCondition(entry, parent));
      const row = value as Record<string, unknown>;
      return (
        ['contact.name', 'contact.handle', 'contact.search'].includes(String(row.field)) ||
        (['definition', 'filter', 'filters'].includes(parent) &&
          typeof row.query === 'string' &&
          row.query.trim() !== '') ||
        Object.entries(row).some(([key, entry]) => personalCondition(entry, key))
      );
    };
    if (
      personalCondition(input) ||
      (tool.name === 'search_members' &&
        (input.sort === 'name' || (typeof input.query === 'string' && input.query.trim() !== '')))
    )
      throw new ToolAccessError(
        'FORBIDDEN',
        'Agent privacy is pseudonymous in this workspace: contact.name, contact.handle, contact.search, member text search and sorting by name are unavailable. Use member ids or contact.email_domain.',
      );
  }
  const policy = AGENT_PRIVACY_INPUTS[tool.name];
  if (!policy || !args || typeof args !== 'object') return;
  const input = args as Record<string, unknown>;
  const fields = policy.memberFields ? input[policy.memberFields] : undefined;
  if (
    (Array.isArray(fields) && fields.some((field) => REFUSED_FIELDS[mode].includes(field))) ||
    (policy.unmask && input[policy.unmask] === 'emails')
  )
    throw new ToolAccessError(
      'FORBIDDEN',
      mode === 'masked'
        ? 'Agent privacy is masked in this workspace: whole email addresses are not returned to agents; emails_masked is available.'
        : 'Agent privacy is pseudonymous in this workspace: emails, masked emails, urls, profile and provenance are not returned to agents.',
    );
}

const REFUSAL_TEXT: Record<AgentRefusal['kind'], string> = {
  file: 'returns a file or rendered content (CSV, SVG, PNG or a path on the server) that agent privacy cannot inspect, so it is refused before anything is written. Use the JSON reads, or an integration key, a signed-in session or the CLI.',
  egress:
    'would add or retarget a place community data is delivered to. Existing destinations and sinks keep working (send_to_sink, send_destination_test, send_member_card). Change delivery in Settings, at a terminal, or with an integration key or session.',
  disclosure:
    'would widen what reaches agents or outbound events. Change it in Settings, at a terminal, or with an integration key or session.',
  credential:
    'can mint only agent-purpose keys here: an integration key would not follow agent privacy. Mint one in Settings or at a terminal.',
};

/** The `refuse` annotations, checked before the handler so a refused call writes nothing. */
export function checkAgentRefusals(
  mode: AgentPrivacyMode,
  tool: { name: string; privacy: ToolPrivacy },
  args: unknown,
): void {
  const input = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
  for (const refusal of tool.privacy.refuse ?? []) {
    if (mode === 'standard' && refusal.modes !== 'any') continue;
    const when = refusal.when;
    if (when && !when.input.some((key) => when.in.includes(input[key]))) continue;
    throw new ToolAccessError(
      'FORBIDDEN',
      `Agent privacy is ${mode} in this workspace: ${tool.name} ${REFUSAL_TEXT[refusal.kind]}`,
    );
  }
}

/**
 * The workspace's mode for this call. A per-request context (hosted MCP, REST)
 * or an explore run carries a cache object and reads it once; stdio's
 * long-lived context carries none, so a settings change applies to its next call.
 */
export function agentModeOf(ctx: ToolContext): Promise<AgentPrivacyMode> {
  const cache = ctx.agentPrivacy;
  if (!cache) return ctx.run(agentPrivacyMode);
  if (!cache.mode) {
    cache.mode = ctx.run(agentPrivacyMode);
    // A failed read is not remembered: the next call asks again.
    cache.mode.catch(() => {
      cache.mode = undefined;
    });
  }
  return cache.mode;
}

const jsonSchemas = new WeakMap<z.ZodType, unknown>();
/** One conversion per output schema for the life of the process. */
function outputJsonSchema(output: z.ZodType): unknown {
  let schema = jsonSchemas.get(output);
  if (schema === undefined) {
    schema = z.toJSONSchema(output);
    jsonSchemas.set(output, schema);
  }
  return schema;
}

/**
 * Keys whose values are never personal prose and must never be rewritten:
 * identifiers, timestamps, sources and kinds, enum-like states, the community's
 * own tags, segments and topics, organisation fields (which the small-organisation
 * rule decides, not the member scrubber) and the references this projection adds.
 * Replacing a handle that happened to equal `github` inside `source` would
 * break the output schema and say which word the handle is.
 */
const PROTECTED_KEY =
  /^(?:id|ids|.+Id|.+Ids|.+_id|.+_ids|at|.+At|.+_at|date|day|week|month|year|.+Date|.+_date|since|until|cutoff|expires|time|timestamp|source|sources|.+Source|.+Sources|.+_source|kind|.+Kind|.+_kind|type|types|.+Type|.+Types|.+_type|status|.+Status|.+_status|state|topic|topics|tag|tags|.+Tags?|.+_tags?|segment|segments|.+Segments?|.+_segments?|format|mime_type|mimeType|cursor|nextCursor|next_cursor|digest|hash|organisation|organisations|.+Organisations?|organisationName|organisation_name|memberRef|memberLabel|memberResolvable)$/;

type SchemaFacts = { nullable: WeakMap<object, Set<string>>; fixed: WeakMap<object, Set<string>> };

/** Graph-aware projection; one tenant run batches all result members and organisations. */
export async function projectPseudonymous<T>(
  ctx: ToolContext,
  tool: { name: string; privacy: ToolPrivacy; output?: z.ZodType },
  result: T,
): Promise<T> {
  const privacy = tool.privacy;
  const copy = structuredClone(result);
  // Nothing in it is about a member; addresses are masked wherever they appear.
  if ('none' in privacy) return maskEmailValues(copy) as T;
  const facts: SchemaFacts = { nullable: new WeakMap(), fixed: new WeakMap() };
  if (tool.output) mapSchema(copy, outputJsonSchema(tool.output), facts);
  function withhold(object: Record<string, unknown>, key: string) {
    if (facts.nullable.get(object)?.has(key) || object[key] === null) object[key] = null;
    else delete object[key];
  }
  for (const path of privacy.directMessages ?? [])
    visitPath(copy, path, (object) => {
      if (isObject(object) && typeof object.userId === 'string') {
        withhold(object, 'destinationName');
        withhold(object, 'channelName');
      }
    });
  const memberIds = new Set<string>();
  const identityIds = new Set<string>();
  const accounts: { connectionId: string; externalId: string }[] = [];
  const memberObjects: { object: Record<string, unknown>; id?: string }[] = [];
  const organisations: Record<string, unknown>[] = [];
  const isId = (v: unknown): v is string =>
    typeof v === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
  const ids = (object: Record<string, unknown>, explicit?: string) => {
    if (object.targetType && object.targetType !== 'member') return undefined;
    const id = explicit ? object[explicit] : (object.memberId ?? object.member_id);
    if (isId(id)) memberIds.add(id);
    for (const [key, value] of Object.entries(object)) {
      if (
        /^(?:memberIds?|member_ids|memberIdsChanged|fromMemberId|toMemberId|candidateMemberId|authorMemberId|targetMemberId|retiredMemberId|mergedIntoMemberId)$/.test(
          key,
        )
      )
        for (const v of Array.isArray(value) ? value : [value]) if (isId(v)) memberIds.add(v);
      if (
        /^(?:identityId|identity_id|aIdentityId|bIdentityId|candidateIdentityId|mineIdentityId)$/.test(
          key,
        ) &&
        isId(value)
      )
        identityIds.add(value);
    }
    return isId(id) ? id : undefined;
  };
  function collect(object: Record<string, unknown>, explicit?: string) {
    const id = ids(object, explicit);
    if (isId(object.connectionId) && typeof object.externalId === 'string')
      accounts.push({ connectionId: object.connectionId, externalId: object.externalId });
    memberObjects.push({ object, ...(id ? { id } : {}) });
    for (const key of ['accounts', 'identities'])
      if (Array.isArray(object[key])) {
        for (const child of object[key])
          if (isObject(child)) {
            ids(child);
            memberObjects.push({ object: child, ...(id ? { id } : {}) });
          }
      }
  }
  function opaque(value: unknown) {
    if (Array.isArray(value)) {
      for (const child of value) opaque(child);
      return;
    }
    if (!isObject(value)) return;
    if (Object.keys(value).some((k) => /member_?id|identity_?id/i.test(k))) collect(value);
    if ('organisation_id' in value || 'organisationId' in value) organisations.push(value);
    for (const child of Object.values(value)) opaque(child);
  }
  for (const path of [...(privacy.members ?? []), ...(privacy.identities ?? [])]) {
    visitPath(copy, pathOf(path), (value) => {
      if (isObject(value)) collect(value, typeof path === 'string' ? undefined : path.id);
    });
  }
  for (const path of privacy.organisations ?? [])
    visitPath(copy, path, (value) => {
      if (isObject(value)) organisations.push(value);
    });
  for (const path of privacy.opaque ?? []) visitPath(copy, path, opaque);
  const organisationIds = organisations.flatMap((o) => {
    const id = o.organisationId ?? o.organisation_id ?? o.id ?? o.key;
    return typeof id === 'string' ? [id] : [];
  });
  for (const path of privacy.organisationKeys ?? [])
    visitPath(copy, path, (value) => {
      if (typeof value === 'string') organisationIds.push(value);
    });
  const needMembers = memberIds.size > 0 || identityIds.size > 0 || accounts.length > 0;
  const needVisible = (privacy.customFields ?? []).length > 0;
  // Nothing collected and nothing to look up: no transaction at all.
  const { graph, small } =
    needMembers || needVisible || organisationIds.length
      ? await ctx.run(async (tx) => ({
          graph:
            needMembers || needVisible
              ? await agentGraph(tx, [...memberIds], [...identityIds], accounts)
              : { members: [], visible: new Set<string>() },
          small: organisationIds.length
            ? await personalOrganisationReferences(tx, organisationIds)
            : new Set<string>(),
        }))
      : { graph: { members: [], visible: new Set<string>() }, small: new Set<string>() };
  const byId = new Map(graph.members.map((m) => [m.id, m]));
  const byIdentity = new Map(
    graph.members.flatMap((m) => m.identityIds.map((id) => [id, m] as const)),
  );
  const byAccount = new Map(
    graph.members.flatMap((m) =>
      (m.accounts ?? []).map((a) => [JSON.stringify([a.connectionId, a.externalId]), m] as const),
    ),
  );
  const preserve = privacy.preserve ?? [];
  for (const { object, id } of memberObjects) {
    const member = id
      ? byId.get(id)
      : (byIdentity.get(String(object.identityId ?? object.identity_id ?? object.aIdentityId)) ??
        byAccount.get(JSON.stringify([object.connectionId, object.externalId])));
    const memberId = id ?? member?.id;
    for (const key of MEMBER_IDENTITY_KEYS)
      if (!preserve.includes(key) && key in object) withhold(object, key);
    if (memberId)
      Object.assign(object, {
        memberRef: memberRef(memberId),
        memberLabel: memberLabel(memberId),
        memberResolvable: member?.resolvable ?? [],
      });
  }
  for (const object of organisations) {
    const id = object.organisationId ?? object.organisation_id ?? object.id ?? object.key;
    if (typeof id !== 'string' || small.has(id))
      for (const key of [...ORGANISATION_IDENTITY_KEYS, ...ORGANISATION_PRIVATE_KEYS])
        if (key in object) withhold(object, key);
  }
  for (const path of privacy.organisationKeys ?? [])
    visitPath(copy, path, (value, parent, key) => {
      if (parent && key !== undefined && typeof value === 'string' && small.has(value))
        withhold(parent, key);
    });
  for (const path of privacy.customFields ?? [])
    visitPath(copy, path, (value) => {
      if (Array.isArray(value) || path === '') {
        for (const field of Array.isArray(value) ? value : [value])
          if (isObject(field) && !graph.visible.has(String(field.key))) field.value = null;
      } else if (isObject(value)) {
        // A field can itself be named "key" or "value"; the annotation, not its data, decides the shape.
        for (const key of Object.keys(value)) if (!graph.visible.has(key)) value[key] = null;
      }
    });
  for (const path of privacy.withhold ?? [])
    visitPath(copy, path, (_value, parent, key) => {
      if (parent && key !== undefined) withhold(parent, key);
    });
  // Annotated free text gets every value the graph knows, phones and lone name tokens;
  // opaque JSON gets the same inside its strings but never inside protected keys.
  const scrubText = agentTextScrubber(graph.members, { phones: true, scope: 'text' });
  for (const path of privacy.freeText ?? [])
    visitPath(copy, path, (value, parent, key) => {
      if (parent && key !== undefined) parent[key] = scrubTree(value, scrubText, facts.fixed);
    });
  for (const path of privacy.opaque ?? [])
    visitPath(copy, path, (value, parent, key) => {
      if (parent && key !== undefined)
        parent[key] = scrubTree(value, scrubText, facts.fixed, key, true);
    });
  // Everything else: only clearly personal values, never protected or schema-fixed keys.
  const scrubOutput = agentTextScrubber(graph.members, { scope: 'output' });
  // Unstructured keys and protected metadata may themselves contain a mailbox.
  return maskEmailValues(scrubTree(copy, scrubOutput, facts.fixed, undefined, true)) as T;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return (
    value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)
  );
}
export function visitPath(
  value: unknown,
  path: string,
  fn: (value: unknown, parent?: Record<string, unknown>, key?: string) => void,
) {
  function walk(current: unknown, parts: string[], parent?: Record<string, unknown>, key?: string) {
    if (!parts.length) {
      fn(current, parent, key);
      return;
    }
    const [head, ...tail] = parts;
    if (head === '[]') {
      if (Array.isArray(current)) for (const child of current) walk(child, tail);
    } else if (head && isObject(current) && head in current)
      walk(current[head], tail, current, head);
  }
  walk(value, pathParts(path));
}

/**
 * Scrub strings in place. With `guard`, a protected key (by name, or fixed by
 * the output schema as an enum, uuid or date-time) is left exactly as it is,
 * with everything beneath it.
 */
function scrubTree(
  value: unknown,
  scrub: (value: string) => string,
  fixed: SchemaFacts['fixed'],
  key?: string,
  guard = false,
): unknown {
  if (guard && key !== undefined && PROTECTED_KEY.test(key)) return value;
  if (typeof value === 'string') return scrub(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) value[i] = scrubTree(value[i], scrub, fixed, key, guard);
    return value;
  }
  if (isObject(value)) {
    const keep = fixed.get(value);
    for (const [child, item] of Object.entries(value)) {
      if (MEMBER_REFERENCE_KEYS.has(child) || (guard && keep?.has(child))) continue;
      value[child] = scrubTree(item, scrub, fixed, child, guard);
    }
  }
  return value;
}

/** Error text on an agent channel: addresses masked always, phones too in pseudonymous. */
function scrubError(error: unknown, mode: Exclude<AgentPrivacyMode, 'standard'>): unknown {
  if (!(error instanceof Error)) return error;
  const scrub = (text: string) =>
    mode === 'pseudonymous' ? maskPhonesIn(maskEmailsIn(text)) : maskEmailsIn(text);
  error.message = scrub(error.message);
  const withHint = error as Error & { hint?: unknown };
  const hint = withHint.hint;
  if (typeof hint === 'string') {
    if (Object.hasOwn(error, 'hint')) withHint.hint = scrub(hint);
    else
      Object.defineProperty(error, 'hint', {
        value: scrub(hint),
        configurable: true,
        writable: true,
      });
  }
  return error;
}

function cursorParent(page: unknown, path: string): Record<string, unknown> | undefined {
  for (const key of pathParts(path).slice(0, -1)) page = isObject(page) ? page[key] : undefined;
  return isObject(page) ? page : undefined;
}

// Even results classified as 'none' pass through global address masking.
// Decide from the *schema*, never the guess or the current row. An arbitrary
// string, record key or open JSON could carry a masked address.
function unmaskedShape(schema: z.ZodType): boolean {
  if (
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodNullable ||
    schema instanceof z.ZodDefault
  )
    return unmaskedShape(schema.unwrap() as z.ZodType);
  if (schema instanceof z.ZodArray) return unmaskedShape(schema.element as z.ZodType);
  if (schema instanceof z.ZodObject)
    return Object.values(schema.shape).every((field) => unmaskedShape(field as z.ZodType));
  if (schema instanceof z.ZodUnion)
    return schema.options.every((option) => unmaskedShape(option as z.ZodType));
  return (
    schema instanceof z.ZodNumber ||
    schema instanceof z.ZodBoolean ||
    schema instanceof z.ZodEnum ||
    schema instanceof z.ZodLiteral ||
    schema instanceof z.ZodUUID
  );
}

function checkExpectedPrivacy(tool: { privacy: ToolPrivacy; input: z.ZodType }, args: unknown) {
  if (!isObject(args) || !isObject(args.expected)) return;
  const privacy = tool.privacy;
  const fields = tool.input instanceof z.ZodObject ? tool.input.shape : {};
  for (const key of Object.keys(args.expected)) {
    const hidden =
      !('none' in privacy) &&
      (privacy.withhold?.includes(key) ||
        privacy.freeText?.includes(key) ||
        privacy.opaque?.includes(key) ||
        (key === 'value' && privacy.customFields?.length));
    if (hidden || !unmaskedShape(fields[key]))
      throw new ToolAccessError('FORBIDDEN', 'Cannot compare fields subject to agent privacy.');
  }
}

/** One invocation boundary for MCP, native REST and calls inside explore. */
async function invokePrivateTool<I extends z.ZodType, O extends z.ZodType>(
  tool: ToolDefinition<I, O>,
  ctx: ToolContext,
  args: z.infer<I>,
): Promise<z.infer<O>> {
  if (!ctx.agentChannel) return tool.handler(ctx, args);
  const mode = await agentModeOf(ctx);
  checkAgentRefusals(mode, tool, args);
  if (mode === 'standard') return tool.handler(ctx, args);
  checkExpectedPrivacy(tool, args);
  checkAgentPrivacyInput(mode, tool, args);
  const defaults = AGENT_PRIVACY_INPUTS[tool.name]?.defaults;
  const input = (
    defaults && args && typeof args === 'object'
      ? {
          ...Object.fromEntries(
            Object.entries(defaults).filter(([key]) => (args as never)[key] === undefined),
          ),
          ...args,
        }
      : args
  ) as z.infer<I>;
  const { analyticsQuery, reportRun, analyticsDescribe } = ctx;
  const live =
    mode === 'pseudonymous'
      ? {
          ...ctx,
          run: ((fn) =>
            ctx.run((tx) => withPseudonymousSelection(tx, () => fn(tx)))) as ToolContext['run'],
          ...(analyticsQuery
            ? {
                analyticsQuery: (
                  query: Parameters<NonNullable<ToolContext['analyticsQuery']>>[0],
                  options?: Parameters<NonNullable<ToolContext['analyticsQuery']>>[1],
                ) => analyticsQuery(query, { ...options, agentPseudonymous: true }),
              }
            : {}),
          ...(reportRun
            ? {
                reportRun: (run: Parameters<NonNullable<ToolContext['reportRun']>>[0]) =>
                  reportRun(run, { agentPseudonymous: true, adminEnabled: ctx.adminEnabled }),
              }
            : {}),
          ...(analyticsDescribe
            ? { analyticsDescribe: () => analyticsDescribe({ agentPseudonymous: true }) }
            : {}),
        }
      : ctx;
  try {
    const privatePage = 'privateCursor' in tool.privacy ? tool.privacy.privateCursor : undefined;
    const scopes = privatePage ? cursorScopes(tool.name, input) : undefined;
    const pageArgs =
      scopes && isObject(input) && typeof input.cursor === 'string'
        ? { ...input, cursor: await cursorInput(ctx, scopes, mode, input.cursor) }
        : input;
    const result = await tool.handler(live, pageArgs as z.infer<I>);
    const projected =
      mode === 'masked' ? maskEmailValues(result) : await projectPseudonymous(ctx, tool, result);
    // Encrypt the original position only if the containing object survived
    // projection. The pseudonymous Luma answer omits the whole guest roster.
    if (privatePage && scopes) {
      const position = cursorParent(result, privatePage)?.nextCursor;
      const page = cursorParent(projected, privatePage);
      if (page && typeof position === 'string')
        page.nextCursor = await privateCursor(ctx, scopes[0], mode, position);
    }
    if (
      tool.name === 'get_inbound_event' &&
      isObject(projected) &&
      (mode === 'pseudonymous' || 'rawPayload' in projected)
    ) {
      // A retained binary body has no inspectable JSON representation.
      delete projected.rawPayload;
      Object.assign(projected, { payloadVisible: false });
    }
    return projected;
  } catch (error) {
    throw scrubError(error, mode);
  }
}

/**
 * Two facts per object from the output schema: which keys accept null (a
 * withheld value becomes null there, rather than disappearing), and which are
 * fixed vocabulary (enum, const, uuid, date-time), which no scrubber touches.
 */
function mapSchema(value: unknown, schema: unknown, facts: SchemaFacts): void {
  if (!isObject(schema)) return;
  for (const key of ['anyOf', 'oneOf', 'allOf'])
    if (Array.isArray(schema[key]))
      for (const branch of schema[key]) mapSchema(value, branch, facts);
  if (Array.isArray(value)) {
    for (const child of value) mapSchema(child, schema.items, facts);
    return;
  }
  if (!isObject(value) || !isObject(schema.properties)) return;
  const nullable = facts.nullable.get(value) ?? new Set<string>();
  const fixed = facts.fixed.get(value) ?? new Set<string>();
  facts.nullable.set(value, nullable);
  facts.fixed.set(value, fixed);
  for (const [key, child] of Object.entries(schema.properties)) {
    if (acceptsNull(child)) nullable.add(key);
    if (fixedVocabulary(child)) fixed.add(key);
    mapSchema(value[key], child, facts);
  }
}
function acceptsNull(schema: unknown): boolean {
  if (!isObject(schema)) return false;
  return (
    schema.type === 'null' ||
    (Array.isArray(schema.type) && schema.type.includes('null')) ||
    (Array.isArray(schema.anyOf) && schema.anyOf.some(acceptsNull))
  );
}
function fixedVocabulary(schema: unknown): boolean {
  if (!isObject(schema)) return false;
  if (Array.isArray(schema.enum) || 'const' in schema) return true;
  if (
    typeof schema.format === 'string' &&
    ['uuid', 'date-time', 'date', 'time'].includes(schema.format)
  )
    return true;
  if (schema.type === 'array' && fixedVocabulary(schema.items)) return true;
  const branches = Array.isArray(schema.anyOf) ? schema.anyOf : undefined;
  return (
    !!branches &&
    branches.some(fixedVocabulary) &&
    branches.every((b: unknown) => fixedVocabulary(b) || (isObject(b) && b.type === 'null'))
  );
}

/** ApiError codes that describe the caller's request, like an HTTP 4xx. */
const CLIENT_ERROR_CODES = new Set([
  'USAGE',
  'CONFIG',
  'NOT_FOUND',
  'FORBIDDEN',
  'UNAUTHENTICATED',
  'CONFLICT',
  'RATE_LIMITED',
  'TWO_FACTOR_REQUIRED',
  'PAYLOAD_TOO_LARGE',
  'PAYMENT_REQUIRED',
]);
/** Timing includes privacy projection and refusal; input/output values never enter labels. */
export async function invokeTool<I extends z.ZodType, O extends z.ZodType>(
  tool: ToolDefinition<I, O>,
  ctx: ToolContext,
  args: z.infer<I>,
): Promise<z.infer<O>> {
  if (!telemetryEnabled()) return invokePrivateTool(tool, ctx, args);
  return withSpan(
    `tool ${tool.name}`,
    'INTERNAL',
    { tool: tool.name, surface: ctx.surface === 'web' ? 'rest' : (ctx.surface ?? 'mcp') },
    async (span) => {
      const started = performance.now();
      let outcome = 'ok';
      try {
        return await invokePrivateTool(tool, ctx, args);
      } catch (error) {
        outcome =
          error instanceof ToolAccessError || error instanceof ToolLimitError
            ? error.code
            : classifyError(error).code;
        // A refusal the caller caused (bad input, missing access, not found) keeps
        // its outcome attribute but does not force-keep the trace; server-side
        // failures (INTERNAL, DATABASE, CONNECTOR, …) do.
        if (CLIENT_ERROR_CODES.has(outcome)) span.markClientError();
        else span.recordErrorClass(outcome);
        throw error;
      } finally {
        span.setAttribute('outcome', outcome);
        recordTool({
          tool: tool.name,
          surface: ctx.surface === 'web' ? 'rest' : (ctx.surface ?? 'mcp'),
          outcome,
          seconds: (performance.now() - started) / 1000,
        });
      }
    },
  );
}
