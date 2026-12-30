import { join } from 'node:path';
import {
  applyJsonRecord,
  builtinCatalogueDir,
  type Catalogue,
  jsonPointer,
  loadCatalogue,
  type Mapping,
  mappingById,
} from '@ocmgr/connector-catalogue';
import {
  companyDomain,
  type EnrichmentAdapter,
  EnrichmentDomain,
  EnrichmentError,
  EnrichmentField,
  EnrichmentKey,
  EnrichmentResult,
  object,
  type ProviderOptions,
  textValue,
} from '@ocmgr/enrichment-core';
import { McpConfig, mcpCacheNamespace } from './config.js';
import { withMcpClient } from './transport.js';

export * from './config.js';

// Built-in mappings ship with the application and change only on restart.
// Keep custom catalogue loads elsewhere fresh; cache only this fixed directory.
let catalogue: Catalogue | undefined;
export function enrichmentMapping(id: string): Mapping {
  catalogue ??= loadCatalogue(join(builtinCatalogueDir(), 'enrichment'));
  const mapping = mappingById(id, catalogue);
  if (!mapping.enrichment) throw new Error('An enrichment catalogue header is required');
  return mapping;
}
/** A JSON value the mapping cannot read as a cell: an object, or an array it does not split into scalars. */
function unmappable(value: unknown, split: string | undefined): boolean {
  if (value === null || typeof value !== 'object') return false;
  if (!Array.isArray(value) || split === undefined) return true;
  return value.some((item) => item !== null && typeof item === 'object');
}
/** `record` without the value at `path`, copying only the containers on the way to it. */
function without(record: unknown, path: readonly string[]): unknown {
  const [head, ...rest] = path;
  if (head === undefined || record === null || typeof record !== 'object') return record;
  if (!Object.hasOwn(record, head)) return record;
  const copy = (Array.isArray(record) ? [...record] : { ...record }) as Record<string, unknown>;
  if (rest.length === 0) delete copy[head];
  else copy[head] = without(copy[head], rest);
  return copy;
}
/**
 * Remove and count mapped values that cannot be read as cells. A provider's
 * `company` object or unsplit `email` list would otherwise fail the whole paid
 * lookup (`UnmappableValueError`). Drop these like over-long values, keeping
 * the rest of the answer.
 */
