/**
 * A sink action is a piece invocation, so it inherits the sandbox — and this is
 * the test that says so rather than assuming it (ADR 0028 §env isolation,
 * ADR 0031).
 *
 * `invoke.test.ts` proves the *runner* forwards nothing from a worker holding
 * every real secret. This proves the same of the path a CRM credential actually
 * takes: `invokeSinkAction` → `callPiece` → `invokePiece` → a restricted child.
 * The two are separate because the sink path builds its own `propsValue` and
 * injects its own auth, and a failure there would not show up in a test of
 * the runner.
 */

import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import {
  applySinkFields,
  fillSinkTokens,
  loadSinkCatalogue,
  parseSinkMapping,
  redactSinkFields,
  retiredWarehouseFields,
  type SinkAction,
  type SinkMapping,
  sinkMappingById,
  sinkTransport,
} from '@ocmgr/connector-catalogue';
import { type ConnectorContext, ConnectorRateLimitError, PieceCredentialError } from '@ocmgr/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type PieceMapping, pieceMapping } from '../src/catalogue.js';
import { type PieceConfig, pieceConfigSchema } from '../src/connector.js';
import { invokePiece } from '../src/invoke.js';
import { sheetHeader } from '../src/sheets.js';
import { sinkPropertyProblems } from '../src/sink-grant.js';
import { validateWarehouseSinkConfig, warehouseSinkProps } from '../src/sink-props.js';
import { invokeSinkAction, sinkReason } from '../src/sinks.js';
import { snowflakeStatement } from '../src/snowflake.js';
import { fakeSheets } from './sheets-fake.js';

/** A sink mapping whose "CRM" is the fixture piece's `env` action. */
const mapping = parseSinkMapping(
  `
id: fixture
version: 1
title: Fixture sink
sink:
  piece: '@activepieces/piece-fixture'
  version: 1.0.0
  kind: crm
  key_property: ocmgr_member_id
  actions:
    upsert:
      action: env
      path: /contacts
      body: { id: '{key}', properties: '{fields}' }
    redact:
      action: env
      path: /contacts
      body: { id: '{key}' }
samples:
  - name: one
    subject: { member_id: m1 }
    expect: { properties: { ocmgr_member_id: m1 } }
fields:
  - from: /member_id
    to: ocmgr_member_id
`,
  'fixture.yaml',
);

/** The pinned-piece half: the fixture, with the auth type the sandbox honours. */
const piece = {
  id: 'fixture',
  piece: {
    name: '@activepieces/piece-fixture',
    version: '1.0.0',
    auth_type: 'SECRET_TEXT',
    auth_props: {},
    props: {},
  },
} as unknown as PieceMapping;

const salesforcePiece = (sink: SinkMapping) =>
  ({
    id: sink.id,
    piece: {
      name: sink.sink.piece,
      version: sink.sink.version,
      auth_type: 'OAUTH2',
      auth_props: {},
      props: {},
    },
  }) as unknown as PieceMapping;

