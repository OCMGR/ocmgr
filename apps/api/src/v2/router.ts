/**
 * `/api/v2` — Common Room's GTM read surface, partially (ADR 0022).
 *
 * The split is a product position, not a backlog. What this serves is what a
 * community identity graph *has*: people, what they did, the segments and tags
 * and custom fields somebody defined, the sources data arrives through. What it
 * answers `501` to is what an enrichment vendor sells: lead scores, prospector
 * lists, website visits, news items, job openings, tech stacks, industries,
 * `sparkSummary`. ocmgr is not a data vendor, and a compatibility layer
 * that returned plausible-looking zeros for that class would be worse than one
 * that says so — the customer would discover it in a dashboard, months later.
 *
 * Every path in the vendored spec is answered. `test/v2-contract.test.ts`
 * enumerates them and fails if one of them 404s, exactly as the v1 suite does.
 *
 * Two conventions, both theirs: `{success, data, meta}` on every response, and
 * optional columns by name in `cols`. The default contact is an id and a name;
 * everything else — addresses included — is asked for.
 */
import { grants, schema } from '@ocmgr/db';
import {
  createSegment,
  decodeCursor as decodeOffset,
  encodeCursor,
  getSegment,
  getTag,
  instantParam,
  listCustomFields,
  listSegments,
  listTags,
  type SegmentDefinition,
  SegmentNotFoundError,
  segmentStatus,
  TagNotFoundError,
  updateSegment,
} from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { DEFAULT_MAX_BODY_BYTES, readJson } from '../body.js';
import { activityTypes } from '../compat/activity-types.js';
import { type ApiEnv, actorFor, principalId, principalName, requireScope } from '../principal.js';
import type { QueryValues } from '../query-value.js';
import type { ServerDeps } from '../types.js';
import { activityPage, oneActivity } from './activities.js';
import { contactPage, oneContact } from './contacts.js';
import {
  item,
  type ListParams,
  list,
  listParams,
  prefixed,
  queryValue,
  unprefixed,
  V2NotImplemented,
  v2Error,
} from './envelope.js';

/**
 * Cursors are base64url-encoded offsets, opaque to the caller so the paging
 * strategy can change without breaking clients that treat them as bytes.
 */
/**
 * How deep a cursor may point. A cursor is an offset and it is not signed, so a
 * caller can write their own — which is harmless (RLS scopes the page to their
 * workspace either way) right up until the offset is large enough that Postgres
 * has to walk to it, and `OFFSET 2000000000` is a table scan a stranger can ask
 * for. Paging past a million contacts needs a keyset cursor rather than a
 * higher offset limit.
 */
export const MAX_CURSOR_OFFSET = 1_000_000;

function decodeCursor(cursor: string | undefined): number {
  let offset: number;
  try {
    offset = decodeOffset(cursor);
  } catch {
    throw v2Error('invalid_parameters', `"${cursor}" is not a cursor from this API`);
  }
  if (offset > MAX_CURSOR_OFFSET) {
    throw v2Error(
      'invalid_parameters',
      `that cursor is past the ${MAX_CURSOR_OFFSET}-record paging limit`,
      400,
      'Narrow the query — by segment, by date range — rather than paging through everything.',
    );
  }
  return offset;
}

// Legacy v2 tag cursors count all tags, even on entityType-filtered requests.
const FILTERED_TAG_CURSOR_PREFIX = 'tags.';

function publicUrl(deps: ServerDeps, requestUrl: string): string {
  if (deps.publicUrl !== undefined) return deps.publicUrl;
  const url = new URL(requestUrl);
  return `${url.protocol}//${url.host}`;
}

// A missing entityType defaults to contact. A malformed one must never
// select that default and create a different kind of segment.
const RenameSegmentBody = z.object({
  name: z.string().trim().min(1).max(500),
});
const CreateSegmentBody = RenameSegmentBody.extend({
  description: z.string().optional(),
  entityType: z.enum(['contact', 'object', 'organization']).default('contact'),
  objectTypeId: z.string().optional(),
});
const DataAvailableBody = z.object({ sourceId: z.int() });

/**
 * The endpoints that answer 501, with the reason each one does.
 *
 * Written as data because the list *is* the product statement: it is published
 * in `https://ocmgr.com/docs/agents/compatibility`, and the contract test asserts these and only these.
 */
