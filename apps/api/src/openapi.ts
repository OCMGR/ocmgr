/**
 * `/openapi.json`, generated from the same Zod schemas the tools and the CLI
 * use (AGENTS.md ground rule 4: schemas once).
 *
 * Nothing here restates a route. The paths come from the bindings, the request
 * shapes are *derived* from each tool's input schema — top-level fields become
 * query parameters, a `filters` object is flattened one level, and whatever the
 * path already supplies is removed — and the response schema is the tool's
 * output. The upshot is that a field added to a tool appears in the document
 * without anyone editing this file, which is the only way a generated document
 * stays true.
 *
 * The compatibility routes are deliberately *not* in here. They are Common
 * Room's API, their document is theirs (its shapes are in `test/fixtures/commonroom/`),
 * and publishing our own paraphrase of it would give a client two specs to
 * disagree about. `https://ocmgr.com/docs/agents/compatibility` says what we implement of it.
 */
import { OpenAPIHono, z } from '@hono/zod-openapi';
import { AttendanceRecord, WorkspaceRole } from '@ocmgr/core';
import { EntityImageInput, MemberAvatarInput } from '@ocmgr/engine';
import { ListActivityOutput, ListOrganisationsOutput } from '@ocmgr/mcp';
import type { ZodType } from 'zod';
import { STATUS } from './errors.js';
import { boundRoutes, openApiPath } from './v1/bindings.js';
import { VERSION } from './version.js';
import { sessionQueryFields } from './workspace-precondition.js';

export const OPENAPI_VERSION = '3.1.0';

const exportDocument = z.object({ workspaceId: z.uuid() });
const downloads: Record<string, ZodType> = {
  export_members: exportDocument.extend({
    members: z.array(
      z.object({
        memberId: z.uuid(),
        attrs: z.record(z.string(), z.union([z.string(), z.array(z.string())])),
        identities: z.array(
          z.object({
            id: z.uuid(),
            source: z.string(),
            connectionId: z.uuid(),
            externalId: z.string(),
          }),
        ),
      }),
    ),
  }),
  export_activity: exportDocument.extend({ events: ListActivityOutput.shape.events }),
  export_organisations: exportDocument.extend({
    organisations: ListOrganisationsOutput.shape.organisations,
  }),
  export_event_attendance: exportDocument.extend({ records: z.array(AttendanceRecord) }),
};

interface ObjectLike {
  shape?: Record<string, ZodType>;
}

/** The shape of a Zod object, or undefined for anything else. */
function shapeOf(schema: unknown): Record<string, ZodType> | undefined {
  const def = (schema as { def?: { type?: string } }).def;
  if (def?.type !== 'object') return undefined;
  return (schema as ObjectLike).shape;
}

/** `.optional()`, `.default()`, ... unwrapped to the thing underneath. */
function inner(schema: ZodType): ZodType {
  let s = schema;
  for (let i = 0; i < 8; i++) {
    const wrapped = (s as { def?: { innerType?: ZodType } }).def?.innerType;
    if (wrapped === undefined) return s;
    s = wrapped;
  }
  return s;
}

function isOptional(schema: ZodType): boolean {
  return schema.safeParse(undefined).success;
}

export interface QueryParam {
  name: string;
  schema: ZodType;
  required: boolean;
}

/**
 * A tool's input as query parameters.
 *
 * `filters` / `filter` are flattened: a REST client writes `?source=github`,
 * not `?filters[source]=github`, and the binding reads it back the same way.
 * Numbers arrive as strings, so their schemas are coerced for the document's
 * sake — the actual parse is the tool's own schema, after the binding has done
 * the conversion.
 */
export function queryParams(
  input: ZodType,
  provides: readonly string[],
  options: { treesAsStrings?: boolean } = {},
): QueryParam[] {
  const tree = (name: string, field: ZodType): ZodType =>
    options.treesAsStrings === true && name === 'filter'
      ? treeParam(field)
      : name === 'sections'
        ? field
        : queryable(field);
  const out: QueryParam[] = [];
  /*
   * Recursive, because an export wraps the screen's whole input in `filter`
   * and that input has its own `filters`. An object-valued query parameter
   * would not match the binding, which reads `min_members`, `corporate_only`,
   * `tags` and `team` flat — the same names as `GET /v1/organisations`.
   */
  const walk = (shape: Record<string, ZodType>, nested: boolean): void => {
    for (const [name, field] of Object.entries(shape)) {
      if (!nested && provides.includes(name)) continue;
      const nestedShape =
        name === 'filters' || name === 'filter' ? shapeOf(inner(field)) : undefined;
      if (nestedShape !== undefined) {
        walk(nestedShape, true);
        continue;
      }
      out.push({
        name,
        schema: tree(name, field),
        required: !nested && !isOptional(field),
      });
    }
  };
  walk(shapeOf(input) ?? {}, false);
  return out;
}

