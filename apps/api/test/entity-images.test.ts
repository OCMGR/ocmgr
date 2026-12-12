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
    h = await apiHarness();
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
