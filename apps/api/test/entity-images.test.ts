import { createApiKey, schema } from '@ocmgr/db';
import { redactMember } from '@ocmgr/engine';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
} from '../../../packages/db/test/harness.js';
import { avatarUrlDigest } from '../../../packages/engine/src/avatar-image.js';
import { imageThumbnail, thumbnailDigest } from '../../../packages/engine/src/image-thumbnail.js';
import { photoPng } from '../../../packages/engine/test/avatar-fixtures.js';
import { type ApiHarness, apiHarness, databaseUrl } from './harness.js';

describe.skipIf(databaseUrl() === null)('private binary images', () => {
  let h: ApiHarness, member: string, org: string, foreignToken: string, bytes: Buffer;
  beforeAll(async () => {
    h = await apiHarness({ auth: true });
    const thumbnail = await imageThumbnail(await photoPng());
    if (!thumbnail) throw new Error('missing thumbnail');
    bytes = thumbnail;
    const ws = await seedWorkspace(h.t.system);
    foreignToken = (
      await h.t.db.tenant(ws, (tx) =>
        createApiKey(tx, { name: 'other', scopes: ['read'], createdBy: { type: 'user' } }),
      )
    ).token;
    await h.t.db.tenant(h.workspaceId, async (tx) => {
      const connection = await seedConnection(tx),
        run = await seedIngestRun(tx, connection);
      const identity = await seedIdentity(tx, connection);
      member = identity.memberId;
      const url = 'https://example.com/photo.png';
      await tx.insert(schema.observations).values({
        identityId: identity.id,
        field: 'avatar_url',
        value: url,
        observedAt: new Date(),
        ingestRunId: run,
      });
      const image = {
        sourceDigest: avatarUrlDigest(url),
        sourceVersion: avatarUrlDigest(url),
        image: bytes,
        contentDigest: thumbnailDigest(bytes),
      };
      await tx
        .insert(schema.entityImages)
        .values({ ...image, identityId: identity.id, kind: 'photo' });
      const [organisation] = await tx
        .insert(schema.organisations)
        .values({
          key: 'domain:example.com',
          domain: 'example.com',
          name: 'Example',
          kind: 'email_domain',
        })
        .returning();
      if (!organisation) throw new Error('missing organisation');
      org = organisation.id;
      for (let n = 0; n < 2; n++) {
        const person = await seedIdentity(tx, connection);
        await tx
          .insert(schema.organisationMembers)
          .values({ organisationId: organisation.id, memberId: person.memberId });
      }

      await tx
        .insert(schema.entityImages)
        .values({ ...image, organisationKey: 'domain:example.com', kind: 'logo' });
    });
  });
  afterAll(async () => {
    await h?.close();
  });
  it('requires authentication and read scope, isolates tenants, and supplies private security and cache headers', async () => {
    for (const path of [`/v1/members/${member}/avatar`, `/v1/organisations/${org}/logo`]) {
      expect((await h.request(path, { token: null })).status).toBe(401);
      expect((await h.request(path, { token: foreignToken })).status).toBe(404);
      const response = await h.request(path, { token: h.readToken });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('image/webp');
      expect(response.headers.get('cache-control')).toBe('private, max-age=86400');
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.get('content-security-policy')).toContain("default-src 'none'");
      expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
      expect(
        (
          await h.request(path, {
            headers: { 'if-none-match': response.headers.get('etag') ?? '' },
          })
        ).status,
      ).toBe(304);
    }
  });
  it('revalidates browser images against the active workspace even when the cookie is unchanged', async () => {
    if (!h.signIn || !h.workspace) throw new Error('Expected an authenticated harness');
    const cookies = await h.signIn('images@example.com');
    const second = await h.workspace('Second workspace');
    await h.signIn('images@example.com', { workspaceId: second });
    const path = `/v1/members/${member}/avatar`;
    const response = await h.request(path, { cookies });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-cache');
    expect(response.headers.get('vary')).toBe(
      'Cookie, Authorization, X-OCMGR-Workspace, X-OCMGR-User',
    );
    const headers = { 'if-none-match': response.headers.get('etag') ?? '' };
    expect((await h.request(path, { cookies, headers })).status).toBe(304);
    const switched = await h.request('/auth/organization/set-active', {
      cookies,
      method: 'POST',
      body: JSON.stringify({ organizationId: second }),
    });
    expect(switched.status).toBe(200);
    // A bare URL must re-check access before honoring the old ETag. UI
    // image URLs also carry a workspace precondition from the first tab.
    expect((await h.request(path, { cookies, headers })).status).toBe(404);
    const stale = await h.request(`${path}?expected_workspace=${h.workspaceId}`, {
      cookies,
      headers,
    });
    expect(stale.status).toBe(409);
    expect(stale.headers.get('cache-control')).toContain('no-store');
  });
  it('returns 404 after erasure, even with a previously valid ETag', async () => {
    const path = `/v1/members/${member}/avatar`;
    const before = await h.request(path);
    await redactMember(h.t.db, h.workspaceId, { memberId: member, reason: 'test erasure' });
    expect(
      (await h.request(path, { headers: { 'if-none-match': before.headers.get('etag') ?? '' } }))
        .status,
    ).toBe(404);
    expect(
      await h.t.db.tenant(h.workspaceId, (tx) => tx.select().from(schema.entityImages)),
    ).toHaveLength(1);
  });
});
