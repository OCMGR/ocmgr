import type { InfiniteData } from '@tanstack/react-query';
import { useRouterState } from '@tanstack/react-router';
import { useEffect, useRef } from 'react';
import type { Json200 } from '../api/client.js';

type NotePages = {
  data: InfiniteData<Json200<'list_notes'>> | undefined;
  isFetching: boolean;
  isError: boolean;
  hasNextPage: boolean;
  fetchNextPage: (options: { cancelRefetch: boolean }) => Promise<unknown>;
};

// The router can try to scroll before the note exists. Follow the list's own
// cursors, then scroll once. Refetching or dismissing the dialog must not
// pull the reader back to a link they have already followed.
export function useNoteAnchor(
  { data, isFetching, isError, hasNextPage, fetchNextPage }: NotePages,
  dialog?: { open: boolean; show: () => void },
) {
  const hash = useRouterState({ select: (state) => state.location.hash });
  const handled = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (handled.current === hash) return;
    if (dialog?.open) {
      // The full list owns the link until the dialog closes.
      handled.current = hash;
      return;
    }
    handled.current = undefined;
    if (!/^note-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(hash)) return;
    if (!data || isFetching || isError) return;
    const target = document.getElementById(hash);
    if (target) {
      handled.current = hash;
      target.scrollIntoView({ block: 'center' });
    } else if (hasNextPage && !data.pageParams.includes(data.pages.at(-1)?.nextCursor)) {
      if (dialog) {
        handled.current = hash;
        dialog.show();
      } else {
        void fetchNextPage({ cancelRefetch: false });
      }
    } else {
      handled.current = hash;
    }
  }, [hash, data, isFetching, isError, hasNextPage, fetchNextPage, dialog]);
}
