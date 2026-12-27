/**
 * `/api/v2` against Common Room's spec.
 *
 * Same shape as the v1 contract suite, and the same authority: Common Room's
 * `test/fixtures/commonroom/api-v2.openapi.json`, compiled with Ajv. Our
 * responses have to validate against their documented schemas, and every path
 * they document has to be answered — implemented, or `501` with the envelope.
 *
 * The 501 list is asserted here in full, because it is a product statement
 * (ADR 0022) rather than a backlog: changing it should be a diff somebody
 * reviews, not a drift somebody notices.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { schema, withoutPlanRecoveryMarker } from '@ocmgr/db';
import {
  addToSegment,
  createSegment,
  createTag,
  defineCustomField,
  listOrganisations,
  rebuildOrganisations,
  segmentMemberCounts,
  segmentMemberIds,
  segmentStatus,
  setCustomField,
  tagMember,
} from '@ocmgr/engine';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_MAX_BODY_BYTES } from '../src/body.js';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

const SPEC_PATH = fileURLToPath(
  new URL('./fixtures/commonroom/api-v2.openapi.json', import.meta.url),
);

interface Spec {
  paths: Record<string, Record<string, unknown>>;
  components: { schemas: Record<string, unknown> };
}

const spec = JSON.parse(readFileSync(SPEC_PATH, 'utf8')) as Spec;

/** OpenAPI 3.0 `nullable` and a couple of non-JSON-Schema types; see the v1 suite. */
function toJsonSchema(node: unknown, root: Spec): unknown {
  if (Array.isArray(node)) return node.map((n) => toJsonSchema(n, root));
  if (typeof node !== 'object' || node === null) return node;
  const o = { ...(node as Record<string, unknown>) };
  if (typeof o.$ref === 'string') {
    const path = o.$ref.replace(/^#\//, '').split('/');
    let target: unknown = root;
    for (const part of path) {
      target = (target as Record<string, unknown> | undefined)?.[part];
      if (target === undefined) break;
    }
    return target === undefined ? {} : toJsonSchema(target, root);
  }
  if (o.nullable === true && typeof o.type === 'string') o.type = [o.type, 'null'];
  o.nullable = undefined;
  if (o.discriminator !== undefined) o.discriminator = undefined;
  if (Array.isArray(o.oneOf)) {
    o.anyOf = o.oneOf;
    o.oneOf = undefined;
  }
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined) {
      delete o[k];
      continue;
    }
    if (k === 'example' || k === 'examples' || k === 'description') continue;
    o[k] = toJsonSchema(v, root);
  }
  return o;
}

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats.default(ajv);
const validator = (schema: unknown) => ajv.compile(toJsonSchema(schema, spec) as object);
const errorsOf = (v: { errors?: unknown }) => JSON.stringify(v.errors, null, 1);

interface ResponseHolder {
  responses: Record<string, { content: Record<string, { schema: unknown }> } | undefined>;
}

function responseSchema(path: string, method = 'get', status = '200'): unknown {
  const operation = spec.paths[path]?.[method] as ResponseHolder | undefined;
  const schema = operation?.responses[status]?.content['application/json']?.schema;
  if (schema === undefined) {
    throw new Error(`the spec documents no ${status} for ${method} ${path}`);
  }
  return schema;
}

/** Every optional column their contact schema documents, so one call proves them all. */
const ALL_CONTACT_COLS = [
  'avatarUrl',
  'fullName',
  'location',
  'primaryEmail',
  'title',
  'companyName',
  'companyWebsite',
  'profiles',
  'segments',
  'tags',
  'recentActivities',
  'url',
  'activityCount7d',
  'activityCount28d',
  'activityCount8w',
  'activityCount12w',
  'activityCount6m',
  'activityCount1y',
  'activityCountAll',
  'cf_*',
  'recordCount',
].join(',');

describe('the vendored v2 spec compiles', () => {
  it('has the paths ADR 0022 answers or declines', () => {
    // 36 paths, and the split runs through the middle of them: `/contacts` is
    // the graph, `/lead-scores` is the enrichment product ADR 0022 declines.
    expect(Object.keys(spec.paths)).toHaveLength(36);
    expect(Object.keys(spec.paths)).toContain('/contacts');
    expect(Object.keys(spec.paths)).toContain('/lead-scores');
  });
});

