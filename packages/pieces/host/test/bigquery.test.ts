import { generateKeyPairSync, randomUUID, verify } from 'node:crypto';
import { retiredWarehouseFields, sinkMappingById } from '@ocmgr/connector-catalogue';
import { describe, expect, it } from 'vitest';
import {
  BigQueryConnectionConfig,
  type BigQueryFence,
  type BigQueryPendingJob,
  bigqueryMerge,
  bigquerySchema,
  invokeBigQuery,
} from '../src/bigquery.js';

const mapping = sinkMappingById('bigquery-activities');
const config = BigQueryConnectionConfig.parse({
  projectId: 'project-one',
  dataset: 'community',
  location: 'EU',
});
const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
const credentials = {
  serviceAccountJson: JSON.stringify({
    type: 'service_account',
    client_email: 'sink@project.iam.gserviceaccount.com',
    private_key: pair.privateKey.export({ format: 'pem', type: 'pkcs8' }),
  }),
};
const row = {
  connection_id: null,
  activity_id: 'a1',
  member_id: 'm1',
  occurred_at: '2026-11-09T12:00:00Z',
  type: 'github.issue_opened',
  tags: ['a'],
  title: null,
  redacted: false,
};
const token = () =>
  Response.json({ access_token: 'secret-token', token_type: 'Bearer', expires_in: 3600 });
