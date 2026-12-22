import { useState } from 'react';

type Page<T> = { view: string; pages: string[]; data: T };

/**
 * One page at a time through a list with cursors: `pages` holds the cursor of
 * every page after the first, and the last one is the page asked for.
 *
 * `view` names everything else the read depends on, the workspace included.
 * A cursor belongs to one view, so any change of view starts at the first
 * page, whether a control, the address or another workspace made it.
 */
export function usePages(view: string) {
  const [at, setAt] = useState<{ view: string; pages: string[] }>({ view, pages: [] });
  let { pages } = at;
  if (at.view !== view) {
    pages = [];
    setAt({ view, pages });
  }
  const go = (next: string[]) => setAt({ view, pages: next });
  return { view, pages, cursor: pages.at(-1), go, reset: () => go([]) };
}

/**
 * The page to draw while another one loads or fails. A page nobody has read
 * yet has no data, so without this its failure would replace rows that are
 * still good (DESIGN.md, "Table"). A page of one view never stands in for
 * another.
 */
export function useShownPage<T>(
  { view, pages, go }: ReturnType<typeof usePages>,
  query: { data: T | undefined; isError: boolean; refetch: () => unknown },
) {
  const [last, setLast] = useState<Page<T>>();
  let shown = last?.view === view ? last : undefined;
  if (query.data !== undefined) {
    if (shown?.data !== query.data || shown.pages !== pages) {
      shown = { view, pages, data: query.data };
      setLast(shown);
    }
  }
  // The page on screen when it is not the page asked for.
  const held = query.data === undefined ? shown : undefined;
  return {
    data: shown?.data,
    /** The pages up to the one on screen, for what "Newer" and "Older" mean. */
    pages: shown?.pages ?? pages,
    /** These rows stand in for a page that is still loading. */
    waiting: held !== undefined && !query.isError,
    /** The page asked for failed; it is before or after the one on screen. */
    failed:
      !held || !query.isError ? undefined : pages.length > held.pages.length ? 'older' : 'newer',
    /** Go to a page, or ask again for the one that failed. */
    go: (next: string[]) => {
      if (query.isError && next.at(-1) === pages.at(-1)) void query.refetch();
      else go(next);
    },
  } as const;
}
