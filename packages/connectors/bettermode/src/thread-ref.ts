import { z } from 'zod';
import { assertNetwork, type Ctx } from './parse.js';

const Parent = z.object({
  id: z.string().min(1),
  networkId: z.string().min(1),
  spaceId: z.string().nullish(),
  repliedToId: z.string().nullish(),
});
/** A removed/out-of-scope ancestor is unknown, never an invented conversation root. */
export async function postThread(
  ctx: Ctx,
  postId: string,
  read: (id: string) => Promise<unknown>,
  known: readonly unknown[] = [],
): Promise<string | undefined> {
  const cache = new Map(
    known.flatMap((value) => {
      const parsed = Parent.safeParse(value);
      return parsed.success ? [[parsed.data.id, parsed.data] as const] : [];
    }),
  );
  const seen = new Set<string>();
  let id = postId;
  for (let depth = 0; depth < 100; depth++) {
    if (seen.has(id)) throw new Error('Bettermode reply graph contains a cycle.');
    seen.add(id);
    const raw = cache.get(id) ?? (await read(id));
    if (raw === null) return undefined;
    const row = Parent.parse(raw);
    assertNetwork(ctx, row.networkId);
    if (row.id !== id) throw new Error('Bettermode parent post mismatch.');
    if (ctx.config.spaceIds.length && (!row.spaceId || !ctx.config.spaceIds.includes(row.spaceId)))
      return undefined;
    if (!row.repliedToId) return `bettermode:post:${row.id}`;
    id = row.repliedToId;
  }
  throw new Error('Bettermode reply depth exceeds supported bound.');
}
