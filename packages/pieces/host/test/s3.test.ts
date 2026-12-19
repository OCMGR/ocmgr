import { gunzipSync } from 'node:zlib';
import { sinkMappingById } from '@ocmgr/connector-catalogue';
import { configureEgress } from '@ocmgr/egress';
import { PieceInvocation } from '@ocmgr/pieces-runner';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { pieceMapping } from '../src/catalogue.js';
import { createPieceConnector } from '../src/connector.js';
import { invokePiece } from '../src/invoke.js';
import { callPiece } from '../src/runtime.js';
import { invokeSinkAction } from '../src/sinks.js';

const piece = pieceMapping('s3');
const config = {
  enabled: true,
  bucket: 'datum-fixture',
  region: 'eu-north-1',
  prefix: 'private/test',
};
const ctx = {
  connectionId: 'connection',
  ingestRunId: 'run',
  config,
  credentials: {
    accessKeyId: 'EXAMPLEKEY',
    secretAccessKey: 'example-secret',
    secret: 'unrelated',
  },
  now: () => new Date().toISOString(),
};
const delivery = { id: 'def', sinkId: 'abc', createdAt: '2026-12-15T13:40:00Z', sequence: 12 };
const propsValue = {
  fileName: 'private/test/sink=abc/dt=2026-12-15/def.jsonl.gz',
  file: { ocmgr_base64: 'H4sIAAAAAAAC/6tWyk3NTUotis9MUbJSKk7MLchJVarlAgAzKAFsFwAAAA==' },
  type: 'application/gzip',
};
const action = { kind: 'action', name: 'upload-file', propsValue } as const;
beforeEach(() => configureEgress('deny'));
afterEach(() => {
  configureEgress('allow');
  vi.useRealTimers();
});

it('matches independent botocore SigV4 vectors for STS and S3 without a verification write', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(delivery.createdAt));
  const s3Fetch = vi
    .fn<typeof fetch>()
    .mockImplementation(async () => new Response('untrusted response'));
  const result = await createPieceConnector(piece, { s3Fetch }).verify(ctx);
  expect(result).toMatchObject({ ok: true, message: expect.stringContaining('test delivery') });
  expect(s3Fetch).toHaveBeenCalledTimes(1);
  expect(s3Fetch).toHaveBeenCalledWith(
    'https://sts.eu-north-1.amazonaws.com/',
    expect.objectContaining({
      method: 'POST',
      body: 'Action=GetCallerIdentity&Version=2011-06-15',
      redirect: 'error',
      headers: expect.objectContaining({
        authorization: expect.stringContaining(
          'Signature=9779e4cf6678956cf330615111eb032492e49e97ec442616b0aa1185feca13e9',
        ),
      }),
    }),
  );
  const write = await callPiece(piece, ctx, action, { s3Fetch });
  expect(write.result).toEqual({ status: 200 });
  expect(s3Fetch).toHaveBeenLastCalledWith(
    'https://datum-fixture.s3.eu-north-1.amazonaws.com/private/test/sink%3Dabc/dt%3D2026-12-15/def.jsonl.gz',
    expect.objectContaining({
      method: 'PUT',
      redirect: 'error',
      body: Buffer.from(propsValue.file.ocmgr_base64, 'base64'),
      headers: expect.objectContaining({
        authorization: expect.stringContaining(
          'Signature=899db66400fa0edca62d3deb5f22313d502332e3d89856723713fb3aa8a6db81',
        ),
      }),
    }),
  );
  expect(JSON.stringify([result, write, s3Fetch.mock.calls])).not.toMatch(
    /example-secret|unrelated|untrusted response/,
  );
});

it.each(['s3', 's3-organisations', 's3-activities'])(
  'writes and scrubs %s at exactly the same key under deny',
  async (id) => {
    const sink = sinkMappingById(id);
    const tombstone = sink.sink.actions.redact ?? sink.sink.actions.dissolve;
    if (!tombstone) throw new Error('Missing cleanup action');
    const sent: { url: string; bytes: Buffer }[] = [];
    const s3Fetch: typeof fetch = async (url, init) => {
      sent.push({ url: String(url), bytes: Buffer.from(init?.body as Buffer) });
      expect(init?.method).toBe('PUT');
      const headers = new Headers(init?.headers);
      expect(headers.has('x-amz-acl')).toBe(false);
      expect(headers.get('content-type')).toBe('application/gzip');
      return new Response(null, { status: 200, headers: { ETag: 'private-tag' } });
    };
    const fields = { [sink.sink.key_property]: 'key', name: 'synthetic' };
    for (const [operation, row] of [
      [sink.sink.actions.upsert, fields],
      [sink.sink.actions.upsert, fields],
      [tombstone, { ...fields, name: null }],
    ] as const) {
      const result = await invokeSinkAction(
        { ...ctx, config: { ...config, bucket: 'dotted.bucket' } },
        {
          sink,
          piece,
          action: operation,
          delivery,
          tokens: { fields: row },
          runtime: { s3Fetch },
        },
      );
      expect(result.status).toBe('ok');
      if (id === 's3' && operation === sink.sink.actions.upsert)
        expect(result).toHaveProperty('providerReceipt', 's3');
      else expect(result).not.toHaveProperty('providerReceipt');
      expect(JSON.stringify(result)).not.toContain('private-tag');
    }
    expect(sent).toHaveLength(3);
    expect(sent[0]).toEqual(sent[1]);
    for (const [i, request] of sent.entries()) {
      expect(request.url).toBe(
        'https://s3.eu-north-1.amazonaws.com/dotted.bucket/private/test/sink%3Dabc/dt%3D2026-12-15/def.jsonl.gz',
      );
      expect(JSON.parse(gunzipSync(request.bytes).toString())).toEqual({
        ...fields,
        name: i === 2 ? null : 'synthetic',
        delivery_sequence: 12,
      });
    }
  },
);