/**
 * `?filter=` on a GET: a segment-language tree, carried as JSON — or
 * base64url-encoded JSON — in one string (ADR 0036). The binding decodes it
 * and the tool's own schema and the compiler validate it.
 */
function treeParam(field: ZodType): ZodType {
  const description = (field as { description?: string }).description;
  const s = z.string().optional();
  return description === undefined
    ? s
    : s.describe(`${description} In a query string: the tree as JSON, or base64url-encoded JSON.`);
}

/** Everything in a query string is a string; say so where it matters. */
function queryable(field: ZodType): ZodType {
  const unwrapped = inner(field);
  const type = (unwrapped as { def?: { type?: string } }).def?.type;
  const description = (field as { description?: string }).description;
  const describe = <T extends ZodType>(s: T): ZodType =>
    description === undefined ? s : s.describe(description);
  if (type === 'number' || type === 'int') {
    return describe(z.coerce.number().optional());
  }
  if (type === 'array') {
    // `?fields=emails,urls` and `?fields=emails&fields=urls` both work.
    return describe(z.string().optional());
  }
  return isOptional(field) ? field : field.optional();
}

/** The request body for a write route: one named field, or the input minus the path's. */
export function bodySchema(
  input: ZodType,
  provides: readonly string[],
  bodyKey: string | undefined,
): ZodType {
  // Preserve a discriminated union when the whole input is the request body.
  // Flattening it into an object loses both protocol variants.
  if (shapeOf(input) === undefined && bodyKey === undefined && provides.length === 0) return input;
  const shape = shapeOf(input) ?? {};
  if (bodyKey !== undefined) {
    const field = shape[bodyKey];
    if (field === undefined) throw new Error(`input has no field "${bodyKey}"`);
    return inner(field);
  }
  const kept: Record<string, ZodType> = {};
  for (const [k, v] of Object.entries(shape)) if (!provides.includes(k)) kept[k] = v;
  return z.object(kept);
}

const ERROR_BODY = z
  .object({
    error: z.object({
      code: z.enum(Object.keys(STATUS) as [keyof typeof STATUS, ...(keyof typeof STATUS)[]]),
      message: z.string().describe('What went wrong, in one sentence.'),
      hint: z.string().optional().describe('What to try next.'),
      details: z.unknown().optional().describe('Structured context: Zod issues, a SQLSTATE, …'),
    }),
  })
  .describe('Every failure on /v1 has this shape.')
  .openapi('ApiError');

const RATE_HEADERS = {
  'X-RateLimit-Limit': {
    description: 'Requests allowed per rate-limit window.',
    schema: { type: 'integer' as const },
  },
  'X-RateLimit-Remaining': {
    description: 'Requests remaining in the current window.',
    schema: { type: 'integer' as const },
  },
};
const RETRY_HEADERS = {
  'X-RateLimit-Reset': {
    description:
      'Unix timestamp in seconds when the rate-limit window resets; present for window limits.',
    schema: { type: 'integer' as const },
  },
  'Retry-After': {
    description: 'Seconds to wait before retrying, when supplied by the failure.',
    schema: { type: 'integer' as const },
  },
};

/** Document the shared classifier conservatively: reads can also conflict or reference missing resources. */
function errorResponses(write: boolean, body: boolean, boundedExport: boolean) {
  return Object.fromEntries(
    [...new Set(Object.values(STATUS))]
      .filter((status) => (status !== 402 || write) && (status !== 413 || body || boundedExport))
      .map((status) => [status, { $ref: `#/components/responses/Error${status}` }]),
  );
}

export interface OpenApiOptions {
  version?: string;
  /** Servers to advertise; the default is a relative URL, which is right for both hosts. */
  servers?: { url: string; description?: string }[];
}

/**
 * The routes that are not bound from a tool: the credentials themselves.
 *
 * They are written out rather than derived because they have no tool to derive
 * from, and they have no tool for a reason — `packages/mcp/src/parity.ts`
 * carries the entry that says which and why. Keeping them in the document
 * matters more than keeping them uniform: a client that cannot discover how to
 * mint a key has to be told in prose.
 */