describe.skipIf(databaseUrl() === null)('/api/v2 against the spec', () => {
  let h: ApiHarness;
  let contactId: string;

  beforeAll(async () => {
    h = await apiHarness();
    const pushed = await h.request(
      '/community/v1/source/2001/activity',
      post({
        id: 'act-1',
        activityType: 'created_post',
        timestamp: new Date().toISOString(),
        url: 'https://example.test/post/1',
        user: {
          id: 'ada',
          fullName: 'Ada Lovelace',
          email: 'ada@example.test',
          companyName: 'Analytical Engines',
          titleAtCompany: 'Countess',
          city: 'London',
          country: 'United Kingdom',
          github: { type: 'handle', value: 'AdaL' },
          tags: [{ type: 'name', name: 'champion' }],
          customFields: [{ id: 12345, value: { type: 'string', value: 'Analytical' } }],
        },
      }),
    );
    expect(pushed.status, await pushed.text()).toBe(202);
    const listed = await h.json<{ data: { id: string }[] }>('/api/v2/contacts');
    contactId = listed.data[0]?.id as string;
  });

  afterAll(async () => {
    await h?.close();
  });

  // -------------------------------------------------------------------------
  // Shapes
  // -------------------------------------------------------------------------

  it('GET /contacts matches ContactList, with every documented column', async () => {
    const res = await h.request(`/api/v2/contacts?limit=1&cols=${ALL_CONTACT_COLS}`);
    expect(res.status, await res.clone().text()).toBe(200);
    const validate = validator(responseSchema('/contacts'));
    const body = (await res.json()) as {
      data: { id: string; name: string; tags: string[] }[];
      meta: { nextCursor: string | null; recordCount?: number };
    };
    expect(validate(body), errorsOf(validate)).toBe(true);
    expect(body.data[0]?.id).toMatch(/^c_/);
    expect(body.data[0]?.name).toBe('Ada Lovelace');
    expect(body.data[0]?.tags[0]).toMatch(/^l_/);
    expect(body.meta.nextCursor).toBeNull();
    expect(body.meta.recordCount).toBe(1);
  });

  it('combines repeated cols with comma-separated columns on lists and detail reads', async () => {
    for (const path of ['/api/v2/contacts', `/api/v2/contacts/${contactId}`]) {
      const selected = await h.json(`${path}?cols=primaryEmail,tags,recordCount`);
      expect(await h.json(`${path}?cols=primaryEmail&cols=tags,recordCount`)).toEqual(selected);
    }
  });

  it.each([
    '/api/v2/contacts?limit=1&limit=10',
    '/api/v2/contacts?limit=0x10',
    '/api/v2/contacts?limit=1.00000000000000001',
    '/api/v2/activities?contactId=&contactId=c_123',
    '/api/v2/tags?entityType=contact&entityType=organization',
  ])('rejects invalid scalar parameters on %s', async (path) => {
    const response = await h.request(path);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      success: false,
      error: { code: 'invalid_parameters' },
    });
  });

  it('GET /contacts/{id} matches ContactResponse, and the id round-trips', async () => {
    const res = await h.request(`/api/v2/contacts/${contactId}?cols=${ALL_CONTACT_COLS}`);
    expect(res.status, await res.clone().text()).toBe(200);
    const validate = validator(responseSchema('/contacts/{id}'));
    const body = (await res.json()) as { data: { id: string } };
    expect(validate(body), errorsOf(validate)).toBe(true);
    expect(body.data.id).toBe(contactId);
  });

  it('renders typed custom values on contact lists and details, preserving unrepresentable source text', async () => {
    const cases = [
      ['int', '0012', 'int', 12],
      ['number', '-4.50', 'number', -4.5],
      ['number', '0.000000002', 'number', 2e-9],
      ['boolean', 'yes', 'boolean', true],
      ['boolean', '0', 'boolean', false],
      ['boolean', '\tNO ', 'boolean', false],
      ['enum', 'Enterprise', 'string', 'Enterprise'],
      ['date', '2026-02-28', 'date', '2026-02-28T00:00:00.000Z'],
      ['date', '2026-02-28T13:00:00.432156+01:00', 'date', '2026-02-28T12:00:00.432156Z'],
      ['number', '1.0000000000000000001', 'string', '1.0000000000000000001'],
      ['int', '9007199254740993', 'string', '9007199254740993'],
      ['url', 'https://example.test/path', 'url', 'https://example.test/path'],
      ['url', 'https://[2001:db8::1]/a%20b', 'url', 'https://[2001:db8::1]/a%20b'],
      ['url', 'https://example.test/path[a]', 'string', 'https://example.test/path[a]'],
      ['url', 'relative/path', 'string', 'relative/path'],
    ] as const;
    const expected = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const fields: Record<string, unknown> = {};
      for (const [i, [valueType, value, type, rendered]] of cases.entries()) {
        const field = await setCustomField(tx, {
          memberId: contactId.slice(2),
          field: `wire-${i}`,
          valueType,
          value,
        });
        fields[`cf_${field.fieldId}`] = { type, value: rendered };
      }
      // An import can retain a value that a typed manual write would reject.
      const memberId = contactId.slice(2);
      const { id: fieldId } = await defineCustomField(tx, {
        key: 'imported-flag',
        valueType: 'boolean',
      });
      await tx.insert(schema.memberCustomValues).values({ memberId, fieldId, value: 'unknown' });
      fields[`cf_${fieldId}`] = { type: 'string', value: 'unknown' };
      return fields;
    });
    for (const [path, schemaPath] of [
      ['/api/v2/contacts', '/contacts'],
      [`/api/v2/contacts/${contactId}`, '/contacts/{id}'],
    ] as const) {
      const body = await h.json<{ data: { customFields: unknown } | { customFields: unknown }[] }>(
        `${path}?cols=cf_*`,
      );
      const validate = validator(responseSchema(schemaPath));
      expect(validate(body), errorsOf(validate)).toBe(true);
      const contact = Array.isArray(body.data) ? body.data[0] : body.data;
      expect(contact?.customFields).toMatchObject(expected);
    }
  });

  it('GET /activities and /activities/{id} match their schemas', async () => {
    const cols = 'contactId,content,providerId,providerName,url,sentiment,subSourceNames';
    const res = await h.request(`/api/v2/activities?limit=1&cols=${cols},recordCount`);
    const validate = validator(responseSchema('/activities'));
    const body = (await res.json()) as {
      data: { id: string; type: string; content: string | null; providerId: string }[];
      meta: { nextCursor: string | null; recordCount?: number };
    };
    expect(validate(body), errorsOf(validate)).toBe(true);
    expect(body.data[0]?.type).toBe('created_post');
    // ADR 0007, visible through the API: the text was never stored.
    expect(body.data[0]?.content).toBeNull();
    expect(body.data[0]?.providerId).toMatch(/^sig_/);
    expect(body.meta.recordCount).toBe(1);
    expect(body.meta.nextCursor).toBeNull();

    const one = await h.request(`/api/v2/activities/${body.data[0]?.id}?cols=${cols}`);
    const single = validator(responseSchema('/activities/{id}'));
    expect(single(await one.json()), errorsOf(single)).toBe(true);
  });

  it('GET /activity-types, -categories and -sentiment match their schemas', async () => {
    for (const [path, schema] of [
      ['/activity-types', responseSchema('/activity-types')],
      ['/activity-categories', responseSchema('/activity-categories')],
      ['/activity-sentiment', responseSchema('/activity-sentiment')],
    ] as const) {
      const res = await h.request(`/api/v2${path}`);
      expect(res.status, `${path}`).toBe(200);
      const validate = validator(schema);
      expect(validate(await res.json()), `${path}: ${errorsOf(validate)}`).toBe(true);
    }
    const types = await h.json<{ data: { id: string }[] }>('/api/v2/activity-types');
    expect(types.data.map((t) => t.id)).toContain('created_post');
  });

  it('GET /tags and /custom-fields match their schemas', async () => {
    const tags = await h.request('/api/v2/tags');
    const tagList = validator(responseSchema('/tags'));
    const tagBody = (await tags.json()) as { data: { id: string; name: string }[] };
    expect(tagList(tagBody), errorsOf(tagList)).toBe(true);
    expect(tagBody.data.map((t) => t.name)).toContain('champion');

    const one = await h.request(`/api/v2/tags/${tagBody.data[0]?.id}`);
    const tagOne = validator(responseSchema('/tags/{id}'));
    expect(tagOne(await one.json()), errorsOf(tagOne)).toBe(true);
    const tagId = tagBody.data[0]?.id.slice(2) as string;
    for (const id of [tagId.toUpperCase(), `l_${tagId.toUpperCase()}`]) {
      const upper = await h.request(`/api/v2/tags/${id}`);
      expect(upper.status).toBe(200);
      expect(await upper.json()).toMatchObject({ data: { id: `l_${tagId}` } });
    }

    const fields = await h.request('/api/v2/custom-fields');
    const fieldList = validator(responseSchema('/custom-fields'));
    const fieldBody = (await fields.json()) as { data: { id: string; name: string }[] };
    expect(fieldList(fieldBody), errorsOf(fieldList)).toBe(true);
    expect(fieldBody.data.map((f) => f.name)).toContain('12345');

    const oneField = await h.request(`/api/v2/custom-fields/${fieldBody.data[0]?.id}`);
    const fieldOne = validator(responseSchema('/custom-fields/{id}'));
    expect(fieldOne(await oneField.json()), errorsOf(fieldOne)).toBe(true);
    const fieldId = fieldBody.data[0]?.id.slice(3) as string;
    for (const id of [fieldId.toUpperCase(), `cf_${fieldId.toUpperCase()}`]) {
      const upper = await h.request(`/api/v2/custom-fields/${id}`);
      expect(upper.status).toBe(200);
      expect(await upper.json()).toMatchObject({ data: { id: `cf_${fieldId}` } });
    }
  });

  it('pages matching tags and resumes both old and current filtered cursors', async () => {
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.insert(schema.tags).values([
        { workspaceId: h.workspaceId, name: 'typed-a', entityTypes: ['contact'] },
        { workspaceId: h.workspaceId, name: 'typed-b', entityTypes: ['organisation'] },
        { workspaceId: h.workspaceId, name: 'typed-c', entityTypes: ['activity'] },
        { workspaceId: h.workspaceId, name: 'typed-d', entityTypes: ['contact', 'organization'] },
      ]),
    );
    type TagPage = {
      data: { name: string; entityTypes: string[] }[];
      meta: { nextCursor: string | null };
    };
    for (const spelling of ['organization', 'organisation']) {
      const path = `/api/v2/tags?query=typed-&entityType=${spelling}&limit=1`;
      const first = await h.json<TagPage>(path);
      expect(first.data).toHaveLength(1);
      expect(first.data[0]).toMatchObject({ name: 'typed-b', entityTypes: ['organization'] });
      expect(first.meta.nextCursor).toEqual(expect.any(String));
      const last = await h.json<TagPage>(`${path}&cursor=${first.meta.nextCursor}`);
      expect(last.data.map((t) => t.name)).toEqual(['typed-d']);
      expect(last.meta.nextCursor).toBeNull();
      // Legacy cursors count unfiltered rows: typed-a and typed-b here.
      const legacy = Buffer.from(JSON.stringify({ o: 2 })).toString('base64url');
      expect(await h.json<TagPage>(`${path}&cursor=${legacy}`)).toEqual(last);
    }
    const activity = await h.json<TagPage>('/api/v2/tags?query=typed-&entityType=activity&limit=1');
    expect(activity.data.map((t) => t.name)).toEqual(['typed-c']);
    expect(activity.meta.nextCursor).toBeNull();
    expect((await h.request('/api/v2/tags?entityType=activity&cursor=tags.')).status).toBe(400);
    const nullOffset = Buffer.from(JSON.stringify({ o: null })).toString('base64url');
    expect((await h.request(`/api/v2/tags?cursor=${nullOffset}`)).status).toBe(400);
  });

  it('retrieves a tag beyond the first list page by id', async () => {
    const id = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const rows = await tx
        .insert(schema.tags)
        .values(
          Array.from({ length: 201 }, (_, i) => ({
            workspaceId: h.workspaceId,
            name: `paged-tag-${String(i).padStart(3, '0')}`,
          })),
        )
        .returning({ id: schema.tags.id });
      return rows[200]?.id as string;
    });
    const response = await h.request(`/api/v2/tags/l_${id}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ data: { id: `l_${id}`, name: 'paged-tag-200' } });
  });

  it.each([
    { entityType: ['contact'] },
    { entityType: 'typo' },
    { description: 42 },
    { objectTypeId: false },
  ])('rejects malformed segment options %j without creating a contact segment', async (options) => {
    const name = `Invalid segment ${JSON.stringify(options)}`;
    const response = await h.request('/api/v2/segments', post({ name, ...options }));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      success: false,
      error: { code: 'invalid_parameters' },
    });
    expect(await h.json(`/api/v2/segments?query=${encodeURIComponent(name)}`)).toMatchObject({
      data: [],
    });
  });

  it.each(['object', 'organization'])(
    'keeps the 501 response for unsupported %s segments',
    async (entityType) => {
      const response = await h.request(
        '/api/v2/segments',
        post({ name: 'Unsupported', entityType }),
      );
      expect(response.status).toBe(501);
      expect(await response.json()).toMatchObject({ success: false, reason: 'not-implemented' });
    },
  );

  it('segments: create, list, get and rename all match their schemas', async () => {
    const created = await h.request('/api/v2/segments', post({ name: 'Advocates' }));
    expect(created.status, await created.clone().text()).toBe(201);
    const createSchema = validator(responseSchema('/segments', 'post', '201'));
    const createdBody = (await created.json()) as { data: { id: string } };
    expect(createSchema(createdBody), errorsOf(createSchema)).toBe(true);
    const id = createdBody.data.id;
    expect(id).toMatch(/^s_/);

    const listed = await h.request(
      '/api/v2/segments?query=Advocates&limit=1&cols=entityCount,url,recordCount',
    );
    const listSchema = validator(responseSchema('/segments'));
    const segmentList = await listed.json();
    expect(listSchema(segmentList), errorsOf(listSchema)).toBe(true);
    expect(segmentList).toMatchObject({ meta: { nextCursor: null, recordCount: 1 } });

    const got = await h.request(`/api/v2/segments/${id}?cols=entityCount,url`);
    const getSchema = validator(responseSchema('/segments/{id}'));
    expect(getSchema(await got.json()), errorsOf(getSchema)).toBe(true);

    const renamed = await h.request(`/api/v2/segments/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ name: 'Advocates 2026' }),
    });
    expect(renamed.status, await renamed.clone().text()).toBe(200);
    const patchSchema = validator(responseSchema('/segments/{id}', 'patch'));
    expect(patchSchema(await renamed.json()), errorsOf(patchSchema)).toBe(true);
  });

  it('GET /me, /api-token-status and /providers match their schemas', async () => {
    const me = await h.request('/api/v2/me');
    const meSchema = validator(responseSchema('/me'));
    expect(meSchema(await me.json()), errorsOf(meSchema)).toBe(true);

    const token = await h.request('/api/v2/api-token-status');
    const tokenSchema = validator(responseSchema('/api-token-status'));
    expect(tokenSchema(await token.json()), errorsOf(tokenSchema)).toBe(true);

    const providers = await h.request('/api/v2/providers?limit=1');
    const providerSchema = validator(responseSchema('/providers'));
    const body = (await providers.json()) as { data: { id: string; serviceName: string }[] };
    expect(providerSchema(body), errorsOf(providerSchema)).toBe(true);
    expect(body.data[0]?.serviceName).toBe('generic');
    expect(body).toMatchObject({ meta: { nextCursor: null } });
  });

  it.each([
    { problem: 'empty body', body: '' },
    { problem: 'malformed JSON', body: '{' },
    {
      problem: 'invalid UTF-8',
      body: Buffer.concat([
        Buffer.from('{"sourceId":1,"note":"'),
        Buffer.of(0xff),
        Buffer.from('"}'),
      ]),
    },
  ])('returns the documented data-available 400 for $problem', async ({ body }) => {
    const res = await h.request('/api/v2/data-available', { method: 'POST', body });
    expect(res.status).toBe(400);
    const validate = validator(responseSchema('/data-available', 'post', '400'));
    const failure = await res.json();
    expect(validate(failure), errorsOf(validate)).toBe(true);
    expect(failure).toMatchObject({ error: { code: 'invalid_parameters' } });
  });

  it('keeps the size error for an oversized data-available request', async () => {
    const res = await h.request('/api/v2/data-available', {
      method: 'POST',
      body: ' '.repeat(DEFAULT_MAX_BODY_BYTES + 1),
    });
    expect(res.status).toBe(413);
  });

  it.each([false, 1.25, '2001', {}])(
    'rejects a non-integer data-available sourceId %j',
    async (sourceId) => {
      const res = await h.request('/api/v2/data-available', post({ sourceId }));
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        success: false,
        message: expect.stringContaining('sourceId'),
        error: { code: 'invalid_parameters' },
      });
    },
  );

  it('POST /data-available succeeds and does nothing', async () => {
    const res = await h.request('/api/v2/data-available', post({ sourceId: 2001 }));
    expect(res.status).toBe(200);
    const schema = validator(responseSchema('/data-available', 'post'));
    expect(schema(await res.json()), errorsOf(schema)).toBe(true);
    const bad = await h.request('/api/v2/data-available', post({}));
    expect(bad.status).toBe(400);
  });

  // -------------------------------------------------------------------------
  // Behaviour that is ours, not theirs
  // -------------------------------------------------------------------------

  it('withholds primaryEmail until it is verified, or the workspace opts in', async () => {
    const before = await h.json<{ data: { primaryEmail: string | null }[] }>(
      '/api/v2/contacts?cols=primaryEmail',
    );
    // Pushed through the compat layer, so unverified (ADR 0008), so withheld.
    expect(before.data[0]?.primaryEmail).toBeNull();

    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .insert(schema.workspaceSettings)
        .values({ privacy: { v2UnverifiedEmails: true } })
        .onConflictDoUpdate({
          target: schema.workspaceSettings.workspaceId,
          set: { privacy: { v2UnverifiedEmails: true } },
        }),
    );
    const after = await h.json<{ data: { primaryEmail: string | null }[] }>(
      '/api/v2/contacts?cols=primaryEmail',
    );
    expect(after.data[0]?.primaryEmail).toBe('ada@example.test');
  });

  it('rejects a malformed id with their code, not a 500', async () => {
    const res = await h.request('/api/v2/contacts/c_12345');
    expect(res.status).toBe(400);
    expect((await res.json()) as unknown).toMatchObject({
      success: false,
      error: { code: 'invalid_contact_id' },
    });
    const missing = await h.request('/api/v2/contacts/c_00000000-0000-4000-8000-000000000000');
    expect(missing.status).toBe(404);
    expect((await missing.json()) as unknown).toMatchObject({
      error: { code: 'contact_not_found' },
    });
  });

  /**
   * Their `GET /activities` documents 200, 400, 403 and 429 and no 404 at all —
   * `org_not_found` is `GET /organizations/{id}`'s, which we answer 501. So an
   * organisation nobody is in is an empty page, and a client's paging loop
   * keeps working.
   */
  it('an organizationId nothing matches is an empty page, not a 404', async () => {
    const res = await h.request('/api/v2/activities?organizationId=o_1');
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: unknown[] }).data).toEqual([]);
    const uuid = await h.request(
      '/api/v2/activities?organizationId=o_00000000-0000-4000-8000-000000000000&cols=recordCount',
    );
    expect(uuid.status).toBe(200);
    const body = (await uuid.json()) as { data: unknown[]; meta: { recordCount?: number } };
    expect(body.data).toEqual([]);
    expect(body.meta.recordCount).toBe(0);
  });

  /**
   * ocmgr's organisations are derived from non-enrichment corporate email domains and
   * GitHub org memberships into `organisation_members`. That is the join:
   * the organisation's people,
   * their identities, their activity. Both ways of addressing one work, because
   * both are what `GET /v1/organisations` hands out.
   */
  it('filters activities by organizationId, by uuid and by key', async () => {
    const organisation = await h.t.db.tenant(h.workspaceId, async (tx) => {
      await rebuildOrganisations(tx, 'all');
      const { organisations } = await listOrganisations(tx);
      return organisations.find((o) => o.key === 'domain:example.test');
    });
    expect(organisation, 'ada@example.test should derive an organisation').toBeDefined();

    const unfiltered = await h.json<{ data: { id: string }[] }>('/api/v2/activities');
    expect(unfiltered.data.length).toBeGreaterThan(0);

    for (const id of [
      `o_${organisation?.id}`,
      organisation?.id as string,
      'o_domain:example.test',
      'domain:example.test',
      // A key is written lower case by the derivation, but a domain a person
      // typed is whatever their email signature said. It resolves here and on
      // `/v1` (below), or the same string answers on one surface and 404s on
      // the other.
      'domain:Example.TEST',
      'o_domain:Example.test',
    ]) {
      const body = await h.json<{ data: { id: string }[]; meta: { recordCount?: number } }>(
        `/api/v2/activities?cols=recordCount&organizationId=${encodeURIComponent(id)}`,
      );
      expect(
        body.data.map((a) => a.id),
        id,
      ).toEqual(unfiltered.data.map((a) => a.id));
      expect(body.meta.recordCount, id).toBe(unfiltered.data.length);
    }

    // A full terminal page ends the walk; cursors issued for it by older
    // releases still resume at the (empty) page after it.
    const paged = await h.json<{ data: unknown[]; meta: { nextCursor: string | null } }>(
      `/api/v2/activities?limit=1&organizationId=o_${organisation?.id}`,
    );
    expect(paged.data).toHaveLength(1);
    expect(paged.meta.nextCursor).toBeNull();
    const next = Buffer.from(JSON.stringify({ o: 1 })).toString('base64url');
    const second = await h.json<{ data: unknown[] }>(
      `/api/v2/activities?limit=1&cursor=${next}&organizationId=o_${organisation?.id}`,
    );
    expect(second.data).toHaveLength(0);

    if (!organisation) throw new Error('Missing fixture organisation');
    const hold = (erasurePending: boolean) =>
      h.t.db.tenant(h.workspaceId, (tx) =>
        tx
          .update(schema.organisationMembers)
          .set({ erasurePending })
          .where(eq(schema.organisationMembers.organisationId, organisation.id)),
      );
    await hold(true);
    try {
      const held = await h.json<{ data: unknown[]; meta: { recordCount: number } }>(
        `/api/v2/activities?cols=recordCount&organizationId=o_${organisation.id}`,
      );
      expect(held.data).toEqual([]);
      expect(held.meta.recordCount).toBe(0);
    } finally {
      await hold(false);
    }
  });

  /**
   * The same key, on the surface next door.
   *
   * `organisationFilter` and `getOrganisation` both use `organisationKeyOf`
   * so `domain:Acme.io` resolves on both `/api/v2` and `/v1`. The two surfaces
   * are addresses for one graph and must agree on the same key.
   */
  it('resolves a key the same way on /v1, whatever case it was typed in', async () => {
    for (const key of ['domain:example.test', 'domain:Example.TEST', ' domain:EXAMPLE.test ']) {
      const res = await h.request(`/v1/organisations/${encodeURIComponent(key)}`);
      expect(res.status, key).toBe(200);
      expect((await res.json()) as { key: string }, key).toMatchObject({
        key: 'domain:example.test',
      });
      // …and a key that is genuinely not here is still not here, whatever case
      // it arrives in: lower-casing must not turn a miss into somebody else.
      const missing = await h.request(
        `/v1/organisations/${encodeURIComponent(key.trim().toUpperCase())}x`,
      );
      expect(missing.status, key).toBe(404);
      expect(((await missing.json()) as { error: { code: string } }).error.code).toBe('NOT_FOUND');
    }
  });

  /*
   * The write side resolves the same key through the same lookup. A missing
   * company is a caller error: leaving `OrganisationNotFoundError` unclassified
   * would return 500 "a bug in OCMGR". The tag write must leave no tag row behind.
   */
  it('refuses to tag an organisation that is not here with 404, not 500', async () => {
    const res = await h.request(
      '/v1/organisations/domain:nobody.test/tags',
      post({ tag: 'customer' }),
    );
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('NOT_FOUND');
    expect(body.error.message).toContain('domain:nobody.test');
  });

  /*
   * `GET /tags/{id}` must look up the id directly. Searching only the first
   * 200 tags by name would return 404 for a later tag whose id the list returns.
   */
  it('finds a tag by id however many tags sort before it', async () => {
    const last = await h.t.db.tenant(h.workspaceId, async (tx) => {
      for (let i = 0; i < 201; i++) {
        await createTag(tx, { name: `zz-filler-${String(i).padStart(3, '0')}` });
      }
      return createTag(tx, { name: 'zzz-last' });
    });
    const res = await h.request(`/api/v2/tags/l_${last.id}`);
    expect(res.status, await res.clone().text()).toBe(200);
    const body = (await res.json()) as { data: { id: string; name: string } };
    expect(body.data).toMatchObject({ id: `l_${last.id}`, name: 'zzz-last' });
    const missing = await h.request('/api/v2/tags/l_00000000-0000-4000-8000-000000000000');
    expect(missing.status).toBe(404);
  });

  // -------------------------------------------------------------------------
  // Every documented path is answered
  // -------------------------------------------------------------------------

  it('answers every path in the spec: implemented, or 501 with the envelope', async () => {
    const sample: Record<string, string> = { id: 'x' };
    const unimplemented: string[] = [];
    for (const [template, methods] of Object.entries(spec.paths)) {
      for (const method of Object.keys(methods)) {
        if (!['get', 'post', 'patch', 'put', 'delete'].includes(method)) continue;
        const path = template.replace(/\{([a-zA-Z]+)\}/g, (_, n: string) => sample[n] ?? 'x');
        const res = await h.request(`/api/v2${path}`, {
          method: method.toUpperCase(),
          ...(method === 'post' || method === 'patch'
            ? { body: JSON.stringify({ name: 'x', sourceId: 1 }) }
            : {}),
        });
        const label = `${method.toUpperCase()} ${template}`;
        expect([200, 201, 400, 404, 501], `${label} → ${res.status}`).toContain(res.status);
        const body = (await res.json()) as {
          reason?: string;
          docs?: string;
          error?: { message?: string };
        };
        if (res.status === 501) {
          expect(body.reason, label).toBe('not-implemented');
          expect(body.docs, label).toMatch(/docs\/agents\/common-room-api/);
          unimplemented.push(label);
        }
        if (res.status === 404) {
          // From a handler, never from the router: a documented path that falls
          // through reads as a typo to whoever called it.
          expect(body.error?.message ?? '', label).not.toMatch(/^no route /);
        }
      }
    }
    expect(unimplemented.sort()).toEqual(
      [
        'GET /industries',
        'GET /job-openings',
        'GET /job-titles',
        'GET /lead-scores',
        'GET /lead-scores/{id}',
        'GET /locations',
        'GET /locations/{id}',
        'GET /news-items',
        'GET /object-types',
        'GET /objects',
        'GET /objects/{id}',
        'GET /organizations',
        'GET /organizations/{id}',
        'GET /prospector-companies',
        'GET /prospector-contacts',
        'GET /tech-stack-products',
        'GET /topics',
        'GET /topics/{id}',
        'GET /website-visits',
        'POST /objects/{id}',
      ].sort(),
    );
  });
});

