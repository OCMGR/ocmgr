/**
 * `/v1/sinks` (ADR 0031): the scope at the door, and the three error classes.
 *
 * A sink writes records into a system this instance does not own, so the six
 * mutations are `admin` — not the `write` their tools' flags imply, which is
 * the scope a `member` role holds. That has to be refused *at the door*, the
 * way the routing rules one screen up are: a check made only inside the handler
 * throws a plain error, and a plain error out of a tool is a 500 telling the
 * caller to report a bug in ocmgr, when what happened is that their key is not
 * allowed to write into somebody's CRM.
 */
import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { classifyError, SinkConnectionError, SinkTestCooldownError } from '@ocmgr/engine';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { retryAfterSeconds, toApiError } from '../src/errors.js';
import { bindingResolveHubspotConflict } from '../src/v1/bindings/sinks.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

/** The six that write, each with a body the schema will accept. */
const MUTATIONS = (id: string) =>
  [
    ['POST', '/v1/sinks', { name: 'scoped', mapping: 'hubspot', connection_id: randomUUID() }],
    ['PATCH', `/v1/sinks/${id}`, { name: 'scoped' }],
    ['POST', `/v1/sinks/${id}/verify`, {}],
    ['POST', `/v1/sinks/${id}/backfill`, {}],
    ['POST', `/v1/sinks/${id}/test`, { member_id: randomUUID() }],
    ['POST', `/v1/sinks/${id}/send`, { member_ids: [randomUUID()], confirm: true }],
    ['POST', `/v1/sinks/${id}/delete`, {}],
    [
      'POST',
      `/v1/sink-deliveries/${id}/resolve-hubspot-conflict`,
      { retired_member_id: randomUUID(), retired_contact_id: '4207' },
    ],
  ] as const;

describe('sink surface error contracts', () => {
  it('takes the conflict delivery ID from the URL and requires admin', () => {
    const id = randomUUID();
    expect(bindingResolveHubspotConflict.scope).toBe('admin');
    expect(
      bindingResolveHubspotConflict.input({ req: { param: () => id } } as never, {
        delivery_id: randomUUID(),
        retired_member_id: randomUUID(),
        retired_contact_id: '4207',
      }),
    ).toMatchObject({ delivery_id: id, retired_contact_id: '4207' });
  });

  it('keeps a connection refusal USAGE on CLI and HTTP', () => {
    const err = new SinkConnectionError('sink requires a HubSpot connection');
    expect(classifyError(err).code).toBe('USAGE');
    expect(toApiError(err).body.error.code).toBe('USAGE');
  });
  it('turns CLI CONFLICT into HTTP 429 with the cooldown wait', () => {
    const err = new SinkTestCooldownError(37);
    expect(classifyError(err).code).toBe('CONFLICT');
    const api = toApiError(err);
    expect(api.status).toBe(429);
    expect(api.body.error.code).toBe('RATE_LIMITED');
    expect(retryAfterSeconds(api)).toBe(37);
  });
});