function registerAuthPaths(registry: OpenAPIHono['openAPIRegistry']): void {
  registry.registerPath({
    method: 'get',
    path: '/auth/context',
    operationId: 'auth_context',
    summary: 'Who this browser is, and how it could sign in',
    description:
      'The one endpoint that answers usefully with no credential: which sign-in methods this instance offers, and — with a session — the person, the workspaces they can reach and the one that is active. It never returns a client id or a secret.',
    responses: {
      200: {
        description: 'The signed-in context, or the sign-in methods alone',
        content: {
          'application/json': {
            schema: z.object({
              signedIn: z.boolean(),
              methods: z.object({
                magicLink: z.boolean(),
                github: z.boolean(),
                slack: z.boolean(),
              }),
              user: z
                .object({
                  id: z.string(),
                  email: z.string(),
                  name: z.string(),
                  image: z.string().nullable().meta({
                    description: 'Same-origin /auth/avatar URL, or null for the initial.',
                  }),
                  imageSource: z
                    .enum(['upload', 'github', 'slack', 'google', 'gravatar', 'initials'])
                    .nullable(),
                })
                .optional(),
              workspaces: z
                .array(
                  z.object({
                    id: z.string(),
                    name: z.string(),
                    slug: z.string(),
                    role: WorkspaceRole,
                  }),
                )
                .optional(),
              activeWorkspaceId: z.string().nullable().optional(),
              workflows: z.boolean().optional(),
              attentionAlerts: z.boolean().optional(),
            }),
          },
        },
      },
    },
  });
}

