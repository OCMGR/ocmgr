import {
  lockWorkspace,
  schema,
  type TenantDb,
  type TenantTx,
  withStatementTimeout,
} from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedIdentity,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { avatarUrlDigest, avatarUrlDigestSql } from '../src/avatar-image.js';
import { hasLogoSql, memberAvatar, organisationLogo } from '../src/entity-images.js';
import { tagMember } from '../src/labels.js';
import { refreshOrganisationLogos } from '../src/organisation-images.js';
import { getOrganisation, listOrganisations } from '../src/organisations.js';
import { redactMember } from '../src/redact.js';
import { getWorkspaceSettings } from '../src/team-state.js';
import { photoPng, publicLookup } from './avatar-fixtures.js';

async function logoMembers(tx: TenantTx, organisationId: string, count = 2) {
  const connection = await seedConnection(tx);
  const ids: string[] = [];
  for (let n = 0; n < count; n++) {
    const member = await seedIdentity(tx, connection);
    ids.push(member.memberId);
    await tx
      .insert(schema.organisationMembers)
      .values({ organisationId, memberId: member.memberId });
  }
  return ids;
}

describe.skipIf(databaseUrl() === null)('private entity images', () => {
  let t: TestDatabase;
  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  it('chooses the most recently seen photo deterministically and the redactor deletes every account thumbnail', async () => {
    const ws = await seedWorkspace(t.system),
      other = await seedWorkspace(t.system);
    const seeded = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx),
        run = await seedIngestRun(tx, connection);
      const first = await seedIdentity(tx, connection),
        second = await seedIdentity(tx, connection);
      await tx
        .update(schema.identities)
        .set({ memberId: first.memberId, lastSeen: new Date('2026-10-01') })
        .where(eq(schema.identities.id, second.id));
      await tx
        .update(schema.identities)
        .set({ lastSeen: new Date('2026-09-01') })
        .where(eq(schema.identities.id, first.id));
      for (const i of [first, second]) {
        const url = `\u00a0\vhttps://example.com/${i.id}/v\u3000`,
          digest = avatarUrlDigest(url);
        await tx.insert(schema.observations).values({
          identityId: i.id,
          field: 'avatar_url',
          value: url,
          observedAt: new Date(),
          ingestRunId: run,
        });
        await tx.insert(schema.entityImages).values({
          identityId: i.id,
          sourceDigest: digest,
          sourceVersion: digest,
          contentDigest: i.id,
          image: Buffer.from(i.id),
          kind: 'photo',
        });
      }
      const [org] = await tx
        .insert(schema.organisations)
        .values({
          key: 'domain:example.com',
          domain: 'example.com',
          kind: 'email_domain',
          name: 'Example',
        })
        .returning();
      if (!org) throw new Error('missing organisation');
      await logoMembers(tx, org.id);
      await tx.insert(schema.entityImages).values({
        organisationKey: org.key,
        sourceDigest: 'logo',
        sourceVersion: 'logo',
        contentDigest: 'logo',
        image: Buffer.from('logo'),
        kind: 'logo',
      });
      return { first, second, org };
    });
    expect((await t.db.tenant(ws, (tx) => memberAvatar(tx, seeded.first.memberId)))?.digest).toBe(
      seeded.second.id,
    );
    expect(await t.db.tenant(other, (tx) => memberAvatar(tx, seeded.first.memberId))).toBeNull();
    // Tie breaks by immutable identity id.
    await t.db.tenant(ws, (tx) =>
      tx.execute(sql`update identities set last_seen = '2026-10-01'::timestamptz`),
    );
    expect((await t.db.tenant(ws, (tx) => memberAvatar(tx, seeded.first.memberId)))?.digest).toBe(
      [seeded.first.id, seeded.second.id].sort()[0],
    );
    await redactMember(t.db, ws, { memberId: seeded.first.memberId, reason: 'erasure test' });
    expect(await t.db.tenant(ws, (tx) => memberAvatar(tx, seeded.first.memberId))).toBeNull();
    const remaining = await t.db.tenant(ws, (tx) => tx.select().from(schema.entityImages));
    // Independent logo survives the redactor transaction.
    expect(remaining.every((row) => row.identityId === null)).toBe(true);
    expect(remaining).toHaveLength(1);
  });
  it('does not fetch or serve staff-only and excluded organisations', async () => {
    const ws = await seedWorkspace(t.system);
    const ids = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const staff = await seedIdentity(tx, connection);
      await tagMember(tx, { memberId: staff.memberId, tag: 'team' });
      const orgs = await tx
        .insert(schema.organisations)
        .values(
          ['staff.test', 'excluded.test', 'public.test'].map((domain) => ({
            key: `domain:${domain}`,
            domain,
            name: domain,
            kind: 'email_domain',
          })),
        )
        .returning();
      for (const org of orgs) if (org.domain !== 'staff.test') await logoMembers(tx, org.id);
      const staffOrg = orgs.find((org) => org.domain === 'staff.test');
      if (!staffOrg) throw new Error('missing staff org');
      await tx
        .insert(schema.organisationMembers)
        .values({ organisationId: staffOrg.id, memberId: staff.memberId });
      await tx
        .insert(schema.organisationExclusions)
        .values({ key: 'domain:excluded.test', excludedByType: 'user' });
      return orgs;
    });
    const seen: string[] = [];
    const png = await photoPng();
    const result = await refreshOrganisationLogos(t.db, ws, {
      lookup: publicLookup,
      beforeFetch: async () => {},
      fetch: async (url) => {
        seen.push(url);
        return new Response(new Uint8Array(png));
      },
    });
    expect(result.stored).toBe(1);
    expect(seen.every((url) => new URL(url).hostname === 'public.test')).toBe(true);
    for (const org of ids.filter((org) => org.domain !== 'public.test'))
      expect(await t.db.tenant(ws, (tx) => organisationLogo(tx, org.id))).toBeNull();
  });
  it('stores logos while ingest holds the shared graph fence', async () => {
    // An exclusive request here queued every later ingest commit behind it.
    const ws = await seedWorkspace(t.system);
    const org = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .insert(schema.organisations)
        .values({
          key: 'domain:busy.test',
          domain: 'busy.test',
          kind: 'email_domain',
          name: 'Busy',
        })
        .returning();
      if (!row) throw new Error('missing organisation');
      await logoMembers(tx, row.id);
      return row;
    });
    const png = await photoPng();
    await t.db.tenant(ws, async (tx) => {
      await lockWorkspace(tx, 'shared', 'inbound.commit');
      const result = await withStatementTimeout(2000, () =>
        refreshOrganisationLogos(t.db, ws, {
          lookup: publicLookup,
          beforeFetch: async () => {},
          fetch: async () => new Response(new Uint8Array(png)),
        }),
      );
      expect(result).toMatchObject({ fetched: 1, stored: 1 });
    });
    expect(await t.db.tenant(ws, (tx) => organisationLogo(tx, org.id))).not.toBeNull();
  });
  it('skips a claim when the organisation key reappears after a missed row lock', async () => {
    const ws = await seedWorkspace(t.system);
    const key = 'domain:reappears.test';
    const org = await t.db.tenant(ws, async (tx) => {
      const [row] = await tx
        .insert(schema.organisations)
        .values({
          key,
          domain: 'reappears.test',
          kind: 'email_domain',
          name: 'Reappears',
        })
        .returning();
      if (!row) throw new Error('missing organisation');
      await logoMembers(tx, row.id);
      return row;
    });
    const rename = (key: string) =>
      t.db.tenant(ws, (tx) =>
        tx.update(schema.organisations).set({ key }).where(eq(schema.organisations.id, org.id)),
      );
    let missed = false;
    const db: TenantDb = {
      ...t.db,
      tenant: (id, run) =>
        t.db.tenant(id, async (tx) => {
          const execute = tx.execute.bind(tx);
          tx.execute = (async (query: Parameters<typeof execute>[0]) => {
            const text = new PgDialect().sqlToQuery(
              typeof query === 'string' ? sql.raw(query) : query.getSQL(),
            ).sql;
            if (missed || !text.includes('for key share')) return execute(query);
            // Separate committed transactions make the key absent at lock time
            // and eligible again before the subsequent READ COMMITTED source read.
            await rename('domain:temporarily-away.test');
            const result = await execute(query);
            await rename(key);
            expect(result.rows).toHaveLength(0);
            missed = true;
            return result;
          }) as typeof tx.execute;
          return run(tx);
        }),
    };
    const result = await refreshOrganisationLogos(db, ws, {
      lookup: publicLookup,
      beforeFetch: async () => {},
      fetch: async () => {
        throw new Error('unclaimed logo fetched');
      },
    });
    expect(missed).toBe(true);
    expect(result).toMatchObject({ due: 1, fetched: 0, stored: 0 });
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.entityImages))).toEqual([]);
  });
  it('negative-caches failures, refreshes changed sources, and removes dissolved logos', async () => {
    const ws = await seedWorkspace(t.system);
    const org = await t.db.tenant(
      ws,
      async (tx) =>
        (
          await tx
            .insert(schema.organisations)
            .values({
              key: 'domain:acme.test',
              domain: 'acme.test',
              kind: 'email_domain',
              name: 'Acme',
            })
            .returning()
        )[0],
    );
    if (!org) throw new Error('missing organisation');
    await t.db.tenant(ws, (tx) => logoMembers(tx, org.id));
    let calls = 0;
    const now = new Date('2026-10-01');
    const options = {
      now: () => now,
      lookup: publicLookup,
      beforeFetch: async () => {},
      fetch: async () => {
        calls++;
        return new Response(null, { status: 404 });
      },
    };
    await refreshOrganisationLogos(t.db, ws, options);
    await refreshOrganisationLogos(t.db, ws, options);
    expect(calls).toBe(2);
    const png = await photoPng();
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.organisations)
        .set({ domain: 'changed.test' })
        .where(eq(schema.organisations.id, org.id)),
    );
    await refreshOrganisationLogos(t.db, ws, {
      ...options,
      fetch: async () => new Response(new Uint8Array(png)),
    });
    const good = await t.db.tenant(ws, (tx) => organisationLogo(tx, org.id));
    expect(good).not.toBeNull();
    const later = new Date(now.getTime() + 31 * 86400_000);
    const dry = await refreshOrganisationLogos(t.db, ws, {
      ...options,
      now: () => later,
      dryRun: true,
    });
    expect(dry).toMatchObject({ dryRun: true, due: 1, wouldProcessThisRun: 1, fetched: 0 });
    expect(
      await refreshOrganisationLogos(t.db, ws, { ...options, now: () => later }),
    ).toMatchObject({ due: 1, fetched: 1, stored: 0 });
    expect(await t.db.tenant(ws, (tx) => organisationLogo(tx, org.id))).toEqual(good);
    expect(
      await refreshOrganisationLogos(t.db, ws, { ...options, now: () => later }),
    ).toMatchObject({ due: 0, fetched: 0 });
    // A changed source invalidates the old image even if the new source fails.
    await t.db.tenant(ws, (tx) =>
      tx
        .update(schema.organisations)
        .set({ domain: 'new.test' })
        .where(eq(schema.organisations.id, org.id)),
    );
    await refreshOrganisationLogos(t.db, ws, { ...options, now: () => later });
    expect(await t.db.tenant(ws, (tx) => organisationLogo(tx, org.id))).toBeNull();
    await t.db.tenant(ws, async (tx) => {
      await tx
        .delete(schema.organisationMembers)
        .where(eq(schema.organisationMembers.organisationId, org.id));
      await tx.delete(schema.organisations).where(eq(schema.organisations.id, org.id));
    });
    await refreshOrganisationLogos(t.db, ws, options);
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.entityImages))).toEqual([]);
  });
  it('matches JS digests for Unicode whitespace, vertical tabs, and URLs ending in v', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      for (const url of [
        'https://cdn.test/v',
        '\v https://cdn.test/v\v',
        '\u00a0\u2000\u2028https://cdn.test/v\u3000\ufeff',
      ]) {
        const result = await tx.execute<{ digest: string }>(
          sql`select ${avatarUrlDigestSql(sql`${url}`)} as digest`,
        );
        expect(result.rows[0]?.digest).toBe(avatarUrlDigest(url));
      }
    });
  });
  it('requires two community members except for GitHub; presence matches reads, including staff/exclusions', async () => {
    const ws = await seedWorkspace(t.system);
    const rows = await t.db.tenant(ws, async (tx) => {
      const orgs = await tx
        .insert(schema.organisations)
        .values([
          { key: 'domain:one.test', domain: 'one.test', kind: 'email_domain', name: 'One' },
          { key: 'github:one', domain: 'github.test', kind: 'github_org', name: 'GitHub' },
          { key: 'domain:staff.test', domain: 'staff.test', kind: 'email_domain', name: 'Staff' },
          {
            key: 'domain:excluded.test',
            domain: 'excluded.test',
            kind: 'email_domain',
            name: 'Excluded',
          },
        ])
        .returning();
      for (const org of orgs) {
        const members = await logoMembers(tx, org.id, org.key === 'domain:excluded.test' ? 2 : 1);
        if (org.key === 'domain:staff.test')
          await tagMember(tx, { memberId: members[0] as string, tag: 'team' });
        await tx.insert(schema.entityImages).values({
          organisationKey: org.key,
          kind: 'logo',
          sourceDigest: 'old',
          sourceVersion: 'old',
          contentDigest: 'old',
          image: Buffer.from('old'),
        });
      }
      await tx
        .insert(schema.organisationExclusions)
        .values({ key: 'domain:excluded.test', excludedByType: 'user' });
      return orgs;
    });
    for (const org of rows) {
      const expected = org.kind === 'github_org';
      await t.db.tenant(ws, async (tx) => {
        const settings = await getWorkspaceSettings(tx);
        const result = await tx.execute<{ has: boolean }>(
          sql`select ${hasLogoSql(sql`${org.key}`, settings)} as has`,
        );
        expect(result.rows[0]?.has).toBe(expected);
        expect((await organisationLogo(tx, org.id)) !== null).toBe(expected);
        expect((await getOrganisation(tx, org.id)).hasLogo).toBe(expected);
      });
    }
    const listed = await t.db.tenant(ws, (tx) => listOrganisations(tx, { team: true }));
    expect(listed.organisations).toHaveLength(3);
    for (const org of listed.organisations) expect(org.hasLogo).toBe(org.key === 'github:one');
    const fetch = async () => new Response(new Uint8Array(await photoPng()));
    expect(
      await refreshOrganisationLogos(t.db, ws, {
        lookup: publicLookup,
        beforeFetch: async () => {},
        fetch,
      }),
    ).toMatchObject({ due: 1, fetched: 1, stored: 1 });
  });
  it('removes a protected GitHub organisation logo when its sole member is erased', async () => {
    const ws = await seedWorkspace(t.system);
    const seeded = await t.db.tenant(ws, async (tx) => {
      const [org] = await tx
        .insert(schema.organisations)
        .values({ key: 'github:solo', githubLogin: 'solo', kind: 'github_org', name: 'Solo' })
        .returning();
      if (!org) throw new Error('missing org');
      const [member] = await logoMembers(tx, org.id, 1);
      const [tag] = await tx
        .insert(schema.tags)
        .values({ name: 'protected', entityTypes: ['organization'] })
        .returning();
      if (!tag || !member) throw new Error('missing fixtures');
      await tx.insert(schema.organisationTags).values({ organisationId: org.id, tagId: tag.id });
      await tx.insert(schema.entityImages).values({
        organisationKey: org.key,
        kind: 'logo',
        sourceDigest: 'old',
        sourceVersion: 'old',
        contentDigest: 'old',
        image: Buffer.from('old'),
      });
      return { org, member };
    });
    await redactMember(t.db, ws, { memberId: seeded.member, reason: 'sole member' });
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.entityImages))).toEqual([]);
    expect(await t.db.tenant(ws, (tx) => organisationLogo(tx, seeded.org.id))).toBeNull();
    expect(await refreshOrganisationLogos(t.db, ws, { dryRun: true })).toMatchObject({ due: 0 });
  });
  it('limits erasure logo cleanup to the erased member’s organisations', async () => {
    const ws = await seedWorkspace(t.system);
    const seeded = await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const member = await seedIdentity(tx, connection);
      const [tag] = await tx
        .insert(schema.tags)
        .values({ name: 'protected', entityTypes: ['organization'] })
        .returning();
      if (!tag) throw new Error('missing tag');
      const orgs = await tx
        .insert(schema.organisations)
        .values(
          ['first', 'second', 'unrelated'].map((name) => ({
            key: `github:${name}`,
            githubLogin: name,
            kind: 'github_org',
            name,
          })),
        )
        .returning();
      for (const org of orgs) {
        await tx.insert(schema.organisationTags).values({ organisationId: org.id, tagId: tag.id });
        if (org.key !== 'github:unrelated')
          await tx.insert(schema.organisationMembers).values({
            organisationId: org.id,
            memberId: member.memberId,
          });
        await tx.insert(schema.entityImages).values({
          organisationKey: org.key,
          kind: 'logo',
          sourceDigest: 'old',
          sourceVersion: 'old',
          contentDigest: 'old',
          image: Buffer.from('old'),
        });
      }
      return {
        memberId: member.memberId,
        unrelated: await tx
          .select()
          .from(schema.entityImages)
          .where(eq(schema.entityImages.organisationKey, 'github:unrelated')),
      };
    });
    await redactMember(t.db, ws, { memberId: seeded.memberId, reason: 'scoped logo cleanup' });
    // This unrelated legacy logo is also ineligible. Only the hourly sweep
    // should remove it; erasing another member must leave the entire row alone.
    expect(await t.db.tenant(ws, (tx) => tx.select().from(schema.entityImages))).toEqual(
      seeded.unrelated,
    );
  });
  it('selects due sources in SQL in batches of 200, and skips fresh rows before taking their fences', async () => {
    const ws = await seedWorkspace(t.system);
    await t.db.tenant(ws, async (tx) => {
      const connection = await seedConnection(tx);
      const first = await seedIdentity(tx, connection),
        second = await seedIdentity(tx, connection);
      const orgs = await tx
        .insert(schema.organisations)
        .values(
          Array.from({ length: 202 }, (_, n) => ({
            key: `domain:batch-${n}.test`,
            domain: `batch-${n}.test`,
            kind: 'email_domain',
            name: `Batch ${n}`,
          })),
        )
        .returning();
      await tx.insert(schema.organisationMembers).values(
        orgs.flatMap((org) =>
          [first, second].map((member) => ({
            organisationId: org.id,
            memberId: member.memberId,
          })),
        ),
      );
    });
    let calls = 0;
    const options = {
      lookup: publicLookup,
      beforeFetch: async () => {},
      fetch: async () => {
        calls++;
        return new Response(null, { status: 404 });
      },
    };
    expect(await refreshOrganisationLogos(t.db, ws, { ...options, dryRun: true })).toMatchObject({
      due: 202,
      wouldProcessThisRun: 200,
      fetched: 0,
    });
    expect(calls).toBe(0);
    expect(await refreshOrganisationLogos(t.db, ws, options)).toMatchObject({
      due: 200,
      fetched: 200,
    });
    expect(await refreshOrganisationLogos(t.db, ws, options)).toMatchObject({ due: 2, fetched: 2 });
    expect(await refreshOrganisationLogos(t.db, ws, options)).toMatchObject({ due: 0, fetched: 0 });
    expect(await refreshOrganisationLogos(t.db, ws, { ...options, dryRun: true })).toMatchObject({
      due: 0,
      wouldProcessThisRun: 0,
      fetched: 0,
      stored: 0,
    });
    expect(calls).toBe(404);
  });
});