describe.skipIf(databaseUrl() === null)('sink routes', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await apiHarness();
  });
  afterAll(async () => {
    await h?.close();
  });

  it('refuses a read-and-write key with 403, not a 500 about a bug in ocmgr', async () => {
    const id = randomUUID();
    for (const [method, path, body] of MUTATIONS(id)) {
      const response = await h.request(path, { method, body: JSON.stringify(body) });
      const payload = (await response.json()) as { error: { code: string; message: string } };
      expect(response.status, `${method} ${path}`).toBe(403);
      expect(payload.error.code, `${method} ${path}`).toBe('FORBIDDEN');
      // And the refusal says which scope, rather than "please report it".
      expect(payload.error.message, `${method} ${path}`).toMatch(/admin/);
    }
  });

  it('lets a read key read both sink routes', async () => {
    for (const path of ['/v1/sinks', '/v1/sink-deliveries']) {
      expect((await h.request(path, { token: h.readToken })).status, path).toBe(200);
    }
  });

  it('masks sink delivery and record addresses below admin, keeping exact admin IDs', async () => {
    const { id: connectionId } = await h.json<{ id: string }>('/v1/connections', {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({ kind: 'amplitude', config: { region: 'eu' } }),
    });
    const { sinkId, memberId } = await h.t.db.tenant(h.workspaceId, async (tx) => {
      const [member] = await tx.insert(schema.members).values({}).returning();
      const [sink] = await tx
        .insert(schema.sinks)
        .values({
          name: 'Email-keyed analytics',
          kind: 'analytics',
          subject: 'activity',
          mapping: 'amplitude',
          connectionId,
        })
        .returning();
      if (!member || !sink) throw new Error('sink delivery fixture');
      await tx.insert(schema.sinkDeliveries).values({
        sinkId: sink.id,
        memberId: member.id,
        eventId: randomUUID(),
        action: 'redact',
        farId: 'ada@example.com',
        deletion: {
          state: 'awaiting_admin_confirmation',
          userIds: ['ada@example.com', 'opaque-vendor-id'],
          vendorStatus: 'unknown',
          confirmation: { userIds: ['ada@example.com', 'opaque-vendor-id'] },
        },
      });
      return { sinkId: sink.id, memberId: member.id };
    });
    for (const token of [h.readToken, h.token, h.adminToken]) {
      const email = token === h.adminToken ? 'ada@example.com' : 'a***@example.com';
      for (const memberQuery of ['', `&member_id=${memberId}`]) {
        const page = await h.json(`/v1/sink-deliveries?sink_id=${sinkId}${memberQuery}`, { token });
        expect(page).toMatchObject({
          deliveries: [
            {
              farId: email,
              deletion: {
                userIds: [email, 'opaque-vendor-id'],
                confirmation: { userIds: [email, 'opaque-vendor-id'] },
              },
            },
          ],
          total: 1,
        });
        if (memberQuery) expect(page).toMatchObject({ records: [{ farId: email }] });
        else expect(page).not.toHaveProperty('records');
        if (token !== h.adminToken) expect(JSON.stringify(page)).not.toContain('ada@example.com');
      }
    }
  });

  /**
   * A sink's far-side calls leave an audit row naming the actor,
   * and over HTTP the actor is the credential rather than a person at a
   * terminal — which is the whole reason the row exists: "who put forty
   * thousand contacts in our HubSpot on Tuesday" cannot be answered from the
   * delivery rows, which name nobody.
   *
   * Backfill is the one of the three that reaches no network, so it is the one
   * a route test can drive without a fake CRM in front of it.
   */
  it('records who asked for a backfill, with the calling credential as the actor', async () => {
    const connection = await h.json<{ id: string }>('/v1/connections', {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({
        kind: 'piece:s3',
        config: { connector: 'piece:s3', bucket: 'community-export' },
      }),
    });
    const sink = await h.json<{ id: string }>('/v1/sinks', {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({
        name: 'Everybody → S3',
        mapping: 's3',
        connection_id: connection.id,
      }),
    });
    const refused = await h.request(`/v1/sinks/${sink.id}/backfill`, {
      method: 'POST',
      token: h.adminToken,
      body: '{}',
    });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: { code: 'USAGE' } });
    expect(
      (
        await h.request(`/v1/sinks/${sink.id}/verify`, {
          method: 'POST',
          token: h.adminToken,
          body: '{}',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await h.request(`/v1/sinks/${sink.id}`, {
          method: 'PATCH',
          token: h.adminToken,
          body: JSON.stringify({ enabled: true }),
        })
      ).status,
    ).toBe(200);
    const [member] = await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.insert(schema.members).values({}).returning(),
    );
    const send = (body: object) =>
      h.request(`/v1/sinks/${sink.id}/send`, {
        method: 'POST',
        token: h.adminToken,
        body: JSON.stringify(body),
      });
    const selected = { member_ids: [member?.id] };
    expect((await send(selected)).status).toBe(400);
    expect(await (await send({ ...selected, dry_run: true })).json()).toMatchObject({
      queued: 0,
      plan: { count: 1 },
    });
    const first = await send({ ...selected, confirm: true, idempotency_key: 'http-send' });
    expect(first.status).toBe(200);
    const result = (await first.json()) as object;
    expect(result).toMatchObject({ sink: sink.id, queued: 1 });
    expect(
      await (await send({ ...selected, confirm: true, idempotency_key: 'http-send' })).json(),
    ).toMatchObject({ ...result, replayed: true, idempotency_replayed: true });
    expect((await send({ member_ids: [], confirm: true })).status).toBe(400);

    const started = await h.request(`/v1/sinks/${sink.id}/backfill`, {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({}),
    });
    expect(started.status).toBe(200);

    const trail = await h.json<{
      events: { action: string; actor: { type: string }; subjects: Record<string, unknown> }[];
    }>('/v1/audit?action=sink.backfill_started', { token: h.readToken });
    expect(trail.events).toHaveLength(1);
    expect(trail.events[0]?.actor.type).toBe('api');
    expect(trail.events[0]?.subjects).toMatchObject({ sinkId: sink.id, mapping: 's3' });
  });

  it('returns USAGE for a mismatched connection and HTTP Retry-After on sink cooldown', async () => {
    const connection = await h.json<{ id: string }>('/v1/connections', {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({
        kind: 'piece:s3',
        config: { connector: 'piece:s3', bucket: 'probe' },
      }),
    });
    const refused = await h.request('/v1/sinks', {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({
        name: 'Wrong piece',
        mapping: 'hubspot',
        connection_id: connection.id,
      }),
    });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: { code: 'USAGE' } });
    const sink = await h.json<{ id: string }>('/v1/sinks', {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({ name: 'Cooldown probe', mapping: 's3', connection_id: connection.id }),
    });
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx
        .update(schema.sinks)
        .set({ verifiedAt: new Date(), lastTestAt: new Date() })
        .where(eq(schema.sinks.id, sink.id)),
    );
    const cooldown = await h.request(`/v1/sinks/${sink.id}/test`, {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({ member_id: randomUUID() }),
    });
    expect(cooldown.status).toBe(429);
    expect(cooldown.headers.get('Retry-After')).toBe('60');
    expect(await cooldown.json()).toMatchObject({ error: { code: 'RATE_LIMITED' } });
  });

  it('classifies an unknown mapping, an unknown sink and a bad field', async () => {
    // A mapping the catalogue does not have: `USAGE`, at the call that would
    // have stored it, naming the ids that exist.
    const mapping = await h.request('/v1/sinks', {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({
        name: 'typo',
        mapping: 'hubsopt',
        connection_id: randomUUID(),
      }),
    });
    expect(mapping.status).toBe(400);
    expect((await mapping.json()) as { error: { code: string } }).toMatchObject({
      error: { code: 'USAGE' },
    });

    // A sink this workspace does not have: `NOT_FOUND`, which is also what a
    // sink in another workspace looks like.
    const missing = await h.request(`/v1/sinks/${randomUUID()}`, { token: h.readToken });
    expect(missing.status).toBe(404);
    expect((await missing.json()) as { error: { code: string } }).toMatchObject({
      error: { code: 'NOT_FOUND' },
    });

    // And the inputs are strict: a misspelled key is refused rather than
    // silently ignored, naming the path.
    const strict = await h.request('/v1/sinks', {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({
        name: 'strict',
        mapping: 'hubspot',
        connection_id: randomUUID(),
        topic: ['member.created'],
      }),
    });
    expect(strict.status).toBe(400);
  });
  it('accepts the optional member marker over the shared REST and MCP schemas', async () => {
    const { id } = await h.json<{ id: string }>('/v1/connections', {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({
        kind: 'bigquery',
        config: { projectId: 'project-test', dataset: 'members' },
      }),
    });
    const sink = await h.json<{ id: string }>('/v1/sinks', {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({
        name: 'Warehouse keys',
        mapping: 'bigquery',
        connection_id: id,
        config: { mark_merges: true },
      }),
    });
    expect(sink).toMatchObject({ config: { mark_merges: true } });
    for (const create of [true, false]) {
      const response = await h.request(create ? '/v1/sinks' : `/v1/sinks/${sink.id}`, {
        method: create ? 'POST' : 'PATCH',
        token: h.adminToken,
        body: JSON.stringify({
          ...(create
            ? {
                name: 'No merges',
                mapping: 'bigquery',
                connection_id: id,
                config: { mark_merges: true },
              }
            : {}),
          topics: ['member.created'],
        }),
      });
      expect(response.status).toBe(400);
      expect(await response.text()).toContain('member.merged');
    }
    expect(
      await h.json(`/v1/sinks/${sink.id}`, {
        method: 'PATCH',
        token: h.adminToken,
        body: JSON.stringify({ config: { mark_merges: false }, topics: ['member.created'] }),
      }),
    ).toMatchObject({ config: { mark_merges: false } });
    // The activity schema has defaults. It must not insert include_titles
    // into an empty replacement meant for a member sink.
    expect(
      await h.json(`/v1/sinks/${sink.id}`, {
        method: 'PATCH',
        token: h.adminToken,
        body: JSON.stringify({ config: {} }),
      }),
    ).toMatchObject({ config: {} });
    const invalid = await h.request(`/v1/sinks/${sink.id}`, {
      method: 'PATCH',
      token: h.adminToken,
      body: JSON.stringify({ config: { mark_merges: true } }),
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.text()).toContain('member.merged');
  });

  it('accepts analytics config and returns a read-only backfill preview over REST', async () => {
    const connection = await h.json<{ id: string }>('/v1/connections', {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({ kind: 'amplitude', config: { region: 'eu' } }),
    });
    const sink = await h.json<{ id: string; kind: string; config: Record<string, unknown> }>(
      '/v1/sinks',
      {
        method: 'POST',
        token: h.adminToken,
        body: JSON.stringify({
          name: 'Analytics REST',
          mapping: 'amplitude',
          connection_id: connection.id,
          config: { user_key: 'member_id' },
        }),
      },
    );
    expect(sink).toMatchObject({ kind: 'analytics', config: { user_key: 'member_id' } });
    const preview = await h.json<{
      queued: boolean;
      preview: { users: number; events: number; groups: number };
    }>(`/v1/sinks/${sink.id}/backfill`, {
      method: 'POST',
      token: h.adminToken,
      body: JSON.stringify({ preview: true }),
    });
    expect(preview.queued).toBe(false);
    expect(preview.preview).toEqual({
      users: expect.any(Number),
      events: expect.any(Number),
      groups: 0,
    });
    expect(await h.json(`/v1/sinks/${sink.id}`, { token: h.adminToken })).toMatchObject({
      enabled: false,
      backfill: {},
    });
  });
});
