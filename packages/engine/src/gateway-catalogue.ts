import { RequestRefusedError } from '@ocmgr/core';
import { z } from 'zod';
import { actHash } from './act-journal.js';
import type { GatewayPolicy } from './gateway-resolve.js';

const leaf = z.object({
  path: z.string(),
  type: z.string(),
  required: z.boolean(),
  suggested: z.string().nullable(),
});
export const catalogueAction = z.object({
  tool: z.string(),
  fingerprint: z.string(),
  supported: z.boolean(),
  inputs: z.array(leaf),
});
const dictionary = new Map([
  ['email', 'email'],
  ['first_name', 'first_name'],
  ['firstname', 'first_name'],
  ['last_name', 'last_name'],
  ['lastname', 'last_name'],
  ['phone', 'phone'],
  ['name', 'name'],
]);
const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
function invalid(): never {
  throw new RequestRefusedError(
    'FORBIDDEN',
    'Schema unavailable, changed or unsupported. Review the action again.',
  );
}
const allowed = new Set([
  'type',
  'title',
  'description',
  'default',
  'examples',
  '$schema',
  'properties',
  'required',
  'additionalProperties',
  'enum',
  'minLength',
  'maxLength',
  'format',
]);
// Never evaluate upstream patterns, resolve remote references or follow annotations.
// A deliberately small, closed scalar subset keeps schema checks bounded.
function walk(
  raw: unknown,
  path: string,
  required: boolean,
  inputs: z.infer<typeof leaf>[],
  args?: unknown,
  validate = false,
  depth = 0,
) {
  if (depth > 12 || !record(raw) || Object.keys(raw).some((k) => !allowed.has(k))) return invalid();
  if (raw.type === 'object') {
    // A tool with no arguments commonly omits properties; treat it as an empty,
    // closed object so it can still be reviewed (extra keys are refused below).
    const properties = raw.properties === undefined ? {} : raw.properties;
    if (
      !record(properties) ||
      typeof raw.additionalProperties === 'object' ||
      (validate && !record(args))
    )
      return invalid();
    const keys = Object.keys(properties);
    const req = raw.required ?? [];
    if (!Array.isArray(req) || req.some((k) => !keys.includes(k))) return invalid();
    if (validate && record(args) && Object.keys(args).some((k) => !keys.includes(k)))
      return invalid();
    for (const k of keys) {
      if (
        !k ||
        k.length > 128 ||
        ['__proto__', 'constructor', 'prototype'].includes(k) ||
        Array.from(k).some((c) => c.charCodeAt(0) < 32)
      )
        return invalid();
      const value = record(args) && Object.hasOwn(args, k) ? args[k] : undefined;
      if (validate && value === undefined && req.includes(k)) return invalid();
      walk(
        properties[k],
        `${path}/${k.replaceAll('~', '~0').replaceAll('/', '~1')}`,
        req.includes(k),
        inputs,
        value,
        validate && value !== undefined,
        depth + 1,
      );
    }
    return;
  }
  if (
    !path ||
    typeof raw.type !== 'string' ||
    !['string', 'boolean', 'number', 'integer'].includes(raw.type) ||
    (raw.format !== undefined && raw.format !== 'email')
  )
    return invalid();
  const name = path.split('/').at(-1) ?? '';
  inputs.push({
    path,
    type: raw.type,
    required,
    suggested: raw.type === 'string' ? (dictionary.get(name.toLowerCase()) ?? null) : null,
  });
  if (!validate) return;
  if (raw.type === 'integer' ? !Number.isSafeInteger(args) : typeof args !== raw.type)
    return invalid();
  if (raw.enum !== undefined && (!Array.isArray(raw.enum) || !raw.enum.includes(args)))
    return invalid();
  if (
    typeof args === 'string' &&
    (args.length < Number(raw.minLength ?? 0) ||
      args.length > Number(raw.maxLength ?? Infinity) ||
      (raw.format === 'email' && !z.email().safeParse(args).success))
  )
    return invalid();
}
type Tool = { name: string; inputSchema: unknown };
export function describeAction(t: Tool) {
  const inputs: z.infer<typeof leaf>[] = [];
  let supported = true;
  try {
    walk(t.inputSchema, '', true, inputs);
  } catch {
    supported = false;
    inputs.length = 0;
  }
  return { tool: t.name, fingerprint: actHash(t.inputSchema), supported, inputs };
}
export async function boundedCatalogue(
  read: (cursor?: string) => Promise<{ tools: readonly Tool[]; nextCursor?: string | undefined }>,
) {
  const start = Date.now(),
    seen = new Set<string>(),
    tools = new Map<string, Tool>();
  let cursor: string | undefined,
    size = 0;
  for (let i = 0; i < 10; i++) {
    const page = await read(cursor);
    size += Buffer.byteLength(JSON.stringify(page.tools));
    if (Date.now() - start > 30000 || size > 262144 || tools.size + page.tools.length > 1000)
      return invalid();
    for (const tool of page.tools) {
      if (tools.has(tool.name) || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(tool.name)) return invalid();
      tools.set(tool.name, tool);
    }
    cursor = page.nextCursor;
    if (!cursor) return tools;
    if (seen.has(cursor)) return invalid();
    seen.add(cursor);
  }
  return invalid();
}
export function validateProtectedCall(
  policy: GatewayPolicy,
  generation: number,
  tool: string,
  schema: unknown,
  args: unknown,
) {
  const rule = policy.rules?.find((r) => r.tool === tool);
  if (!rule || policy.generation !== generation || rule.fingerprint !== actHash(schema))
    return invalid();
  walk(schema, '', true, [], args, true);
}
const IDEMPOTENCY_KEYS = ['idempotency_key', 'idempotencyKey'] as const;
/** The declared string idempotency property an omitted act call key may fill, if any. */
export function declaredIdempotencyKey(schema: unknown, args: Record<string, unknown>) {
  const properties = record(schema) && record(schema.properties) ? schema.properties : {};
  return IDEMPOTENCY_KEYS.find((key) => {
    const property = properties[key];
    return record(property) && property.type === 'string' && !Object.hasOwn(args, key);
  });
}
/**
 * Validate a protected call against the reviewed live schema, then add the act
 * call key to a declared idempotency property when the caller omitted it, so a
 * crash before journaling cannot repeat a vendor write the vendor could dedupe.
 * The key is only added when the schema still accepts the call with it.
 */
export function protectedForwardArguments(
  policy: GatewayPolicy,
  generation: number,
  tool: string,
  schema: unknown,
  args: Record<string, unknown>,
  resolve: (args: Record<string, unknown>) => unknown,
  callKey?: string,
): Record<string, unknown> {
  validateProtectedCall(policy, generation, tool, schema, resolve(args));
  const key = callKey ? declaredIdempotencyKey(schema, args) : undefined;
  if (!key) return args;
  const candidate = { ...args, [key]: callKey };
  try {
    validateProtectedCall(policy, generation, tool, schema, resolve(candidate));
    return candidate;
  } catch {
    return args;
  }
}
