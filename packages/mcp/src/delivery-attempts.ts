import { type AttemptPage, type AttemptQuery, DestinationConfigError } from '@ocmgr/events';
import { z } from 'zod';

type Page = z.infer<typeof AttemptPage>;
type ReadPage = (query: AttemptQuery) => Promise<Page>;
const position = z.strictObject({
  cursor: z.string().optional(),
  skip: z.number().int().min(0).max(19),
});
const cursorSchema = z.strictObject({
  routine: position.nullable(),
  outpost: position.nullable(),
  held: position.nullable().optional(),
});
const prefix = 'history1:';

/** Merge bounded provider pages; retain each unconsumed suffix without putting history in a cursor. */
export async function deliveryAttempts(
  query: AttemptQuery,
  routine: ReadPage,
  outpost?: ReadPage,
  held?: ReadPage,
): Promise<Page> {
  let state: z.infer<typeof cursorSchema> = {
    routine: { skip: 0 },
    outpost: outpost ? { skip: 0 } : null,
    held: held ? { skip: 0 } : null,
  };
  if (query.cursor?.startsWith(prefix)) {
    try {
      state = cursorSchema.parse(
        JSON.parse(Buffer.from(query.cursor.slice(prefix.length), 'base64url').toString()),
      );
    } catch {
      throw new DestinationConfigError(
        'Invalid delivery history cursor.',
        'Restart from the first page.',
      );
    }
  } else if (query.cursor) {
    // Accept provider cursors as well as combined-history cursors.
    state = query.cursor.startsWith('hd_')
      ? { routine: null, outpost: null, held: { cursor: query.cursor, skip: 0 } }
      : query.cursor.startsWith('rd_')
        ? { routine: { cursor: query.cursor, skip: 0 }, outpost: null }
        : { routine: null, outpost: { cursor: query.cursor, skip: 0 } };
  }
  const sources = [
    { key: 'routine' as const, read: routine },
    { key: 'outpost' as const, read: outpost },
    { key: 'held' as const, read: held },
  ];
  const loaded = sources.map(({ key, read }) => ({
    key,
    read,
    page: undefined as Page | undefined,
  }));
  const attempts: Page['attempts'] = [];
  while (attempts.length < 20) {
    // Refill a partially consumed provider page before comparing its next row.
    // This also keeps a page boundary from putting older rows ahead of newer ones.
    let emptyPage = false;
    for (const source of loaded) {
      const at = state[source.key];
      if (!at) continue;
      source.page ??= source.read
        ? await source.read({ ...query, cursor: at.cursor })
        : { attempts: [] };
      if (!source.page.attempts[at.skip]) {
        state[source.key] = source.page.nextCursor
          ? { cursor: source.page.nextCursor, skip: 0 }
          : null;
        // Authorization can remove an entire remote page. Advance its cursor,
        // but do not guess how its next page sorts against the other source.
        emptyPage ||= state[source.key] !== null;
        source.page = undefined;
      }
    }
    if (emptyPage) break;
    const candidates = loaded.flatMap((source) => {
      const at = state[source.key];
      const attempt = at && source.page?.attempts[at.skip];
      return attempt ? [{ source, attempt }] : [];
    });
    candidates.sort(
      (a, b) =>
        (b.attempt.time ?? '').localeCompare(a.attempt.time ?? '') ||
        b.attempt.id.localeCompare(a.attempt.id),
    );
    const next = candidates[0];
    if (!next) break;
    attempts.push(next.attempt);
    const { source } = next;
    const at = state[source.key];
    if (at && source.page) {
      at.skip++;
      if (at.skip === source.page.attempts.length) {
        state[source.key] = source.page.nextCursor
          ? { cursor: source.page.nextCursor, skip: 0 }
          : null;
        source.page = undefined;
      }
    }
  }
  return {
    attempts,
    ...(state.routine || state.outpost || state.held
      ? { nextCursor: prefix + Buffer.from(JSON.stringify(state)).toString('base64url') }
      : {}),
  };
}