it('keeps the SDK blocked and rejects unknown actions, endpoints and paths before I/O', async () => {
  const s3Fetch = vi.fn<typeof fetch>();
  for (const kind of ['action', 'verify'] as const) {
    expect(
      await invokePiece({
        name: piece.piece.name,
        version: piece.piece.version,
        piecesDir: '/nonexistent',
        invocation: PieceInvocation.parse({ kind }),
      }),
    ).toEqual({ ok: false, error: 'sandbox' });
  }
  for (const invalid of [
    { ...action, name: 'delete-file' },
    { ...action, propsValue: { ...propsValue, acl: 'public-read' } },
    { ...action, propsValue: { ...propsValue, fileName: '../other' } },
    {
      ...action,
      propsValue: { ...propsValue, fileName: 'other/sink=abc/dt=2026-12-15/def.jsonl.gz' },
    },
  ]) {
    await expect(callPiece(piece, ctx, invalid, { s3Fetch })).rejects.toThrow('invalid');
  }
  for (const invalid of [
    { bucket: 'bad/other' },
    { region: 'eu-north-1.attacker.invalid' },
    { bucket: '127.0.0.1' },
  ]) {
    await expect(
      callPiece(piece, { ...ctx, config: { ...config, ...invalid } }, action, { s3Fetch }),
    ).rejects.toThrow('S3 requires');
  }
  expect(s3Fetch).not.toHaveBeenCalled();
});

it('refuses a malformed prefix even for the read-only credential check', async () => {
  const s3Fetch = vi.fn<typeof fetch>();
  const result = await createPieceConnector(piece, { s3Fetch }).verify({
    ...ctx,
    config: { ...config, prefix: 'private//test' },
  });
  expect(result).toMatchObject({
    ok: false,
    message: expect.stringContaining('Invalid S3 sink prefix'),
  });
  expect(s3Fetch).not.toHaveBeenCalled();
});

it('rejects unusable S3 destinations at setup and retains the default region and prefix', () => {
  const schema = createPieceConnector(piece, {}).configSchema;
  expect(schema.parse({ bucket: 'fixture.test' })).toMatchObject({
    region: 'us-east-1',
    prefix: 'ocmgr',
  });
  for (const invalid of [
    { bucket: 'bad..bucket' },
    { bucket: '127.0.0.1' },
    { region: 'auto' },
    { prefix: 'wrong//prefix' },
    { prefix: 'trailing/' },
  ]) {
    expect(schema.safeParse({ ...config, ...invalid }).success).toBe(false);
  }
});

it.each([
  ['cn-north-1', 'amazonaws.com.cn'],
  ['us-gov-west-1', 'amazonaws.com'],
])('signs both operations in the configured AWS partition for %s', async (region, domain) => {
  const s3Fetch = vi.fn<typeof fetch>().mockImplementation(async () => new Response(null));
  const context = { ...ctx, config: { ...config, region } };
  await callPiece(piece, context, { kind: 'verify' }, { s3Fetch });
  await callPiece(piece, context, action, { s3Fetch });
  expect(s3Fetch.mock.calls.map(([url]) => new URL(String(url)).hostname)).toEqual([
    `sts.${region}.${domain}`,
    `datum-fixture.s3.${region}.${domain}`,
  ]);
});

it('leaves evidence for erasure when a dispatched PUT is cancelled', async () => {
  const stop = new AbortController();
  const sink = sinkMappingById('s3');
  const s3Fetch = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
    stop.abort();
    init?.signal?.throwIfAborted();
    return new Response(null);
  });
  const send = () =>
    invokeSinkAction(
      { ...ctx, signal: stop.signal },
      {
        sink,
        piece,
        action: sink.sink.actions.upsert,
        delivery,
        tokens: { fields: { member_id: 'id' } },
        runtime: { s3Fetch },
      },
    );
  expect(await send()).toMatchObject({ status: 'retry', paced: true, mayHaveWritten: true });
  const cancelledBeforeDispatch = await send();
  expect(cancelledBeforeDispatch).toMatchObject({ status: 'retry', paced: true });
  expect(cancelledBeforeDispatch).not.toHaveProperty('mayHaveWritten');
  expect(s3Fetch).toHaveBeenCalledTimes(1);
});

it('retains a safe error and retry delay without exposing AWS responses', async () => {
  const s3Fetch = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response('sensitive', { status: 403 }))
    .mockResolvedValueOnce(
      new Response('sensitive', { status: 503, headers: { 'retry-after': '97' } }),
    );
  const result = await createPieceConnector(piece, { s3Fetch }).verify(ctx);
  expect(result).toMatchObject({ ok: false, details: { status: 403 } });
  expect(JSON.stringify(result)).not.toContain('sensitive');
  const sink = sinkMappingById('s3');
  const outcome = await invokeSinkAction(ctx, {
    sink,
    piece,
    action: sink.sink.actions.upsert,
    delivery,
    tokens: { fields: { member_id: 'id' } },
    runtime: { s3Fetch },
  });
  expect(outcome).toMatchObject({ status: 'retry', seconds: 97 });
  expect(JSON.stringify(outcome)).not.toContain('sensitive');
});
