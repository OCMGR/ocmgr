import { ROOT_CONTEXT, SpanStatusCode } from '@opentelemetry/api';
import { InMemorySpanExporter, type ReadableSpan, type Span } from '@opentelemetry/sdk-trace-base';
import { describe, expect, it, vi } from 'vitest';
import {
  filterAttributes,
  filterSpanAttributes,
  OPERATION_SPAN_NAMES,
  SPAN_ONLY_KEYS,
} from '../src/attributes.js';
import { metricsPushEnabled, traceEndpoint, traceSettings, tracesEnabled } from '../src/config.js';
import {
  activeTraceId,
  injectTraceContext,
  instrumentPool,
  linkFrom,
  withSpan,
  withSpanSync,
} from '../src/index.js';
import { instrumentClient, queryAttributes } from '../src/queries-trace.js';
import { keepTrace, TailSpanProcessor } from '../src/traces.js';
import { memorySpans } from './spans.js';

it('has an allocation-free disabled facade and validates links without loading a context', async () => {
  let first: unknown;
  await withSpan('ignored', 'INTERNAL', {}, async (span) => {
    first = span;
  });
  await withSpan('ignored', 'INTERNAL', {}, async (span) => {
    expect(span).toBe(first);
  });
  expect(activeTraceId()).toBeUndefined();
  expect(injectTraceContext()).toBeUndefined();
  expect(linkFrom('00-00000000000000000000000000000000-1234567890123456-01')).toBeUndefined();
  expect(linkFrom('private')).toBeUndefined();
});
it('separates signal switches and uses the trace-specific URL verbatim', () => {
  const env = {
    OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost/base',
    OTEL_METRICS_EXPORTER: 'none',
  };
  expect(tracesEnabled(env)).toBe(true);
  expect(metricsPushEnabled(env)).toBe(false);
  expect(traceEndpoint(env)).toBe('http://localhost/base/v1/traces');
  expect(
    traceEndpoint({
      ...env,
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://localhost:80/custom?format=proto',
    }),
  ).toBe('http://localhost:80/custom?format=proto');
  expect(tracesEnabled({ ...env, OTEL_TRACES_EXPORTER: 'none' })).toBe(false);
});
describe('local tail decision', () => {
  for (const sampler of ['always_on', 'always_off', 'parentbased_traceidratio']) {
    it(`${sampler}: keeps all errors and slow roots, including the threshold`, () => {
      const settings = traceSettings({ OTEL_TRACES_SAMPLER: sampler });
      expect(keepTrace('f'.repeat(32), true, 1, settings)).toBe(true);
      expect(keepTrace('f'.repeat(32), false, 2000, settings)).toBe(true);
      expect(keepTrace('f'.repeat(32), false, 1999, settings)).toBe(sampler === 'always_on');
      expect(keepTrace(`${'0'.repeat(31)}1`, false, 1, settings)).toBe(sampler !== 'always_off');
    });
  }
  it('is deterministic and handles ratio endpoints', () => {
    for (const ratio of ['0', '1'])
      for (let i = 0; i < 20; i++)
        expect(
          keepTrace(
            i.toString(16).padStart(32, '0'),
            false,
            1,
            traceSettings({ OTEL_TRACES_SAMPLER_ARG: ratio }),
          ),
        ).toBe(ratio === '1');
    expect(() => traceSettings({ OTEL_TRACES_SAMPLER_ARG: 'NaN' })).toThrow();
  });
});
function fake(traceId: string, spanId: string, parent?: string, error = false): ReadableSpan {
  return {
    name: 'test',
    spanContext: () => ({ traceId, spanId, traceFlags: 1 }),
    ...(parent ? { parentSpanContext: { traceId, spanId: parent, traceFlags: 1 } } : {}),
    duration: [0, 1],
    status: { code: error ? SpanStatusCode.ERROR : SpanStatusCode.UNSET },
  } as ReadableSpan;
}
it('bounds traces, spans and the export queue and never resurrects evicted traces', async () => {
  const exporter = new InMemorySpanExporter();
  const dropped = vi.fn();
  const processor = new TailSpanProcessor(
    exporter,
    traceSettings({ OTEL_TRACES_SAMPLER: 'always_on' }),
    { traces: 1, spans: 2, queue: 2 },
    dropped,
  );
  const start = (span: ReadableSpan) => processor.onStart(span as Span, ROOT_CONTEXT);
  const a = fake('a', 'root');
  start(a);
  processor.onEnd(fake('a', 'child', 'root'));
  const b = fake('b', 'root');
  start(b); // Evicts a's finished child.
  start(fake('a', 'late', 'root'));
  processor.onEnd(a); // Cannot resurrect a.
  processor.onEnd(fake('b', '1', 'root'));
  processor.onEnd(fake('b', '2', 'root'));
  processor.onEnd(b); // The root is retained at the bound.
  const c = fake('c', 'root');
  start(c);
  processor.onEnd(c); // The export queue is full.
  await processor.forceFlush();
  expect(exporter.getFinishedSpans()).toEqual([
    expect.objectContaining({ parentSpanContext: expect.anything() }),
    b,
  ]);
  expect(dropped.mock.calls.flat().reduce((a, b) => a + b, 0)).toBe(4);
  await processor.shutdown();
});
it('keeps error decisions even when the error span exceeds the per-trace bound', async () => {
  const exporter = new InMemorySpanExporter();
  const processor = new TailSpanProcessor(
    exporter,
    traceSettings({ OTEL_TRACES_SAMPLER: 'always_off' }),
    { traces: 1, spans: 1, queue: 2 },
    () => {},
  );
  const root = fake('trace', 'root');
  processor.onStart(root as Span, ROOT_CONTEXT);
  processor.onEnd(fake('trace', 'child', 'root'));
  processor.onEnd(fake('trace', 'error', 'root', true));
  processor.onEnd(root);
  await processor.forceFlush();
  expect(exporter.getFinishedSpans()).toEqual([root]);
  await processor.shutdown();
});
it('isolates concurrent contexts, parents children and links independent jobs without messages', async () => {
  const spans = memorySpans();
  try {
    let parent: string | undefined;
    await withSpan(
      'private name',
      'SERVER',
      { 'http.request.method': 'GET', 'http.route': '/v1/members' },
      async () => {
        parent = injectTraceContext();
        const id = activeTraceId();
        await Promise.resolve();
        expect(activeTraceId()).toBe(id);
        await withSpan('private', 'INTERNAL', { tool: 'search_members' }, async (span) => {
          span.recordErrorClass('PRIVATE_CANARY');
        });
      },
    );
    const link = linkFrom(parent);
    if (!link) throw new Error('missing link');
    await withSpan('private', 'CONSUMER', { queue: 'route.evaluate' }, async () => {}, {
      root: true,
      links: [link],
    });
    const data = await spans.collect();
    const root = data.find((s) => s.kind === 1);
    const child = data.find((s) => s.name === 'tool search_members');
    const job = data.find((s) => s.kind === 4);
    if (!root || !child || !job) throw new Error('missing span');
    expect(child.parentSpanContext?.spanId).toBe(root.spanContext().spanId);
    expect(job.parentSpanContext).toBeUndefined();
    expect(job.spanContext().traceId).not.toBe(root.spanContext().traceId);
    expect(job.links[0]?.context.traceId).toBe(root.spanContext().traceId);
    expect(job.links[0]?.attributes ?? {}).toEqual({});
    expect(child.status).toEqual({ code: SpanStatusCode.ERROR });
    expect(JSON.stringify(data)).not.toContain('PRIVATE_CANARY');
    expect(data.map((s) => s.name).join()).not.toContain('private');
    expect(activeTraceId()).toBeUndefined();
    const ids = await Promise.all(
      Array.from({ length: 10 }, () =>
        withSpan('x', 'SERVER', {}, async () => {
          const id = activeTraceId();
          await new Promise((r) => setTimeout(r, 1));
          expect(activeTraceId()).toBe(id);
          return id;
        }),
      ),
    );
    expect(new Set(ids).size).toBe(10);
  } finally {
    await spans.shutdown();
  }
});
it('keeps span-only keys out of metrics and SQL opt-in out of default traces', () => {
  const input = {
    ws_id: '11111111-1111-1111-1111-111111111111',
    'db.query.text': 'SELECT $1',
    'http.response.status_code': 500,
  };
  expect(filterAttributes(input)).toEqual({});
  expect(filterSpanAttributes(input)).not.toHaveProperty('db.query.text');
  expect(filterSpanAttributes(input, true)).toEqual(input);
  expect(
    filterSpanAttributes({ 'db.query.text': 'x'.repeat(4097) }, true)['db.query.text'],
  ).toHaveLength(4096);
});
it('conservatively parses SQL and preserves promise, callback and submittable forms', async () => {
  expect(queryAttributes('select * from public.members', 'api')).toMatchObject({
    'db.operation.name': 'SELECT',
    'db.collection.name': 'public.members',
  });
  for (const sql of [
    'select * from "private"',
    "select 'from private'",
    'select $$from sample text$$',
    'select $tag$from sample text$tag$',
    'select * from (select 1)',
    'select * from members; delete from private',
  ])
    expect(queryAttributes(sql, 'api')).not.toHaveProperty('db.collection.name');
  const spans = memorySpans({ OCMGR_TELEMETRY_SQL: 'on' });
  const submittable = { submit() {} };
  const client = {
    query: vi.fn((...args: unknown[]) => {
      if (args[0] === submittable) return submittable;
      const callback = args.at(-1);
      if (typeof callback === 'function') {
        queueMicrotask(() => callback(null, { rows: [] }));
        return;
      }
      return Promise.resolve({ rows: [] });
    }),
  };
  instrumentClient(client, { pool: 'api', active: true });
  try {
    await withSpan('GET /test', 'SERVER', {}, async () => {
      await client.query('select $1', ['PARAMETER_CANARY']);
      await new Promise<void>((resolve) => {
        expect(
          client.query({ text: 'select $1', values: ['PARAMETER_CANARY'] }, (err: unknown) => {
            expect(err).toBeNull();
            resolve();
          }),
        ).toBeUndefined();
      });
      expect(client.query(submittable)).toBe(submittable);
    });
    const data = (await spans.collect()).filter((span) => span.name.startsWith('db '));
    expect(data).toHaveLength(2);
    expect(data.every((s) => s.attributes['db.query.text'] === 'select $1')).toBe(true);
    expect(JSON.stringify(data)).not.toContain('PARAMETER_CANARY');
  } finally {
    await spans.shutdown();
  }
});

