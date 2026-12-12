import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { schema } from '@ocmgr/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLI_BIN } from '../../db/test/cli-build.js';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { avatarUrlDigest } from '../../engine/src/avatar-image.js';

const exec = promisify(execFile);
describe.skipIf(databaseUrl() === null)('thumbnail CLI downloads', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('writes --out exclusively with private permissions and reports JSON metadata', async () => {
    const ws = await seedWorkspace(t.system),
      dir = await mkdtemp(join(tmpdir(), 'ocmgr-images-'));
    try {
      const ids = await t.db.tenant(ws, async (tx) => {
        const connection = await seedConnection(tx),
          run = await seedIngestRun(tx, connection);
        const identity = await seedIdentity(tx, connection);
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
          contentDigest: 'digest',
          image: Buffer.from('webp fixture'),
        };
        await tx
          .insert(schema.entityImages)
          .values({ ...image, identityId: identity.id, kind: 'photo' });
        const [org] = await tx
          .insert(schema.organisations)
          .values({ key: 'domain:example.com', kind: 'email_domain', name: 'Example' })
          .returning();
        await tx
          .insert(schema.entityImages)
          .values({ ...image, organisationKey: 'domain:example.com', kind: 'logo' });
        if (!org) throw new Error('missing organisation');
        for (let n = 0; n < 2; n++) {
          const person = await seedIdentity(tx, connection);
          await tx
            .insert(schema.organisationMembers)
            .values({ organisationId: org.id, memberId: person.memberId });
        }

        return { member: identity.memberId, identity: identity.id, org: org.id };
      });
      for (const [subject, command, id] of [
        ['members', 'avatar', ids.member],
        ['organisations', 'logo', ids.org],
      ]) {
        const path = join(dir, `${command}.webp`);
        const call = () =>
          exec(
            process.execPath,
            [
              CLI_BIN,
              subject ?? '',
              command ?? '',
              id ?? '',
              '--out',
              path,
              '--json',
              ...(subject === 'members' ? ['--identity', ids.identity] : []),
            ],
            {
              env: { ...process.env, DATABASE_URL: t.url, OCMGR_WORKSPACE: ws },
            },
          );
        expect(JSON.parse((await call()).stdout)).toMatchObject({
          contentType: 'image/webp',
          width: 96,
          height: 96,
          bytes: 12,
          out: path,
        });
        expect(await readFile(path, 'utf8')).toBe('webp fixture');
        expect((await stat(path)).mode & 0o777).toBe(0o600);
        await expect(call()).rejects.toThrow();
      }
      const dry = await exec(
        process.execPath,
        [CLI_BIN, 'organisations', 'refresh-logos', '--dry-run', '--json'],
        {
          env: { ...process.env, DATABASE_URL: t.url, OCMGR_WORKSPACE: ws },
        },
      );
      expect(JSON.parse(dry.stdout)).toMatchObject({
        dryRun: true,
        due: 1,
        wouldProcessThisRun: 1,
        fetched: 0,
        stored: 0,
      });
      expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.entityImages))).toHaveLength(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it('reports the full dry-run due count and the capped run size without writing', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const member = await seedIdentity(tx, connection);
      const orgs = await tx
        .insert(schema.organisations)
        .values(
          Array.from({ length: 202 }, (_, n) => ({
            key: `github:batch-${n}`,
            kind: 'github_org',
            name: `Batch ${n}`,
          })),
        )
        .returning();
      await tx.insert(schema.organisationMembers).values(
        orgs.map((org) => ({
          organisationId: org.id,
          memberId: member.memberId,
        })),
      );
    });
    const dry = await exec(
      process.execPath,
      [CLI_BIN, 'organisations', 'refresh-logos', '--dry-run', '--json'],
      { env: { ...process.env, DATABASE_URL: t.url, OCMGR_WORKSPACE: ws } },
    );
    expect(JSON.parse(dry.stdout)).toEqual({
      dryRun: true,
      due: 202,
      wouldProcessThisRun: 200,
      fetched: 0,
      stored: 0,
    });
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.entityImages))).toEqual([]);
  });
});
