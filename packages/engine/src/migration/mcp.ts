import {
  type OAuthClientProvider,
  UnauthorizedError,
} from '@modelcontextprotocol/sdk/client/auth.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import { MigrationSourceError, OtherSourceWorkspaceError } from '../errors.js';
import { normalizeMigrationRecord } from './normalize.js';
import { COMMONROOM_COLUMNS } from './rest.js';
import { MIGRATION_DATASETS, type MigrationDataset, type MigrationSource } from './types.js';

export const COMMONROOM_MCP = 'https://mcp.commonroom.io/mcp';
const READ_TOOLS = new Set(['commonroom_get_catalog', 'commonroom_list_objects']);
const types: Record<MigrationDataset, string> = {
  contacts: 'Contact',
  organizations: 'Organization',
  activities: 'Activity',
  tags: 'Tag',
  segments: 'Segment',
  customFields: 'CustomField',
  memberships: 'Membership',
  providers: 'Provider',
};
const object = (x: unknown): Record<string, unknown> =>
  x !== null && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, unknown>) : {};
export interface MigrationMcpClient {
  listTools(input?: { cursor?: string }): Promise<{
    nextCursor?: string | undefined;
    tools: {
      name: string;
      inputSchema: {
        properties?: Record<string, unknown> | undefined;
        required?: string[] | undefined;
      };
    }[];
  }>;
  callTool(input: { name: string; arguments: Record<string, unknown> }): Promise<unknown>;
  close(): Promise<void>;
}
function payload(result: unknown): unknown {
  const r = object(result);
  if (r.isError === true) throw new MigrationSourceError('contract');
  if (Buffer.byteLength(JSON.stringify(r)) > 16 * 1024 * 1024)
    throw new MigrationSourceError('contract');
  if (r.structuredContent) return r.structuredContent;
  const content = z
    .array(z.object({ type: z.string(), text: z.string().optional() }))
    .safeParse(r.content);
  if (!content.success) throw new MigrationSourceError('contract');
  const texts = content.data.filter((c) => c.type === 'text' && c.text);
  if (texts.length !== 1 || (texts[0]?.text?.length ?? 0) > 16 * 1024 * 1024)
    throw new MigrationSourceError('contract');
  try {
    return JSON.parse(texts[0]?.text ?? '') as unknown;
  } catch {
    throw new MigrationSourceError('contract');
  }
}

/**
 * The public docs omit wire schemas. Discover supported argument names and fail
 * closed on unknown required arguments instead of assuming a successful empty export.
 * A live account pilot must verify this catalog contract before advertising completeness.
 */
