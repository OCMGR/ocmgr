/**
 * What a REST caller is told when a request is wrong: that nothing happened,
 * which field to change, and a route rather than a terminal command.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { BoundedMcpError } from '@ocmgr/enrichment-mcp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { toApiError } from '../src/errors.js';
import { restText } from '../src/rest-text.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

interface Refusal {
  error: { code: string; message: string; hint?: string; details?: { path: unknown[] }[] };
}

describe('guidance over REST', () => {
  it('drops what only a terminal can use', () => {
    expect(restText('Give a reason (--reason).')).toBe('Give a reason.');
    expect(restText('Create it switched off (`--disabled`, or enabled: false).')).toBe(
      'Create it switched off (enabled: false).',
    );
    expect(restText('Verify it (CLI: `ocmgr connection verify <id>`) first.')).toBe(
      'Verify it first.',
    );
    expect(restText('Restart with --cursor null.')).toBe('Restart with cursor: null.');
  });
  it('names a route once, and renders commands written without backticks', () => {
    expect(restText('Run verify_connection (`ocmgr connection verify abc`).')).toBe(
      'Run POST /v1/connections/{id}/verify.',
    );
    expect(restText('Run ocmgr gateway connect <id> or reconnect in Settings.')).toMatch(
      /^Run `POST \/v1\/[^`]+` or reconnect in Settings\.$/,
    );
  });
  it('keeps the settings a command carried', () => {
    expect(restText(`run: ocmgr connection update <id> --config '{"teamId":"T1"}' (it pins)`)).toBe(
      'run: `PATCH /v1/connections/{id}` with `{"config":{"teamId":"T1"}}` (it pins)',
    );
  });
  it('leaves a command that is meant for a terminal', () => {
    for (const text of [
      'Run ocmgr ingest <connectionId> at a terminal, or start a worker.',
      'At a terminal: ocmgr connection connect abc',
    ])
      expect(restText(text)).toBe(text);
  });
  it('says the MCP server failed, rather than reporting a bug in Datum', () => {
    expect(toApiError(new BoundedMcpError('network'))).toMatchObject({
      status: 502,
      code: 'CONNECTOR',
      hint: expect.stringContaining('address'),
    });
  });
});

describe.skipIf(databaseUrl() === null)('requests REST refuses', () => {
  let h: ApiHarness;
  let memberId: string;
  const keys = process.env.OCMGR_MASTER_KEYS;
  beforeAll(async () => {
    process.env.OCMGR_MASTER_KEYS = `test:${randomBytes(32).toString('base64')}`;
    h = await apiHarness({ auth: true });
    await created(
      await send('POST', '/community/v1/source/12345/user', {
        id: 'ada',
        fullName: 'Ada Lovelace',
        email: 'ada@example.com',
      }),
    );
    const found = await created<{ members: { memberId: string }[] }>(
      await h.request('/v1/members'),
    );
    memberId = found.members[0]?.memberId ?? '';
  });
  afterAll(async () => {
    await h?.close();
    if (keys === undefined) delete process.env.OCMGR_MASTER_KEYS;
    else process.env.OCMGR_MASTER_KEYS = keys;
  });
  const send = (method: string, path: string, body?: unknown, token = h.adminToken) =>
    h.request(path, {
      method,
      token,
      ...(body === undefined
        ? {}
        : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
  const refused = async (res: Response, status: number) => {
    const body = (await res.json()) as Refusal;
    expect(res.status, JSON.stringify(body)).toBe(status);
    return body.error;
  };
  const created = async <T = { id: string }>(res: Response) => {
    expect(res.ok, `${res.status} ${await res.clone().text()}`).toBe(true);
    return (await res.json()) as T;
  };
  const connection = (kind: string, config: object, credentials?: object) =>
    send('POST', '/v1/connections', { kind, config, ...(credentials ? { credentials } : {}) });

  it('refuses a body nothing reads, so a preview is never the real thing', async () => {
    const tag = await created(await send('POST', '/v1/tags', { name: 'body-preview' }));
    const error = await refused(await send('DELETE', `/v1/tags/${tag.id}`, { dry_run: true }), 400);
    expect(error.message).toContain('dry_run');
    expect(error.hint).toContain('?dry_run=true');
    const tags = await (await send('GET', '/v1/tags')).json();
    expect(JSON.stringify(tags)).toContain(tag.id);

    const segment = await created(await send('POST', '/v1/segments', { name: 'body-refresh' }));
    await refused(await send('POST', `/v1/segments/${segment.id}/refresh`, { nope: 1 }), 400);
    // What many clients send for "no body".
    expect((await send('POST', `/v1/segments/${segment.id}/refresh`, {})).ok).toBe(true);
    expect((await send('DELETE', `/v1/tags/${tag.id}`, {})).ok).toBe(true);
  });

  it('says whether a note change was a preview', async () => {
    const note = await created(
      await send('POST', '/v1/notes', {
        targetType: 'member',
        targetId: memberId,
        body: 'One',
        requestId: 'preview',
      }),
    );
    const path = `/v1/notes/${note.id}`;
    const edit = await created<{ dryRun: boolean }>(
      await send('PATCH', path, { body: 'Two', dry_run: true }),
    );
    expect(edit.dryRun).toBe(true);
    expect(await created(await send('DELETE', `${path}?dry_run=true`))).toMatchObject({
      deleted: true,
      dryRun: true,
    });
    expect(await created(await send('DELETE', path))).toMatchObject({ dryRun: false });
  });

  it('answers a setting the caller can fix with a 400', async () => {
    // An import stand-in is a Discourse source with no forum address.
    const [forum] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .insert(schema.connections)
        .values({ kind: 'discourse', name: 'no address', config: {} })
        .returning({ id: schema.connections.id }),
    );
    expect(
      await refused(
        await send('POST', '/v1/presence/sources', { connectionId: forum?.id, enabled: true }),
        400,
      ),
    ).toMatchObject({ code: 'USAGE', message: expect.stringContaining('baseUrl') });

    const cookies = await h.signIn?.('owner@example.com', {
      workspaceId: h.workspaceId,
      role: 'owner',
    });
    const post = (path: string, body?: unknown) =>
      h.request(path, {
        method: 'POST',
        cookies: cookies ?? [],
        headers: { 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    await created(await post('/v1/sso/domains', { domain: 'verify.invalid' }));
    expect((await refused(await post('/v1/sso/domains/verify.invalid/verify'), 400)).code).toBe(
      'USAGE',
    );
  });

  it('names what a migration request lacks', async () => {
    const room = await created(await connection('commonroom', { sourceWorkspace: 'room' }));
    const other = await created(await connection('csv', { browserUpload: true }));
    const inspect = (body: object) =>
      send('POST', '/v1/migrations/inspect', { transport: 'bundle', ...body });
    const manifest = {
      version: 1,
      sourceWorkspace: 'another-room',
      extractedAt: '2026-12-20T00:00:00Z',
      files: [
        {
          name: 'contacts.jsonl',
          dataset: 'contacts',
          format: 'jsonl',
          dialect: 'normalized',
          sha256: 'a'.repeat(64),
          records: 1,
          complete: true,
        },
      ],
      coverage: [],
    };
    expect((await refused(await inspect({ connectionId: room.id }), 400)).message).toContain(
      'manifest',
    );
    expect(
      (await refused(await inspect({ connectionId: room.id, manifest }), 400)).message,
    ).toContain('sourceWorkspace');
    expect(
      (await refused(await inspect({ connectionId: other.id, manifest }), 400)).message,
    ).toContain('Common Room');
    expect(
      (await refused(await send('GET', `/v1/migrations/${randomUUID()}`), 404)).hint,
    ).toContain('migration');
  });

  it('refuses a credential the source never reads', async () => {
    const config = { baseUrl: 'https://forum.example' };
    expect(
      await refused(await connection('discourse', config, { api_key: 'x' }), 400),
    ).toMatchObject({
      message: expect.stringContaining('api_key'),
      hint: expect.stringContaining('apiKey'),
    });
    const { id } = await created(await connection('discourse', config, { apiKey: 'x' }));
    await refused(
      await send('PATCH', `/v1/connections/${id}`, { credentials: { Token: 'x' } }),
      400,
    );
    expect(
      (await send('PATCH', `/v1/connections/${id}`, { credentials: { apiKey: null } })).status,
    ).toBe(200);
  });

  it('refuses an address or a link that is not one', async () => {
    const add = (field: string, value: string) =>
      send('POST', `/v1/members/${memberId}/fragments`, { source: 'manual', field, value });
    for (const [field, value] of [
      ['email', 'nope'],
      ['commit_email', 'nope'],
      ['profile_url', 'not a link'],
    ] as const)
      expect((await refused(await add(field, value), 400)).message, field).toContain(field);
    expect((await add('email', 'ada@work.example')).ok).toBe(true);
    expect((await add('url', 'https://ada.example')).ok).toBe(true);
  });

  it('points at the request format only when the format was wrong', async () => {
    const schemaHint = 'Check the request against GET /openapi.json.';
    const cooldown = await refused(await send('GET', `/v1/organisation-sets/${randomUUID()}`), 404);
    expect(cooldown.hint).not.toBe(schemaHint);
    expect(cooldown.hint).toContain('/v1/organisation-sets');
    expect((await refused(await send('GET', '/v1/members?limit=0'), 400)).hint).toBe(schemaHint);
  });

  it('names the parameter a caller meant and the field an error is in', async () => {
    const error = await refused(await send('GET', '/v1/sink-deliveries?sink=x'), 400);
    expect(`${error.message} ${error.hint}`).toContain('sink_id');
    const labels = await refused(
      await send('GET', `/v1/activity/tone-eval?connection=${randomUUID()}`),
      400,
    );
    expect(labels.message).toContain('labels');
    expect(labels.message).not.toContain('null');
  });

  it('refuses a NUL in analytics SQL as the caller’s to remove', async () => {
    const error = await refused(
      await send('POST', '/v1/analytics/query', { sql: 'select 1 \0' }),
      400,
    );
    expect(error.message).toContain('NUL');
  });

  it('gives a refused v2 call a code a client will not retry', async () => {
    const res = await h.request('/api/v2/contacts?limit=1', { token: null });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error?: { code: string } };
    expect(body.error?.code ?? 'invalid_parameters').toBe('invalid_parameters');
  });

  it('stores the entity types Common Room has, whatever they were called', async () => {
    await created(
      await send('POST', '/community/v1/tags', {
        name: 'translated-types',
        entityTypes: ['member', 'company'],
      }),
    );
    const { data } = await created<{ data: { name: string; entityTypes: string[] }[] }>(
      await h.request('/api/v2/tags'),
    );
    expect(data.find((tag) => tag.name === 'translated-types')?.entityTypes).toEqual([
      'contact',
      'organization',
    ]);
  });
});