it('flushes newly queued traces after an in-flight export and counts failed transport batches', async () => {
  const callbacks: ((result: { code: number }) => void)[] = [];
  const exported: ReadableSpan[][] = [];
  const dropped = vi.fn();
  const processor = new TailSpanProcessor(
    {
      export(spans, callback) {
        exported.push(spans);
        callbacks.push(callback);
      },
      async shutdown() {},
    },
    traceSettings({ OTEL_TRACES_SAMPLER: 'always_on' }),
    { traces: 2, spans: 2, queue: 2 },
    dropped,
  );
  const a = fake('a', 'root');
  processor.onStart(a as Span, ROOT_CONTEXT);
  processor.onEnd(a);
  const first = processor.forceFlush();
  const b = fake('b', 'root');
  processor.onStart(b as Span, ROOT_CONTEXT);
  processor.onEnd(b);
  const second = processor.forceFlush();
  callbacks.shift()?.({ code: 1 });
  await first;
  await Promise.resolve();
  expect(exported).toHaveLength(2);
  callbacks.shift()?.({ code: 0 });
  await second;
  expect(dropped).toHaveBeenCalledWith(1);
  await processor.shutdown();
});

it('preserves synchronous submission failures and the caller context of pg callbacks', async () => {
  const spans = memorySpans();
  const failure = new TypeError('invalid config');
  let complete: (() => void) | undefined;
  const client = {
    query(_text: string, cb?: () => void) {
      if (!cb) throw failure;
      complete = cb;
      return 'submitted';
    },
  };
  instrumentClient(client, { pool: 'api', active: true });
  try {
    expect(() => client.query('SELECT 1')).toThrow(failure);
    const handled = withSpan('request', 'SERVER', {}, async () => {
      const caller = injectTraceContext();
      await new Promise<void>((resolve, reject) => {
        expect(
          client.query('SELECT 1', () => {
            try {
              expect(injectTraceContext()).toBe(caller);
              resolve();
            } catch (error) {
              reject(error);
            }
          }),
        ).toBe('submitted');
      });
    });
    await withSpan('another request', 'SERVER', {}, async () => complete?.());
    await handled;
  } finally {
    await spans.shutdown();
  }
});