function sourceError(error: unknown): MigrationSourceError {
  if (error instanceof MigrationSourceError) return error;
  if (error instanceof UnauthorizedError) return new MigrationSourceError('auth');
  if (error instanceof StreamableHTTPError) {
    if (error.code === 401) return new MigrationSourceError('auth');
    if (error.code === 403) return new MigrationSourceError('permission');
    if (error.code === 429) return new MigrationSourceError('rate_limit', 60);
    if (error.code && error.code < 500) return new MigrationSourceError('contract');
  }
  return new MigrationSourceError('network');
}
export async function commonRoomMcpSource(options: {
  sourceWorkspace: string;
  authProvider?: OAuthClientProvider;
  client?: MigrationMcpClient;
  fetch?: typeof fetch;
  now?: () => Date;
}): Promise<MigrationSource> {
  const now = options.now ?? (() => new Date());
  let client: MigrationMcpClient;
  if (options.client) client = options.client;
  else {
    const sdk = new Client({ name: 'ocmgr-commonroom-migration', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(COMMONROOM_MCP), {
      ...(options.authProvider ? { authProvider: options.authProvider } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
      reconnectionOptions: {
        maxRetries: 0,
        initialReconnectionDelay: 1000,
        maxReconnectionDelay: 1000,
        reconnectionDelayGrowFactor: 1,
      },
    });
    try {
      await sdk.connect(transport as Parameters<Client['connect']>[0]);
    } catch (error) {
      await sdk.close().catch(() => {});
      throw sourceError(error);
    }
    client = sdk;
  }
  try {
    const tools: Awaited<ReturnType<MigrationMcpClient['listTools']>>['tools'] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; ; page++) {
      if (page >= 100) throw new MigrationSourceError('contract');
      const result = await client.listTools(cursor ? { cursor } : undefined);
      if (result.tools.length > 1000) throw new MigrationSourceError('contract');
      // Keep only permitted tools; a large remote tool catalogue is not retained.
      for (const tool of result.tools.filter((t) => READ_TOOLS.has(t.name))) {
        if (tools.some((t) => t.name === tool.name)) throw new MigrationSourceError('contract');
        tools.push(tool);
      }
      cursor = result.nextCursor;
      if (!cursor) break;
      if (cursors.has(cursor)) throw new MigrationSourceError('contract');
      cursors.add(cursor);
    }
    async function call(
      name: string,
      values: { aliases: string[]; value: unknown; required?: boolean }[],
    ) {
      if (!READ_TOOLS.has(name)) throw new MigrationSourceError('contract');
      const tool = tools.find((t) => t.name === name);
      if (!tool) throw new MigrationSourceError('contract');
      const args: Record<string, unknown> = {};
      for (const v of values) {
        const key = v.aliases.find((k) => Object.hasOwn(tool.inputSchema.properties ?? {}, k));
        if (key) args[key] = v.value;
        else if (v.required) throw new MigrationSourceError('contract');
      }
      if ((tool.inputSchema.required ?? []).some((k) => !Object.hasOwn(args, k)))
        throw new MigrationSourceError('contract');
      try {
        return payload(await client.callTool({ name, arguments: args }));
      } catch (e) {
        throw sourceError(e);
      }
    }
    const room = {
      aliases: ['roomId', 'communityId', 'workspaceId', 'room_id'],
      value: options.sourceWorkspace,
    };
    const catalogRaw = object(await call('commonroom_get_catalog', [room]));
    const catalog = object(catalogRaw.data ?? catalogRaw);
    // Without a verifiable room identity the inspector must mark MCP unverified.
    const workspace =
      catalog.communityId ??
      catalog.roomId ??
      catalog.workspaceId ??
      catalogRaw.communityId ??
      catalogRaw.roomId;
    if (workspace === undefined) throw new MigrationSourceError('workspace');
    if (workspace !== options.sourceWorkspace) throw new OtherSourceWorkspaceError();
    const definitions = catalog.objectTypes ?? catalog.objects;
    const entries: Record<string, unknown>[] = Array.isArray(definitions)
      ? definitions.map((x) => object(x))
      : Object.entries(object(definitions)).map(([name, v]) => ({ ...object(v), name }));
    const fields: Partial<Record<MigrationDataset, string[]>> = {};
    for (const dataset of MIGRATION_DATASETS) {
      const entry = entries.find(
        (e) => e.name === types[dataset] || e.objectType === types[dataset],
      );
      if (!entry) continue;
      const properties = entry.properties ?? entry.fields;
      fields[dataset] = Array.isArray(properties)
        ? properties.flatMap((p) => {
            const name = typeof p === 'string' ? p : object(p).name;
            return typeof name === 'string' ? [name] : [];
          })
        : Object.keys(object(properties));
    }
    return {
      transport: 'mcp',
      async workspace() {
        return options.sourceWorkspace;
      },
      async capabilities() {
        return fields;
      },
      close: () => client.close(),
      async page(dataset, cursor, opts) {
        if (!fields[dataset]) throw new MigrationSourceError('contract');
        const baseFields: Record<MigrationDataset, string[]> = {
          contacts: ['id', 'customFields'],
          organizations: ['id', 'name', 'primaryDomain', 'customFields'],
          activities: ['id', 'type', 'activityTime'],
          tags: ['id', 'name'],
          segments: ['id', 'name', 'entityType'],
          customFields: ['id', 'name', 'valueType', 'entityTypes', 'description'],
          memberships: ['id', 'contactId', 'organizationId', 'membership'],
          providers: ['id', 'name'],
        };
        const wanted = new Set(
          baseFields[dataset].concat(COMMONROOM_COLUMNS[dataset]?.split(',') ?? []),
        );
        const requested = (fields[dataset] ?? []).filter(
          (f) =>
            wanted.has(f) ||
            (['contacts', 'organizations'].includes(dataset) && /^cf_\d+$/.test(f)),
        );
        if (!requested.includes('id')) throw new MigrationSourceError('contract');
        const values: { aliases: string[]; value: unknown; required?: boolean }[] = [
          room,
          { aliases: ['objectType', 'object_type', 'type'], value: types[dataset], required: true },
          { aliases: ['limit', 'pageSize'], value: 500, required: true },
        ];
        if (cursor) values.push({ aliases: ['cursor'], value: cursor, required: true });
        if (requested.length) values.push({ aliases: ['fields', 'properties'], value: requested });
        if (opts?.oldest) {
          values.push({ aliases: ['sort', 'sortBy'], value: 'activityTime', required: true });
          values.push({ aliases: ['sortDirection', 'direction'], value: 'ASC', required: true });
        }
        const raw = await call('commonroom_list_objects', values);
        const result = z
          .object({
            records: z.array(z.record(z.string(), z.unknown())).max(1000),
            nextCursor: z.string().nullable().optional(),
            truncated: z.boolean().optional(),
            total: z.number().int().nonnegative().optional(),
          })
          .safeParse(raw);
        if (!result.success || (result.data.truncated && !result.data.nextCursor))
          throw new MigrationSourceError('contract');
        const nextCursor = result.data.nextCursor ?? null;
        if (cursor && nextCursor === cursor) throw new MigrationSourceError('contract');
        const records = [];
        let rejected = 0;
        for (const r of result.data.records) {
          if (typeof r.id !== 'string' && typeof r.id !== 'number') {
            rejected++;
            continue;
          }
          try {
            records.push(
              normalizeMigrationRecord(r, {
                dataset,
                dialect: 'api',
                extractedAt: now().toISOString(),
                fallbackId: '',
              }),
            );
          } catch {
            rejected++;
          }
        }
        return { records, nextCursor, total: result.data.total ?? null, rejected, warnings: [] };
      },
    };
  } catch (error) {
    await client.close().catch(() => {});
    throw sourceError(error);
  }
}
