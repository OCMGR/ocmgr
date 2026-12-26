import { z } from 'zod';
import type { AnyToolDefinition } from '../tools/shared.js';
import { EXPLORE_ALLOWLIST } from './allowlist.js';

const allowed = new Set<string>(EXPLORE_ALLOWLIST);

/** Tool-level eligibility only. Scopes, privacy and argument checks still apply. */
export function callableInExplore(tool: AnyToolDefinition): boolean {
  return allowed.has(tool.name) && !tool.write && !tool.adminOnly;
}

export const HELP_BYTES = 48 * 1024;
export const SEARCH_LIMIT = 12;
export const CONTINUATION =
  'Checkpoint completed pages with ocmgr.checkpoint(value); return {partial:true,cursor,...} before a limit. Resume with the same code and the response continuation token (one-hour expiry, bound to workspace and principal). ocmgr.resume() returns the saved checkpoint or null; ocmgr.cutoff() returns the first run’s fixed ISO instant. budget() reports callsLeft, msLeft, resultBytesLeft (1MiB cumulative projected responses) and checkpointBytesLeft (64KiB minus the latest checkpoint).';

/** Cap structural JSON-schema depth; preserve field names at the boundary. */
export function compactSchema(value: unknown, depth = 10): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => compactSchema(v, Math.max(0, depth - 1)));
  if (depth === 0) return {};
  const node = value as Record<string, unknown>;
  const formatted = ['uuid', 'date', 'date-time'].includes(String(node.format));
  const genericInteger =
    node.type === 'integer' &&
    (node.maximum === Number.MAX_SAFE_INTEGER || node.maximum === undefined);
  return Object.fromEntries(
    Object.entries(node)
      .filter(
        ([key, v]) =>
          key !== '$schema' &&
          !(key === 'pattern' && formatted) &&
          !(node.type === 'integer' && key === 'maximum' && v === Number.MAX_SAFE_INTEGER) &&
          !(genericInteger && key === 'minimum' && (v === 0 || v === Number.MIN_SAFE_INTEGER)),
      )
      .map(([key, v]) => {
        // The map keys are field names, even when named "properties" or
        // "$schema". Keep them when their child schemas hit the depth limit.
        if (key === 'properties' && v && typeof v === 'object') {
          const remaining = Math.max(0, depth - 2);
          return [
            key,
            Object.fromEntries(
              Object.entries(v).map(([name, schema]) => [name, compactSchema(schema, remaining)]),
            ),
          ];
        }
        // Truncated alternatives can overlap, such as two objects that lost
        // their literal "kind". An exclusive choice would then reject both.
        if (key === 'oneOf') return ['anyOf', compactSchema(v, depth - 1)];
        if (key === 'description' && typeof v === 'string') return [key, v.slice(0, 240)];
        return [key, compactSchema(v, depth - 1)];
      }),
  );
}

/** Every catalogue definition requires an output Zod schema. */
export function toolHelp(tool: AnyToolDefinition) {
  const input = z.toJSONSchema(tool.input, { io: 'input' });
  const output = z.toJSONSchema(tool.output, { io: 'output' });
  for (const depth of [10, 8, 6, 4, 2, 0]) {
    const help = {
      name: tool.name,
      annotations: tool.annotations,
      callableInExplore: callableInExplore(tool),
      description: tool.description.slice(0, 4000),
      inputSchema: compactSchema(input, depth),
      outputSchema: compactSchema(output, depth),
      schemaCompacted: true,
      continuation: CONTINUATION,
    };
    if (Buffer.byteLength(JSON.stringify(help)) <= HELP_BYTES) return help;
  }
  throw new Error('Help exceeds its byte budget');
}

const tokens = (text: string) => text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
const stem = (word: string) =>
  word.replace(/(?:ies|s)$/, (suffix) => (suffix === 'ies' ? 'y' : ''));
function matches(term: string, words: string[]) {
  return words.some((word) => {
    const a = stem(term);
    const b = stem(word);
    return a === b || (a.length >= 3 && b.startsWith(a));
  });
}

/** Exact read names first, then OR tokens counted once per field, then alphabetical ties. */
export function searchTools(tools: AnyToolDefinition[], query: string) {
  const exact = query.trim().toLowerCase();
  const terms = [...new Set(tokens(query))];
  return tools
    .map((tool) => ({
      name: tool.name,
      callableInExplore: callableInExplore(tool),
      description: (tool.description.split(/\n|(?<=\.)\s/)[0] ?? '').slice(0, 240),
      score: terms.reduce(
        (score, term) =>
          score +
          (matches(term, tokens(tool.name)) ? 10 : 0) +
          (matches(term, tokens(tool.title)) ? 4 : 0) +
          (matches(term, tokens(tool.description)) ? 1 : 0),
        0,
      ),
    }))
    .filter((tool) => terms.length === 0 || tool.score > 0)
    .sort(
      (a, b) =>
        Number(b.name === exact) - Number(a.name === exact) ||
        b.score - a.score ||
        a.name.localeCompare(b.name),
    )
    .slice(0, terms.length === 0 ? tools.length : SEARCH_LIMIT)
    .map(({ score: _score, ...tool }) => tool);
}