/**
 * Statements the app issued, and their text, ignoring the transaction's own
 * bookkeeping.
 *
 * Wrapped on `pool.connect` rather than `pool.query`, for the reason
 * `packages/engine/test/screens.test.ts` gives: drizzle checks a client out and
 * runs everything on that, so a counter on the pool sees nothing at all and
 * reads as a perfect score.
 *
 * The API-key lookup every authenticated request makes is left out: it is the
 * credential, not the read, and counting it would make each number here one
 * larger for a reason that has nothing to do with the endpoint.
 */
interface LoggedStatement {
  text: string;
  values: unknown[];
}
function statementLog(pool: ApiHarness['t']['pool']) {
  let seen: LoggedStatement[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: pg's overloads are not worth restating here.
  const anyPool = pool as any;
  if (anyPool.__logged === undefined) {
    const connect = anyPool.connect.bind(pool);
    anyPool.__sink = () => undefined;
    anyPool.connect = async (...args: unknown[]) => {
      const client = await connect(...args);
      if (client.__logged !== true) {
        client.__logged = true;
        const query = client.query.bind(client);
        // biome-ignore lint/suspicious/noExplicitAny: same.
        client.query = (...q: any[]) => {
          const text = typeof q[0] === 'string' ? q[0] : (q[0]?.text ?? '');
          const bookkeeping =
            /^\s*(begin|commit|rollback|set\b|select set_config)/i.test(text) ||
            /from "api_keys"/.test(text);
          if (!bookkeeping)
            anyPool.__sink({
              text,
              values: Array.isArray(q[1])
                ? q[1]
                : typeof q[0] === 'string'
                  ? []
                  : (q[0]?.values ?? []),
            });
          return query(...q);
        };
      }
      return client;
    };
    anyPool.__logged = true;
  }
  anyPool.__sink = (statement: LoggedStatement) => seen.push(statement);
  return {
    statements: () => seen.map((statement) => statement.text),
    entries: () => [...seen],
    reset: () => {
      seen = [];
    },
  };
}

/** Only the exact bounded relation proofs used by these pages are bookkeeping.
 * Unknown EXPLAINs, aggregates and catalog reads remain data statements. */
const PAGE_PROOFS = {
  segment_members: { column: 'workspace_id', label: 'segment_list_explicit' },
  segment_memberships: { column: 'workspace_id', label: 'segment_list_memberships' },
  identities: { column: 'id', label: 'activity_relation_sample' },
  activity_events: { column: 'id', label: 'activity_relation_sample' },
  members: { column: 'id', label: 'workspace_sample' },
} as const;
type PageProofRelation = keyof typeof PAGE_PROOFS;
function pageCost(
  log: ReturnType<typeof statementLog>,
  relations: readonly PageProofRelation[],
  dataCount: number,
) {
  const data: string[] = [];
  const proofs: string[] = [];
  const witnessLimits: Record<string, number> = {};
  for (const { text, values } of log.entries()) {
    const normalized = withoutPlanRecoveryMarker(text).trim().replace(/\s+/g, ' ');
    let proof: string | undefined;
    for (const relation of relations) {
      const { column, label } = PAGE_PROOFS[relation];
      const select = `select ${column} from "${relation}"`;
      if (normalized === `explain (format json) ${select}`) {
        expect(values).toEqual([]);
        proof = `estimate:${relation}`;
      }
      if (normalized === `select count(*)::int as n from ( ${select} limit $1 ) ${label}`) {
        expect(values).toHaveLength(1);
        expect(Number.isInteger(values[0])).toBe(true);
        expect(values[0]).toBeGreaterThan(0);
        expect(values[0]).toBeLessThanOrEqual(1000);
        proof = `witness:${relation}`;
        witnessLimits[relation] = values[0] as number;
      }
    }
    if (
      normalized ===
        'select bool_or(c.reltuples < 0) as never from pg_catalog.pg_class c where c.oid = any(array( select pg_catalog.to_regclass(pg_catalog.quote_ident(n)) from unnest($1::text[]) n ))' &&
      values.length === 1 &&
      Array.isArray(values[0]) &&
      values[0].length === 1 &&
      relations.includes(values[0][0])
    ) {
      proof = `catalog:${values[0][0]}`;
    }
    if (
      relations.includes('members') &&
      normalized ===
        "select current_setting('enable_nestloop') as nestloop, current_setting('jit') as jit"
    ) {
      expect(values).toEqual([]);
      proof = 'planner-settings';
    }
    if (proof === undefined) data.push(text);
    else proofs.push(proof);
  }
  // At most one estimate, catalog check and <=1000-row witness per allowed
  // relation, plus one settings read; repeated per-row probes must fail too.
  expect(new Set(proofs).size).toBe(proofs.length);
  expect(proofs.length).toBeLessThanOrEqual(
    relations.length * 3 + (relations.includes('members') ? 1 : 0),
  );
  expect(data, JSON.stringify(log.entries())).toHaveLength(dataCount);
  return { data, overhead: { proofs: proofs.sort(), witnessLimits } };
}

/**
 * The two expensive `/api/v2` listings must avoid per-row or per-segment
 * aggregates and compute optional counts only when requested.
 */
describe.skipIf(databaseUrl() === null)('/api/v2 pages cost what they claim', () => {
  let h: ApiHarness;
  let log: ReturnType<typeof statementLog>;

  beforeAll(async () => {
    h = await apiHarness();
    for (let i = 0; i < 12; i += 1) {
      const pushed = await h.request(
        `/community/v1/source/3001/activity`,
        post({
          id: `cost-${i}`,
          activityType: 'created_post',
          timestamp: new Date().toISOString(),
          url: `https://example.test/post/${i}`,
          user: {
            id: `person-${i}`,
            fullName: `Person ${i}`,
            email: `person-${i}@example.test`,
            companyName: 'Analytical Engines',
          },
        }),
      );
      expect(pushed.status, await pushed.text()).toBe(202);
    }
    // Ten segments, half of them carrying a saved filter — the expensive half,
    // because a filter is a member scan and an explicit list is an index read.
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      const [staff] = await tx.select({ id: schema.members.id }).from(schema.members).limit(1);
      if (!staff) throw new Error('missing staff fixture');
      await tagMember(tx, { memberId: staff.id, tag: 'team' });
      for (let i = 0; i < 10; i += 1) {
        await createSegment(tx, {
          name: `Segment ${i}`,
          ...(i % 2 === 0 ? { definition: { company: 'Analytical' } } : {}),
        });
      }
    });
    log = statementLog(h.t.pool);
  });

  afterAll(async () => {
    await h?.close();
  });

  it.each(['contacts', 'activities'])('walks two full pages of %s', async (kind) => {
    type Page = { data: { id: string }[]; meta: { nextCursor: string | null } };
    const path = `/api/v2/${kind}?limit=6`;
    const first = await h.json<Page>(path);
    expect(first.data).toHaveLength(6);
    expect(first.meta.nextCursor).toEqual(expect.any(String));
    const last = await h.json<Page>(`${path}&cursor=${first.meta.nextCursor}`);
    expect(last.data).toHaveLength(6);
    expect(last.meta.nextCursor).toBeNull();
    expect(new Set([...first.data, ...last.data].map((r) => r.id)).size).toBe(12);
  });

  /**
   * `entityCount` comes from the listing, independent of page size. Calling
   * `segmentStatus` per segment would add a row read, an explicit-list read
   * and a member scan apiece: six hundred statements for two hundred segments.
   */
  it('a page of segments with entityCount is three statements, whatever the page size', async () => {
    log.reset();
    const body = await h.json<{ data: { name: string; entityCount: number }[] }>(
      '/api/v2/segments?cols=entityCount,url&limit=10',
    );
    expect(body.data).toHaveLength(10);
    // Settings, count and page: entityCount reuses the community count on the list.
    const cost = pageCost(log, ['segment_members', 'segment_memberships'], 3);
    // And the answer is still the right one: the filtered segments match the
    // eleven community members, excluding one staff member from the twelve matches.
    const filtered = body.data.find((s) => s.name === 'Segment 0');
    expect(filtered?.entityCount).toBe(11);
    expect(body.data.find((s) => s.name === 'Segment 1')?.entityCount).toBe(0);
    log.reset();
    await h.json('/api/v2/segments?cols=entityCount,url&limit=1');
    expect(pageCost(log, ['segment_members', 'segment_memberships'], 3).overhead).toEqual(
      cost.overhead,
    );
  });

  /*
   * The two numbers are different questions, as docs/api-compat.md explains:
   * `entityCount` is the community count every headline in the product gives
   * (ADR 0036, staff left out), while the contact listing is
   * every person in the segment, staff included, because Common Room's
   * listing has no notion of "your own team" to leave out.
   */
  it('entityCount leaves staff out while the segment’s contact listing includes them', async () => {
    const segments = await h.json<{ data: { id: string; name: string; entityCount: number }[] }>(
      '/api/v2/segments?cols=entityCount&limit=10',
    );
    const segment = segments.data.find((s) => s.name === 'Segment 0');
    expect(segment?.entityCount).toBe(11);
    const contacts = await h.json<{ data: unknown[] }>(
      `/api/v2/contacts?segmentId=${segment?.id}&limit=50`,
    );
    expect(contacts.data).toHaveLength(12);
    // The address the page gives for the set the count describes.
    const community = await h.json<{ members: unknown[] }>(
      `/v1/members?segment=${encodeURIComponent('Segment 0')}&team=false&limit=50`,
    );
    expect(community.members).toHaveLength(11);
  });

  it('a page of segments without entityCount asks the activity of nobody', async () => {
    log.reset();
    await h.json('/api/v2/segments?limit=10');
    pageCost(log, ['segment_members', 'segment_memberships'], 3);
  });

  /**
   * `url` is a string with the segment's id in it. Asking for it must not
   * trigger the count query: sharing one guard for these optional columns
   * would add a member scan per filtered segment.
   */
  it('a page of segments asking only for url counts nobody', async () => {
    log.reset();
    const body = await h.json<{ data: { url: string; entityCount?: number }[] }>(
      '/api/v2/segments?cols=url&limit=10',
    );
    expect(body.data[0]?.url).toMatch(/\/segments\//);
    expect(body.data[0]?.entityCount).toBeUndefined();
    pageCost(log, ['segment_members', 'segment_memberships'], 3);
  });

  /**
   * The eight `activityCount*` aggregates are optional. The default row is an
   * id and a name, so the default page must not read the activity table at all.
   */
  it('a default page of contacts never touches activity_events', async () => {
    log.reset();
    const body = await h.json<{ data: { id: string }[] }>('/api/v2/contacts?limit=50');
    expect(body.data.length).toBeGreaterThan(1);
    expect(log.statements()).toHaveLength(1);
    expect(log.statements().filter((t) => /activity_events/.test(t))).toEqual([]);
  });

  it('asking for the windows costs one grouped statement, not eight per row', async () => {
    log.reset();
    const cols = [
      'activityCount7d',
      'activityCount28d',
      'activityCount8w',
      'activityCount12w',
      'activityCount6m',
      'activityCount1y',
      'activityCountAll',
    ].join(',');
    const body = await h.json<{ data: { activityCount7d: number; activityCountAll: number }[] }>(
      `/api/v2/contacts?limit=50&cols=${cols}`,
    );
    expect(body.data.length).toBeGreaterThan(1);
    // The page, then the counts. Two, not two plus eight times fifty.
    const cost = pageCost(log, ['identities', 'activity_events'], 2);
    const touching = cost.data.filter((t) => /activity_events/.test(t));
    expect(touching).toHaveLength(1);
    expect(touching[0]).toMatch(/group by/i);
    expect(body.data[0]?.activityCountAll).toBe(1);
    expect(body.data[0]?.activityCount7d).toBe(1);
    log.reset();
    await h.json(`/api/v2/contacts?limit=1&cols=${cols}`);
    expect(pageCost(log, ['identities', 'activity_events'], 2).overhead).toEqual(cost.overhead);
  });

  /**
   * The one case a second statement cannot serve: ordering by a count needs the
   * count before the page is chosen. It joins the same aggregate, so it is
   * still one statement and still one scan.
   */
  it('sorting by a window joins the aggregate rather than counting twice', async () => {
    log.reset();
    const body = await h.json<{ data: { activityCountAll: number }[] }>(
      '/api/v2/contacts?limit=50&sort=activity_count_all&direction=desc&cols=activityCountAll',
    );
    expect(body.data.length).toBeGreaterThan(1);
    const cost = pageCost(log, ['identities', 'activity_events', 'members'], 1);
    expect(body.data[0]?.activityCountAll).toBe(1);
    log.reset();
    await h.json(
      '/api/v2/contacts?limit=1&sort=activity_count_all&direction=desc&cols=activityCountAll',
    );
    expect(pageCost(log, ['identities', 'activity_events', 'members'], 1).overhead).toEqual(
      cost.overhead,
    );
  });
});