function readableRecord(mapping: Mapping, stream: string, record: unknown) {
  let out = record;
  let dropped = 0;
  for (const [id, column] of Object.entries(mapping.streams[stream]?.columns ?? {})) {
    if (column.value !== undefined || column.select !== undefined) continue;
    const pointer = column.pointer ?? `/${id.replace(/~/g, '~0').replace(/\//g, '~1')}`;
    if (pointer === '') continue;
    const value = jsonPointer(out, pointer);
    // Generic JSON cells stringify booleans. No enrichment field is one: People
    // Data Labs' preview answers `true` for a field it holds a value for.
    const flag = column.field !== undefined && typeof value === 'boolean';
    if (!flag && !unmappable(value, column.split)) continue;
    const path = pointer
      .slice(1)
      .split('/')
      .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
    out = without(out, path);
    dropped += 1;
  }
  return { record: out, dropped };
}
export function mapMcpResult(
  mapping: Mapping,
  payload: unknown,
  key: EnrichmentKey,
): EnrichmentResult | null {
  const header = mapping.enrichment;
  if (!header) throw new EnrichmentError('invalid_response');
  const selected = jsonPointer(payload, header.result);
  if (selected === null) return null;
  try {
    const readable = readableRecord(mapping, header.stream, selected);
    const out = applyJsonRecord(mapping, header.stream, readable.record, {
      connectionId: '00000000-0000-4000-8000-000000000000',
      ingestRunId: '00000000-0000-4000-8000-000000000000',
      observedAt: new Date().toISOString(),
    });
    // A domain key names a company, not a person: whatever person a tool
    // returns for it is not this member, and the cache shares the answer with
    // every member of that organisation. Only the domain-matched headcount
    // below may come from it. A value the provider sent too long to store is
    // dropped as PDL and Apollo drop one (`textValue`), rather than failing a
    // lookup whose unit is already spent.
    const fragments: EnrichmentResult['fragments'] =
      key.kind === 'domain'
        ? []
        : out.fragments.flatMap(({ field, value }) => {
            const text = textValue(value);
            return text === undefined ? [] : [{ field: EnrichmentField.parse(field), value: text }];
          });
    let organisationDomain: string | undefined;
    /** The mapping read something from a domain answer, usable here or not. */
    let answered = false;
    if (key.kind === 'domain' && header.organisation?.domain_matched) {
      const rawDomain = jsonPointer(selected, header.organisation.domain);
      // An employer's email domain can itself start with www., and then a bare
      // answer must equal it. For any other key the answer loses that label:
      // `www.acme.com` and `acme.com` are one company.
      const bare = key.value.startsWith('www.')
        ? EnrichmentDomain.safeParse(textValue(rawDomain)).data
        : undefined;
      const domain = bare ?? companyDomain(rawDomain);
      const employees = jsonPointer(selected, header.organisation.employees);
      // Any value the mapping reads counts, a headcount with no domain
      // beside it included: that is still a company answer with nothing
      // usable for this domain, not an unmapped one.
      answered =
        out.fragments.length > 0 ||
        readable.dropped > 0 ||
        domain !== undefined ||
        (employees !== undefined && employees !== null);
      if (
        domain === key.value &&
        typeof employees === 'number' &&
        Number.isSafeInteger(employees) &&
        employees > 0 &&
        employees <= 2147483647
      ) {
        organisationDomain = domain;
        fragments.push({ field: 'employees', value: String(employees) });
      }
    }
    // A domain answer the mapping read but that holds no headcount for this
    // very domain — a person, another company, a size range — is a miss, as
    // PDL and Apollo treat an answer with nothing usable, and as a cached one
    // is read back (`usableCachedResult`). A failure would keep the unit and
    // cache nothing, so every member sharing the domain key would pay for the
    // same useless answer again. Only a wholly unmapped answer is a failure.
    if (!fragments.length && answered) return null;
    if (!fragments.length) throw new EnrichmentError('invalid_response');
    return EnrichmentResult.parse({
      fragments,
      ...(organisationDomain ? { organisationDomain } : {}),
    });
  } catch {
    throw new EnrichmentError('invalid_response');
  }
}
export function createMcp(
  input: McpConfig,
  options: ProviderOptions = {},
): EnrichmentAdapter & {
  discover(token: string): Promise<{
    tools: { name: string; description?: string; inputSchema: Record<string, unknown> }[];
  }>;
} {
  const config = McpConfig.parse(input);
  const mapping = enrichmentMapping(config.mapping);
  const discover = (token: string) =>
    withMcpClient(config, token, options, async (client, signal) => {
      const tools: { name: string; description?: string; inputSchema: Record<string, unknown> }[] =
        [];
      const cursors = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; ; page++) {
        if (page >= 100) throw new EnrichmentError('invalid_response');
        const response = await client.listTools(cursor ? { cursor } : undefined, { signal });
        for (const tool of response.tools) {
          if (tools.some((t) => t.name === tool.name) || tools.length >= 1000)
            throw new EnrichmentError('invalid_response');
          tools.push({
            name: tool.name,
            inputSchema: tool.inputSchema,
            ...(tool.description ? { description: tool.description } : {}),
          });
        }
        cursor = response.nextCursor;
        if (!cursor) break;
        if (cursors.has(cursor)) throw new EnrichmentError('invalid_response');
        cursors.add(cursor);
      }
      return { tools };
    });
  return {
    id: 'mcp',
    cacheNamespace: mcpCacheNamespace(config),
    costRank: config.costRank,
    rateLimit: 60,
    keyKinds: config.keyKinds,
    fieldsReturned: EnrichmentField.options,
    supports: (kind) => config.keyKinds.includes(kind),
    discover,
    async verify(token) {
      const tool = (await discover(token)).tools.find((t) => t.name === config.tool);
      return Boolean(
        tool &&
          Object.hasOwn(object(tool.inputSchema.properties), config.argument) &&
          (!Array.isArray(tool.inputSchema.required) ||
            tool.inputSchema.required.every((k) => k === config.argument)),
      );
    },
    async lookup(input, token) {
      const key = EnrichmentKey.parse(input);
      if (!config.keyKinds.includes(key.kind)) throw new EnrichmentError('invalid_response');
      return withMcpClient(config, token, options, async (client, signal) => {
        const result = await client.callTool(
          { name: config.tool, arguments: { [config.argument]: key.value } },
          undefined,
          { signal },
        );
        if (result.isError) throw new EnrichmentError('http');
        let payload: unknown = result.structuredContent;
        if (payload === undefined) {
          const content = result.content;
          if (
            !Array.isArray(content) ||
            content.length !== 1 ||
            content[0]?.type !== 'text' ||
            typeof content[0].text !== 'string'
          )
            throw new EnrichmentError('invalid_response');
          try {
            payload = JSON.parse(content[0].text);
          } catch {
            throw new EnrichmentError('invalid_response');
          }
        }
        const mapped = mapMcpResult(mapping, payload, key);
        return (
          mapped && {
            ...mapped,
            provenance: { server: new URL(config.url).hostname, tool: config.tool },
          }
        );
      });
    },
  };
}

export { BoundedMcpError, withBoundedMcpClient } from './bounded-client.js';