describe('a sink call runs in the sandbox', () => {
  let root: string;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'ocmgr-sink-test-'));
    const dir = join(root, 'piece-fixture@1.0.0', 'node_modules', '@activepieces', 'piece-fixture');
    await mkdir(dir, { recursive: true });
    await cp(fileURLToPath(new URL('../../test/fixtures/piece-fixture', import.meta.url)), dir, {
      recursive: true,
    });
  });
  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const ctx = (credentials: Record<string, string>): ConnectorContext<PieceConfig> =>
    ({
      connectionId: '018f0000-0000-7000-8000-000000000030',
      ingestRunId: '018f0000-0000-7000-8000-000000000031',
      config: { enabled: true },
      credentials,
      now: () => new Date().toISOString(),
      pieceStore: {},
    }) as unknown as ConnectorContext<PieceConfig>;

  /** The real subprocess, reached the way the engine reaches it. */
  const sandbox = {
    invoke: (_m: unknown, invocation: never, timeoutMs: number) =>
      invokePiece({
        piecesDir: root,
        name: '@activepieces/piece-fixture',
        version: '1.0.0',
        invocation,
        timeoutMs,
      }),
  };

  it('forwards nothing from a process holding every real secret', async () => {
    const planted = {
      DATABASE_URL: 'postgres://ocmgr:pw@db:5432/ocmgr',
      OCMGR_MASTER_KEYS: 'k1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
      SLACK_BOT_TOKEN: 'xoxb-token-value',
      POLAR_ACCESS_TOKEN: 'polar-token-value',
    };
    const saved = Object.fromEntries(Object.keys(planted).map((k) => [k, process.env[k]]));
    Object.assign(process.env, planted);
    try {
      const outcome = await invokeSinkAction(ctx({ apiKey: 'crm-credential-value' }), {
        sink: mapping,
        piece,
        action: mapping.sink.actions.upsert,
        tokens: { key: 'm1', fields: { ocmgr_member_id: 'm1' } },
        runtime: sandbox as never,
      });
      expect(outcome.status).toBe('ok');
      if (outcome.status !== 'ok') return;
      const env = outcome.response as Record<string, string>;
      expect(Object.keys(env).sort()).toEqual(['HOME', 'NODE_OPTIONS', 'PATH']);
      const serialised = JSON.stringify(env);
      for (const [name, value] of Object.entries(planted)) {
        expect(serialised).not.toContain(name);
        expect(serialised).not.toContain(value);
      }
      // The CRM credential reaches the piece over the invocation, per call —
      // never through the child's environment, which is where a leak would
      // outlive the call.
      expect(serialised).not.toContain('crm-credential-value');
    } finally {
      for (const [k, v] of Object.entries(saved))
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
  });

  it.each(['seconds', 'http-date', 'exception'] as const)(
    'preserves long vendor Retry-After delays from %s',
    async (kind) => {
      const outcome = await invokeSinkAction(ctx({ apiKey: 'k' }), {
        sink: mapping,
        piece,
        action: mapping.sink.actions.upsert,
        tokens: { key: 'm1', fields: {} },
        runtime: {
          invoke: async () => {
            if (kind === 'exception') throw new ConnectorRateLimitError(28800);
            return {
              ok: true,
              store: {},
              result: {
                status: 429,
                headers: {
                  'Retry-After':
                    kind === 'seconds' ? '28800' : new Date(Date.now() + 28800_000).toUTCString(),
                },
              },
            };
          },
        },
      });
      expect(outcome.status).toBe('retry');
      if (outcome.status !== 'retry') throw new Error('expected retry');
      expect(outcome.seconds).toBeGreaterThanOrEqual(28799);
      expect(outcome.seconds).toBeLessThanOrEqual(28800);
    },
  );

  it.each([400, 401, 403, 404, 500, 503])(
    'classifies a real subprocess HTTP %s failure without forwarding provider text',
    async (status) => {
      const outcome = await invokeSinkAction(ctx({ apiKey: 'crm-secret' }), {
        sink: mapping,
        piece,
        action: {
          ...mapping.sink.actions.upsert,
          action: 'httpFailure',
          body: { status, code: 'INVALID_FIELD' },
        },
        tokens: {},
        runtime: sandbox as never,
      });
      expect(outcome.status).toBe(status >= 500 ? 'retry' : 'skipped');
      expect(JSON.stringify(outcome)).not.toMatch(/SECRET|crm-secret|ada@example.com/);
      expect('reason' in outcome && outcome.reason).toContain(String(status));
      expect('reason' in outcome && outcome.reason).toContain('INVALID_FIELD');
    },
  );

  it('recognises a HubSpot validation refusal thrown by the subprocess without storing provider text', async () => {
    const outcome = await invokeSinkAction(ctx({ apiKey: 'crm-secret' }), {
      sink: { ...mapping, id: 'hubspot' },
      piece,
      action: {
        ...mapping.sink.actions.upsert,
        action: 'httpFailure',
        body: { status: 400, code: 'VALIDATION_ERROR' },
      },
      tokens: {},
      runtime: sandbox as never,
    });
    expect(outcome).toMatchObject({ status: 'skipped', code: 400, hubspotValidationError: true });
    expect(JSON.stringify(outcome)).not.toMatch(/SECRET|crm-secret|ada@example.com/);
  });

  it.each([
    { numErrors: 1, results: [], errors: [{ message: 'ada@example.com' }] },
    { results: [{ id: null }] },
    { results: [{}] },
  ])('does not record an incomplete batch as sent: %j', async (body) => {
    const outcome = await invokeSinkAction(ctx({ apiKey: 'k' }), {
      sink: mapping,
      piece,
      action: { ...mapping.sink.actions.upsert, ok_status: [207], far_id: '/body/results/0/id' },
      tokens: { key: 'm1', fields: {} },
      runtime: {
        invoke: async () => ({
          ok: true,
          store: {},
          result: {
            status: 207,
            body,
          },
        }),
      },
    });
    expect(outcome.status).toBe('skipped');
    expect(JSON.stringify(outcome)).not.toContain('ada@example.com');
  });

  it.each([
    { errors: [{ code: 'INVALID_FIELD', message: 'secret@example.com' }] },
    { results: [{ errors: [{ errorCode: 'INVALID_FIELD', message: 'secret@example.com' }] }] },
  ])('retains nested batch error codes without provider prose: %j', async (body) => {
    const outcome = await invokeSinkAction(ctx({ apiKey: 'k' }), {
      sink: mapping,
      piece,
      action: { ...mapping.sink.actions.upsert, ok_status: [207], far_id: '/body/results/0/id' },
      tokens: { key: 'm1', fields: {} },
      runtime: { invoke: async () => ({ ok: true, store: {}, result: { status: 207, body } }) },
    });
    expect(outcome).toMatchObject({
      status: 'skipped',
      code: 400,
      reason: '400 [INVALID_FIELD]: invalid request or property (batch response)',
    });
    expect(JSON.stringify(outcome)).not.toContain('secret@example.com');
  });

  it('keeps a capacity-limited sink write retryable with a local-worker explanation', async () => {
    const outcome = await invokeSinkAction(ctx({ apiKey: 'k' }), {
      sink: mapping,
      piece,
      action: mapping.sink.actions.upsert,
      tokens: { key: 'm1', fields: {} },
      runtime: { invoke: async () => ({ ok: false, error: 'capacity' }) },
    });
    expect(outcome).toMatchObject({
      status: 'retry',
      paced: true,
      seconds: expect.any(Number),
      reason: 'Piece worker is busy; processing will resume after capacity is available.',
    });
  });

  it.each([200, 207])('reads the far id from a wrapped HTTP %s success', async (status) => {
    const outcome = await invokeSinkAction(ctx({ apiKey: 'k' }), {
      sink: mapping,
      piece,
      action: {
        ...mapping.sink.actions.upsert,
        ok_status: [200, 207],
        far_id: '/body/results/0/id',
      },
      tokens: { key: 'm1', fields: {} },
      runtime: {
        invoke: async () => ({
          ok: true,
          store: {},
          result: {
            response: { status, body: { results: [{ id: 'remote-1' }] } },
            request: { body: 'sent-secret' },
          },
        }),
      },
    });
    expect(outcome).toMatchObject({ status: 'ok', farId: 'remote-1' });
    // One shape leaves here, whichever arrived: `verifySink` navigates `.body`
    // off this value, and the pinned action's `request` sibling — the body we
    // sent — is not something a caller should be handed.
    if (outcome.status !== 'ok') return;
    expect(outcome.response).toEqual({ status, body: { results: [{ id: 'remote-1' }] } });
    expect(JSON.stringify(outcome.response)).not.toContain('sent-secret');
  });

  it('retains safe codes from the pinned custom_api_call failure envelope', async () => {
    const outcome = await invokeSinkAction(ctx({ apiKey: 'k' }), {
      sink: mapping,
      piece,
      action: { ...mapping.sink.actions.upsert, action: 'custom_api_call' },
      tokens: { key: 'm1', fields: {} },
      runtime: {
        invoke: async (_m, invocation) => {
          expect(invocation.propsValue.failsafe).toBe(false);
          return {
            ok: true,
            store: {},
            result: {
              response: {
                status: 400,
                body: [{ errorCode: 'INVALID_FIELD', message: 'ada@example.com' }],
              },
              request: { body: 'secret' },
            },
          };
        },
      },
    });
    expect(outcome).toEqual({
      status: 'skipped',
      code: 400,
      reason: '400 [INVALID_FIELD]: invalid request or property',
    });
  });

  it('refuses to hand a credential to a piece the mapping is not for', async () => {
    await expect(
      invokeSinkAction(ctx({ apiKey: 'k' }), {
        sink: mapping,
        piece: { ...piece, piece: { ...piece.piece, name: '@activepieces/piece-other' } },
        action: mapping.sink.actions.upsert,
        tokens: { key: 'm1', fields: {} },
        runtime: sandbox as never,
      }),
    ).rejects.toThrow(/piece-other/);
  });
});