/**
 * The two numbers a client compares, and the order it asks for.
 *
 * `entityCount` and `?segmentId=` must both include the saved filter, or a
 * segment defined by a filter would report members and list none. Ordering by
 * an activity window must treat an absent joined aggregate as zero, or
 * `direction=asc` would put the least active community members last.
 */
describe.skipIf(databaseUrl() === null)('/api/v2 answers the same question twice', () => {
  let h: ApiHarness;
  /** A segment nobody was added to: everything in it comes from the filter. */
  let filtered: string;

  beforeAll(async () => {
    h = await apiHarness();
    // Two people with activity (five and one), one with none at all.
    for (const [person, n] of [
      ['busy', 5],
      ['quiet', 1],
    ] as const) {
      for (let i = 0; i < n; i += 1) {
        const pushed = await h.request(
          '/community/v1/source/4001/activity',
          post({
            id: `${person}-${i}`,
            activityType: 'created_post',
            timestamp: new Date().toISOString(),
            url: `https://example.test/${person}/${i}`,
            user: {
              id: person,
              fullName: person,
              email: `${person}@example.test`,
              companyName: 'Analytical Engines',
            },
          }),
        );
        expect(pushed.status, await pushed.text()).toBe(202);
      }
    }
    const pushed = await h.request(
      '/community/v1/source/4001/user',
      post({
        id: 'silent',
        fullName: 'silent',
        email: 'silent@example.test',
        companyName: 'Analytical Engines',
      }),
    );
    expect(pushed.status, await pushed.text()).toBe(202);
    const segment = await h.t.db.tenant(h.workspaceId, (tx) =>
      createSegment(tx, { name: 'Engineers', definition: { company: 'Analytical' } }),
    );
    filtered = segment.id;
  });

  afterAll(async () => {
    await h?.close();
  });

  it('a filter-defined segment lists the contacts it says it has', async () => {
    const one = await h.json<{ data: { entityCount: number } }>(
      `/api/v2/segments/s_${filtered}?cols=entityCount`,
    );
    expect(one.data.entityCount).toBe(3);
    const listed = await h.json<{ data: { id: string; entityCount: number }[] }>(
      '/api/v2/segments?cols=entityCount',
    );
    expect(listed.data.find((x) => x.id === `s_${filtered}`)?.entityCount).toBe(3);
    // `segment_members` holds nobody, so this page must consult the filter
    // that defines the segment to agree with the count.
    const contacts = await h.json<{ data: { name: string }[]; meta: { recordCount?: number } }>(
      `/api/v2/contacts?segmentId=s_${filtered}&cols=recordCount`,
    );
    expect(contacts.data.map((x) => x.name).sort()).toEqual(['busy', 'quiet', 'silent']);
    expect(contacts.meta.recordCount).toBe(3);
  });

  it('an explicit-only segment is still only its explicit list', async () => {
    const empty = await h.t.db.tenant(h.workspaceId, (tx) =>
      createSegment(tx, { name: 'Hand picked' }),
    );
    const contacts = await h.json<{ data: unknown[] }>(`/api/v2/contacts?segmentId=s_${empty.id}`);
    // A definition with nothing in it must not widen to everybody.
    expect(contacts.data).toEqual([]);
    const ids = await h.json<{ data: { id: string }[] }>('/api/v2/contacts');
    const someone = ids.data[0]?.id.replace(/^c_/, '') as string;
    await h.t.db.tenant(h.workspaceId, (tx) =>
      addToSegment(tx, { segment: empty.id, memberIds: [someone] }),
    );
    const one = await h.json<{ data: { id: string }[] }>(
      `/api/v2/contacts?segmentId=s_${empty.id}`,
    );
    expect(one.data.map((x) => x.id)).toEqual([`c_${someone}`]);
  });

  /**
   * The grouped count and the per-segment one are the same answer, including
   * the member who is in both branches: added by hand *and* matched by the
   * filter. `union`, not `union all`.
   */
  it('the grouped count agrees with segmentStatus when the two branches overlap', async () => {
    const [status, grouped] = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const ids = await segmentMemberIds(tx, filtered);
      // Explicitly add somebody the filter already matches, and somebody it
      // does not — the overlap and the union, in one segment.
      await addToSegment(tx, { segment: filtered, memberIds: [ids[0] as string] });
      const st = await segmentStatus(tx, filtered);
      const g = await segmentMemberCounts(tx, [
        { id: filtered, definition: { company: 'Analytical' } },
      ]);
      return [st, g.get(filtered)];
    });
    expect(status.memberCount).toBe(3);
    expect(grouped).toBe(status.memberCount);
  });

  it('ascending by an activity window starts with the people who did nothing', async () => {
    const asc = await h.json<{ data: { name: string; activityCount28d: number }[] }>(
      '/api/v2/contacts?sort=activity_count_28d&direction=asc&cols=activityCount28d',
    );
    expect(asc.data.map((x) => x.name)).toEqual(['silent', 'quiet', 'busy']);
    expect(asc.data.map((x) => x.activityCount28d)).toEqual([0, 1, 5]);
    const desc = await h.json<{ data: { name: string }[] }>(
      '/api/v2/contacts?sort=activity_count_all&direction=desc&cols=activityCountAll',
    );
    expect(desc.data.map((x) => x.name)).toEqual(['busy', 'quiet', 'silent']);
  });
});

