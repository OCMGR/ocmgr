import { randomUUID } from 'node:crypto';
import { schema } from '@ocmgr/db';
import { recordEvent } from '@ocmgr/events';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { databaseUrl, seedConnection, seedIdentity } from '../../../packages/db/test/harness.js';
import { type ApiHarness, apiHarness } from './harness.js';

describe.skipIf(databaseUrl() === null)('author-only note routes', () => {
  let h: ApiHarness, cookies: string[], other: string[], note: string;
  beforeAll(async () => {
    h = await apiHarness({ auth: true });
    cookies = (await h.signIn?.('author@example.test', { role: 'member' })) ?? [];
    other = (await h.signIn?.('other@example.test', { role: 'owner' })) ?? [];
    const member = await h.t.db.tenant(
      h.workspaceId,
      async (tx) => (await seedIdentity(tx, await seedConnection(tx))).memberId,
    );
    const added = await h.json<{ id: string }>('/v1/notes', {
      method: 'POST',
      cookies,
      body: JSON.stringify({
        targetType: 'member',
        targetId: member,
        body: 'Original',
        requestId: 'api-note',
      }),
    });
    note = added.id;
  });
  afterAll(async () => {
    await h?.close();
  });
  it('refuses another owner, keys and read-only callers; author edits and soft deletes', async () => {
    for (const credentials of [{ cookies: other }, { token: h.token }, { token: h.readToken }]) {
      for (const method of ['PATCH', 'DELETE']) {
        const response = await h.request(`/v1/notes/${note}`, {
          method,
          ...credentials,
          ...(method === 'PATCH' ? { body: JSON.stringify({ body: 'Forbidden' }) } : {}),
        });
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
      }
    }
    const edited = await h.request(`/v1/notes/${note}`, {
      method: 'PATCH',
      cookies,
      body: JSON.stringify({ body: 'Edited' }),
    });
    expect(edited.status).toBe(200);
    expect(await edited.json()).toMatchObject({ body: 'Edited', id: note });
    expect(
      await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.noteRevisions)),
    ).toHaveLength(1);
    expect(
      (await h.request(`/v1/notes/${note}?dry_run=true`, { method: 'DELETE', cookies })).status,
    ).toBe(200);
    expect(
      (await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.notes)))[0]?.deletedAt,
    ).toBeNull();
    expect((await h.request(`/v1/notes/${note}`, { method: 'DELETE', cookies })).status).toBe(200);
    expect(
      (await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.notes)))[0]?.deletedAt,
    ).not.toBeNull();
  });
  it('lets the author key edit and delete, but rejects a different admin key', async () => {
    const member = await h.t.db.tenant(
      h.workspaceId,
      async (tx) => (await seedIdentity(tx, await seedConnection(tx))).memberId,
    );
    const added = await h.json<{ id: string }>('/v1/notes', {
      method: 'POST',
      body: JSON.stringify({
        targetType: 'member',
        targetId: member,
        body: 'Key original',
        requestId: 'key-authorship',
      }),
    });
    for (const method of ['PATCH', 'DELETE']) {
      expect(
        (
          await h.request(`/v1/notes/${added.id}`, {
            method,
            token: h.adminToken,
            ...(method === 'PATCH' ? { body: JSON.stringify({ body: 'Wrong key' }) } : {}),
          })
        ).status,
      ).toBe(403);
    }
    expect(
      await h.json(`/v1/notes/${added.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ body: 'Corrected by key' }),
      }),
    ).toMatchObject({ body: 'Corrected by key' });
    expect(
      (await h.request(`/v1/notes/${added.id}?dry_run=true`, { method: 'DELETE' })).status,
    ).toBe(200);
    expect((await h.request(`/v1/notes/${added.id}`, { method: 'DELETE' })).status).toBe(200);
  });
  it('accepts an idempotency key in REST bodies and replays changed input with an event-derived key', async () => {
    const member = await h.t.db.tenant(
      h.workspaceId,
      async (tx) => (await seedIdentity(tx, await seedConnection(tx))).memberId,
    );
    const event = await h.t.db.tenant(h.workspaceId, (tx) =>
      recordEvent(tx, { topic: 'member.created', data: { member_id: member, sources: [] } }),
    );
    const input = {
      event_id: event.id,
      targetType: 'member',
      targetId: member,
      body: 'Workflow note',
      requestId: 'rest-workflow',
      idempotency_key: 'event:rest',
    };
    const first = await h.json<{ id: string; idempotency_replayed: boolean }>('/v1/notes', {
      method: 'POST',
      cookies,
      body: JSON.stringify(input),
    });
    expect(first.idempotency_replayed).toBe(false);
    expect(
      await h.json('/v1/notes', { method: 'POST', cookies, body: JSON.stringify(input) }),
    ).toEqual({ ...first, replayed: true, idempotency_replayed: true });
    const conflict = await h.request('/v1/notes', {
      method: 'POST',
      cookies,
      body: JSON.stringify({ ...input, body: 'Changed' }),
    });
    expect(conflict.status).toBe(200);
    expect(await conflict.json()).toMatchObject({
      id: first.id,
      replayed: true,
      input_differed: true,
    });
    const missing = await h.request('/v1/notes', {
      method: 'POST',
      cookies,
      body: JSON.stringify({ ...input, event_id: randomUUID() }),
    });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
  });
});
