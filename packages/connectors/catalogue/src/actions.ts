/** Reviewed gateway actions reuse existing pins; no executable templates or caller URLs. */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MEMBER_REFERENCE_RE } from '@ocmgr/core';
import { parse as yaml } from 'yaml';
import { z } from 'zod';
import { builtinCatalogueDir, loadCatalogue } from './load.js';
import { loadSinkCatalogue } from './sinks.js';

const Name = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
const Field = z
  .string()
  .refine(
    (field) =>
      field === 'phone' ||
      ((field.startsWith('custom.') || field === field.toLowerCase()) &&
        !!MEMBER_REFERENCE_RE.exec(`{{datum:00000000-0000-0000-0000-000000000000.${field}}}`)?.[2]),
  );
const StringInput = z.strictObject({
  type: z.literal('string'),
  description: z.string().optional(),
  minLength: z.int().min(0).default(1),
  maxLength: z.int().min(1).max(10000).default(1000),
});
export const GatewayAction = z.strictObject({
  tool: Name,
  description: z.string().min(1).max(4000),
  inputSchema: z.strictObject({
    type: z.literal('object'),
    properties: z.record(Name, StringInput),
    required: z.array(Name),
    additionalProperties: z.literal(false),
  }),
  action: Name,
  // A prop path is a JSON Pointer into the literal props object. Argument references may enter only here.
  props: z.record(z.string(), z.unknown()),
  arguments: z
    .array(
      z.strictObject({
        argument: Name,
        prop: z.string().regex(/^\/(?:[^~]|~[01])+$/),
        fields: z.array(Field).default([]),
      }),
    )
    .min(1),
});
export const ActionMapping = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  piece: z.string().regex(/^@activepieces\/piece-[a-z0-9-]+$/),
  actions: z.array(GatewayAction).min(1).max(50),
});
export type ActionMapping = z.infer<typeof ActionMapping>;
export type GatewayAction = z.infer<typeof GatewayAction>;
export function actionPropParts(pointer: string) {
  return pointer
    .slice(1)
    .split('/')
    .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
}
export function parseActionMapping(input: unknown): ActionMapping {
  const mapping = ActionMapping.parse(input);
  const tools = new Set<string>();
  for (const action of mapping.actions) {
    if (tools.has(action.tool)) throw new Error('Duplicate action tool');
    tools.add(action.tool);
    const names = Object.keys(action.inputSchema.properties);
    if (
      names.some((n) => ['constructor', 'prototype', '__proto__'].includes(n)) ||
      action.inputSchema.required.some((n) => !names.includes(n))
    )
      throw new Error('Invalid action argument');
    if (names.some((n) => !action.arguments.some((a) => a.argument === n)))
      throw new Error('Unmapped argument');
    const paths: string[] = [];
    for (const binding of action.arguments) {
      if (!names.includes(binding.argument)) throw new Error('Unknown mapped argument');
      if (
        paths.some(
          (p) =>
            p === binding.prop ||
            p.startsWith(`${binding.prop}/`) ||
            binding.prop.startsWith(`${p}/`),
        )
      )
        throw new Error('Overlapping prop mappings');
      paths.push(binding.prop);
      let value: unknown = action.props;
      for (const key of actionPropParts(binding.prop)) {
        if (
          ['__proto__', 'prototype', 'constructor'].includes(key) ||
          !value ||
          typeof value !== 'object' ||
          !Object.hasOwn(value, key)
        )
          throw new Error('Prop mapping must name an existing safe leaf');
        value = (value as Record<string, unknown>)[key];
      }
      if (value !== null) throw new Error('Mapped props must be null placeholders');
    }
  }
  return mapping;
}
/** Pin and action evidence comes from the sampled, reviewed ingest/sink recipes, never a new pin. */
export function loadActionMappings(): ActionMapping[] {
  const root = builtinCatalogueDir();
  const pieces = [...loadCatalogue(join(root, 'pieces')).byId.values()];
  const sinks = [...loadSinkCatalogue().byId.values()];
  return readdirSync(join(root, 'actions'))
    .filter((f) => f.endsWith('.yaml'))
    .sort()
    .map((file) => {
      const mapping = parseActionMapping(yaml(readFileSync(join(root, 'actions', file), 'utf8')));
      const ingest = pieces.find((p) => p.piece?.name === mapping.piece);
      const sink = sinks.find((s) => s.sink.piece === mapping.piece && s.sink.lockfile);
      const lock = ingest?.piece?.lockfile ?? sink?.sink.lockfile;
      if (!lock) throw new Error('Action mapping requires an existing reviewed lockfile');
      const locked = JSON.parse(readFileSync(join(root, lock), 'utf8'));
      const pin =
        ingest?.piece ??
        (sink ? { version: sink.sink.version, integrity: sink.sink.integrity } : undefined);
      const pkg = locked.packages?.[`node_modules/${mapping.piece}`];
      if (!pin || pkg?.version !== pin.version || pkg?.integrity !== pin.integrity)
        throw new Error('Action pin differs from reviewed lockfile');
      const evidence = [ingest, ...sinks.filter((s) => s.sink.piece === mapping.piece)];
      const containsAction = (value: unknown, name: string): boolean =>
        !!value &&
        typeof value === 'object' &&
        (('action' in value && value.action === name) ||
          Object.values(value).some((v) => containsAction(v, name)));
      for (const action of mapping.actions)
        if (!evidence.some((e) => e && e.samples.length && containsAction(e, action.action)))
          throw new Error('Action absent from pinned sampled recipes');
      return mapping;
    });
}
export function actionMappingById(id: string): ActionMapping {
  const mapping = loadActionMappings().find((m) => m.id === id);
  if (!mapping) throw new Error('Unknown reviewed action mapping');
  return mapping;
}