export const V2_NOT_IMPLEMENTED: { path: string; methods: ('get' | 'post')[]; why: string }[] = [
  {
    path: '/lead-scores',
    methods: ['get'],
    why: 'lead scoring is an enrichment product; Datum scores identity matches, not buying intent',
  },
  {
    path: '/lead-scores/:id',
    methods: ['get'],
    why: 'see /lead-scores',
  },
  {
    path: '/prospector-contacts',
    methods: ['get'],
    why: 'prospecting sells you people who are not in your community; this is a graph of the ones who are',
  },
  { path: '/prospector-companies', methods: ['get'], why: 'see /prospector-contacts' },
  {
    path: '/website-visits',
    methods: ['get'],
    why: 'de-anonymised web traffic is bought from a data vendor; Datum does not buy data',
  },
  { path: '/job-openings', methods: ['get'], why: 'a firmographic feed, bought not observed' },
  { path: '/news-items', methods: ['get'], why: 'a news feed, bought not observed' },
  { path: '/industries', methods: ['get'], why: 'a firmographic taxonomy, bought not observed' },
  {
    path: '/tech-stack-products',
    methods: ['get'],
    why: 'technographics, bought not observed',
  },
  {
    path: '/job-titles',
    methods: ['get'],
    why: 'a normalised title taxonomy; we keep the title the source gave, unnormalised',
  },
  {
    path: '/locations',
    methods: ['get'],
    why: 'a gazetteer. We keep city and country as the source wrote them, and ADR 0022 declines to guess the rest',
  },
  { path: '/locations/:id', methods: ['get'], why: 'see /locations' },
  {
    path: '/topics',
    methods: ['get'],
    why: 'topics come from classifying message text, and activity records do not hold message text (ADR 0007)',
  },
  { path: '/topics/:id', methods: ['get'], why: 'see /topics' },
  {
    path: '/objects',
    methods: ['get'],
    why: 'custom objects are a CRM modelling feature; Datum models people and their activity',
  },
  { path: '/objects/:id', methods: ['get', 'post'], why: 'see /objects' },
  { path: '/object-types', methods: ['get'], why: 'see /objects' },
  {
    path: '/organizations',
    methods: ['get'],
    why: 'Datum derives organisations from the domains and org memberships of people in the graph rather than accepting them, and the compat layer has no mapping from a Common Room organization id onto one; GET /v1/organisations answers the same question natively',
  },
  { path: '/organizations/:id', methods: ['get'], why: 'see /organizations' },
];

