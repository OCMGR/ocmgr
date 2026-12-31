import { compareInstants, compareStrings } from '@ocmgr/core';
import { type AttemptPage, type AttemptQuery, DestinationConfigError } from '@ocmgr/events';
import { z } from 'zod';

type Page = z.infer<typeof AttemptPage>;
type ReadPage = (query: AttemptQuery) => Promise<Page>;
const position = z.strictObject({
  cursor: z.string().optional(),
  skip: z.number().int().min(0).max(19),
  // The next unread row in a partly consumed page. Old cursors only have skip.
  resume: z.tuple([z.string().nullable(), z.string()]).optional(),
});
const cursorSchema = z.strictObject({
  routine: position.nullable(),
  outpost: position.nullable(),
  held: position.nullable().optional(),
});
const prefix = 'history1:';

type Attempt = Page['attempts'][number];
function newestFirst(a: Pick<Attempt, 'id' | 'time'>, b: Pick<Attempt, 'id' | 'time'>) {
  return compareInstants(b.time ?? '', a.time ?? '') || compareStrings(b.id, a.id);
}

function resumeIndex(rows: Attempt[], [time, id]: [string | null, string]) {
  // A provider can order ties differently. Seek the original row first, then
  // its former position if a retry or removal moved it out of this page.
  const match = rows.findIndex((row) => row.id === id && row.time === time);
  return match >= 0 ? match : rows.findIndex((row) => newestFirst(row, { time, id }) >= 0);
}

/** Merge provider pages without storing entire unconsumed rows in the cursor. */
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
      if (!source.page) {
        const read = () =>
          source.read ? source.read({ ...query, cursor: at.cursor }) : { attempts: [] };
        source.page = await read();
        if (at.resume) {
          let index = resumeIndex(source.page.attempts, at.resume);
          // A burst can displace the whole page. Allow one extra read, then
          // carry the bookmark forward to bound work on a busy stream.
          if (index < 0 && source.page.attempts.length && source.page.nextCursor) {
            at.cursor = source.page.nextCursor;
            source.page = await read();
            index = resumeIndex(source.page.attempts, at.resume);
          }
          at.skip = index < 0 ? source.page.attempts.length : index;
          if (index >= 0) delete at.resume;
        }
      }
      if (!source.page.attempts[at.skip]) {
        state[source.key] = source.page.nextCursor
          ? { cursor: source.page.nextCursor, skip: 0, resume: at.resume }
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
    candidates.sort((a, b) => newestFirst(a.attempt, b.attempt));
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
  for (const { key, page } of loaded) {
    const at = state[key];
    if (!at || !page) continue;
    const row = page.attempts[at.skip];
    if (row) at.resume = [row.time, row.id];
  }
  return {
    attempts,
    ...(state.routine || state.outpost || state.held
      ? { nextCursor: prefix + Buffer.from(JSON.stringify(state)).toString('base64url') }
      : {}),
  };
}