it('parents a queued pool.query to its borrower when another request releases the client', async () => {
  const spans = memorySpans();
  const client = { query: async (_text: string) => 1 };
  let acquire: (() => void) | undefined;
  const pool = {
    totalCount: 1,
    idleCount: 0,
    waitingCount: 1,
    connect(cb: (err: null, c: typeof client) => void) {
      acquire = () => cb(null, client);
    },
  };
  const remove = instrumentPool(pool, 'api');
  let borrower: string | undefined;
  try {
    const request = withSpan('borrower', 'SERVER', {}, async () => {
      borrower = activeTraceId();
      await new Promise<void>((resolve, reject) => {
        pool.connect((_err, c) => {
          c.query('SELECT 1').then(() => resolve(), reject);
        });
      });
    });
    await withSpan('release', 'SERVER', {}, async () => acquire?.());
    await request;
    remove();
    await client.query('SELECT 2');
    const queries = (await spans.collect()).filter((s) => s.name === 'db SELECT');
    expect(queries.map((s) => s.context.traceId)).toEqual([borrower]);
  } finally {
    remove();
    await spans.shutdown();
  }
});

it('creates database spans only inside an active request or job span', async () => {
  const spans = memorySpans();
  const client = { query: vi.fn((..._args: unknown[]) => Promise.resolve({ rows: [] })) };
  instrumentClient(client, { pool: 'jobs', active: true });
  try {
    // pg-boss polling and maintenance run outside any request or job span.
    await client.query('with next as (select 1) select * from next');
    await client.query('update pgboss.job set state = $1', ['active']);
    expect(await spans.collect()).toHaveLength(0);
    await withSpan('job ingest.backfill_page', 'CONSUMER', { queue: 'ingest.backfill_page' }, () =>
      client.query('select 1'),
    );
    const names = (await spans.collect()).map((span) => span.name).sort();
    expect(names).toEqual(['db SELECT', 'job ingest.backfill_page']);
    expect(client.query).toHaveBeenCalledTimes(3);
  } finally {
    await spans.shutdown();
  }
});