export function apiV2Router(deps: ServerDeps): Hono<ApiEnv> {
  const app = new Hono<ApiEnv>();
  const maxBody = deps.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const tenant = <T>(c: Context<ApiEnv>, fn: Parameters<ServerDeps['db']['tenant']>[1]) =>
    deps.db.tenant(c.get('principal').workspaceId, fn) as Promise<T>;

  // -------------------------------------------------------------------------
  // Who am I, and does this token work
  // -------------------------------------------------------------------------

  app.get('/api-token-status', requireScope('read'), async (c) => {
    const principal = c.get('principal');
    const workspace = await tenant<{ id: string; name: string } | undefined>(c, async (tx) => {
      const [row] = await tx
        .select({ id: schema.workspaces.id, name: schema.workspaces.name })
        .from(schema.workspaces)
        .limit(1);
      return row;
    });
    return c.json({
      jti: principalId(principal),
      communityName: workspace?.name ?? 'ocmgr',
      communityId: prefixed('community', principal.workspaceId),
    });
  });

  /**
   * With a session cookie, `/me` describes the signed-in person and their
   * address. With an API key it describes the key — `name` is the key's name
   * and `loginEmail` is null, because a key is not a person. `role` is the
   * widest scope the caller holds either way.
   */
  app.get('/me', requireScope('read'), async (c) => {
    const principal = c.get('principal');
    const workspace = await tenant<{ name: string } | undefined>(c, async (tx) => {
      const [row] = await tx
        .select({ name: schema.workspaces.name })
        .from(schema.workspaces)
        .limit(1);
      return row;
    });
    const role = principal.scopes.includes('admin')
      ? 'admin'
      : principal.scopes.includes('write')
        ? 'member'
        : 'viewer';
    return c.json(
      item({
        id: prefixed('contact', principalId(principal)),
        communityId: prefixed('community', principal.workspaceId),
        name: principalName(principal),
        title: null,
        role,
        loginEmail: principal.kind === 'session' ? principal.email : null,
        profiles: [],
        segments: [],
        personas: [],
        company: { name: workspace?.name ?? null, domains: [], summary: null },
      }),
    );
  });

  // -------------------------------------------------------------------------
  // Contacts
  // -------------------------------------------------------------------------

  app.get('/contacts', requireScope('read'), async (c) => {
    const query = c.req.queries();
    rejectLightFilter(query);
    const params = listParams(query);
    const offset = decodeCursor(params.cursor);
    const segmentRaw = queryValue(query, 'segmentId');
    const organizationId = queryValue(query, 'organizationId');
    const page = await tenant<Awaited<ReturnType<typeof contactPage>>>(c, async (tx) => {
      const segment =
        segmentRaw === undefined || segmentRaw === ''
          ? undefined
          : await resolveSegment(tx, segmentRaw);
      return contactPage(tx, {
        ...params,
        offset,
        ...(grants(c.get('principal').scopes, 'write')
          ? { emailActor: actorFor(c.get('principal')) }
          : {}),
        ...(segment !== undefined ? { segment } : {}),
        ...(organizationId ? { organizationId } : {}),
        publicUrl: publicUrl(deps, c.req.url),
      });
    });
    return c.json(
      list(page.contacts, {
        nextCursor: page.hasMore ? encodeCursor(offset + params.limit) : null,
        ...(page.recordCount !== undefined ? { recordCount: page.recordCount } : {}),
      }),
    );
  });

  app.get('/contacts/:id', requireScope('read'), async (c) => {
    const params = listParams(c.req.queries());
    const memberId = unprefixed('contact', c.req.param('id'), 'invalid_contact_id');
    const contact = await tenant<Awaited<ReturnType<typeof oneContact>>>(c, (tx) =>
      oneContact(tx, memberId, {
        ...params,
        publicUrl: publicUrl(deps, c.req.url),
        ...(grants(c.get('principal').scopes, 'write')
          ? { emailActor: actorFor(c.get('principal')) }
          : {}),
      }),
    );
    if (contact === undefined) {
      throw v2Error('contact_not_found', `no contact ${c.req.param('id')}`, 404);
    }
    return c.json(item(contact));
  });

  // -------------------------------------------------------------------------
  // Activities
  // -------------------------------------------------------------------------

  app.get('/activities', requireScope('read'), async (c) => {
    const query = c.req.queries();
    rejectLightFilter(query);
    const params = listParams(query);
    const offset = decodeCursor(params.cursor);
    const contactId = queryValue(query, 'contactId');
    const organizationId = queryValue(query, 'organizationId');
    const page = await tenant<Awaited<ReturnType<typeof activityPage>>>(c, (tx) =>
      activityPage(tx, {
        ...params,
        offset,
        ...(contactId !== undefined && contactId !== ''
          ? { memberId: unprefixed('contact', contactId, 'invalid_contact_id') }
          : {}),
        ...(organizationId !== undefined && organizationId !== '' ? { organizationId } : {}),
        ...isoRange(query),
      }),
    );
    return c.json(
      list(page.activities, {
        nextCursor: page.hasMore ? encodeCursor(offset + params.limit) : null,
        ...(page.recordCount !== undefined ? { recordCount: page.recordCount } : {}),
      }),
    );
  });

  app.get('/activities/:id', requireScope('read'), async (c) => {
    const params = listParams(c.req.queries());
    const id = unprefixed('activity', c.req.param('id'), 'invalid_activity_id');
    const activity = await tenant<Awaited<ReturnType<typeof oneActivity>>>(c, (tx) =>
      oneActivity(tx, id, params),
    );
    if (activity === undefined) {
      throw v2Error('activity_not_found', `no activity ${c.req.param('id')}`, 404);
    }
    return c.json(item(activity));
  });

  app.get('/activity-types', requireScope('read'), async (c) => {
    const types = await tenant<Awaited<ReturnType<typeof activityTypes>>>(c, (tx) =>
      activityTypes(tx),
    );
    return c.json({ success: true, data: types });
  });

  /**
   * Categories and sentiment are label vocabularies in their product, applied
   * by classifying activity. ocmgr classifies nothing: there are no
   * categories because nobody has defined any, and no sentiment because we do
   * not read the text (ADR 0007) and have no model that would. Empty lists are
   * the true answer, and they keep a client's dropdown rendering.
   */
  app.get('/activity-categories', requireScope('read'), (c) => c.json({ success: true, data: [] }));
  app.get('/activity-sentiment', requireScope('read'), (c) => c.json({ success: true, data: [] }));

  // -------------------------------------------------------------------------
  // Segments
  // -------------------------------------------------------------------------

  app.get('/segments', requireScope('read'), async (c) => {
    const params = listParams(c.req.queries());
    const offset = decodeCursor(params.cursor);
    const result = await tenant<{
      total: number;
      nextCursor?: string;
      segments: { id: string; name: string; memberCount: number }[];
    }>(c, (tx) =>
      listSegments(tx, {
        details: false,
        limit: params.limit,
        ...(offset > 0 ? { cursor: encodeCursor(offset) } : {}),
        ...(params.query !== undefined ? { query: params.query } : {}),
      }),
    );
    const withCounts = await withEntityCounts(c, result.segments, params);
    return c.json(
      list(withCounts, {
        nextCursor: result.nextCursor ?? null,
        ...(params.wantsRecordCount ? { recordCount: result.total } : {}),
      }),
    );
  });

  app.get('/segments/:id', requireScope('read'), async (c) => {
    const params = listParams(c.req.queries());
    const id = unprefixed('segment', c.req.param('id'), 'invalid_segment_id');
    const segment = await tenant<Awaited<ReturnType<typeof segmentStatus>> | undefined>(
      c,
      async (tx) => {
        try {
          return await segmentStatus(tx, id);
        } catch (err) {
          if (err instanceof SegmentNotFoundError) return undefined;
          throw err;
        }
      },
    );
    if (segment === undefined) {
      throw v2Error('segment_not_found', `no segment ${c.req.param('id')}`, 404);
    }
    return c.json(
      item({
        id: prefixed('segment', segment.id),
        name: segment.name,
        entityType: 'contact',
        ...(params.cols.has('entitycount') ? { entityCount: segment.memberCount } : {}),
        ...(params.cols.has('url')
          ? { url: `${publicUrl(deps, c.req.url).replace(/\/+$/, '')}/segments/${segment.id}` }
          : {}),
      }),
    );
  });

  app.post('/segments', requireScope('write'), async (c) => {
    const { name, description, entityType } = CreateSegmentBody.parse(await readJson(c, maxBody));
    if (entityType !== 'contact') {
      // Their `object` and `organization` segments need entities ocmgr does
      // not have; saying so beats creating one that can never have a member.
      throw new V2NotImplemented(
        `segments of ${entityType}`,
        'Datum has no organizations or custom objects to put in a segment',
      );
    }
    const created = await tenant<Awaited<ReturnType<typeof createSegment>>>(c, (tx) =>
      createSegment(tx, {
        name,
        ...(description !== undefined ? { description } : {}),
        actor: actorFor(c.get('principal')),
      }),
    );
    return c.json(item({ id: prefixed('segment', created.id), name: created.name }), 201);
  });

  app.patch('/segments/:id', requireScope('write'), async (c) => {
    const id = unprefixed('segment', c.req.param('id'), 'invalid_segment_id');
    const { name } = RenameSegmentBody.parse(await readJson(c, maxBody));
    const renamed = await tenant<Awaited<ReturnType<typeof updateSegment>> | undefined>(
      c,
      async (tx) => {
        try {
          await getSegment(tx, id);
          return await updateSegment(tx, {
            segment: id,
            name,
            actor: actorFor(c.get('principal')),
          });
        } catch (err) {
          if (err instanceof SegmentNotFoundError) return undefined;
          throw err;
        }
      },
    );
    if (renamed === undefined) {
      throw v2Error('segment_not_found', `no segment ${c.req.param('id')}`, 404);
    }
    return c.json(item({ id: prefixed('segment', renamed.id), name: renamed.name }));
  });

  // -------------------------------------------------------------------------
  // Tags and custom fields
  // -------------------------------------------------------------------------

  app.get('/tags', requireScope('read'), async (c) => {
    const query = c.req.queries();
    const params = listParams(query);
    const entityType = queryValue(query, 'entityType');
    const cursor = params.cursor ?? '';
    const filteredCursor =
      cursor.startsWith(FILTERED_TAG_CURSOR_PREFIX) &&
      cursor.length > FILTERED_TAG_CURSOR_PREFIX.length;
    const offset = decodeCursor(
      filteredCursor ? cursor.slice(FILTERED_TAG_CURSOR_PREFIX.length) : cursor,
    );
    const result = await tenant<Awaited<ReturnType<typeof listTags>>>(c, (tx) =>
      listTags(tx, {
        limit: params.limit,
        ...(entityType !== undefined
          ? { entityType, legacyUnfilteredCursor: !filteredCursor }
          : {}),
        ...(offset > 0 ? { cursor: encodeCursor(offset) } : {}),
        ...(params.query !== undefined ? { query: params.query } : {}),
      }),
    );
    const data = result.tags.map((t) => ({
      id: prefixed('label', t.id),
      name: t.name,
      description: t.description ?? null,
      entityTypes: t.entityTypes,
    }));
    const prefix = entityType === undefined ? '' : FILTERED_TAG_CURSOR_PREFIX;
    return c.json(
      list(data, { nextCursor: result.nextCursor ? prefix + result.nextCursor : null }),
    );
  });

  app.get('/tags/:id', requireScope('read'), async (c) => {
    const raw = c.req.param('id');
    const id = unprefixed('label', raw, 'invalid_parameters');
    /*
     * Look up by id rather than searching a page: a tag beyond the first 200
     * must resolve under the same id `GET /tags` returns.
     */
    const tag = await tenant<Awaited<ReturnType<typeof getTag>> | undefined>(c, (tx) =>
      getTag(tx, id).catch((err: unknown) => {
        if (err instanceof TagNotFoundError) return undefined;
        throw err;
      }),
    );
    if (tag === undefined) throw v2Error('invalid_parameters', `no tag ${raw}`, 404);
    return c.json(
      item({
        id: prefixed('label', tag.id),
        name: tag.name,
        description: tag.description ?? null,
        entityTypes: tag.entityTypes,
      }),
    );
  });

  app.get('/custom-fields', requireScope('read'), async (c) => {
    const entityType = queryValue(c.req.queries(), 'entityType');
    const { fields } = await tenant<Awaited<ReturnType<typeof listCustomFields>>>(c, (tx) =>
      listCustomFields(tx, entityType !== undefined ? { entityType } : {}),
    );
    return c.json({ success: true, data: fields.map(customFieldBody) });
  });

  app.get('/custom-fields/:id', requireScope('read'), async (c) => {
    const raw = c.req.param('id');
    const id = unprefixed('customField', raw, 'invalid_custom_field_id');
    const { fields } = await tenant<Awaited<ReturnType<typeof listCustomFields>>>(c, (tx) =>
      listCustomFields(tx),
    );
    const field = fields.find((f) => f.id === id);
    if (field === undefined) throw v2Error('custom_field_not_found', `no custom field ${raw}`, 404);
    return c.json(item(customFieldBody(field)));
  });

  // -------------------------------------------------------------------------
  // Providers, and the import nudge
  // -------------------------------------------------------------------------

  /**
   * Their "signal sources" are our connections, which is the same idea under a
   * different word: the place data comes from, with a kind and a name.
   */
  app.get('/providers', requireScope('read'), async (c) => {
    const params = listParams(c.req.queries());
    const offset = decodeCursor(params.cursor);
    const rows = await tenant<{ id: string; name: string; kind: string }[]>(c, (tx) =>
      tx
        .select({
          id: schema.connections.id,
          name: schema.connections.name,
          kind: schema.connections.kind,
        })
        .from(schema.connections)
        .orderBy(schema.connections.createdAt, schema.connections.id)
        .limit(params.limit + 1)
        .offset(offset),
    );
    return c.json(
      list(
        rows.slice(0, params.limit).map((r) => ({
          id: prefixed('provider', r.id),
          name: r.name,
          serviceName: r.kind,
        })),
        { nextCursor: rows.length > params.limit ? encodeCursor(offset + params.limit) : null },
      ),
    );
  });

  /**
   * "New data is available for this source." In their product it schedules an
   * import; here, connections are polled on their own schedule and a webhook
   * arrives when it arrives, so there is nothing to schedule and nothing to
   * fail. It answers `{success: true}` so a client's post-upload hook keeps
   * working, and does nothing, which is the honest no-op.
   */
  app.post('/data-available', requireScope('write'), async (c) => {
    const result = DataAvailableBody.safeParse(await readJson(c, maxBody));
    if (!result.success) {
      throw v2Error('invalid_parameters', 'sourceId is required and must be an integer');
    }
    return c.json({ success: true });
  });

  // -------------------------------------------------------------------------
  // The 501 list (ADR 0022)
  // -------------------------------------------------------------------------

  for (const entry of V2_NOT_IMPLEMENTED) {
    for (const method of entry.methods) {
      const handler = () => {
        throw new V2NotImplemented(entry.path.replace(/^\//, '').replace('/:id', ''), entry.why);
      };
      if (method === 'get') app.get(entry.path, requireScope('read'), handler);
      else app.post(entry.path, requireScope('write'), handler);
    }
  }

  return app;

  // -------------------------------------------------------------------------

  async function withEntityCounts(
    c: Context<ApiEnv>,
    segments: readonly { id: string; name: string; memberCount: number }[],
    params: ListParams,
  ) {
    const base = segments.map((s) => ({
      id: prefixed('segment', s.id),
      name: s.name,
      entityType: 'contact',
    }));
    const wantsCount = params.cols.has('entitycount');
    if (!wantsCount && !params.cols.has('url')) return base;
    // The list already reads the materialised community count. Reuse it so
    // the compatibility API agrees with Home and excludes staff as well.
    const url = publicUrl(deps, c.req.url).replace(/\/+$/, '');
    return segments.map((s) => ({
      id: prefixed('segment', s.id),
      name: s.name,
      entityType: 'contact',
      ...(wantsCount ? { entityCount: s.memberCount ?? 0 } : {}),
      ...(params.cols.has('url') ? { url: `${url}/segments/${s.id}` } : {}),
    }));
  }
}

/** A requested restriction must never silently become an unrestricted listing. */
function rejectLightFilter(query: QueryValues): void {
  const raw = queryValue(query, 'lightFilter');
  if (raw === undefined) return;
  let expression: unknown;
  try {
    expression = JSON.parse(raw);
  } catch {
    throw v2Error('invalid_parameters', 'lightFilter must be valid JSON');
  }
  if (
    !expression ||
    typeof expression !== 'object' ||
    !('type' in expression) ||
    (expression.type !== 'and' && expression.type !== 'or') ||
    !('clauses' in expression) ||
    !Array.isArray(expression.clauses) ||
    !expression.clauses.length
  ) {
    throw v2Error(
      'invalid_parameters',
      'lightFilter requires an and/or group with a nonempty clauses array',
    );
  }
  throw new V2NotImplemented(
    'lightFilter',
    'Use the supported list parameters or a saved segment for contact filtering.',
  );
}

function customFieldBody(field: {
  id: string;
  key: string;
  name: string;
  valueType: string;
  entityTypes: string[];
  description?: string;
  providedBy?: string;
}) {
  return {
    id: prefixed('customField', field.id),
    name: field.name,
    entityTypes: field.entityTypes,
    // `keyField` means "used for deduplication" in their model. Nothing here is:
    // deduplication is the matcher's job and a custom field never feeds it.
    keyField: false,
    valueType: field.valueType === 'enum' ? 'string' : field.valueType,
    description: field.description ?? null,
    providedBy: field.providedBy ?? null,
  };
}

/** `startDate` / `endDate`, validated as instants rather than passed through. */
function isoRange(query: QueryValues): { startDate?: string; endDate?: string } {
  const out: { startDate?: string; endDate?: string } = {};
  for (const name of ['startDate', 'endDate'] as const) {
    const raw = queryValue(query, name);
    if (raw === undefined || raw === '') continue;
    try {
      out[name] = instantParam(raw);
    } catch {
      throw v2Error('invalid_parameters', `${name} must be an ISO-8601 datetime, got "${raw}"`);
    }
  }
  return out;
}

/**
 * A `s_<uuid>` or a bare uuid, checked against the segments that exist.
 *
 * The definition comes back with the id because a segment's membership is the
 * explicit list *and* the saved filter, and `contactPage` has to filter on
 * both — otherwise `entityCount` and the contacts it counts disagree.
 */
async function resolveSegment(
  tx: Parameters<Parameters<ServerDeps['db']['tenant']>[1]>[0],
  raw: string,
): Promise<{ id: string; definition?: SegmentDefinition | null }> {
  const id = unprefixed('segment', raw, 'invalid_segment_id');
  const [row] = await tx
    .select({ id: schema.segments.id, definition: schema.segments.definition })
    .from(schema.segments)
    .where(eq(schema.segments.id, id))
    .limit(1);
  if (row === undefined) throw v2Error('segment_not_found', `no segment ${raw}`, 404);
  return { id: row.id, definition: row.definition as SegmentDefinition | null };
}