describe('BigQuery reviewed transport', () => {
  it('signs RS256 claims and caches per connection/key until shortly before expiry', async () => {
    let time = Date.parse('2026-11-09T12:00:00Z');
    let exchanges = 0;
    const connectionId = randomUUID();
    const fetcher: typeof fetch = async (url, init) => {
      if (String(url).includes('oauth2')) {
        exchanges++;
        const form = new URLSearchParams(String(init?.body));
        expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
        const jwt = form.get('assertion') ?? '';
        const [h, p, s] = jwt.split('.');
        expect(JSON.parse(Buffer.from(h ?? '', 'base64url').toString())).toEqual({
          alg: 'RS256',
          typ: 'JWT',
        });
        expect(JSON.parse(Buffer.from(p ?? '', 'base64url').toString())).toEqual({
          iss: 'sink@project.iam.gserviceaccount.com',
          scope: 'https://www.googleapis.com/auth/bigquery',
          aud: 'https://oauth2.googleapis.com/token',
          iat: time / 1000,
          exp: time / 1000 + 3600,
        });
        expect(
          verify(
            'RSA-SHA256',
            Buffer.from(`${h}.${p}`),
            pair.publicKey,
            Buffer.from(s ?? '', 'base64url'),
          ),
        ).toBe(true);
        return token();
      }
      expect(init?.headers).toMatchObject({ Authorization: 'Bearer secret-token' });
      return Response.json({
        jobComplete: true,
        dmlStats: { insertedRowCount: '1', updatedRowCount: '0' },
      });
    };
    const ctx = { connectionId, config, credentials, fetch: fetcher, now: () => time };
    expect(await invokeBigQuery(ctx, mapping, [row], ['d1'])).toMatchObject({
      status: 'ok',
      providerReceipt: 'bigquery',
      response: { body: { dmlStats: { insertedRowCount: '1' } } },
    });
    await invokeBigQuery(ctx, mapping, [row], ['d1']);
    expect(await invokeBigQuery(ctx, mapping, [row, row], ['d2', 'd3'])).not.toHaveProperty(
      'providerReceipt',
    );
    expect(exchanges).toBe(1);
    time += 3550_000;
    await invokeBigQuery(ctx, mapping, [row], ['d1']);
    expect(exchanges).toBe(2);
    await invokeBigQuery({ ...ctx, connectionId: randomUUID() }, mapping, [row], ['d1']);
    expect(exchanges).toBe(3);
  });
  it('reserves a missing predecessor job ID before a successor can submit', async () => {
    let previous: BigQueryPendingJob | undefined;
    const id = randomUUID();
    const fence = (): BigQueryFence => ({
      previous,
      legacy: [],
      credentialsFor: async () => credentials,
      checkedLegacy: async () => {},
      reserve: async (job) => {
        previous = job;
      },
      settle: async () => {
        previous = undefined;
      },
    });
    const submissions: { id: string; sql: string }[] = [];
    const fetcher: typeof fetch = async (url, init) => {
      if (String(url).includes('oauth2')) return token();
      if (init?.method !== 'POST') {
        expect(new URL(String(url)).searchParams.get('location')).toBe('EU');
        return Response.json({ error: {} }, { status: 404 });
      }
      const submitted = JSON.parse(String(init.body));
      submissions.push({
        id: submitted.jobReference.jobId,
        sql: submitted.configuration.query.query,
      });
      if (submissions.length === 1) throw new Error('Unknown submission outcome');
      return Response.json({ status: { state: 'DONE' }, configuration: submitted.configuration });
    };
    const ctx = { connectionId: id, config, credentials, fetch: fetcher };
    expect(await invokeBigQuery({ ...ctx, fence: fence() }, mapping, [row], ['a'])).toMatchObject({
      status: 'retry',
      mayHaveWritten: true,
    });
    expect(
      await invokeBigQuery(
        { ...ctx, fence: fence() },
        mapping,
        [{ ...row, redacted: true }],
        ['b'],
      ),
    ).toMatchObject({ status: 'ok' });
    expect(submissions[1]).toEqual({ id: submissions[0]?.id, sql: 'SELECT 1' });
    expect(submissions[2]?.id).not.toBe(submissions[0]?.id);
    expect(previous).toBeUndefined();
  });
  it('keeps an inaccessible job reserved when the connection now holds a different service account', async () => {
    let previous: BigQueryPendingJob | undefined;
    const connectionId = randomUUID();
    const replacement = {
      serviceAccountJson: JSON.stringify({
        ...JSON.parse(credentials.serviceAccountJson),
        client_email: 'different@example.invalid',
      }),
    };
    const posted: string[] = [];
    let active = credentials;
    const make = () => ({
      previous,
      legacy: [],
      credentialsFor: async () => active,
      checkedLegacy: async () => {},
      reserve: async (job: BigQueryPendingJob) => {
        previous = job;
      },
      settle: async () => {
        previous = undefined;
      },
    });
    const fetcher: typeof fetch = async (url, init) => {
      if (String(url).includes('oauth2')) return token();
      if (init?.method === 'POST') {
        posted.push(String(url));
        throw new Error('lost acknowledgement');
      }
      return Response.json({ error: {} }, { status: 404 });
    };
    const send = () =>
      invokeBigQuery(
        { connectionId, config, credentials: active, fetch: fetcher, fence: make() },
        mapping,
        [row],
        ['d'],
      );
    expect((await send()).status).toBe('retry');
    const original = previous;
    active = replacement;
    expect((await send()).status).toBe('retry');
    expect(previous).toEqual(original);
    expect(posted).toHaveLength(1);
  });
  it.each(['running', 'malformed', 'unreachable', 'repeated-token'])(
    'holds legacy %s evidence on a later list page',
    async (mode) => {
      let list = 0,
        posts = 0,
        checked = 0;
      const ctx = {
        connectionId: randomUUID(),
        config,
        credentials,
        fetch: async (url: unknown, init?: RequestInit) => {
          if (String(url).includes('oauth2')) return token();
          if (init?.method === 'POST') posts++;
          list++;
          if (list === 1) return Response.json({ kind: 'bigquery#jobList', nextPageToken: 'two' });
          const tail =
            mode === 'running'
              ? {
                  jobs: [
                    {
                      configuration: {
                        query: {
                          query: 'MERGE `project-one.community.ocmgr_activities` t USING (...',
                        },
                      },
                    },
                  ],
                }
              : mode === 'malformed'
                ? { jobs: [{}] }
                : mode === 'unreachable'
                  ? { unreachable: ['EU'] }
                  : { nextPageToken: 'two' };
          return Response.json({ kind: 'bigquery#jobList', ...tail });
        },
      };
      const fence: BigQueryFence = {
        previous: undefined,
        legacy: [ctx.connectionId],
        credentialsFor: async () => credentials,
        checkedLegacy: async () => {
          checked++;
        },
        reserve: async () => {},
        settle: async () => {},
      };
      expect(await invokeBigQuery({ ...ctx, fence }, mapping, [row], ['d'])).toMatchObject({
        status: 'retry',
        paced: true,
      });
      expect([list, posts, checked]).toEqual([2, 0, 0]);
    },
  );
  it('deduplicates source keys, quotes identifiers, uses typed null flags and JSON arrays', () => {
    const q = bigqueryMerge(config, mapping, [row, { ...row, tags: ['latest'] }]);
    expect(q.query).toContain('MERGE `project-one.community.ocmgr_activities`');
    expect(q.query).toContain('FROM UNNEST(@rows)');
    expect(q.query).toContain('CAST(NULL AS STRING)');
    expect(q.useLegacySql).toBe(false);
    expect(q.parameterMode).toBe('NAMED');
    const values = q.queryParameters[0]?.parameterValue.arrayValues;
    expect(values).toHaveLength(1);
    expect(values?.[0]?.structValues).toMatchObject({
      connection_id_is_null: { value: 'true' },
      title_is_null: { value: 'true' },
      title: { value: '' },
      tags: { value: '["latest"]' },
    });
    expect(JSON.stringify(q.queryParameters)).not.toContain(':null');
    expect(() =>
      bigqueryMerge({ ...config, projectId: 'x`; DROP TABLE x' }, mapping, [row]),
    ).toThrow();
    for (const key of ['dataset', 'table', 'activities_table'])
      expect(() => BigQueryConnectionConfig.parse({ ...config, [key]: 'x.y' })).toThrow();
    expect(() =>
      BigQueryConnectionConfig.parse({ ...config, dataset: 'a'.repeat(1025) }),
    ).toThrow();
  });
  it('polls jobComplete=false and keeps deterministic UUID request IDs across retries', async () => {
    const ids: string[] = [];
    const urls: string[] = [];
    const fetcher: typeof fetch = async (url, init) => {
      urls.push(String(url));
      if (String(url).includes('oauth2')) return token();
      if (init?.method === 'POST') {
        const q = JSON.parse(String(init.body));
        ids.push(q.requestId);
        return Response.json({ jobComplete: false, jobReference: { jobId: 'job_1' } });
      }
      return Response.json({
        jobComplete: true,
        errors: [{ message: 'warning secret-token' }],
        jobReference: { jobId: 'job_1' },
        status: { state: 'DONE' },
        dmlStats: { updatedRowCount: '1' },
      });
    };
    const ctx = { connectionId: randomUUID(), config, credentials, fetch: fetcher };
    const result = await invokeBigQuery(ctx, mapping, [row], ['d1']);
    expect(result).toMatchObject({
      status: 'ok',
      response: { body: { dmlStats: { updatedRowCount: '1' } } },
    });
    await invokeBigQuery(ctx, mapping, [row], ['d1']);
    expect(ids[0]).toBe(ids[1]);
    expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(urls.some((u) => u.endsWith('/queries/job_1?location=EU'))).toBe(true);
    expect(result).not.toHaveProperty('mayHaveWritten');
    expect(JSON.stringify(result)).not.toContain('secret-token');
  });
  it.each([400, 401])('holds token endpoint %s without exposing its body', async (status) => {
    const result = await invokeBigQuery(
      {
        connectionId: randomUUID(),
        config,
        credentials,
        fetch: async () =>
          Response.json(
            { error: 'invalid_grant', error_description: credentials.serviceAccountJson },
            { status },
          ),
      },
      mapping,
      [row],
      ['d'],
    );
    expect(result).toMatchObject({ status: 'retry', credentialRefused: true, paced: true });
    expect(JSON.stringify(result)).not.toContain('private_key');
  });
  it('holds refused credentials even when the token response stream has failed', async () => {
    const body = new ReadableStream({
      start(controller) {
        controller.error(new Error('Response socket closed'));
      },
    });
    const result = await invokeBigQuery(
      {
        connectionId: randomUUID(),
        config,
        credentials,
        fetch: async () => new Response(body, { status: 401 }),
      },
      mapping,
      [row],
      ['d1'],
    );
    expect(result).toMatchObject({ status: 'retry', credentialRefused: true, paced: true });
  });
  it.each([429, 403, 400])('paces HTTP %s / quota errors', async (status) => {
    const result = await invokeBigQuery(
      {
        connectionId: randomUUID(),
        config,
        credentials,
        fetch: async (url) =>
          String(url).includes('oauth2')
            ? token()
            : Response.json(
                { error: { errors: [{ reason: 'rateLimitExceeded', message: 'secret-token' }] } },
                { status, headers: { 'retry-after': '120' } },
              ),
      },
      mapping,
      [row],
      ['d'],
    );
    expect(result).toMatchObject({ status: 'retry', paced: true, seconds: 120 });
    expect(JSON.stringify(result)).not.toContain('secret-token');
  });
  it.each([
    ['7200', 7200],
    ['Fri, 02 Oct 2026 14:00:00 GMT', 7200],
    ['bad header', 60],
    ['9999999', 86400],
  ])('honours Retry-After %s on a 429 with no body', async (retryAfter, seconds) => {
    const result = await invokeBigQuery(
      {
        connectionId: randomUUID(),
        config,
        credentials,
        now: () => Date.parse('2026-10-02T12:00:00Z'),
        fetch: async (url) =>
          String(url).includes('oauth2')
            ? token()
            : new Response(null, { status: 429, headers: { 'retry-after': String(retryAfter) } }),
      },
      mapping,
      [row],
      ['d'],
    );
    expect(result).toMatchObject({
      status: 'retry',
      paced: true,
      seconds,
      reason: 'BigQuery rate limit; waiting',
    });
  });
  it('verifies the opt-in member schema without altering a legacy table and binds each retirement at the old key', async () => {
    const members = sinkMappingById('bigquery');
    const legacy = bigquerySchema(members);
    const upgraded = bigquerySchema(members, true);
    expect(upgraded).toEqual([...legacy, { name: 'merged', type: 'BOOL', mode: 'NULLABLE' }]);
    expect(bigquerySchema(mapping, true)).toEqual(bigquerySchema(mapping));
    const methods: string[] = [];
    let fields = legacy;
    const ctx = {
      connectionId: randomUUID(),
      config,
      credentials,
      fetch: (async (url, init) => {
        if (String(url).includes('oauth2')) return token();
        methods.push(init?.method ?? 'GET');
        return Response.json({ schema: { fields } });
      }) as typeof fetch,
    };
    const verify = (verifyMergeMarker: boolean) =>
      invokeBigQuery({ ...ctx, verifyMergeMarker }, members, [], [], true);
    expect(await verify(false)).toMatchObject({ status: 'ok' });
    expect(await verify(true)).toMatchObject({ status: 'skipped', code: 422, repairable: true });
    fields = upgraded;
    expect(await verify(true)).toMatchObject({ status: 'ok' });
    expect(await verify(false)).toMatchObject({ status: 'ok' });
    fields = [...legacy, { name: 'merged', type: 'STRING', mode: 'NULLABLE' }];
    expect(await verify(true)).toMatchObject({ status: 'skipped', code: 422 });
    expect(await verify(false)).toMatchObject({ status: 'skipped', code: 422 });
    expect(methods).toEqual(Array(6).fill('GET'));
    const active = { member_id: 'b', version: 'v2', redacted: false };
    expect(bigqueryMerge(config, members, [active]).query).not.toContain('`merged`');
    const retired = { ...retiredWarehouseFields(members, 'a'), version: 'v1' };
    const query = bigqueryMerge(config, members, [
      { ...retired, ...active, merged: false },
      retired,
    ]);
    expect(query.query).toContain('ON t.`member_id` = s.`member_id`');
    expect(query.query).toContain('`merged` = s.`merged`');
    expect(query.queryParameters[0]?.parameterValue.arrayValues).toMatchObject([
      {
        structValues: {
          member_id: { value: 'a' },
          merged: { value: 'true' },
          redacted: { value: 'false' },
          email_is_null: { value: 'true' },
          activity_90d_is_null: { value: 'true' },
        },
      },
      { structValues: { member_id: { value: 'b' }, merged: { value: 'false' } } },
    ]);
  });
  it('leaves a column it was not given as it is, and empties one given as null', () => {
    const members = sinkMappingById('bigquery');
    const row = { member_id: 'a', version: 'v1', redacted: false, title: null };
    const { query } = bigqueryMerge(config, members, [row]);
    expect(query).toContain('UPDATE SET `title` = s.`title`, `version` = s.`version`');
    expect(query).not.toContain('email');
    expect(() =>
      bigqueryMerge(config, members, [row, { ...row, member_id: 'b', email: 'b@example.com' }]),
    ).toThrow('same columns');
  });
  it('checks existing schemas and creates only on 404', async () => {
    const calls: string[] = [];
    const ctx = {
      connectionId: randomUUID(),
      config,
      credentials,
      fetch: (async (url, init) => {
        if (String(url).includes('oauth2')) return token();
        calls.push(init?.method ?? 'GET');
        if (!init?.method) return Response.json({}, { status: 404 });
        const body = JSON.parse(String(init.body));
        expect(body.tableReference.tableId).toBe('ocmgr_activities');
        expect(body.schema.fields).toEqual(bigquerySchema(mapping));
        return Response.json(body);
      }) as typeof fetch,
    };
    expect(await invokeBigQuery(ctx, mapping, [], [], true)).toMatchObject({ status: 'ok' });
    expect(calls).toEqual(['GET', 'POST']);
    const refused = await invokeBigQuery(
      { ...ctx, fetch: async () => Response.json({ schema: { fields: [] } }) },
      mapping,
      [],
      [],
      true,
    );
    expect(refused).toMatchObject({ status: 'skipped', code: 422 });
  });
  it('sanitizes malformed keys and transport exceptions', async () => {
    const ctx = {
      connectionId: randomUUID(),
      config,
      credentials: { serviceAccountJson: 'private garbage' },
      fetch: async () => {
        throw new Error('private garbage');
      },
    };
    expect(await invokeBigQuery(ctx, mapping, [row], ['d'])).toMatchObject({
      credentialRefused: true,
    });
    const result = await invokeBigQuery({ ...ctx, credentials }, mapping, [row], ['d']);
    expect(JSON.stringify(result)).not.toContain('private garbage');
  });
});
it('refuses oversized requests and defers unfinished jobs within a bounded deadline', async () => {
  let writes = 0;
  const fetcher: typeof fetch = async (url) => {
    if (String(url).includes('oauth2')) return token();
    writes++;
    return Response.json({ jobComplete: false, jobReference: { jobId: 'job_1' } });
  };
  const ctx = { connectionId: randomUUID(), config, credentials, fetch: fetcher };
  expect(
    await invokeBigQuery(ctx, mapping, [{ ...row, title: 'x'.repeat(10_000_000) }], ['d']),
  ).toMatchObject({ status: 'skipped', code: 413 });
  expect(writes).toBe(0);
  expect(
    await invokeBigQuery({ ...ctx, signal: AbortSignal.timeout(10) }, mapping, [row], ['d']),
  ).toMatchObject({ status: 'retry', paced: true, mayHaveWritten: true });
});