export function openApiDocument(options: OpenApiOptions = {}): Record<string, unknown> {
  const app = new OpenAPIHono();
  const registry = app.openAPIRegistry;
  registry.registerComponent('securitySchemes', 'ApiKey', {
    type: 'http',
    scheme: 'bearer',
    description:
      'An API key: `Authorization: Bearer ocmgr_live_<id>_<secret>`. Create one in Settings → Access → Create API key, or at a terminal with `ocmgr apikey create --scopes read,write --name "…"`. The secret is shown once.',
  });
  /**
   * The other credential the resolver takes. It is a cookie rather than a
   * header, so a document that only described the key would tell a reader that
   * the web UI authenticates by some means outside the API — which is exactly
   * the split ADR 0009 exists to avoid.
   */
  registry.registerComponent('securitySchemes', 'Session', {
    type: 'apiKey',
    in: 'cookie',
    name: 'ocmgr.session_token',
    description:
      'A signed-in browser. Obtained from `/auth/*` (magic link, GitHub or Slack) and scoped to the session’s active workspace: an owner has `admin`, a member has `read` and `write`.',
  });
  for (const status of new Set(Object.values(STATUS))) {
    registry.registerComponent('responses', `Error${status}`, {
      description: Object.entries(STATUS)
        .filter(([, value]) => value === status)
        .map(([code]) => code)
        .join(' / '),
      headers: { ...RATE_HEADERS, ...(status === 429 || status >= 500 ? RETRY_HEADERS : {}) },
      content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } },
    });
  }
  registry.register('ApiError', ERROR_BODY);
  registerAuthPaths(registry);
  for (const [path, operationId] of [
    ['/v1/members/{id}/avatar', 'member_avatar'],
    ['/v1/organisations/{id}/logo', 'organisation_logo'],
    ['/v1/tracked-links/{id}/icon', 'tracked_link_icon'],
  ] as const) {
    registry.registerPath({
      method: 'get',
      path,
      operationId,
      description: 'Private stored 96px WebP thumbnail. Requires read scope. No image returns 404.',
      security: [{ ApiKey: [] }, { Session: [] }],
      request: {
        params: EntityImageInput,
        query: z.object({
          ...sessionQueryFields,
          ...(operationId === 'member_avatar'
            ? { identity: MemberAvatarInput.shape.identity }
            : {}),
        }),
      },
      responses: {
        ...errorResponses(false, false, false),
        200: {
          headers: RATE_HEADERS,
          description: 'Thumbnail; private max-age=86400 and content ETag.',
          content: { 'image/webp': { schema: z.string().meta({ format: 'binary' }) } },
        },
        304: { description: 'Unchanged thumbnail' },
      },
    });
  }

  for (const route of boundRoutes()) {
    const path = `/v1${openApiPath(route.path)}`;
    const download = downloads[route.tool];
    const provides = [...(route.provides ?? []), ...(route.responseFormat ? ['format'] : [])];
    const shape = shapeOf(route.definition.input) ?? {};
    const params = [...path.matchAll(/\{([a-zA-Z_]+)\}/g)].map((m) => m[1] as string);
    const pathSchema =
      params.length === 0
        ? undefined
        : z.object(
            Object.fromEntries(
              params.map((p, i) => {
                const key = provides[i] ?? p;
                const described = shape[key];
                const description = (described as { description?: string } | undefined)
                  ?.description;
                return [
                  p,
                  described !== undefined && inner(described).def.type === 'string'
                    ? inner(described)
                    : description === undefined
                      ? z.string()
                      : z.string().describe(description),
                ];
              }),
            ),
          );
    const bodyRoute = route.method !== 'GET' && route.method !== 'DELETE';
    const query = bodyRoute
      ? // A write's input is its body, except where the body is one field of it
        // (`bodyKey`): then the rest has nowhere to ride but the query string,
        // which is where the binding reads it (`POST /sources/{id}/push?live=true`).
        route.bodyKey === undefined
        ? []
        : queryParams(route.definition.input, [...provides, route.bodyKey])
      : queryParams(route.definition.input, provides, {
          // A GET is the one place a tree rides in the query string (`?filter=`).
          treesAsStrings: route.method === 'GET',
        });
    if (route.csvAttachment !== undefined || route.csvFile !== undefined)
      query.push(
        ...Object.entries(sessionQueryFields).map(([name, schema]) => ({
          name,
          schema,
          required: false,
        })),
      );
    if (route.csvAttachment !== undefined)
      query.push({
        name: 'download',
        schema: z
          .enum(['1', 'true', '0', 'false'])
          .describe(
            'Pass 1 to return the export itself as an attachment, in the requested format. For CSV, Accept: text/csv does the same.',
          ),
        required: false,
      });
    if (route.tool === 'export_members') {
      const tags = query.find((q) => q.name === 'tags');
      if (tags)
        query.push({ ...tags, name: 'tag', schema: tags.schema.describe('Alias for tags.') });
    }
    // The binding's own scope wins over what the tool's `write` flag implies.
    // Routing's writes need `admin` — a routing rule makes ocmgr post into
    // somebody's Slack — and an OpenAPI document that said `write` would send a
    // caller to build a key that gets a 403. A tool marked admin-only refuses
    // in its own handler, so it says so here even when its binding does not.
    const scope =
      route.scope ??
      (route.definition.adminOnly ? 'admin' : route.definition.write ? 'write' : 'read');
    const runLinkAddress =
      route.tool === 'list_run_link_addresses' || route.tool === 'update_run_link_address';
    const access = runLinkAddress
      ? `REST requires a signed-in workspace owner session. MCP refuses \`${route.tool}\`. Local operators can use \`${route.definition.cli}\`.`
      : `Needs the \`${scope}\` scope. The same capability is \`${route.tool}\` over MCP and \`${route.definition.cli}\` at a terminal.`;
    registry.registerPath({
      method: route.method.toLowerCase() as 'get' | 'post' | 'patch' | 'delete',
      path,
      operationId:
        route.operationId ??
        (route.alias === true
          ? `${route.tool}_${route.method === 'DELETE' ? 'delete' : 'by_member'}`
          : route.tool),
      summary: route.definition.title,
      description: `${route.tool === 'create_api_key' ? 'Create an API key from a signed-in owner session. API keys and OAuth tokens cannot create keys. In the app, use Settings → Access → Create API key.' : route.definition.description}${route.csvAttachment ? '\n\nReturns a JSON envelope by default. With format=csv (the default), send Accept: text/csv or download=1 for a text/csv attachment. With format=json, download=1 returns the JSON document as an attachment. The attachment holds the whole export at any size. An export over the inline size limit is refused as an envelope, so ask for the attachment.' : ''}${route.csvFile ? '\n\nOver REST, streams the CSV as a text/csv attachment with Content-Disposition; no server path is returned.' : ''}\n\n${access}`,
      security:
        runLinkAddress ||
        route.tool === 'create_api_key' ||
        route.tool === 'reconnect_agent' ||
        route.path.startsWith('/idp/')
          ? [{ Session: [] }]
          : [{ ApiKey: [] }, { Session: [] }],
      request: {
        ...(pathSchema !== undefined ? { params: pathSchema } : {}),
        ...(query.length > 0
          ? {
              query: z.object(
                Object.fromEntries(
                  query.map((q) => [
                    q.name,
                    (q.required && !route.optionalDeleteBody
                      ? q.schema.nonoptional()
                      : q.schema.optional()
                    ).openapi({
                      param: q.name === 'sections' ? { style: 'form', explode: false } : {},
                    }),
                  ]),
                ),
              ),
            }
          : {}),
        // Only documented writes and opted-in DELETE bindings accept JSON bodies.
        ...((route.method !== 'GET' && route.method !== 'DELETE') || route.optionalDeleteBody
          ? {
              body: {
                required: !route.optionalDeleteBody && !route.optionalBody,
                content: {
                  'application/json': {
                    schema: bodySchema(route.definition.input, provides, route.bodyKey),
                  },
                },
              },
            }
          : {}),
      },
      responses: {
        ...errorResponses(scope !== 'read', bodyRoute, route.csvAttachment !== undefined),
        ...(route.tool === 'enrich_member'
          ? {
              200: {
                description: 'No work queued (for example, not configured or no allowance).',
                headers: RATE_HEADERS,
                content: { 'application/json': { schema: route.definition.output } },
              },
            }
          : {}),
        ...(route.reuseStatus === undefined
          ? {}
          : {
              [route.reuseStatus]: {
                description: 'Existing resource returned unchanged (created:false).',
                content: { 'application/json': { schema: route.definition.output } },
              },
            }),
        [route.status ?? 200]: {
          description: route.definition.title,
          headers: {
            ...RATE_HEADERS,
            ...(route.csvAttachment || route.csvFile
              ? {
                  'Content-Disposition': {
                    description: route.csvAttachment
                      ? 'Attachment filename when returning CSV or a JSON document. Absent for the JSON envelope.'
                      : 'Attachment filename when returning CSV.',
                    schema: { type: 'string' as const },
                  },
                }
              : {}),
          },
          content: route.responseFormat
            ? {
                [route.responseFormat === 'png' ? 'image/png' : 'image/svg+xml']: {
                  schema: z.string().meta({ format: 'binary' }),
                },
              }
            : route.csvFile
              ? { 'text/csv': { schema: z.string().meta({ format: 'binary' }) } }
              : {
                  'application/json': {
                    schema: download
                      ? z.union([route.definition.output, download])
                      : route.definition.output,
                  },
                  ...(route.csvAttachment ? { 'text/csv': { schema: z.string() } } : {}),
                },
        },
      },
    });
  }

  const document = app.getOpenAPI31Document({
    openapi: OPENAPI_VERSION,
    info: {
      title: 'Datum',
      version: options.version ?? VERSION,
      description:
        'The Datum community identity graph.\n\n' +
        'Every capability here is also an MCP tool and a CLI command, from one definition (ADR 0019); ' +
        'the primary operation ids are the tool names; alternate addresses have distinct descriptive ids.\n\n' +
        'Common Room compatibility is mounted at `/community/v1` and `/api/v2` and is described separately. ' +
        'See [the compatibility guide](https://ocmgr.com/docs/agents/common-room-api/) for supported routes and ' +
        '[Common Room’s Core API reference](https://api.commonroom.io/docs/community.html) and [API v2 reference](https://api.commonroom.io/docs/api-v2.html) for its specification.',
    },
    ...(options.servers !== undefined ? { servers: options.servers } : {}),
  });
  // JSON-valued query parameters use one URL-encoded JSON value, not form/explode object keys.
  for (const route of boundRoutes()) {
    const operation =
      document.paths?.[`/v1${openApiPath(route.path)}`]?.[route.method.toLowerCase() as 'get'];
    for (const parameter of operation?.parameters ?? []) {
      if ('$ref' in parameter || parameter.in !== 'query') continue;
      if (route.responseFormat && parameter.name === 'params') {
        parameter.description = `${parameter.description ?? ''} Send one URL-encoded JSON object, for example params=%7B%221%22%3A%222026-11-01%22%7D.`;
        parameter.content = { 'application/json': { schema: parameter.schema ?? {} } };
        delete parameter.schema;
      }
      if (route.tool === 'evaluate_tone' && parameter.name === 'labels') {
        parameter.description =
          'URL-encoded JSON array of {event_id,label} objects. Repeated labels= values are also accepted; each value may be one JSON object or a JSON array. Without dryRun=true, evaluation contacts the provider and spends the tone allowance.';
      }
    }
  }
  return document as unknown as Record<string, unknown>;
}
