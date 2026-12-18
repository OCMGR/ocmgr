/**
 * The docs site's tool reference (ocmgr.com/docs/reference), computed from the
 * registry. Pure: it reads definitions and returns the JSON text, so the
 * generator writes it and `packages/mcp/test/docs-reference.test.ts` compares
 * it, whole, with the committed `docs/reference/tools.json`.
 *
 * Everything a reference page renders comes from here: each tool's input
 * schema, its CLI command, arguments and flags, its REST route, and the scope
 * it actually needs. The REST scope check runs before the handler, so a
 * binding cannot lower a tool's own admin requirement.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { BINDINGS, type RouteBinding } from '../apps/api/src/v1/bindings/index.js';
import { TOOLS } from '../packages/mcp/src/tools/index.js';

type Tool = (typeof TOOLS)[number];

interface CliNode {
  name: string;
  description?: string;
  arguments?: { name: string; description: string }[];
  options?: { flags: string; description: string; mandatory?: boolean; defaultValue?: string }[];
  commands?: CliNode[];
}

/** Which registry module declares each tool: the reference groups by it. */
async function groups(): Promise<Map<string, string>> {
  const known = new Set<unknown>(TOOLS);
  const out = new Map<string, string>();
  const dir = new URL('../packages/mcp/src/tools/', import.meta.url);
  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith('.ts') || file === 'index.ts' || file === 'shared.ts') continue;
    const mod: Record<string, unknown> = await import(new URL(file, dir).href);
    for (const value of Object.values(mod)) {
      if (known.has(value)) out.set((value as Tool).name, file.replace(/\.ts$/, ''));
    }
  }
  return out;
}

/** The command `cli` names (`ocmgr segments create`), for its arguments and flags. */
function command(tree: CliNode[], cli: string): CliNode | undefined {
  let nodes = tree;
  let found: CliNode | undefined;
  for (const word of cli.split(' ').slice(1)) {
    found = nodes.find((n) => n.name === word);
    if (found === undefined) return undefined;
    nodes = found.commands ?? [];
  }
  return found;
}

/**
 * A handler that refuses non-admins itself: `requireSinkAdmin(ctx)` and kin, or
 * an inline `if (!ctx.adminEnabled) throw`. A conditional use (an admin-only
 * option on an otherwise open tool) does not match, and is not the tool's scope.
 */
const CHECKS_ADMIN = /\brequire[A-Za-z]*Admin\(|if\s*\(\s*!ctx\.adminEnabled\s*\)\s*\{?\s*throw/;

export function referenceScope(tool: Tool, bindingScope: RouteBinding['scope']) {
  if (tool.adminOnly || CHECKS_ADMIN.test(tool.handler.toString())) return 'admin';
  return bindingScope ?? (tool.write ? 'write' : 'read');
}

/**
 * Who may call a tool, where the scope's usual rule does not say it. Keyed by tool name;
 * every entry must name a tool that exists, which the test checks.
 */
export const ACCESS_NOTES: Record<string, string> = {
  create_api_key:
    'Needs a signed-in owner over REST, not an API key, and hosted MCP always refuses it. A local stdio server allows it with `OCMGR_MCP_WRITE=1`, as does `ocmgr apikey create` at a terminal.',
  list_api_keys:
    'Needs the admin scope over REST and hosted MCP. A local stdio server allows it with `OCMGR_MCP_WRITE=1`.',
  revoke_api_key:
    'Needs the admin scope over REST and hosted MCP. A local stdio server allows it with `OCMGR_MCP_WRITE=1`.',
};

export async function docsReference(): Promise<string> {
  // zod is the mcp package's dependency, not the root's: resolve it from there.
  const { z } = (await import(
    createRequire(new URL('../packages/mcp/package.json', import.meta.url)).resolve('zod')
  )) as {
    z: { toJSONSchema(schema: unknown, options: { unrepresentable: 'any'; io: 'input' }): unknown };
  };
  const tree: CliNode[] = JSON.parse(
    readFileSync(new URL('../packages/cli/src/command-tree.json', import.meta.url), 'utf8'),
  );
  const restScope = new Map(BINDINGS.map((b) => [b.tool, b.scope]));
  // Where the REST body is one field of the input (`push_source_data`'s
  // payload), the rest rides in the query string: the page says so and its
  // curl example follows it.
  const restBody = new Map(
    BINDINGS.flatMap((b) => (b.bodyKey === undefined ? [] : [[b.tool, b.bodyKey] as const])),
  );
  const byGroup = await groups();
  const tools = TOOLS.map((tool) => {
    const cli = command(tree, tool.cli);
    return {
      name: tool.name,
      title: tool.title,
      description: tool.description,
      group: byGroup.get(tool.name) ?? 'workspace',
      write: tool.write,
      scope: referenceScope(tool, restScope.get(tool.name)),
      ...(ACCESS_NOTES[tool.name] !== undefined ? { access: ACCESS_NOTES[tool.name] } : {}),
      cli: tool.cli,
      route: tool.route,
      ...(restBody.has(tool.name) ? { restBody: restBody.get(tool.name) } : {}),
      readOnly: tool.annotations.readOnlyHint === true,
      cliArguments: cli?.arguments?.map((a) => a.name) ?? [],
      cliOptions: (cli?.options ?? []).map((o) => ({
        flags: o.flags,
        description: o.description,
        ...(o.mandatory ? { required: true } : {}),
        ...(o.defaultValue !== undefined ? { default: o.defaultValue } : {}),
      })),
      input: z.toJSONSchema(tool.input, { unrepresentable: 'any', io: 'input' }),
    };
  });
  return `${JSON.stringify(tools, null, 2)}\n`;
}