/**
 * `recentActivities`: five, newest first, in an order Postgres promises.
 *
 * The column selects each account’s and then each member’s newest five; rows are
 * appended to each contact's list in the order they arrive — so the order they
 * arrive in *is* the order a client reads. The outer select needs ORDER BY:
 * Postgres does not promise to preserve ordered subquery output, so a plan
 * change could otherwise hand every contact the same five activities shuffled.
 *
 * Its own harness because the assertions are about a person with more activity
 * than the column returns, and the suites above count activities exactly.
 */
describe.skipIf(databaseUrl() === null)('/api/v2 contacts: recentActivities', () => {
  let h: ApiHarness;
  /** Seven posts each, an hour apart, oldest first. */
  const PEOPLE = ['ada', 'grace'] as const;
  const at = (n: number) => new Date(Date.UTC(2026, 0, 1, n)).toISOString();

  beforeAll(async () => {
    h = await apiHarness();
    for (const person of PEOPLE) {
      for (let i = 0; i < 7; i += 1) {
        const pushed = await h.request(
          '/community/v1/source/5001/activity',
          post({
            id: `${person}-${i}`,
            activityType: 'created_post',
            timestamp: at(i),
            url: `https://example.test/${person}/${i}`,
            user: { id: person, fullName: person, email: `${person}@example.test` },
          }),
        );
        expect(pushed.status, await pushed.text()).toBe(202);
      }
    }
  });

  afterAll(async () => {
    await h?.close();
  });

  it('returns the five newest, newest first, for every contact on the page', async () => {
    const body = await h.json<{
      data: { name: string; recentActivities: { activityTime: string }[] }[];
    }>('/api/v2/contacts?cols=recentActivities');
    expect(body.data.map((c) => c.name).sort()).toEqual([...PEOPLE].sort());
    // The two oldest of the seven are not here, and the five that are are in
    // descending order — per contact, not merely somewhere in the response.
    const newest = [6, 5, 4, 3, 2].map((n) => Date.parse(at(n)));
    for (const contact of body.data) {
      expect(
        contact.recentActivities.map((a) => Date.parse(a.activityTime)),
        contact.name,
      ).toEqual(newest);
    }
  });

  it('answers the same five in the same order for one contact', async () => {
    const listed = await h.json<{ data: { id: string }[] }>('/api/v2/contacts');
    const id = listed.data[0]?.id as string;
    const one = await h.json<{ data: { recentActivities: { activityTime: string }[] } }>(
      `/api/v2/contacts/${id}?cols=recentActivities`,
    );
    expect(one.data.recentActivities.map((a) => Date.parse(a.activityTime))).toEqual(
      [6, 5, 4, 3, 2].map((n) => Date.parse(at(n))),
    );
  });
});
