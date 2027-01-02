import type { CommunityLogo, Connector } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { eq, sql } from 'drizzle-orm';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  databaseUrl,
  freshDatabase,
  seedConnection,
  seedWorkspace,
  type TestDatabase,
} from '../../db/test/harness.js';
import { workspaceLogoThumbnail } from '../src/image-thumbnail.js';
import {
  preparedLogo,
  refreshWorkspaceLogo,
  setWorkspaceLogo,
  type WorkspaceLogoRuntime,
  workspaceLogoDue,
  workspaceLogoImage,
  workspaceLogoView,
} from '../src/workspace-logo.js';
import { photoPng, solidPng } from './avatar-fixtures.js';

const pixel = async (image: Buffer, x: number, y: number) => {
  const { data, info } = await sharp(image).raw().toBuffer({ resolveWithObject: true });
  const at = (y * info.width + x) * info.channels;
  return [...data.subarray(at, at + 3)];
};

/** GitHub's generated picture: a grey border and mirrored 70px blocks. */
async function identicon(size = 420) {
  const block = (x: number, y: number) =>
    `<rect x="${35 + x * 70}" y="${35 + y * 70}" width="70" height="70" fill="#b15ae0"/>`;
  return sharp(
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 420 420" width="${size}" height="${size}" shape-rendering="crispEdges"><rect width="420" height="420" fill="#f0f0f0"/>${[
        [0, 0],
        [4, 0],
        [2, 1],
        [1, 3],
        [3, 3],
        [2, 4],
      ]
        .map(([x = 0, y = 0]) => block(x, y))
        .join('')}</svg>`,
    ),
  )
    .png()
    .toBuffer();
}

describe('the stored logo', () => {
  it('is a 256px WebP inside the column limit', async () => {
    const image = (await workspaceLogoThumbnail(await photoPng(3, 900))) as Buffer;
    expect(await sharp(image).metadata()).toMatchObject({
      format: 'webp',
      width: 256,
      height: 256,
    });
    expect(image.length).toBeLessThanOrEqual(65536);
  });

  it('shows a wide transparent mark whole, on white', async () => {
    const wide = await sharp({
      create: { width: 400, height: 100, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    })
      .composite([
        {
          input: await sharp({
            create: { width: 400, height: 50, channels: 3, background: '#000000' },
          })
            .png()
            .toBuffer(),
          top: 25,
          left: 0,
        },
      ])
      .png()
      .toBuffer();
    const image = (await workspaceLogoThumbnail(wide)) as Buffer;
    expect(Math.min(...(await pixel(image, 128, 10)))).toBeGreaterThan(245);
    expect(Math.max(...(await pixel(image, 8, 128)))).toBeLessThan(20);
    expect(Math.max(...(await pixel(image, 247, 128)))).toBeLessThan(20);
  });

  it('refuses the picture GitHub draws for an organisation that set none', async () => {
    const generated = await identicon();
    expect(await workspaceLogoThumbnail(generated, { refuseIdenticon: true })).toBeNull();
    expect(await workspaceLogoThumbnail(generated)).not.toBeNull();
    // A real logo at GitHub's size, and a flat one, are both somebody's choice.
    const photo = await photoPng(5, 420);
    expect(await workspaceLogoThumbnail(photo, { refuseIdenticon: true })).not.toBeNull();
    const flat = await sharp(await solidPng())
      .resize(420, 420)
      .png()
      .toBuffer();
    expect(await workspaceLogoThumbnail(flat, { refuseIdenticon: true })).not.toBeNull();
    // Two flat colours on GitHub's own grey, but not mirrored.
    const corner = await sharp({
      create: { width: 420, height: 420, channels: 3, background: '#f0f0f0' },
    })
      .composite([
        { input: await sharp(flat).resize(140, 140).png().toBuffer(), top: 70, left: 70 },
      ])
      .png()
      .toBuffer();
    expect(await workspaceLogoThumbnail(corner, { refuseIdenticon: true })).not.toBeNull();
  });

  it.each([
    ['words', Buffer.from('not an image')],
    ['an SVG', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>')],
    ['nothing', Buffer.alloc(0)],
  ])('refuses %s as an upload', async (_what, bytes) => {
    await expect(preparedLogo(bytes)).rejects.toMatchObject({
      code: 'USAGE',
      message:
        'That file is not an image Datum can read. Choose a PNG, JPEG, GIF or WebP of up to 16 megapixels.',
    });
  });
  it('refuses an upload over 8 MB before decoding it', async () => {
    await expect(preparedLogo(Buffer.alloc(8 * 1024 * 1024 + 1))).rejects.toThrow('over 8 MB');
  });
});

describe.skipIf(databaseUrl() === null)('a workspace logo', () => {
  let t: TestDatabase;
  let ws: string;
  let clock: number;
  const logos = new Map<string, () => Promise<CommunityLogo | null>>();
  const pictures = new Map<string, () => Response>();
  const asked: string[] = [];
  let runtime: WorkspaceLogoRuntime;

  beforeAll(async () => {
    t = await freshDatabase();
  });
  afterAll(async () => {
    await t?.close();
  });
  beforeEach(async () => {
    ws = await seedWorkspace(t.system);
    clock = Date.now();
    logos.clear();
    pictures.clear();
    asked.length = 0;
    runtime = {
      connectorFor: ({ kind }) =>
        ({
          name: kind,
          setup: { inputs: [] },
          configSchema: z.looseObject({}),
          // `csv` stands for a source that has no logo to give.
          ...(kind === 'csv'
            ? {}
            : {
                logo: async (ctx: { connectionId: string }) => {
                  asked.push(ctx.connectionId);
                  return (await logos.get(ctx.connectionId)?.()) ?? null;
                },
              }),
        }) as unknown as Connector,
      credentialsFor: (_connector, stored) => stored,
      fetch: vi.fn(
        async (url) => pictures.get(String(url))?.() ?? new Response(null, { status: 404 }),
      ),
      now: () => new Date(clock),
    };
  });

  const tenant = <T>(fn: Parameters<typeof t.db.tenant<T>>[1]) => t.db.tenant(ws, fn);
  /** Connected a minute apart, in the order called. */
  let connected = 0;
  async function connect(kind: 'slack' | 'github' | 'discourse' | 'csv', logo?: Buffer | null) {
    const id = await tenant(async (tx) => {
      const connection = await seedConnection(tx, kind);
      await tx
        .update(schema.connections)
        .set({
          status: 'active',
          createdAt: new Date(Date.now() - 86_400_000 + connected++ * 60_000),
        })
        .where(eq(schema.connections.id, connection));
      return connection;
    });
    if (logo) give(id, logo);
    return id;
  }
  function give(id: string, logo: Buffer) {
    logos.set(id, async () => ({ url: `https://pictures.example/${id}` }));
    pictures.set(`https://pictures.example/${id}`, () => new Response(new Uint8Array(logo)));
  }
  const refresh = (options = {}) => refreshWorkspaceLogo(t.db, ws, runtime, options);
  const view = () => tenant(workspaceLogoView);
  const shown = async () => (await tenant(workspaceLogoImage))?.image ?? null;
  const upload = async (image: Buffer | null) => {
    const prepared = image && (await preparedLogo(image));
    await tenant((tx) => setWorkspaceLogo(tx, prepared, { type: 'user', id: 'owner' }));
  };
  const red = () => solidPng({ r: 200, g: 20, b: 20 });
  const green = () => solidPng({ r: 20, g: 200, b: 20 });

  it('is initials with no source, and asks nobody', async () => {
    expect(await view()).toEqual({ source: null, foundFrom: null });
    expect(await tenant((tx) => workspaceLogoDue(tx, runtime))).toBe(false);
    await connect('csv');
    expect(await tenant((tx) => workspaceLogoDue(tx, runtime))).toBe(false);
  });

  it('uses the first connected source that has one, in connection order', async () => {
    const none = await connect('discourse', null);
    const first = await connect('slack', await red());
    await connect('github', await green());
    expect(await refresh()).toEqual({
      source: 'connection',
      foundFrom: 'slack',
      asked: 2,
      failed: [],
    });
    expect(asked).toEqual([none, first]);
    expect((await pixel((await shown()) as Buffer, 9, 9))[0]).toBeGreaterThan(150);
  });

  it('puts an upload before any source, and goes back when it is removed', async () => {
    await connect('slack', await red());
    await refresh();
    await upload(await green());
    expect(await view()).toEqual({ source: 'upload', foundFrom: 'slack' });
    expect((await pixel((await shown()) as Buffer, 9, 9))[1]).toBeGreaterThan(150);
    await upload(null);
    expect(await view()).toEqual({ source: 'connection', foundFrom: 'slack' });
    expect((await pixel((await shown()) as Buffer, 9, 9))[0]).toBeGreaterThan(150);
    // Removing what is not there changes nothing and records nothing.
    await upload(null);
    const { rows } = await tenant((tx) =>
      tx.execute<{ n: number }>(
        sql`select count(*)::int n from audit_events where action = 'settings.logo'`,
      ),
    );
    expect(rows[0]?.n).toBe(2);
  });

  it('finds the next one when a source is disconnected, without showing the old one meanwhile', async () => {
    const slack = await connect('slack', await red());
    await connect('github', await green());
    await refresh();
    await tenant((tx) =>
      tx
        .update(schema.connections)
        .set({ status: 'disconnected' })
        .where(eq(schema.connections.id, slack)),
    );
    expect(await view()).toEqual({ source: null, foundFrom: null });
    expect(await shown()).toBeNull();
    expect(await tenant((tx) => workspaceLogoDue(tx, runtime))).toBe(true);
    expect(await refresh()).toMatchObject({ foundFrom: 'github', asked: 1 });
  });

  it('asks again when a source is connected or a day has passed, and not between', async () => {
    await connect('discourse', null);
    expect(await refresh()).toMatchObject({ source: null, asked: 1 });
    expect(await refresh()).toMatchObject({ source: null, asked: 0 });
    await connect('slack', await red());
    expect(await refresh()).toMatchObject({ foundFrom: 'slack', asked: 2 });
    clock += 23 * 3_600_000;
    expect(await refresh()).toMatchObject({ foundFrom: 'slack', asked: 0 });
    clock += 2 * 3_600_000;
    expect(await refresh()).toMatchObject({ foundFrom: 'slack', asked: 2 });
    expect(await refresh({ force: true })).toMatchObject({ foundFrom: 'slack', asked: 2 });
  });

  it('keeps the logo through an outage and asks again in six hours', async () => {
    const slack = await connect('slack', await red());
    await connect('github', await green());
    await refresh();
    clock += 25 * 3_600_000;
    pictures.set(`https://pictures.example/${slack}`, () => new Response(null, { status: 503 }));
    expect(await refresh()).toEqual({
      source: 'connection',
      foundFrom: 'slack',
      asked: 1,
      failed: ['slack'],
    });
    clock += 5 * 3_600_000;
    expect(await refresh()).toMatchObject({ asked: 0 });
    clock += 2 * 3_600_000;
    give(slack, await green());
    expect(await refresh()).toMatchObject({ foundFrom: 'slack', asked: 1, failed: [] });
    expect((await pixel((await shown()) as Buffer, 9, 9))[1]).toBeGreaterThan(150);
  });

  it.each([
    ['a refused picture', () => new Response(null, { status: 403 })],
    ['a timeout', () => new Response(null, { status: 408 })],
    [
      'a page where the picture should be',
      () =>
        new Response('<p>Wait</p>', { headers: { 'content-type': 'text/html; charset=utf-8' } }),
    ],
  ])('keeps the logo through %s', async (_what, answer) => {
    const slack = await connect('slack', await red());
    await connect('github', await green());
    await refresh();
    pictures.set(`https://pictures.example/${slack}`, answer);
    expect(await refresh({ force: true })).toMatchObject({ foundFrom: 'slack', failed: ['slack'] });
    pictures.delete(`https://pictures.example/${slack}`);
    expect(await refresh({ force: true })).toMatchObject({ foundFrom: 'github', failed: [] });
  });

  const setStatus = (id: string, status: 'active' | 'paused' | 'needs_reauth' | 'disconnected') =>
    tenant((tx) =>
      tx.update(schema.connections).set({ status }).where(eq(schema.connections.id, id)),
    );

  it('cleans up once after the last source disconnects and waits for a new source', async () => {
    const slack = await connect('slack', await red());
    const due = () => tenant((tx) => workspaceLogoDue(tx, runtime));
    await refresh();
    await setStatus(slack, 'disconnected');
    expect(await due()).toBe(true);
    expect(await refresh()).toMatchObject({ source: null, asked: 0 });
    const schedule = () =>
      tenant((tx) =>
        tx.select({ next: schema.workspaceLogos.nextCheckAt }).from(schema.workspaceLogos),
      );
    const cleaned = await schedule();
    clock += 25 * 3_600_000;
    expect(await due()).toBe(false);
    await refresh();
    expect(await schedule()).toEqual(cleaned);
    await setStatus(slack, 'active');
    expect(await shown()).toBeNull();
    expect(await due()).toBe(true);
    expect(await refresh()).toMatchObject({ foundFrom: 'slack', asked: 1 });
  });

  it.each(['paused', 'needs_reauth'] as const)(
    'does not ask a %s source, and keeps the logo it gave',
    async (status) => {
      const slack = await connect('slack', await red());
      const github = await connect('github', await green());
      await refresh();
      await setStatus(slack, status);
      asked.length = 0;
      expect(await refresh({ force: true })).toMatchObject({ foundFrom: 'slack', asked: 0 });
      expect(await shown()).not.toBeNull();
      expect(asked).toEqual([]);
      // One that never gave a logo is passed over until it is active again.
      await tenant((tx) => tx.execute(sql`delete from workspace_logos`));
      expect(await refresh()).toMatchObject({ foundFrom: 'github', asked: 1 });
      expect(asked).toEqual([github]);
      await setStatus(slack, 'active');
      expect(await refresh()).toMatchObject({ foundFrom: 'slack', asked: 1 });
    },
  );

  it('does not ask a source that is paused while an earlier one answers', async () => {
    const first = await connect('discourse', null);
    const second = await connect('slack', await red());
    logos.set(first, async () => {
      await setStatus(second, 'paused');
      return null;
    });
    expect(await refresh()).toMatchObject({ source: null, asked: 1 });
    expect(asked).toEqual([first]);
  });

  it('asks again when a connection is given another credential', async () => {
    const slack = await connect('slack', await red());
    await refresh();
    for (const lastVerifyAt of [new Date(clock), null]) {
      await tenant((tx) =>
        tx.update(schema.connections).set({ lastVerifyAt }).where(eq(schema.connections.id, slack)),
      );
      expect(await refresh()).toMatchObject({ asked: 1 });
      expect(await refresh()).toMatchObject({ asked: 0 });
    }
  });

  it('uses the second picture when the first is an SVG or is missing', async () => {
    const forum = await connect(
      'discourse',
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
    );
    const url = `https://pictures.example/${forum}`;
    logos.set(forum, async () => ({ url, fallbackUrl: `${url}/touch` }));
    const touch = await green();
    pictures.set(`${url}/touch`, () => new Response(new Uint8Array(touch)));
    expect(await refresh()).toMatchObject({ foundFrom: 'discourse' });
    for (const status of [404, 403]) {
      pictures.set(url, () => new Response(null, { status }));
      expect(await refresh({ force: true })).toMatchObject({ foundFrom: 'discourse', failed: [] });
    }
    // Refused, with nothing behind it: the logo on file stays.
    pictures.delete(`${url}/touch`);
    expect(await refresh({ force: true })).toMatchObject({
      foundFrom: 'discourse',
      failed: ['discourse'],
    });
  });

  it('moves on when a source removes its logo', async () => {
    const slack = await connect('slack', await red());
    await refresh();
    logos.delete(slack);
    expect(await refresh({ force: true })).toMatchObject({ source: null, foundFrom: null });
    expect(await shown()).toBeNull();
  });

  it('skips a source whose picture is not one, or is too large', async () => {
    const page = await connect('slack', Buffer.from('<html>sign in</html>'));
    await connect('discourse', Buffer.alloc(2 * 1024 * 1024 + 1));
    await connect('github', await green());
    expect(await refresh()).toMatchObject({ foundFrom: 'github', asked: 3, failed: [] });
    expect(asked[0]).toBe(page);
  });

  it('changes nothing in a dry run', async () => {
    await connect('slack', await red());
    expect(await refresh({ dryRun: true })).toMatchObject({ foundFrom: 'slack', asked: 1 });
    expect(await view()).toEqual({ source: null, foundFrom: null });
    expect(await tenant((tx) => workspaceLogoDue(tx, runtime))).toBe(true);
  });

  it('asks the sources one time when two processes look together', async () => {
    await connect('slack', await red());
    const both = await Promise.all([refresh(), refresh()]);
    expect(both.map((r) => r.asked).sort()).toEqual([0, 1]);
  });

  it('lets a forced refresh supersede a lookup started in the same millisecond', async () => {
    const slack = await connect('slack');
    const releases: ((logo: CommunityLogo) => void)[] = [];
    logos.set(slack, () => new Promise<CommunityLogo>((resolve) => releases.push(resolve)));
    const first = refresh();
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    const second = refresh({ force: true });
    await vi.waitFor(() => expect(releases).toHaveLength(2));

    releases[0]?.({ bytes: await red() });
    await first;
    const interim = await shown();
    const latest = await green();
    releases[1]?.({ bytes: latest });
    await second;
    expect(interim).toBeNull();
    expect(await shown()).toEqual(await preparedLogo(latest));
  });

  it('does not write over a lookup that a newly connected source started', async () => {
    const slack = await connect('slack', await red());
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const answer = logos.get(slack) as () => Promise<CommunityLogo>;
    let calls = 0;
    logos.set(slack, async () => {
      if (calls++ > 0) return null;
      await held;
      return answer();
    });
    const slow = refresh();
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    await connect('github', await green());
    expect(await refresh()).toMatchObject({ foundFrom: 'github' });
    release();
    await slow;
    expect(await view()).toEqual({ source: 'connection', foundFrom: 'github' });
  });
});
