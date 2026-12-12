/**
 * Contract tests against Common Room's spec.
 *
 * The spec is the authority here, not our schemas: `test/fixtures/commonroom/
 * core-api-v1.openapi.json` is compiled with Ajv and used twice — once to check
 * that we *accept* the request bodies it documents, and once to check that what
 * we *return* validates against the response schemas it documents. A test that
 * asserted our own shapes against our own expectations would prove nothing
 * about whether a customer's existing integration keeps working, which is the
 * only claim ADR 0022 makes.
 *
 * The third test is the one that matters most in practice: it enumerates every
 * path in the spec and insists each one is either implemented or answers with
 * the 501 envelope. A documented path that 404s is the failure mode that gets
 * discovered in production, because a 404 reads as "you typed it wrong".
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ApiHarness, apiHarness, databaseUrl, post } from './harness.js';

const SPEC_PATH = fileURLToPath(
  new URL('./fixtures/commonroom/core-api-v1.openapi.json', import.meta.url),
);

interface Spec {
  paths: Record<string, Record<string, unknown>>;
  components: { schemas: Record<string, unknown> };
}

const spec = JSON.parse(readFileSync(SPEC_PATH, 'utf8')) as Spec;

/**
 * Ajv over an OpenAPI document needs three accommodations, and each is a fact
 * about the document rather than a workaround:
 *
 * - `nullable: true` is OpenAPI 3.0's spelling and not JSON Schema's, so a
 *   field carrying it has to become `type: [t, 'null']` before Ajv sees it;
 * - the spec uses `type: "url"` and `type: "date"` in a couple of places, which
 *   are not JSON Schema types at all — they mean `string`;
 * - two `$ref`s in the document are broken (`#../` in the DELETE response,
 *   `#/components/organizationCustomFields/...`), so anything unresolvable is
 *   replaced with a permissive schema rather than failing compilation. What is
 *   being tested is our conformance, not theirs.
 *
 * `oneOf` becomes `anyOf` for the same reason. Their custom-field value is
 * `oneOf: [string, number, url, date, boolean, array]`, and once `url` and
 * `date` collapse to `string` — which is what they mean — a plain string
 * matches three branches and `oneOf`'s exactly-one rule fails a body their own
 * documentation shows. They are writing a union; Ajv should read one.
 */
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
    if (target === undefined) return {};
    return toJsonSchema(target, root);
  }
  if (o.nullable === true && typeof o.type === 'string') {
    o.type = [o.type, 'null'];
  }
  o.nullable = undefined;
  if (o.type === 'url' || o.type === 'date') o.type = 'string';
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

function validator(schema: unknown) {
  return ajv.compile(toJsonSchema(schema, spec) as object);
}

const errorsOf = (validate: { errors?: unknown }) => JSON.stringify(validate.errors, null, 1);

/** The documented example bodies, so the request tests send what the docs show. */
const EXAMPLE_USER = {
  id: 'user-1',
  fullName: 'Ada Lovelace',
  firstName: 'Ada',
  lastName: 'Lovelace',
  username: 'ada',
  avatarUrl: 'https://example.com/ada.png',
  bio: 'Analytical engines.',
  email: 'ada@example.com',
  linkedin: { type: 'handle', value: 'in/ada' },
  github: { type: 'handle', value: 'AdaL' },
  twitter: { type: 'handle', value: '@ada' },
  discord: { type: 'username', username: 'ada', discriminator: 1234 },
  externalProfiles: [{ url: 'https://ada.example', name: 'Homepage' }],
  roleAtCompany: 'Engineering',
  titleAtCompany: 'Countess of Lovelace',
  companyName: 'Analytical Engines Ltd',
  companyDomain: 'engines.example',
  country: 'United Kingdom',
  city: 'London',
  region: 'Greater London',
  rawLocation: 'London, UK',
  tags: [{ type: 'name', name: 'champion' }],
  customFields: [{ id: 12345, value: { type: 'string', value: 'Ada' } }],
};

const EXAMPLE_ACTIVITY = {
  id: 'activity-1',
  activityType: 'started_training',
  user: EXAMPLE_USER,
  activityTitle: { type: 'text', value: 'A title' },
  content: { type: 'markdown', value: 'See https://example.com/thread for the rest.' },
  timestamp: '2026-09-01T12:00:00.000Z',
  url: 'https://example.com/activity/1',
  tags: [{ type: 'name', name: 'launch' }],
  parentActivity: { id: 'activity-0', activityType: 'created_post' },
  subSource: { type: 'name', name: 'general' },
};