it.each(['invalidQuery', 'backendError'])(
  'proves rollback only from a settled failed job: %s',
  async (reason) => {
    let settled = false;
    const fence: BigQueryFence = {
      previous: undefined,
      legacy: [],
      credentialsFor: async () => credentials,
      checkedLegacy: async () => {},
      reserve: async () => {},
      settle: async () => {
        settled = true;
      },
    };
    const result = await invokeBigQuery(
      {
        connectionId: randomUUID(),
        config,
        credentials,
        fence,
        fetch: async (url) =>
          String(url).includes('oauth2')
            ? token()
            : Response.json({ status: { state: 'DONE', errorResult: { reason } } }),
      },
      mapping,
      [row],
      ['d'],
    );
    expect(settled).toBe(true);
    expect(result).toMatchObject({
      rolledBack: true,
      status: reason === 'backendError' ? 'retry' : 'skipped',
    });
  },
);

it.each([true, false])('traces BigQuery polling sleeps (enabled=%s)', async (enabled) => {
  const { memorySpans } = await import('../../../telemetry/test/spans.js');
  const spans = memorySpans();
  if (!enabled) await spans.shutdown();
  const fetcher: typeof fetch = async (url, init) => {
    if (String(url).includes('oauth2')) return token();
    if (init?.method === 'POST')
      return Response.json({ jobComplete: false, jobReference: { jobId: 'job_1' } });
    return Response.json({ jobComplete: true, dmlStats: { updatedRowCount: '1' } });
  };
  try {
    const result = await invokeBigQuery(
      { connectionId: randomUUID(), config, credentials, fetch: fetcher },
      mapping,
      [row],
      ['d1'],
    );
    expect(result.status).toBe('ok');
    const collected = await spans.collect();
    expect(collected.map((s) => ({ name: s.name, attributes: s.attributes }))).toEqual(
      enabled
        ? [
            {
              name: 'pacing.wait',
              attributes: { 'pacing.reason': 'bigquery.poll', 'pacing.planned_ms': 100 },
            },
          ]
        : [],
    );
  } finally {
    if (enabled) await spans.shutdown();
  }
});
