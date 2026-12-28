import { createApiKey, schema } from '@ocmgr/db';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { seedWorkspace } from '../../../packages/db/test/harness.js';
import { imageThumbnail, thumbnailDigest } from '../../../packages/engine/src/image-thumbnail.js';
import { photoPng } from '../../../packages/engine/test/avatar-fixtures.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

/** Tracked links over REST (ADR 0046): the switch, then one round trip. */
describe.skipIf(databaseUrl() === null)('tracked links over REST', () => {
  let h: ApiHarness;
  const enqueueLinkIcons = vi.fn(async (_workspaceId: string) => {});
  beforeAll(async () => {
    h = await apiHarness({ enqueueLinkIcons });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  afterAll(async () => h?.close());

  const create = () =>
    h.request('/v1/tracked-links', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target_url: 'https://example.com/rest', channel: 'docs' }),
    });

  it('refuses every route with CONFIG naming the switch while links are off', async () => {
    vi.stubEnv('OCMGR_LINKS', 'off');
    for (const response of [
      await create(),
      await h.request('/v1/tracked-links'),
      await h.request('/v1/tracked-links/slug-availability?host=goto.community&slug=spring'),
      await h.request('/v1/tracked-links/00000000-0000-4000-8000-000000000000/icon'),
    ]) {
      // CONFIG is the instance's configuration, not the caller's mistake.
      expect(response.status).toBe(500);
      const body = (await response.json()) as { error: { code: string; hint: string } };
      expect(body.error.code).toBe('CONFIG');
      expect(body.error.hint).toContain('OCMGR_LINKS');
    }
  });

  it('takes one link down for an admin and refuses write or read scopes, and restoring', async () => {
    vi.stubEnv('OCMGR_LINKS', 'on');
    vi.stubEnv('OCMGR_LINK_POOL_HOSTS', 'goto.community');
    const link = (await (await create()).json()) as { id: string };
    const url = `/v1/tracked-links/${link.id}/takedown`;
    const post = (body: unknown, token?: string) =>
      h.request(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        ...(token === undefined ? {} : { token }),
      });
    // The harness's default token holds read and write, not admin.
    expect((await post({ reason: 'phishing report' })).status).toBe(403);
    expect((await post({ reason: 'phishing report' }, h.readToken)).status).toBe(403);
    const refused = await post({}, h.adminToken);
    expect(refused.status).toBe(400);
    const taken = await post({ reason: 'phishing report' }, h.adminToken);
    expect(taken.status).toBe(200);
    expect(await taken.json()).toMatchObject({
      id: link.id,
      takenDownReason: 'phishing report',
      takenDownAt: expect.any(String),
      archivedAt: expect.any(String),
    });
    // Nothing else may change on it, and only the operator can put it back.
    const edit = await h.request(`/v1/tracked-links/${link.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ note: 'try again' }),
    });
    expect(edit.status).toBe(409);
    const restore = await post({ reason: 'not abuse', restore: true }, h.adminToken);
    expect(restore.status).toBe(403);
    expect(((await restore.json()) as { error: { hint: string } }).error.hint).toContain(
      'ocmgr links takedown',
    );
    const audit = await h.json<{ events: { action: string; actorType: string }[] }>(
      '/v1/audit?limit=20',
      { token: h.adminToken },
    );
    expect(audit.events.map((event) => event.action)).toContain('tracked_link.taken_down');
  });

  it('reads the attribution report with each filter the app sends', async () => {
    vi.stubEnv('OCMGR_LINKS', 'on');
    const since = new Date(Date.now() - 86_400_000).toISOString().replace(/T.*/, 'T00:00:00Z');
    const report = (query: string) =>
      h.request(`/v1/attribution/report?by=link&since=${since}${query}`, { token: h.readToken });
    for (const query of ['', '&types=events_and_forms', '&types=events_and_forms&source=luma']) {
      const response = await report(query);
      expect(response.status, query).toBe(200);
      expect(await response.json()).toMatchObject({ by: 'link', reported: [] });
    }
    expect((await report('&types=joins')).status).toBe(400);
  });

  it('creates, reads, checks and renders a link once the switch is on', async () => {
    vi.stubEnv('OCMGR_LINKS', 'on');
    vi.stubEnv('OCMGR_LINK_POOL_HOSTS', 'goto.community');
    const created = await create();
    expect(created.status).toBe(201);
    const link = (await created.json()) as { id: string; slug: string; host: string };
    expect(link.host).toBe('goto.community');
    const shown = await h.json<{ id: string; slugs: { slug: string }[] }>(
      `/v1/tracked-links/${link.id}`,
      {
        token: h.readToken,
      },
    );
    expect(shown.slugs.map((s) => s.slug)).toEqual([link.slug]);
    const custom = await h.request(`/v1/tracked-links/${link.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ slug: 'rest-docs' }),
    });
    expect(custom.status).toBe(200);
    const yours = await h.json<{ answer: string }>(
      `/v1/tracked-links/slug-availability?host=goto.community&slug=rest-docs&link_id=${link.id}`,
    );
    expect(yours.answer).toBe('yours');
    const qr = await h.json<{ encodes: string; data: string }>(
      `/v1/tracked-links/${link.id}/qr?format=svg`,
      { token: h.readToken },
    );
    expect(qr.encodes).toBe('https://goto.community/rest-docs/q');
    expect(qr.data).toContain('<svg');
    const contrast = await h.request(`/v1/tracked-links/${link.id}/qr?color=%23ffff00`, {
      token: h.readToken,
    });
    expect(contrast.status).toBe(400);
    const archived = await h.request(`/v1/tracked-links/${link.id}/archive`, { method: 'POST' });
    expect(archived.status).toBe(200);
    const write = await h.request('/v1/tracked-links', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target_url: 'https://example.com/x', channel: 'docs' }),
      token: h.readToken,
    });
    expect(write.status).toBe(403);
  });

  it("queues the target's favicon on create and serves it privately once stored", async () => {
    vi.stubEnv('OCMGR_LINKS', 'on');
    vi.stubEnv('OCMGR_LINK_POOL_HOSTS', 'goto.community');
    enqueueLinkIcons.mockClear();
    const created = await h.request('/v1/tracked-links', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target_url: 'https://www.icon.example/start', channel: 'docs' }),
    });
    expect(created.status).toBe(201);
    const link = (await created.json()) as { id: string; hasIcon: boolean };
    expect(link.hasIcon).toBe(false);
    await vi.waitFor(() => expect(enqueueLinkIcons).toHaveBeenCalledWith(h.workspaceId));
    const path = `/v1/tracked-links/${link.id}/icon`;
    expect((await h.request(path, { token: h.readToken })).status).toBe(404);

    const bytes = await imageThumbnail(await photoPng());
    if (!bytes) throw new Error('missing thumbnail');
    await h.t.db.tenant(h.workspaceId, (tx) =>
      tx.insert(schema.entityImages).values({
        linkHost: 'www.icon.example',
        sourceDigest: 'icon',
        sourceVersion: 'icon',
        image: bytes,
        contentDigest: thumbnailDigest(bytes),
        kind: 'favicon',
      }),
    );
    const other = await seedWorkspace(h.t.system);
    const foreign = await h.t.db.tenant(other, (tx) =>
      createApiKey(tx, { name: 'other', scopes: ['read'], createdBy: { type: 'user' } }),
    );
    expect((await h.request(path, { token: null })).status).toBe(401);
    expect((await h.request(path, { token: foreign.token })).status).toBe(404);
    const response = await h.request(path, { token: h.readToken });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/webp');
    expect(response.headers.get('cache-control')).toBe('private, max-age=86400');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
    const etag = response.headers.get('etag') ?? '';
    expect((await h.request(path, { headers: { 'if-none-match': etag } })).status).toBe(304);
    const shown = await h.json<{ hasIcon: boolean }>(`/v1/tracked-links/${link.id}`);
    expect(shown.hasIcon).toBe(true);
  });
});