describe('the vendored spec compiles', () => {
  it('has the paths ADR 0022 promises to answer', () => {
    expect(Object.keys(spec.paths).sort()).toEqual([
      '/activityTypes',
      '/api-token-status',
      '/members',
      '/members/customFields',
      '/organizations',
      '/segments',
      '/segments/:id',
      '/segments/:id/status',
      '/source/{destinationSourceId}/activity',
      '/source/{destinationSourceId}/user',
      '/source/{sourceId}/organization',
      '/tags',
      '/tags/{id}',
      '/user/{email}',
    ]);
  });

  it('our request bodies validate against theirs', () => {
    const user = validator(spec.components.schemas.ApiUser);
    expect(user(EXAMPLE_USER), errorsOf(user)).toBe(true);
    const activity = validator(spec.components.schemas.ApiActivity);
    expect(activity(EXAMPLE_ACTIVITY), errorsOf(activity)).toBe(true);
  });
});

describe.skipIf(databaseUrl() === null)('/community/v1 against the spec', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
  });

  // -------------------------------------------------------------------------
  // Requests: we accept what the spec documents
  // -------------------------------------------------------------------------

  it('accepts the documented Add or Edit User body', async () => {
    const res = await h.request('/community/v1/source/12345/user', post(EXAMPLE_USER));
    expect(res.status, await res.text()).toBe(202);
  });

  it('accepts the documented Add or Edit Activity body', async () => {
    const res = await h.request('/community/v1/source/12345/activity', post(EXAMPLE_ACTIVITY));
    expect(res.status, await res.text()).toBe(202);
  });

  it('accepts the minimum the spec requires: an id and nothing else on the activity', async () => {
    const res = await h.request(
      '/community/v1/source/12345/activity',
      post({ id: 'bare-1', activityType: 'logged_in', user: { id: 'user-bare' } }),
    );
    expect(res.status, await res.text()).toBe(202);
  });

  it('accepts nulls wherever the spec says nullable', async () => {
    const res = await h.request(
      '/community/v1/source/12345/user',
      post({
        id: 'user-nulls',
        fullName: 'Nulls Everywhere',
        firstName: null,
        lastName: null,
        username: null,
        avatarUrl: null,
        bio: null,
        email: null,
        linkedin: null,
        github: null,
        twitter: null,
        discord: null,
        externalProfiles: null,
        roleAtCompany: null,
        titleAtCompany: null,
        companyName: null,
        companyDomain: null,
        country: null,
        city: null,
        region: null,
        rawLocation: null,
      }),
    );
    expect(res.status, await res.text()).toBe(202);
  });

  it('accepts fields the spec has never heard of, rather than 400ing a working zap', async () => {
    const res = await h.request(
      '/community/v1/source/12345/user',
      post({ id: 'user-extra', fullName: 'Extra Fields', somethingNew: { added: 'last week' } }),
    );
    expect(res.status).toBe(202);
  });

  // -------------------------------------------------------------------------
  // Responses: they validate against the documented schemas
  // -------------------------------------------------------------------------

  it('GET /api-token-status matches ApiToken', async () => {
    const res = await h.request('/community/v1/api-token-status');
    expect(res.status).toBe(200);
    const validate = validator(spec.components.schemas.ApiToken);
    const body = await res.json();
    expect(validate(body), errorsOf(validate)).toBe(true);
  });

  it('GET /activityTypes matches its documented array', async () => {
    const res = await h.request('/community/v1/activityTypes');
    expect(res.status).toBe(200);
    const validate = validator(responseSchema('/activityTypes'));
    const body = (await res.json()) as { id: string }[];
    expect(validate(body), errorsOf(validate)).toBe(true);
    expect(body.map((t) => t.id)).toContain('started_training');
  });

  it('GET /members matches the documented contact array', async () => {
    await h.request('/community/v1/source/12345/user', post(EXAMPLE_USER));
    const res = await h.request('/community/v1/members?email=ada@example.com');
    expect(res.status, await res.clone().text()).toBe(200);
    const validate = validator(responseSchema('/members'));
    const body = await res.json();
    expect(validate(body), errorsOf(validate)).toBe(true);
  });

  it('GET /user/{email} matches the documented CommunityMember array', async () => {
    await h.request('/community/v1/source/12345/user', post(EXAMPLE_USER));
    const res = await h.request('/community/v1/user/ada%40example.com');
    expect(res.status, await res.clone().text()).toBe(200);
    const validate = validator(responseSchema('/user/{email}'));
    expect(validate(await res.json()), errorsOf(validate)).toBe(true);
  });

  it('GET /members/customFields matches its documented array', async () => {
    await h.request('/community/v1/source/12345/user', post(EXAMPLE_USER));
    const res = await h.request('/community/v1/members/customFields');
    const validate = validator(responseSchema('/members/customFields'));
    const body = (await res.json()) as { id: number }[];
    expect(validate(body), errorsOf(validate)).toBe(true);
    expect(body.map((f) => f.id)).toContain(12345);
  });

  it('GET /tags matches ApiTag, for the tags a push created', async () => {
    await h.request('/community/v1/source/12345/user', post(EXAMPLE_USER));
    const res = await h.request('/community/v1/tags');
    expect(res.status).toBe(200);
    const validate = validator(responseSchema('/tags'));
    const body = (await res.json()) as { labels: { id: string; name: string }[] };
    expect(validate(body), errorsOf(validate)).toBe(true);
    // The tag has an OCMGR id (ADR 0023); its pushed name is also accepted
    // by `GET /tags/{id}`.
    expect(body.labels.map((l) => l.name)).toContain('champion');

    const one = await h.request('/community/v1/tags/champion');
    expect(one.status).toBe(200);
    const tag = validator(spec.components.schemas.ApiTag);
    expect(tag(await one.json()), errorsOf(tag)).toBe(true);
  });

  it('GET /segments matches its documented array', async () => {
    const res = await h.request('/community/v1/segments');
    expect(res.status).toBe(200);
    const validate = validator(responseSchema('/segments'));
    expect(validate(await res.json()), errorsOf(validate)).toBe(true);
  });

  it('a 404 matches their Status schema', async () => {
    const res = await h.request('/community/v1/user/nobody%40example.com');
    expect(res.status).toBe(404);
    // Their `Status` is `{status, reason, errors}` with nothing required; ours
    // carries `reason` and `docs`, which validates and says more.
    const validate = validator(spec.components.schemas.Status);
    const body = (await res.json()) as { reason: string };
    expect(validate(body), errorsOf(validate)).toBe(true);
    expect(body.reason).toBe('not-found');
  });

  // -------------------------------------------------------------------------
  // Every documented path is answered
  // -------------------------------------------------------------------------

  it('answers every path in the spec: implemented, or 501 with the envelope', async () => {
    const sample: Record<string, string> = {
      destinationSourceId: '12345',
      sourceId: '12345',
      email: 'ada%40example.com',
      id: 'champion',
    };
    const unimplemented: string[] = [];
    for (const [template, methods] of Object.entries(spec.paths)) {
      for (const method of Object.keys(methods)) {
        if (!['get', 'post', 'delete', 'put', 'patch'].includes(method)) continue;
        // `/segments/:id` in their document is a literal colon path parameter.
        const path = template
          .replace(/\{([a-zA-Z]+)\}/g, (_, n: string) => sample[n] ?? 'x')
          .replace(/\/:([a-zA-Z]+)/g, (_, n: string) => `/${sample[n] ?? 'x'}`);
        // DELETE erases; run it against an address nobody seeded so the other
        // tests keep their data, and use the admin key it requires.
        const isDelete = method === 'delete';
        const res = await h.request(
          `/community/v1${isDelete ? path.replace('ada%40', 'gone%40') : path}`,
          {
            method: method.toUpperCase(),
            ...(isDelete ? { token: h.adminToken } : {}),
            ...(method === 'post'
              ? { body: JSON.stringify({ id: 'x', domain: 'x.example' }) }
              : {}),
          },
        );
        const label = `${method.toUpperCase()} ${template}`;
        // Not 404-from-the-router, and not 405: the path is answered.
        expect([200, 201, 202, 400, 404, 501], `${label} → ${res.status}`).toContain(res.status);
        const body = (await res.json()) as { reason?: string; docs?: string; message?: string };
        if (res.status === 404) {
          // A 404 here is "no such contact", from a handler. The router's own
          // 404 says `no route …`, and that is the one that must never appear.
          expect(body.message ?? '', label).not.toMatch(/^no route /);
        }
        if (res.status === 501) {
          expect(body.reason, label).toBe('not-implemented');
          expect(body.docs, label).toMatch(/docs\/agents\/common-room-api/);
          unimplemented.push(label);
        }
      }
    }
    // The 501 list is a product decision, so changes must be explicit (ADR 0023).
    // Derived organisations do not implement the vendor's company-record endpoints.
    expect(unimplemented.sort()).toEqual(
      ['POST /organizations', 'POST /source/{sourceId}/organization'].sort(),
    );
  });
});

interface ResponseHolder {
  responses: Record<string, { content: Record<string, { schema: unknown }> } | undefined>;
}

/** The 200 response schema a spec path documents for a method. */
function responseSchema(path: string, method: 'get' = 'get'): unknown {
  const operation = spec.paths[path]?.[method] as ResponseHolder | undefined;
  const schema = operation?.responses['200']?.content['application/json']?.schema;
  if (schema === undefined) throw new Error(`the spec documents no 200 for ${method} ${path}`);
  return schema;
}