it('admits only fixed delivery operation names and bounded numeric/enum attributes', async () => {
  expect(new Set(OPERATION_SPAN_NAMES).size).toBe(OPERATION_SPAN_NAMES.length);
  expect(new Set(SPAN_ONLY_KEYS).size).toBe(SPAN_ONLY_KEYS.length);
  const input = {
    'gate.kind': 'transaction',
    'gate.size': 4,
    'gate.queue_position': 1,
    'event.count': 25,
    'sink.batch.size': 10,
    'sink.kind': 'warehouse',
    'pacing.reason': 'slack.channel',
    'pacing.planned_ms': 12.5,
  };
  expect(filterSpanAttributes(input)).toEqual(input);
  expect(filterAttributes(input)).toEqual({});
  for (const value of [-1, NaN, Infinity, 'private', Number.MAX_SAFE_INTEGER + 1]) {
    expect(filterSpanAttributes({ 'gate.size': value, 'event.count': value })).toEqual({});
  }
  expect(
    filterSpanAttributes({
      'gate.size': 1.2,
      'pacing.planned_ms': Infinity,
      'gate.kind': 'private',
      'sink.kind': 'private',
      'pacing.reason': 'private',
      url: 'private',
      token: 'private',
      action: 'private',
      payload: 'private',
    }),
  ).toEqual({});
  const spans = memorySpans();
  try {
    for (const name of [
      'sink.gate.wait',
      'sink.claim',
      'sink.action',
      'outpost.publish',
      'outpost.publish.batch',
      'outpost.request',
      'outpost.sdk_init',
      'outpost.dns',
      'outpost.connect',
      'events.gate.wait',
      'pacing.wait',
      'private',
    ])
      await withSpan(name, 'INTERNAL', {}, async () => undefined);
    expect((await spans.collect()).map((s) => s.name)).toEqual([
      'sink.gate.wait',
      'sink.claim',
      'sink.action',
      'outpost.publish',
      'outpost.publish.batch',
      'outpost.request',
      'outpost.sdk_init',
      'outpost.dns',
      'outpost.connect',
      'events.gate.wait',
      'pacing.wait',
      'egress other',
    ]);
  } finally {
    await spans.shutdown();
  }
});

it('uses the same fixed operation vocabulary for synchronous spans', async () => {
  const spans = memorySpans();
  try {
    for (const name of OPERATION_SPAN_NAMES)
      expect(withSpanSync(name, 'INTERNAL', {}, () => 42)).toBe(42);
    withSpanSync('private', 'INTERNAL', {}, () => {});
    expect((await spans.collect()).map((s) => s.name)).toEqual([
      ...OPERATION_SPAN_NAMES,
      'egress other',
    ]);
  } finally {
    await spans.shutdown();
  }
});

it('names matcher spans from fixed vocabulary and exports only numeric aggregates', async () => {
  const tracing = memorySpans();
  try {
    await withSpan(
      'untrusted caller label',
      'INTERNAL',
      { 'match.operation': 'pass' },
      async (span) => {
        span.setAttribute('match.scoped', 4);
        span.setAttribute('match.identities', 10);
        span.setAttribute('match.links', 2);
        span.setAttribute('match.matcher_lock_wait.ms', 0.5);
        span.setAttribute('match.scoped_load.ms', 12);
        span.setAttribute('match.identities', 'private-account-value');
        await withSpan('ignored', 'INTERNAL', { 'match.operation': 'post_match' }, async () => {});
      },
    );
    const spans = await tracing.collect();
    expect(spans.map((s) => s.name).sort()).toEqual(['match.pass', 'match.post_match']);
    expect(spans.find((s) => s.name === 'match.pass')?.attributes).toMatchObject({
      'match.scoped': 4,
      'match.identities': 10,
      'match.links': 2,
      'match.matcher_lock_wait.ms': 0.5,
      'match.scoped_load.ms': 12,
    });
    expect(filterSpanAttributes({ 'match.operation': 'private-value' })).toEqual({});
  } finally {
    await tracing.shutdown();
  }
});