/**
 * The other half of the same question: what a piece is actually handed.
 *
 * Only an HTTP API takes a method, a URL and a body. Snowflake's `upsert_row`,
 * Postgres's `run-query` and S3's `upload-file` are typed actions with props of
 * their own. This walks the shipped catalogue rather than a fixture, so every
 * warehouse mapping is checked against its action's props instead of an HTTP
 * request the action would ignore.
 */
describe('safe vendor codes', () => {
  it('keeps known enum codes and drops arbitrary codes and prose', () => {
    expect(
      sinkReason(400, [{ errorCode: 'REQUIRED_FIELD_MISSING', message: 'secret@example.com' }]),
    ).toBe('400 [REQUIRED_FIELD_MISSING]: invalid request or property');
    expect(sinkReason(409, { category: 'CONFLICT', message: 'secret@example.com' })).toContain(
      '[CONFLICT]',
    );
    for (const code of ['secret@example.com', 'SECRET_TOKEN', 'VALIDATION_ERROR secret']) {
      expect(sinkReason(400, { code })).toBe('400: invalid request or property');
    }
  });
});

describe('what each action shape sends', () => {
  const ctx = {
    connectionId: '018f0000-0000-7000-8000-000000000030',
    ingestRunId: '018f0000-0000-7000-8000-000000000031',
    config: {
      enabled: true,
      database: 'COMMUNITY',
      spreadsheet_id: '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789',
    },
    credentials: {
      access_token: 'k',
      instance_url: 'https://tenant.my.salesforce.com',
      clientSecret: 'not-injected',
    },
    now: () => new Date().toISOString(),
    pieceStore: {},
  } as unknown as ConnectorContext<PieceConfig>;

  it('distinguishes an oversized Snowflake cleanup request from a lost response', async () => {
    const sink = sinkMappingById('snowflake');
    const action = sink.sink.actions.redact;
    if (!action) throw new Error('Missing Snowflake redact');
    const snowflake = {
      ...ctx,
      config: { ...ctx.config, account: 'test', warehouse: 'WH', role: 'TEST' },
      credentials: { programmaticAccessToken: 'test' },
    };
    const send = (stage: 'prepare' | 'decode') =>
      invokeSinkAction(snowflake, {
        sink,
        piece: pieceMapping('piece:snowflake'),
        action,
        tokens: { key: 'm1', fields: { member_id: 'm1' } },
        runtime: {
          invoke: async () => ({ ok: false, error: 'too_large', snowflake: { stage } }),
        },
      });
    expect(await send('prepare')).toMatchObject({ status: 'skipped', localIssue: 'size' });
    await expect(send('decode')).rejects.toThrow('too_large');
  });

  it.each(['postgres', 'snowflake'])(
    'requires individual affected-row evidence for %s',
    async (id) => {
      const sink = loadSinkCatalogue().byId.get(id) as SinkMapping;
      const send = (result: unknown, batched = false) =>
        invokeSinkAction(ctx, {
          sink,
          action: sink.sink.actions.upsert,
          piece: {
            id: sink.id,
            piece: {
              name: sink.sink.piece,
              version: sink.sink.version,
              auth_type: 'OAUTH2',
              auth_props: {},
              props: {},
            },
          } as unknown as PieceMapping,
          tokens: { key: 'm1', fields: { member_id: 'm1', name: 'Ada' } },
          ...(batched
            ? {
                rows: [
                  { member_id: 'm1', name: 'Ada' },
                  { member_id: 'm2', name: 'Jo' },
                ],
                deliveryIds: ['first', 'second'],
              }
            : {}),
          runtime: { invoke: async () => ({ ok: true, result, store: {} }) } as never,
        });
      const proof =
        id === 'postgres' ? [{ datum_written: 1 }] : { status: 200, body: { singleRow: true } };
      expect(await send(proof)).toHaveProperty('providerReceipt', id);
      expect(await send(proof, true)).not.toHaveProperty('providerReceipt');
      expect(await send({ status: 200 })).not.toHaveProperty('providerReceipt');
    },
  );
  const recorded = async (sink: SinkMapping, action: SinkAction) => {
    const sheet =
      sinkTransport(action) === 'sheet'
        ? fakeSheets({
            [sink.subject === 'organisation' ? 'ocmgr_organisations' : 'ocmgr_members']: [
              sheetHeader(sink),
            ],
          })
        : undefined;
    let seen: { name?: string; auth?: unknown; propsValue?: Record<string, unknown> } = {};
    await invokeSinkAction(ctx, {
      sink,
      piece: {
        id: sink.id,
        piece: {
          name: sink.sink.piece,
          version: sink.sink.version,
          auth_type: 'OAUTH2',
          auth_props: {},
          props: {},
        },
      } as unknown as PieceMapping,
      action,
      delivery: {
        id: 'delivery-1',
        sinkId: 'sink-1',
        sequence: 42,
        createdAt: '2026-09-14T12:00:00Z',
      },
      /*
       * The subject's own key column, because the warehouse adapters insist on
       * it: the conflict target of a Postgres upsert and the match column of a
       * Snowflake MERGE have to be *in* the row, and an organisation row is
       * keyed on `organisation_id`. A member-shaped fixture handed to an
       * organisation mapping is the same mistake the adapter exists to catch.
       */
      tokens:
        sink.subject === 'activity'
          ? {
              key: 'a1',
              fields: { activity_id: 'a1', member_id: 'm1', type: 'github.issue_opened' },
            }
          : sink.subject === 'organisation'
            ? { key: 'o1', survivor: 'o2', fields: { organisation_id: 'o1', name: 'Acme' } }
            : { key: 'm1', survivor: 'm2', fields: { member_id: 'm1', name: 'Ada' } },
      runtime: {
        invoke: async (_m: unknown, invocation: never) => {
          seen = invocation;
          if (sheet) return sheet.runtime.invoke(_m, invocation);
          return { ok: true, result: { status: 200, body: {} }, store: {} };
        },
      } as never,
    });
    return seen;
  };

  // Native adapters exercise the same invokeSinkAction entry point in amplitude.test.ts;
  // this matrix asserts the props handed to an Activepieces subprocess.
  const catalogue = [...loadSinkCatalogue().byId.values()].filter((m) => !m.sink.adapter);

  it.each(['salesforce', 'salesforce-accounts'])(
    '%s verifies the whole described object, including its lifecycle fields',
    (mappingId) => {
      const sink = catalogue.find((m) => m.id === mappingId) as SinkMapping;
      expect(sink.sink.properties_check).toMatchObject({
        records: '/body/fields',
        action: { method: 'GET', path: sink.sink.key_property_check?.path },
      });
      const fields = [
        ...sink.fields.map((field) => ({ name: field.to })),
        ...(sink.sink.merge_property ? [{ name: sink.sink.merge_property }] : []),
      ];
      const incomplete = sinkPropertyProblems(sink, {
        body: { fields: [{ name: sink.sink.key_property }] },
      });
      expect(incomplete.missing).toContain('OCMGR_Tags__c');
      if (mappingId === 'salesforce') expect(incomplete.missing).toContain('OCMGR_Merged_Into__c');
      expect(sinkPropertyProblems(sink, { body: { fields } })).toEqual({
        missing: [],
        mistyped: [],
      });
    },
  );

  it.each(['salesforce', 'salesforce-accounts'])(
    '%s sends the external ID only in the upsert URL',
    async (mappingId) => {
      const sink = catalogue.find((m) => m.id === mappingId) as SinkMapping;
      const keyField =
        mappingId === 'salesforce' ? 'OCMGR_Member_Id__c' : 'OCMGR_Organisation_Id__c';
      const originalFields = {
        [keyField]: 'fixture-id',
        [mappingId === 'salesforce' ? 'LastName' : 'Name']: 'Synthetic acceptance',
      };
      const result = await invokeSinkAction(ctx, {
        sink,
        piece: {
          id: sink.id,
          piece: {
            name: sink.sink.piece,
            version: sink.sink.version,
            auth_type: 'OAUTH2',
            auth_props: {},
            props: {},
          },
        } as unknown as PieceMapping,
        action: sink.sink.actions.upsert,
        tokens: { key: 'fixture-id', fields: originalFields },
        runtime: {
          invoke: async (_mapping, invocation) => {
            if (invocation.propsValue.method === 'GET')
              return { ok: true, result: { status: 200, body: { FirstName: null } }, store: {} };
            const body = (invocation.propsValue.body as { data: Record<string, unknown> }).data;
            expect(Object.keys(body).map((key) => key.toLowerCase())).not.toContain(
              keyField.toLowerCase(),
            );
            expect(invocation.propsValue.url).toEqual({
              url: `/services/data/v59.0/sobjects/${mappingId === 'salesforce' ? 'Contact' : 'Account'}/${sink.sink.key_property}/fixture-id`,
            });
            return { ok: true, result: { status: 201, body: { id: 'record-id' } }, store: {} };
          },
        },
      });
      expect(result).toMatchObject({ status: 'ok', farId: 'record-id' });
      expect(originalFields[keyField]).toBe('fixture-id');
    },
  );

  describe('Salesforce Contact names', () => {
    const sink = catalogue.find((m) => m.id === 'salesforce') as SinkMapping;
    const fields = { OCMGR_Member_Id__c: 'fixture', LastName: 'Ada Lovelace', Title: 'Engineer' };
    const path = '/services/data/v59.0/sobjects/Contact';
    const url = { url: `${path}/ocmgr_member_id__c/fixture` };
    async function send(...responses: { status: number; body?: unknown }[]) {
      const calls: unknown[] = [];
      const outcome = await invokeSinkAction(ctx, {
        sink,
        piece: salesforcePiece(sink),
        action: sink.sink.actions.upsert,
        tokens: { key: 'fixture', fields: { ...fields } },
        runtime: {
          invoke: async (_, invocation) => {
            calls.push(invocation.propsValue);
            const result = responses.shift();
            if (!result) throw new Error('unexpected Salesforce call');
            return { ok: true, result, store: {} };
          },
        },
      });
      return { calls, outcome };
    }
    it.each([
      [{ FirstName: 'Ada' }, true],
      [{}, true],
      [{ FirstName: null }, false],
      [{ FirstName: '' }, false],
    ] as const)('protects split names on lookup %j', async (body, protect) => {
      const { calls, outcome } = await send({ status: 200, body }, { status: 204 });
      expect(calls).toMatchObject([
        { method: 'GET', url, queryParams: { fields: 'FirstName' }, body_type: 'none' },
        { method: 'PATCH', url },
      ]);
      expect((calls[1] as { body: unknown }).body).toEqual({
        data: { Title: fields.Title, ...(protect ? {} : { LastName: fields.LastName }) },
      });
      expect(outcome).toEqual({
        status: 'ok',
        response: { status: 204 },
        ...(protect ? { omittedFields: ['LastName'] } : {}),
      });
    });
    it('creates with the unique key and full name only after a verified miss', async () => {
      const key = { name: 'OCMGR_Member_Id__c', unique: true, externalId: true, type: 'string' };
      const { calls, outcome } = await send(
        { status: 404 },
        { status: 200, body: { fields: [key] } },
        { status: 201, body: { id: 'new' } },
      );
      expect(calls).toMatchObject([
        { method: 'GET', url },
        { method: 'GET', url: { url: `${path}/describe` } },
        { method: 'POST', url: { url: path }, body: { data: fields } },
      ]);
      expect(outcome).toMatchObject({ status: 'ok', farId: 'new' });
    });
    it.each([403, 429, 500])('does not write after a %s lookup', async (status) => {
      const { calls, outcome } = await send({ status });
      expect(calls).toHaveLength(1);
      expect(outcome.status).toBe(status === 403 ? 'skipped' : 'retry');
    });
    it('retries when the create loses a race to a concurrent insert', async () => {
      const key = { name: 'OCMGR_Member_Id__c', unique: true, externalId: true, type: 'string' };
      const { calls, outcome } = await send(
        { status: 404 },
        { status: 200, body: { fields: [key] } },
        { status: 400, body: [{ errorCode: 'DUPLICATE_VALUE' }] },
      );
      expect(calls).toHaveLength(3);
      expect(outcome).toMatchObject({ status: 'retry', seconds: 5 });
    });
    it('does not create with a missing external ID field', async () => {
      const { calls, outcome } = await send({ status: 404 }, { status: 200, body: { fields: [] } });
      expect(calls).toHaveLength(2);
      expect(outcome.status).toBe('skipped');
    });
  });

  it.each([
    ['cleared', { externalId: true, unique: true, type: 'string' }, 'ok'],
    ['removed', undefined, 'skipped'],
    ['no longer an external ID', { externalId: false, unique: true, type: 'string' }, 'skipped'],
    ['no longer unique', { externalId: true, unique: false, type: 'string' }, 'skipped'],
  ] as const)(
    'a Salesforce dissolution whose lookup 404s, with a key field that is %s',
    async (_state, keyField, expected) => {
      const sink = catalogue.find((m) => m.id === 'salesforce-accounts') as SinkMapping;
      const urls: unknown[] = [];
      const result = await invokeSinkAction(ctx, {
        sink,
        piece: salesforcePiece(sink),
        action: sink.sink.actions.dissolve as SinkAction,
        tokens: {
          key: 'original-org-id',
          fields: { OCMGR_Organisation_Id__c: '', OCMGR_Community_Members__c: 0 },
        },
        runtime: {
          invoke: async (_mapping, invocation) => {
            const url = (invocation.propsValue.url as { url: string }).url;
            urls.push(url);
            expect(invocation.propsValue.method).toBe('GET');
            return url.endsWith('/describe')
              ? {
                  ok: true,
                  result: {
                    status: 200,
                    body: {
                      fields: keyField
                        ? [{ name: 'OCMGR_Organisation_Id__c', ...keyField }]
                        : [{ name: 'Name', type: 'string' }],
                    },
                  },
                  store: {},
                }
              : { ok: true, result: { status: 404, body: {} }, store: {} };
          },
        },
      });
      expect(urls).toEqual([
        '/services/data/v59.0/sobjects/Account/ocmgr_organisation_id__c/original-org-id',
        '/services/data/v59.0/sobjects/Account/describe',
      ]);
      expect(result.status).toBe(expected);
      if (expected === 'skipped') expect(result).toMatchObject({ code: 404, repairable: true });
    },
  );

  it.each([
    [403, 'skipped'],
    [503, 'retry'],
  ] as const)(
    'a Salesforce dissolution keeps a %s from the describe that follows a 404',
    async (status, expected) => {
      const sink = catalogue.find((m) => m.id === 'salesforce-accounts') as SinkMapping;
      const result = await invokeSinkAction(ctx, {
        sink,
        piece: salesforcePiece(sink),
        action: sink.sink.actions.dissolve as SinkAction,
        tokens: { key: 'original-org-id', fields: { OCMGR_Organisation_Id__c: '' } },
        runtime: {
          invoke: async (_mapping, invocation) => ({
            ok: true,
            result: {
              status: (invocation.propsValue.url as { url: string }).url.endsWith('/describe')
                ? status
                : 404,
              body: {},
            },
            store: {},
          }),
        },
      });
      expect(result.status).toBe(expected);
      expect(result).not.toHaveProperty('repairable');
    },
  );

  it.each(['found', 'cleared', 'forbidden', 'retry', 'invalid-id'] as const)(
    'Salesforce dissolution handles an external-ID lookup that is %s',
    async (state) => {
      const sink = catalogue.find((m) => m.id === 'salesforce-accounts') as SinkMapping;
      const methods: unknown[] = [];
      const result = await invokeSinkAction(ctx, {
        sink,
        piece: {
          id: sink.id,
          piece: {
            name: sink.sink.piece,
            version: sink.sink.version,
            auth_type: 'OAUTH2',
            auth_props: {},
            props: {},
          },
        } as unknown as PieceMapping,
        action: sink.sink.actions.dissolve as SinkAction,
        tokens: {
          key: 'original-org-id',
          fields: { OCMGR_Organisation_Id__c: '', OCMGR_Community_Members__c: 0 },
        },
        runtime: {
          invoke: async (_mapping, invocation) => {
            const props = invocation.propsValue;
            if ((props.url as { url: string }).url.endsWith('/describe'))
              return {
                ok: true,
                result: {
                  status: 200,
                  body: {
                    fields: [
                      {
                        name: 'OCMGR_Organisation_Id__c',
                        externalId: true,
                        unique: true,
                        type: 'string',
                      },
                    ],
                  },
                },
                store: {},
              };
            methods.push(props.method);
            if (props.method === 'GET') {
              expect(props.url).toEqual({
                url: '/services/data/v59.0/sobjects/Account/ocmgr_organisation_id__c/original-org-id',
              });
              expect(props.body_type).toBe('none');
              const status =
                state === 'cleared'
                  ? 404
                  : state === 'forbidden'
                    ? 403
                    : state === 'retry'
                      ? 503
                      : 200;
              return {
                ok: true,
                result: {
                  status,
                  body: {
                    Id: state === 'invalid-id' ? 'https://evil.invalid' : '001000000000001AAA',
                  },
                },
                store: {},
              };
            }
            expect(state).toBe('found');
            expect(props.url).toEqual({
              url: '/services/data/v59.0/sobjects/Account/001000000000001AAA',
            });
            expect(props.body).toEqual({
              data: { OCMGR_Organisation_Id__c: '', OCMGR_Community_Members__c: 0 },
            });
            return { ok: true, result: { status: 204 }, store: {} };
          },
        },
      });
      expect(methods).toEqual(state === 'found' ? ['GET', 'PATCH'] : ['GET']);
      expect(result.status).toBe(
        state === 'found' || state === 'cleared' ? 'ok' : state === 'retry' ? 'retry' : 'skipped',
      );
      if (state === 'found') expect(result).toMatchObject({ farId: '001000000000001AAA' });
      expect(JSON.stringify(result)).not.toContain('evil.invalid');
    },
  );

  it.each(['hubspot', 'salesforce'])(
    '%s keeps unique records addressable across merge, split and erasure',
    async (id) => {
      const sink = catalogue.find((m) => m.id === id) as SinkMapping;
      const records = new Map<string, Record<string, unknown>>();
      const piece = {
        id,
        piece: {
          name: sink.sink.piece,
          version: sink.sink.version,
          auth_type: 'OAUTH2',
          auth_props: {},
          props: {},
        },
      } as unknown as PieceMapping;
      const send = async (action: 'upsert' | 'merge' | 'redact', key: string, name = 'Ada') => {
        const fields =
          action === 'redact'
            ? redactSinkFields(sink, key)
            : applySinkFields(sink, { member_id: key, name }, { includePersonalData: false });
        const result = await invokeSinkAction(ctx, {
          sink,
          piece,
          action: sink.sink.actions[action] as SinkAction,
          tokens: { key, fields, survivor: 'survivor' },
          runtime: {
            invoke: async (_m, invocation) => {
              if (id === 'salesforce' && invocation.propsValue.method === 'GET') {
                expect(action).toBe('upsert');
                return { ok: true, result: { status: 200, body: { FirstName: null } }, store: {} };
              }
              const body = (invocation.propsValue.body as { data: Record<string, unknown> }).data;
              const props =
                id === 'hubspot'
                  ? ((body.inputs as { properties: Record<string, unknown> }[])[0]
                      ?.properties as Record<string, unknown>)
                  : body;
              // Salesforce's external-ID PATCH rejects the key in the body;
              // the URL supplies it. HubSpot's batch API requires it in props.
              if (id === 'salesforce') {
                expect(props).not.toHaveProperty('OCMGR_Member_Id__c');
                expect(invocation.propsValue.url).toEqual({
                  url: `/services/data/v59.0/sobjects/Contact/ocmgr_member_id__c/${key}`,
                });
              } else expect(props.ocmgr_member_id).toBe(key);
              if (id === 'salesforce' && action !== 'merge') expect(props.LastName).toBeTruthy();
              if (id === 'salesforce' && action === 'redact')
                expect(props.OCMGR_Activity_90d__c).toBeNull();
              records.set(key, { ...records.get(key), ...props });
              return {
                ok: true,
                result: { status: 200, body: { results: [{ id: key }] } },
                store: {},
              };
            },
          },
        });
        expect(result.status).toBe('ok');
      };
      await send('upsert', 'loser');
      await send('upsert', 'survivor');
      await send('merge', 'loser');
      await send('upsert', 'survivor', 'Updated');
      expect(records.size).toBe(2);
      expect(records.get('loser')?.[sink.sink.merge_property as string]).toBe('survivor');
      await send('upsert', 'loser', 'Split again');
      expect(records.get('loser')?.[sink.sink.merge_property as string]).toBe('');
      await send('redact', 'loser');
      expect(JSON.stringify(records.get('loser'))).not.toMatch(/Ada|Split again/);
    },
  );

  it('rejects SQL identifiers that would change the statement, and isolates concurrent S3 writes', () => {
    expect(() =>
      warehouseSinkProps(
        '@activepieces/piece-postgres',
        { table: 'members; DROP TABLE members' },
        { columns: { member_id: 'm' }, conflict_target: 'member_id' },
      ),
    ).toThrow('identifiers');
    expect(() =>
      warehouseSinkProps(
        '@activepieces/piece-snowflake',
        { database: 'DB' },
        {
          match_column: 'member_id',
          table_column_values: { member_id: 'm', 'name; drop table x': 'x' },
        },
      ),
    ).toThrow('identifiers');
    const metadata = { id: 'one', sinkId: 's1', sequence: 1, createdAt: '2026-09-14T00:00:00Z' };
    expect(() =>
      warehouseSinkProps(
        '@activepieces/piece-amazon-s3',
        { prefix: 'ocmgr/' },
        { line: { member_id: 'a' } },
        metadata,
      ),
    ).toThrow('Invalid S3 sink prefix');
    const a = warehouseSinkProps(
      '@activepieces/piece-amazon-s3',
      {},
      { line: { member_id: 'a' } },
      metadata,
    );
    expect(
      warehouseSinkProps(
        '@activepieces/piece-amazon-s3',
        {},
        { line: { member_id: 'a' } },
        metadata,
      ),
    ).toEqual(a);
    const b = warehouseSinkProps(
      '@activepieces/piece-amazon-s3',
      {},
      { line: { member_id: 'b' } },
      { ...metadata, id: 'two', sequence: 2 },
    );
    expect(a.fileName).not.toBe(b.fileName);
  });
  it('sends organisation rows to the organisations table on a shared connection', () => {
    // One `piece:postgres` / `piece:snowflake` connection serves both subjects;
    // organisation rows need their own default table.
    const pg = (key: string, config: Record<string, unknown> = {}) =>
      String(
        warehouseSinkProps('@activepieces/piece-postgres', config, {
          columns: { [key]: 'x' },
          conflict_target: key,
        }).query,
      );
    expect(pg('member_id')).toContain('"public"."ocmgr_members"');
    expect(pg('organisation_id')).toContain('"public"."ocmgr_organisations"');
    expect(pg('organisation_id', { table: 'companies' })).toContain('"public"."companies"');
    const sf = (key: string) =>
      warehouseSinkProps(
        '@activepieces/piece-snowflake',
        { database: 'DB' },
        { match_column: key, table_column_values: { [key]: 'x' } },
      ).table;
    expect(sf('member_id')).toBe('"DB"."PUBLIC"."OCMGR_MEMBERS"');
    expect(sf('organisation_id')).toBe('"DB"."PUBLIC"."OCMGR_ORGANISATIONS"');
  });
  it('sends organisation rows to the organisations table with the config a delivery is given', () => {
    // A delivery's config is the stored row parsed by `pieceConfigSchema`, and
    // the reviewed mapping's `table` default fills it: `table` is never absent
    // in production. An `undefined` check alone would send organisation rows
    // to the members table.
    const config = pieceConfigSchema(pieceMapping('piece:postgres')).parse({
      connector: 'piece:postgres',
      host: 'db.example.com',
      database: 'analytics',
    });
    expect(config.table).toBe('ocmgr_members');
    const pg = (key: string, overrides: Record<string, unknown> = {}) =>
      String(
        warehouseSinkProps(
          '@activepieces/piece-postgres',
          { ...config, ...overrides },
          { columns: { [key]: 'x' }, conflict_target: key },
        ).query,
      );
    expect(pg('member_id')).toContain('"public"."ocmgr_members"');
    expect(pg('organisation_id')).toContain('"public"."ocmgr_organisations"');
    expect(pg('organisation_id', { table: 'companies' })).toContain('"public"."companies"');
    expect(pg('member_id', { table: 'people' })).toContain('"public"."people"');
    const snowflake = pieceConfigSchema(pieceMapping('piece:snowflake')).parse({
      connector: 'piece:snowflake',
      account: 'acme-xy12345',
      database: 'DB',
      warehouse: 'COMPUTE_WH',
    });
    expect(snowflake.table).toBe('OCMGR_MEMBERS');
    expect(
      warehouseSinkProps('@activepieces/piece-snowflake', snowflake, {
        match_column: 'organisation_id',
        table_column_values: { organisation_id: 'x' },
      }).table,
    ).toBe('"DB"."PUBLIC"."OCMGR_ORGANISATIONS"');
  });
  /*
   * Each subject has its own table key. A shared table would send organisation
   * rows to the members table, where ON CONFLICT (organisation_id) would fail.
   * A connection that would write both subjects to one table is refused with
   * the repair.
   */
  it('takes an organisation row to the connection’s organisations_table (E-L4)', () => {
    const postgres = pieceConfigSchema(pieceMapping('piece:postgres')).parse({
      connector: 'piece:postgres',
      host: 'db.example.com',
      database: 'analytics',
      table: 'community_members',
      organisations_table: 'community_companies',
    });
    const pg = (key: string) =>
      String(
        warehouseSinkProps('@activepieces/piece-postgres', postgres, {
          columns: { [key]: 'x' },
          conflict_target: key,
        }).query,
      );
    expect(pg('member_id')).toContain('"public"."community_members"');
    expect(pg('organisation_id')).toContain('"public"."community_companies"');
    const snowflake = pieceConfigSchema(pieceMapping('piece:snowflake')).parse({
      connector: 'piece:snowflake',
      account: 'acme-xy12345',
      database: 'DB',
      warehouse: 'COMPUTE_WH',
      table: 'COMMUNITY_MEMBERS',
      organisations_table: 'COMMUNITY_COMPANIES',
    });
    const sf = (key: string) =>
      warehouseSinkProps('@activepieces/piece-snowflake', snowflake, {
        match_column: key,
        table_column_values: { [key]: 'x' },
      }).table;
    expect(sf('member_id')).toBe('"DB"."PUBLIC"."COMMUNITY_MEMBERS"');
    expect(sf('organisation_id')).toBe('"DB"."PUBLIC"."COMMUNITY_COMPANIES"');
  });
  it('refuses a connection that would write members and organisations to one table (E-L4)', () => {
    const config = { table: 'community_members', host: 'db.example.com', database: 'analytics' };
    const refusal = () =>
      validateWarehouseSinkConfig('@activepieces/piece-postgres', config, 'conn-1', [
        'member',
        'organisation',
      ]);
    expect(refusal).toThrow(PieceCredentialError);
    expect(refusal).toThrow(/community_members/);
    expect(refusal).toThrow(/ocmgr connection update conn-1 --config '\{"organisations_table":/);
    // Either subject alone is fine: a connection only an organisation sink uses
    // may name its table in `table`.
    for (const subjects of [['member'], ['organisation']] as const)
      expect(() =>
        validateWarehouseSinkConfig('@activepieces/piece-postgres', config, 'conn-1', subjects),
      ).not.toThrow();
    // The defaults never collide, and neither does a named organisations table.
    expect(() =>
      validateWarehouseSinkConfig('@activepieces/piece-postgres', {}, 'conn-1', [
        'member',
        'organisation',
      ]),
    ).not.toThrow();
    expect(() =>
      validateWarehouseSinkConfig(
        '@activepieces/piece-postgres',
        { ...config, organisations_table: 'companies' },
        'conn-1',
        ['member', 'organisation'],
      ),
    ).not.toThrow();
    // Snowflake folds unquoted names to upper case, so case does not separate them.
    expect(() =>
      validateWarehouseSinkConfig(
        '@activepieces/piece-snowflake',
        { database: 'DB', table: 'members', organisations_table: 'MEMBERS' },
        'conn-2',
        ['member', 'organisation'],
      ),
    ).toThrow(PieceCredentialError);
  });
  it('found the shipped mappings', () => {
    expect(catalogue.length).toBeGreaterThanOrEqual(1);
  });

  /*
   * Every Salesforce action in the pinned bundle builds its URL from
   * `auth.data.instance_url`. A connection missing it needs reconnecting;
   * no migration can invent it. The failure must name that repair, because
   * `classifyError` would report a `ZodError` from `.parse` as an internal error.
   */
  it.each([
    ['nothing stored', undefined],
    ['a host outside salesforce.com', 'https://x.my.salesforce.com.evil.test'],
    ['plain http', 'http://tenant.my.salesforce.com'],
  ])(
    'refuses a Salesforce connection with %s, naming the call that fixes it',
    async (_why, url) => {
      const sink = catalogue.find((m) => m.id === 'salesforce') as SinkMapping;
      const broken = {
        ...ctx,
        credentials: { access_token: 'k', ...(url === undefined ? {} : { instance_url: url }) },
      } as unknown as ConnectorContext<PieceConfig>;
      const failure = await invokeSinkAction(broken, {
        sink,
        piece: {
          id: sink.id,
          piece: {
            name: sink.sink.piece,
            version: sink.sink.version,
            auth_type: 'OAUTH2',
            auth_props: {},
            props: {},
          },
        } as unknown as PieceMapping,
        action: sink.sink.actions.upsert,
        delivery: { id: 'd', sinkId: 's', sequence: 1, createdAt: '2026-09-14T12:00:00Z' },
        tokens: { key: 'm1', fields: { member_id: 'm1' } },
        runtime: {
          invoke: async () => {
            throw new Error('the piece must not be reached without an endpoint');
          },
        } as never,
      }).then(
        () => undefined,
        (err: unknown) => err,
      );
      expect(failure).toBeInstanceOf(PieceCredentialError);
      expect((failure as Error).message).toContain('ocmgr connection connect');
    },
  );

  it.each(catalogue.map((m) => [m.id, m] as const))('%s: upsert', async (_id, sink) => {
    const action = sink.sink.actions.upsert;
    const seen = await recorded(sink, action);
    expect(seen.name).toBe(action.action);
    if (sink.id === 'salesforce')
      expect(seen.auth).toEqual({
        access_token: 'k',
        token_type: 'Bearer',
        data: { instance_url: 'https://tenant.my.salesforce.com' },
      });
    const props = seen.propsValue as Record<string, unknown>;
    if (sinkTransport(action) === 'sheet') {
      // The host composes Sheets requests; what reaches the piece is its own
      // custom_api_call, on a path under the configured spreadsheet.
      expect(seen.name).toBe('custom_api_call');
      expect((props.url as { url: string }).url).toMatch(
        /^\/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789\/values/,
      );
    } else if (sinkTransport(action) === 'http') {
      expect(props.url, 'an HTTP action gets a URL').toMatchObject({ url: expect.any(String) });
      expect(props.method).toBe(action.method);
    } else {
      // The body *is* the props. A `url` here would be a prop the action does
      // not have, which is a call that succeeds and writes nothing.
      expect(props.url, 'a typed action must not be handed HTTP props').toBeUndefined();
      expect(props.method).toBeUndefined();
      if (sink.id === 'postgres') {
        expect(props.query).toContain('INSERT INTO "public"."ocmgr_members"');
        expect(props.query).toContain('ON CONFLICT ("member_id") DO UPDATE');
        expect(props.query).toContain('RETURNING 1 AS datum_written');
        expect(props.args).toEqual(['m1', 'Ada']);
        expect(props.query).not.toContain('Ada');
      } else if (sink.id === 'snowflake') {
        expect(props.table).toBe('"COMMUNITY"."PUBLIC"."OCMGR_MEMBERS"');
        expect(props.match_column).toBe('"MEMBER_ID"');
        expect(props.table_column_values).toEqual({ '"MEMBER_ID"': 'm1', '"NAME"': 'Ada' });
      } else if (sink.id === 's3') {
        expect(props.fileName).toBe('ocmgr/sink=sink-1/dt=2026-09-14/delivery-1.jsonl.gz');
        expect(props).not.toHaveProperty('acl');
        const decoded = gunzipSync(
          Buffer.from((props.file as { ocmgr_base64: string }).ocmgr_base64, 'base64'),
        ).toString();
        expect(JSON.parse(decoded)).toEqual({
          member_id: 'm1',
          name: 'Ada',
          delivery_sequence: 42,
        });
        expect(decoded.endsWith('\n')).toBe(true);
      }
    }
  });

  it.each(
    catalogue.flatMap((m) =>
      m.sink.actions.redact === undefined ? [] : [[m.id, m, m.sink.actions.redact] as const],
    ),
  )('%s: redact goes to the same kind of surface', async (_id, sink, action) => {
    const seen = await recorded(sink, action);
    const props = seen.propsValue as Record<string, unknown>;
    expect(seen.name).toBe(action.action);
    expect(props.url === undefined).toBe(sinkTransport(action) === 'props');
  });
});

it.each(['snowflake', 's3'])(
  '%s marks only the retired key and sends no profile or survivor',
  (id) => {
    const sink = sinkMappingById(id);
    const fields = { ...retiredWarehouseFields(sink, 'retired'), version: 'event' };
    const body = fillSinkTokens(sink.sink.actions.merge?.body, {
      fields,
      key_property: 'member_id',
    }) as Record<string, unknown>;
    const delivery = {
      id: '018f0000-0000-7000-8000-000000000030',
      sinkId: 'sink',
      sequence: 42,
      createdAt: '2026-12-14T12:00:00Z',
    };
    const props = warehouseSinkProps(sink.sink.piece, { database: 'DB' }, body, delivery);
    if (id === 'snowflake') {
      const query = snowflakeStatement(props);
      expect(query.statement).toContain('ON t."MEMBER_ID" = s."MEMBER_ID"');
      expect(query.statement).toContain('t."MERGED" = s."MERGED"');
      expect(props.table_column_values).toMatchObject({
        '"MEMBER_ID"': 'retired',
        '"MERGED"': true,
        '"REDACTED"': false,
        '"EMAIL"': null,
      });
      expect(Object.values(query.bindings)).toContainEqual({ type: 'BOOLEAN', value: 'true' });
    } else {
      expect(props.fileName).toBe(
        'ocmgr/sink=sink/dt=2026-12-14/018f0000-0000-7000-8000-000000000030.jsonl.gz',
      );
      const line = gunzipSync(
        Buffer.from((props.file as { ocmgr_base64: string }).ocmgr_base64, 'base64'),
      ).toString();
      expect(JSON.parse(line)).toEqual({ ...fields, delivery_sequence: 42 });
    }
  },
);
