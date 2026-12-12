/**
 * The avatar-hashing step against a real Postgres, with a fetcher injected so
 * nothing here touches the network. The images are generated in the test with
 * the same `sharp` the step decodes with, so the assertions are about real
 * PNG/JPEG bytes rather than a stub's idea of them.
 */
import { hammingHex } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { and, eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  databaseUrl,
  freshDatabase,
  memberOf,
  seedConnection,
  seedIngestRun,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { AVATAR_THUMBNAIL_BATCH } from '../src/avatars.js';
import * as thumbnails from '../src/image-decode.js';
import {
  avatarUrlDigest,
  hashAvatars,
  matchIdentities,
  pendingAvatarCount,
  rebuildKeys,
  refreshKeyCounts,
} from '../src/index.js';
import {
  fetcherOver,
  identiconPng,
  letterPng,
  photoJpeg,
  photoPng,
  publicLookup,
  solidPng,
  truncatedPhoto,
} from './avatar-fixtures.js';

describe.skipIf(databaseUrl() === null)('hashAvatars', () => {
  let t: TestDatabase;
  let ws: string;

  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });

  const T0 = new Date('2026-09-01T00:00:00.000Z');

  /** Seed identities carrying one `avatar_url` each; returns their ids in order. */
  async function seed(
    workspaceId: string,
    urls: readonly { externalId: string; url: string; source?: 'slack' | 'github'; id?: string }[],
  ): Promise<string[]> {
    return t.db.tenant(workspaceId, async (tx) => {
      const connectionId = await seedConnection(tx, 'slack');
      const runId = await seedIngestRun(tx, connectionId);
      const ids: string[] = [];
      for (const u of urls) {
        const [m] = await tx.insert(schema.members).values({}).returning({ id: schema.members.id });
        const [i] = await tx
          .insert(schema.identities)
          .values({
            ...(u.id !== undefined ? { id: u.id } : {}),
            connectionId,
            sourceKind: u.source ?? 'slack',
            externalId: u.externalId,
            memberId: (m as { id: string }).id,
          })
          .returning({ id: schema.identities.id });
        const id = (i as { id: string }).id;
        ids.push(id);
        await tx.insert(schema.observations).values({
          identityId: id,
          field: 'avatar_url',
          value: u.url,
          valueNorm: u.url.toLowerCase(),
          observedAt: T0,
          ingestRunId: runId,
        });
      }
      return ids;
    });
  }

  const obsOf = (workspaceId: string, identityId: string) =>
    t.db.tenant(workspaceId, (tx) =>
      tx
        .select({ field: schema.observations.field, value: schema.observations.value })
        .from(schema.observations)
        .where(
          and(
            eq(schema.observations.identityId, identityId),
            inArray(schema.observations.field, ['avatar_hash', 'avatar_kind']),
          ),
        ),
    );

  it('hashes a photo, and gives a placeholder a kind and deliberately no hash', async () => {
    ws = await seedWorkspace(t.system);
    const [photo, solid, identicon] = await Promise.all([photoPng(), solidPng(), identiconPng()]);
    const urls = {
      'https://cdn.test/photo.png': photo,
      'https://cdn.test/solid.png': solid,
      'https://cdn.test/identicon.png': identicon,
    };
    const ids = await seed(ws, [
      { externalId: 'U1', url: 'https://cdn.test/photo.png' },
      { externalId: 'U2', url: 'https://cdn.test/solid.png' },
      { externalId: 'U3', url: 'https://cdn.test/identicon.png' },
    ]);

    const before = await t.db.tenant(ws, (tx) => pendingAvatarCount(tx));
    expect(before).toBe(3);

    const r = await hashAvatars(t.db, ws, {
      fetch: fetcherOver(urls),
      lookup: publicLookup,
      hostDelayMs: 0,
    });
    expect(r).toMatchObject({
      candidates: 3,
      urls: 3,
      cached: 0,
      fetched: 3,
      hashed: 1,
      placeholders: 2,
      unavailable: 0,
      undecodable: 0,
    });
    expect(r.byKind).toEqual({ photo: 1, default: 1, identicon: 1 });
    const thumbnails = await t.db.tenant(ws, (tx) => tx.select().from(schema.entityImages));
    expect(thumbnails).toHaveLength(1);
    expect(thumbnails[0]).toMatchObject({
      identityId: ids[0],
      kind: 'photo',
      width: 96,
      height: 96,
    });
    expect(thumbnails[0]?.image?.subarray(8, 12).toString()).toBe('WEBP');

    const [a, b, c] = await Promise.all(ids.map((id) => obsOf(ws, id)));
    expect(a?.map((o) => o.field).sort()).toEqual(['avatar_hash', 'avatar_kind']);
    expect(a?.find((o) => o.field === 'avatar_hash')?.value).toMatch(/^[0-9a-f]{16}$/);
    // The safety property: no hash exists for a shared placeholder image.
    expect(b).toEqual([{ field: 'avatar_kind', value: 'default' }]);
    expect(c).toEqual([{ field: 'avatar_kind', value: 'identicon' }]);

    expect(await t.db.tenant(ws, (tx) => pendingAvatarCount(tx))).toBe(0);
  });

  it('excludes an antialiased letter avatar, edge tones and all', async () => {
    const w = await seedWorkspace(t.system);
    const ids = await seed(w, [{ externalId: 'UL0', url: 'https://cdn.test/letter.png' }]);
    const r = await hashAvatars(t.db, w, {
      lookup: publicLookup,
      hostDelayMs: 0,
      fetch: fetcherOver({ 'https://cdn.test/letter.png': await letterPng() }),
    });
    expect(r).toMatchObject({ hashed: 0, placeholders: 1 });
    expect(await obsOf(w, ids[0] as string)).toEqual([{ field: 'avatar_kind', value: 'letter' }]);
  });

  it('gives the same person the same hash across two sources and CDNs', async () => {
    const w = await seedWorkspace(t.system);
    const [png, jpeg] = await Promise.all([photoPng(23), photoJpeg(23)]);
    const ids = await seed(w, [
      { externalId: 'U10', url: 'https://slack.test/jane_512.png', source: 'slack' },
      { externalId: 'U11', url: 'https://gh.test/u/9?v=4', source: 'github' },
    ]);
    await hashAvatars(t.db, w, {
      lookup: publicLookup,
      fetch: fetcherOver({
        'https://slack.test/jane_512.png': png,
        'https://gh.test/u/9?v=4': jpeg,
      }),
      hostDelayMs: 0,
    });
    const [x, y] = await Promise.all((ids as string[]).map((id) => obsOf(w, id)));
    const hx = x?.find((o) => o.field === 'avatar_hash')?.value as string;
    const hy = y?.find((o) => o.field === 'avatar_hash')?.value as string;
    expect(hx).toMatch(/^[0-9a-f]{16}$/);
    // Not necessarily identical after a resize and a JPEG round trip, but well
    // inside the +4.0 band, and inside the ≤3 that guarantees a shared key band.
    expect(hammingHex(hx, hy)).toBeLessThanOrEqual(3);
  });

  it('feeds avatar_band keys to blocking, which is what wakes the signal up', async () => {
    const w = await seedWorkspace(t.system);
    const [png, jpeg, solid] = await Promise.all([
      photoPng(41),
      photoJpeg(41),
      solidPng({ r: 10, g: 10, b: 10 }),
    ]);
    const ids = await seed(w, [
      { externalId: 'U20', url: 'https://slack.test/a.png', source: 'slack' },
      { externalId: 'U21', url: 'https://gh.test/a.png', source: 'github' },
      { externalId: 'U22', url: 'https://slack.test/default.png', source: 'slack' },
      { externalId: 'U23', url: 'https://gh.test/default.png', source: 'github' },
    ]);
    await hashAvatars(t.db, w, {
      lookup: publicLookup,
      fetch: fetcherOver({
        'https://slack.test/a.png': png,
        'https://gh.test/a.png': jpeg,
        'https://slack.test/default.png': solid,
        'https://gh.test/default.png': solid,
      }),
      hostDelayMs: 0,
    });
    // No `rebuildKeys` here on purpose: the step has to leave the keys correct
    // by itself, or the hashes sit in the database with no band over them and
    // the signal cannot contribute to matching.
    const bands = await t.db.tenant(w, async (tx) => {
      return tx
        .select({ identityId: schema.identityKeys.identityId, value: schema.identityKeys.value })
        .from(schema.identityKeys)
        .where(eq(schema.identityKeys.kind, 'avatar_band'));
    });
    const forIdentity = (id: string) =>
      bands.filter((b) => b.identityId === id).map((b) => b.value);
    expect(forIdentity(ids[0] as string)).toHaveLength(4);
    expect(forIdentity(ids[1] as string)).toHaveLength(4);
    // Hamming ≤ 3 guarantees a shared band, which is the whole point of the key.
    expect(
      forIdentity(ids[0] as string).some((v) => forIdentity(ids[1] as string).includes(v)),
    ).toBe(true);
    // The two identities sharing one default image get no band at all.
    expect(forIdentity(ids[2] as string)).toEqual([]);
    expect(forIdentity(ids[3] as string)).toEqual([]);
  });

  it('links two identities on the avatar anchor that nothing else would link', async () => {
    const w = await seedWorkspace(t.system);
    const [png, jpeg] = await Promise.all([photoPng(77), photoJpeg(77)]);
    const ids = await seed(w, [
      { externalId: 'U30', url: 'https://slack.test/p.png', source: 'slack' },
      { externalId: 'U31', url: 'https://gh.test/p.png', source: 'github' },
    ]);
    // Enough of a name to clear the review floor, but no anchor without the avatar.
    await t.db.tenant(w, async (tx) => {
      const [run] = await tx.select({ id: schema.ingestRuns.id }).from(schema.ingestRuns).limit(1);
      for (const [i, id] of (ids as string[]).entries()) {
        await tx.insert(schema.observations).values({
          identityId: id,
          field: 'name',
          value: i === 0 ? 'Marguerite Ashdown' : 'Marguerite Ashdown',
          valueNorm: 'ashdown marguerite',
          observedAt: T0,
          ingestRunId: (run as { id: string }).id,
        });
      }
    });

    const withoutAvatar = await t.db.tenant(w, async (tx) => {
      await rebuildKeys(tx, 'all');
      await refreshKeyCounts(tx);
      await matchIdentities(tx, 'all');
      return memberOf(tx, ids[0] as string);
    });
    expect(withoutAvatar).not.toBe(await t.db.tenant(w, (tx) => memberOf(tx, ids[1] as string)));

    await hashAvatars(t.db, w, {
      lookup: publicLookup,
      fetch: fetcherOver({
        'https://slack.test/p.png': png,
        'https://gh.test/p.png': jpeg,
      }),
      hostDelayMs: 0,
    });
    const linked = await t.db.tenant(w, async (tx) => {
      await refreshKeyCounts(tx);
      await matchIdentities(tx, 'all');
      return (await memberOf(tx, ids[0] as string)) === (await memberOf(tx, ids[1] as string));
    });
    expect(linked).toBe(true);
  });

  it('treats a refused or missing URL as unavailable and keeps going', async () => {
    const w = await seedWorkspace(t.system);
    const png = await photoPng(5);
    await seed(w, [
      { externalId: 'U40', url: 'https://slack.test/expired.png' },
      { externalId: 'U41', url: 'https://slack.test/gone.png' },
      { externalId: 'U42', url: 'https://slack.test/ok.png' },
      { externalId: 'U43', url: 'ftp://slack.test/nope.png' },
    ]);
    const r = await hashAvatars(t.db, w, {
      lookup: publicLookup,
      hostDelayMs: 0,
      fetch: fetcherOver({
        'https://slack.test/expired.png': 403,
        'https://slack.test/gone.png': 404,
        'https://slack.test/ok.png': png,
      }),
    });
    expect(r).toMatchObject({ candidates: 4, hashed: 1, unavailable: 3, undecodable: 0 });
    // Remembered as unavailable, so a re-run asks the same dead URLs nothing —
    // and does not count them as work left to do.
    const seen: string[] = [];
    const again = await hashAvatars(t.db, w, {
      lookup: publicLookup,
      hostDelayMs: 0,
      fetch: fetcherOver({}, seen),
    });
    expect(again.candidates).toBe(0);
    expect(seen).toEqual([]);
    expect(await t.db.tenant(w, (tx) => pendingAvatarCount(tx))).toBe(0);
  });

  it('does not let dead URLs take every --limit slot on every run', async () => {
    const w = await seedWorkspace(t.system);
    const png = await photoPng(71);
    // The dead ones sort first by identity id, which is the candidate order.
    await seed(w, [
      {
        externalId: 'UL0',
        url: 'https://slack.test/dead0.png',
        id: '00000000-0000-4000-8000-0000000000a0',
      },
      {
        externalId: 'UL1',
        url: 'https://slack.test/dead1.html',
        id: '00000000-0000-4000-8000-0000000000a1',
      },
      {
        externalId: 'UL2',
        url: 'https://slack.test/live2.png',
        id: 'ffffffff-0000-4000-8000-0000000000a2',
      },
      {
        externalId: 'UL3',
        url: 'https://slack.test/live3.png',
        id: 'ffffffff-0000-4000-8000-0000000000a3',
      },
    ]);
    const fetch = fetcherOver({
      'https://slack.test/dead0.png': 410,
      'https://slack.test/dead1.html': Buffer.from('<!doctype html>'),
      'https://slack.test/live2.png': png,
      'https://slack.test/live3.png': png,
    });
    const first = await hashAvatars(t.db, w, {
      lookup: publicLookup,
      hostDelayMs: 0,
      limit: 2,
      fetch,
    });
    expect(first).toMatchObject({ candidates: 2, unavailable: 1, undecodable: 1, hashed: 0 });
    expect(await t.db.tenant(w, (tx) => pendingAvatarCount(tx))).toBe(2);
    const second = await hashAvatars(t.db, w, {
      lookup: publicLookup,
      hostDelayMs: 0,
      limit: 2,
      fetch,
    });
    expect(second).toMatchObject({ candidates: 2, hashed: 2, unavailable: 0, undecodable: 0 });
    expect(await t.db.tenant(w, (tx) => pendingAvatarCount(tx))).toBe(0);
  });

  it('records bytes that are not an image as undecodable rather than failing the run', async () => {
    const w = await seedWorkspace(t.system);
    await seed(w, [{ externalId: 'U50', url: 'https://slack.test/login.html' }]);
    const html = Buffer.from('<!doctype html><title>sign in</title>');
    const r = await hashAvatars(t.db, w, {
      lookup: publicLookup,
      hostDelayMs: 0,
      fetch: fetcherOver({ 'https://slack.test/login.html': html }),
    });
    expect(r).toMatchObject({ candidates: 1, undecodable: 1, hashed: 0, observations: 0 });
  });

  it('follows a redirect and reads the default off the URL it lands on', async () => {
    const w = await seedWorkspace(t.system);
    const photo = await photoPng(3);
    const gravatar = 'https://secure.gravatar.com/avatar/9f2c1a?s=192';
    const slackDefault = 'https://a.slack-edge.com/df10d/img/avatars/ava_0002-192.png';
    const ids = await seed(w, [{ externalId: 'U60', url: gravatar }]);
    const r = await hashAvatars(t.db, w, {
      lookup: publicLookup,
      hostDelayMs: 0,
      fetch: fetcherOver({
        [gravatar]: { redirectTo: slackDefault },
        // Pixels that would otherwise pass as a photograph.
        [slackDefault]: photo,
      }),
    });
    expect(r).toMatchObject({ hashed: 0, placeholders: 1 });
    expect(await obsOf(w, ids[0] as string)).toEqual([{ field: 'avatar_kind', value: 'default' }]);
  });

  it('stops at the redirect limit', async () => {
    const w = await seedWorkspace(t.system);
    await seed(w, [{ externalId: 'U70', url: 'https://a.test/1' }]);
    const r = await hashAvatars(t.db, w, {
      lookup: publicLookup,
      hostDelayMs: 0,
      maxRedirects: 2,
      fetch: fetcherOver({
        'https://a.test/1': { redirectTo: 'https://a.test/2' },
        'https://a.test/2': { redirectTo: 'https://a.test/3' },
        'https://a.test/3': { redirectTo: 'https://a.test/4' },
        'https://a.test/4': { redirectTo: 'https://a.test/5' },
      }),
    });
    expect(r.unavailable).toBe(1);
  });

  it('refuses a body over the byte cap without buffering it', async () => {
    const w = await seedWorkspace(t.system);
    await seed(w, [{ externalId: 'U80', url: 'https://big.test/huge.png' }]);
    const big = await photoPng(9, 900);
    const r = await hashAvatars(t.db, w, {
      lookup: publicLookup,
      hostDelayMs: 0,
      maxBytes: 1024,
      fetch: fetcherOver({ 'https://big.test/huge.png': big }),
    });
    expect(r).toMatchObject({ unavailable: 1, hashed: 0 });
  });

  it('retries a network error and then gives up, without aborting the run', async () => {
    const w = await seedWorkspace(t.system);
    const png = await photoPng(13);
    await seed(w, [
      { externalId: 'U90', url: 'https://flaky.test/a.png' },
      { externalId: 'U91', url: 'https://flaky.test/b.png' },
    ]);
    let aCalls = 0;
    let bCalls = 0;
    const r = await hashAvatars(t.db, w, {
      lookup: publicLookup,
      hostDelayMs: 0,
      retries: 2,
      sleep: async () => undefined,
      fetch: async (url) => {
        if (url.endsWith('a.png')) {
          aCalls += 1;
          if (aCalls < 2) throw new TypeError('socket hang up');
          return new Response(new Uint8Array(png), { status: 200 });
        }
        bCalls += 1;
        throw new TypeError('ECONNRESET');
      },
    });
    expect(aCalls).toBe(2);
    expect(bCalls).toBe(3); // the first attempt plus two retries
    expect(r).toMatchObject({ hashed: 1, unavailable: 1 });
  });

  it('never retries an HTTP status', async () => {
    const w = await seedWorkspace(t.system);
    await seed(w, [{ externalId: 'UA0', url: 'https://x.test/500.png' }]);
    let calls = 0;
    await hashAvatars(t.db, w, {
      lookup: publicLookup,
      hostDelayMs: 0,
      retries: 3,
      sleep: async () => undefined,
      fetch: async () => {
        calls += 1;
        return new Response(null, { status: 500 });
      },
    });
    expect(calls).toBe(1);
  });

  it('holds concurrency at the limit and spaces same-host requests', async () => {
    const w = await seedWorkspace(t.system);
    const png = await photoPng(2, 64);
    const urls = Array.from({ length: 12 }, (_, i) => `https://cdn.test/a${i}.png`);
    await seed(
      w,
      urls.map((url, i) => ({ externalId: `UB${i}`, url })),
    );
    let inFlight = 0;
    let peak = 0;
    const waits: number[] = [];
    // A clock only the fake sleep advances. With the wall clock, a slow
    // machine lets real time pass the 25 ms spacing between requests, and
    // the later ones rightly need no wait at all.
    let clock = T0.getTime();
    await hashAvatars(t.db, w, {
      lookup: publicLookup,
      concurrency: 4,
      hostDelayMs: 25,
      now: () => new Date(clock),
      sleep: async (ms) => {
        waits.push(ms);
        clock += ms;
      },
      fetch: async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight -= 1;
        return new Response(new Uint8Array(png), { status: 200 });
      },
    });
    expect(peak).toBeLessThanOrEqual(4);
    expect(waits.filter((w) => w > 0).length).toBeGreaterThanOrEqual(urls.length - 4);
  });

  it('reads a repeated URL from the cache instead of fetching it again', async () => {
    const w = await seedWorkspace(t.system);
    const shared = 'https://cdn.test/team-logo.png';
    const logo = await solidPng({ r: 200, g: 30, b: 30 });
    await seed(w, [
      { externalId: 'UC0', url: shared },
      { externalId: 'UC1', url: shared },
      { externalId: 'UC2', url: shared },
    ]);
    const seen: string[] = [];
    const r = await hashAvatars(t.db, w, {
      lookup: publicLookup,
      hostDelayMs: 0,
      fetch: fetcherOver({ [shared]: logo }, seen),
    });
    expect(r).toMatchObject({ candidates: 3, urls: 1, fetched: 1, placeholders: 3 });
    expect(seen).toEqual([shared]);
    const row = await t.db.tenant(w, (tx) =>
      tx
        .select()
        .from(schema.avatarHashes)
        .where(eq(schema.avatarHashes.urlDigest, avatarUrlDigest(shared))),
    );
    expect(row[0]).toMatchObject({ status: 'placeholder', hash: null, kind: 'default' });
    expect(row[0]?.width).toBe(64);
  });

  it('backfills old hash-only photos, reusing a stored copy or one download per URL', async () => {
    const w = await seedWorkspace(t.system),
      url = 'https://cdn.test/shared-photo.png';
    const png = await photoPng(37);
    const ids = await seed(w, [
      { externalId: 'OLD1', url },
      { externalId: 'OLD2', url },
    ]);
    const seen: string[] = [];
    const options = {
      lookup: publicLookup,
      hostDelayMs: 0,
      fetch: fetcherOver({ [url]: png }, seen),
    };
    await hashAvatars(t.db, w, options);
    expect(seen).toEqual([url]);
    await t.db.tenant(w, (tx) =>
      tx.delete(schema.entityImages).where(eq(schema.entityImages.identityId, ids[0] as string)),
    );
    expect(await t.db.tenant(w, (tx) => pendingAvatarCount(tx))).toBe(1);
    expect(await hashAvatars(t.db, w, options)).toMatchObject({
      candidates: 1,
      fetched: 0,
      cached: 1,
    });
    expect(seen).toEqual([url]);
    await t.db.tenant(w, (tx) => tx.delete(schema.entityImages));
    expect(await t.db.tenant(w, (tx) => pendingAvatarCount(tx))).toBe(2);
    expect(await hashAvatars(t.db, w, options)).toMatchObject({ candidates: 2, fetched: 1 });
    expect(seen).toEqual([url, url]);
    expect(await t.db.tenant(w, (tx) => tx.select().from(schema.entityImages))).toHaveLength(2);
  });

  it('hashes again when the person changes their avatar', async () => {
    const w = await seedWorkspace(t.system);
    const [first, second] = await Promise.all([photoPng(19), photoPng(87)]);
    const ids = await seed(w, [{ externalId: 'UF0', url: 'https://cdn.test/old.png' }]);
    const id = ids[0] as string;
    await hashAvatars(t.db, w, {
      lookup: publicLookup,
      hostDelayMs: 0,
      fetch: fetcherOver({ 'https://cdn.test/old.png': first }),
    });
    const before = (await obsOf(w, id)).find((o) => o.field === 'avatar_hash')?.value as string;
    expect(before).toMatch(/^[0-9a-f]{16}$/);
    expect(await t.db.tenant(w, (tx) => pendingAvatarCount(tx))).toBe(0);

    // A later ingest sees a new profile picture.
    await t.db.tenant(w, async (tx) => {
      const [run] = await tx.select({ id: schema.ingestRuns.id }).from(schema.ingestRuns).limit(1);
      await tx.insert(schema.observations).values({
        identityId: id,
        field: 'avatar_url',
        value: 'https://cdn.test/new.png',
        valueNorm: 'https://cdn.test/new.png',
        observedAt: new Date('2026-09-05T00:00:00.000Z'),
        ingestRunId: (run as { id: string }).id,
      });
    });
    expect(await t.db.tenant(w, (tx) => pendingAvatarCount(tx))).toBe(1);

    const r = await hashAvatars(t.db, w, {
      lookup: publicLookup,
      hostDelayMs: 0,
      fetch: fetcherOver({ 'https://cdn.test/new.png': second }),
    });
    expect(r).toMatchObject({ candidates: 1, hashed: 1 });
    const hashes = (await obsOf(w, id))
      .filter((o) => o.field === 'avatar_hash')
      .map((o) => o.value);
    // Append-only: the old hash stays, so a source still serving the old
    // picture keeps matching.
    expect(hashes).toHaveLength(2);
    expect(hashes).toContain(before);
    const images = await t.db.tenant(w, (tx) => tx.select().from(schema.entityImages));
    expect(images).toHaveLength(1);
    expect(images[0]?.sourceDigest).toBe(avatarUrlDigest('https://cdn.test/new.png'));
  });

  it('fetches under --dry-run and writes nothing', async () => {
    const w = await seedWorkspace(t.system);
    const png = await photoPng(31);
    const ids = await seed(w, [{ externalId: 'UD0', url: 'https://cdn.test/d.png' }]);
    const r = await hashAvatars(t.db, w, {
      lookup: publicLookup,
      hostDelayMs: 0,
      dryRun: true,
      fetch: fetcherOver({ 'https://cdn.test/d.png': png }),
    });
    expect(r).toMatchObject({ dryRun: true, fetched: 1, hashed: 1, observations: 2 });
    expect(await obsOf(w, ids[0] as string)).toEqual([]);
    expect(await t.db.tenant(w, (tx) => pendingAvatarCount(tx))).toBe(1);
  });

  it('honours --limit and stays inside one connection', async () => {
    const w = await seedWorkspace(t.system);
    const png = await photoPng(61, 128);
    await seed(w, [
      { externalId: 'UE0', url: 'https://cdn.test/e0.png' },
      { externalId: 'UE1', url: 'https://cdn.test/e1.png' },
      { externalId: 'UE2', url: 'https://cdn.test/e2.png' },
    ]);
    const other = await t.db.tenant(w, (tx) => seedConnection(tx, 'github'));
    const r = await hashAvatars(t.db, w, {
      lookup: publicLookup,
      hostDelayMs: 0,
      limit: 2,
      fetch: fetcherOver({
        'https://cdn.test/e0.png': png,
        'https://cdn.test/e1.png': png,
        'https://cdn.test/e2.png': png,
      }),
    });
    expect(r.candidates).toBe(2);
    const scoped = await hashAvatars(t.db, w, {
      lookup: publicLookup,
      hostDelayMs: 0,
      connectionId: other,
      fetch: fetcherOver({}),
    });
    expect(scoped.candidates).toBe(0);
  });
  it.each(['jpeg', 'png'] as const)(
    'hashes a truncated %s and stores its thumbnail',
    async (format) => {
      const workspace = await seedWorkspace(t.system);
      const url = `https://cdn.test/truncated.${format}`;
      const bytes = await truncatedPhoto(format);
      await seed(workspace, [{ externalId: 'truncated', url }]);
      const result = await hashAvatars(t.db, workspace, {
        lookup: publicLookup,
        hostDelayMs: 0,
        fetch: fetcherOver({ [url]: bytes }),
      });
      expect(result).toMatchObject({ hashed: 1, undecodable: 0, observations: 2 });
      expect(
        await t.db.tenant(workspace, (tx) => tx.select().from(schema.entityImages)),
      ).toHaveLength(1);
    },
  );
  it('keeps the hash when thumbnail encoding fails', async () => {
    const workspace = await seedWorkspace(t.system);
    const url = 'https://cdn.test/no-thumbnail';
    await seed(workspace, [{ externalId: 'photo', url }]);
    const stub = vi.spyOn(thumbnails, 'decodedThumbnail').mockResolvedValueOnce(null);
    try {
      const result = await hashAvatars(t.db, workspace, {
        lookup: publicLookup,
        fetch: fetcherOver({ [url]: await photoPng() }),
      });
      expect(result).toMatchObject({ hashed: 1, undecodable: 0, observations: 2 });
      const cache = await t.db.tenant(workspace, (tx) => tx.select().from(schema.avatarHashes));
      expect(cache[0]).toMatchObject({ status: 'hashed', kind: 'photo' });
      expect(cache[0]?.hash).not.toBeNull();
      expect(
        await t.db.tenant(workspace, (tx) => tx.select().from(schema.entityImages)),
      ).toHaveLength(0);
    } finally {
      stub.mockRestore();
    }
  });
  it.each([404, 503])(
    'preserves a cached hash after HTTP %i and does not append duplicate observations',
    async (status) => {
      const workspace = await seedWorkspace(t.system);
      const url = 'https://cdn.test/expired';
      const [id] = await seed(workspace, [{ externalId: 'photo', url }]);
      await hashAvatars(t.db, workspace, {
        lookup: publicLookup,
        fetch: fetcherOver({ [url]: await photoPng() }),
      });
      const before = await t.db.tenant(workspace, async (tx) => {
        await tx.delete(schema.entityImages);
        // Simulate a pre-thumbnail cache row.
        await tx.update(schema.avatarHashes).set({ detail: null });
        return tx.select().from(schema.avatarHashes);
      });
      const result = await hashAvatars(t.db, workspace, {
        lookup: publicLookup,
        fetch: fetcherOver({ [url]: status }),
      });
      expect(result).toMatchObject({
        fetched: 1,
        hashed: 1,
        unavailable: 0,
        observations: 0,
        keyed: 0,
      });
      const after = await t.db.tenant(workspace, (tx) => tx.select().from(schema.avatarHashes));
      expect(after[0]).toMatchObject({ status: 'hashed', kind: 'photo', hash: before[0]?.hash });
      expect(await obsOf(workspace, id as string)).toHaveLength(2);
      const fetch = vi.fn();
      expect(await hashAvatars(t.db, workspace, { fetch })).toMatchObject({
        fetched: 0,
        candidates: 0,
      });
      expect(fetch).not.toHaveBeenCalled();
    },
  );
  it('backfills missing thumbnails in bounded batches, reuses existing ones, and appends no duplicate observations', async () => {
    const workspace = await seedWorkspace(t.system);
    const total = AVATAR_THUMBNAIL_BATCH + 2;
    const urls = Array.from({ length: total }, (_, i) => ({
      externalId: `U${i}`,
      url: `https://cdn.test/${i}`,
    }));
    const ids = await seed(workspace, urls);
    await t.db.tenant(workspace, async (tx) => {
      const [run] = await tx.select().from(schema.ingestRuns).limit(1);
      if (!run) throw new Error('missing run');
      for (let n = 0; n < total; n++) {
        const identityId = ids[n] as string;
        await tx.insert(schema.avatarHashes).values({
          urlDigest: avatarUrlDigest(urls[n]?.url ?? ''),
          status: 'hashed',
          kind: 'photo',
          hash: '0123456789abcdef',
        });
        await tx.insert(schema.observations).values([
          {
            identityId,
            field: 'avatar_hash',
            value: '0123456789abcdef',
            observedAt: new Date(),
            ingestRunId: run.id,
          },
          {
            identityId,
            field: 'avatar_kind',
            value: 'photo',
            observedAt: new Date(),
            ingestRunId: run.id,
          },
        ]);
      }
    });
    const png = await photoPng();
    const fetch = vi.fn(async () => new Response(new Uint8Array(png)));
    const options = { fetch, lookup: publicLookup, hostDelayMs: 0 };
    expect(await hashAvatars(t.db, workspace, options)).toMatchObject({
      fetched: AVATAR_THUMBNAIL_BATCH,
      observations: 0,
      keyed: 0,
    });
    expect(fetch).toHaveBeenCalledTimes(AVATAR_THUMBNAIL_BATCH);
    expect(await hashAvatars(t.db, workspace, options)).toMatchObject({
      fetched: 2,
      observations: 0,
    });
    await seed(workspace, [{ externalId: 'another', url: urls[0]?.url ?? '' }]);
    expect(await hashAvatars(t.db, workspace, options)).toMatchObject({
      fetched: 0,
      cached: 1,
      observations: 2,
    });
    expect(await hashAvatars(t.db, workspace, options)).toMatchObject({
      fetched: 0,
      candidates: 0,
    });
  });
});
