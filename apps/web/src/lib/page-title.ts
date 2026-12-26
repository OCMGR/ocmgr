import { useEffect, useState } from 'react';

/** What the tab says when no page has named itself, as `index.html` does. */
const APP = 'Datum';

/** Every page on screen that has named itself, the newest last. */
const named: { title: string }[] = [];

function show() {
  document.title = named.at(-1)?.title ?? APP;
}

/**
 * Names the browser tab after the page: "Members · Datum", or "Ada Lovelace ·
 * Members · Datum" for one member.
 *
 * The name comes first because a narrow tab shows only the start. A page that
 * opens over another one names the tab while it is there, and the tab goes back
 * to the page underneath when it closes. A part that is `undefined` or still
 * loading ("…") is left out. Pass null first to let a nested screen name the tab.
 */
export function usePageTitle(...parts: (string | undefined | null)[]) {
  const enabled = parts[0] !== null;
  const title = [...parts.filter((part) => part && part !== '…'), APP].join(' · ');
  const [entry] = useState({ title });
  useEffect(() => {
    if (!enabled) return;
    named.push(entry);
    return () => {
      named.splice(named.indexOf(entry), 1);
      show();
    };
  }, [entry, enabled]);
  // Kept in place, so a page underneath that finishes loading its name doesn't
  // take the tab from the page over it.
  useEffect(() => {
    if (!enabled) return;
    entry.title = title;
    show();
  }, [entry, title, enabled]);
}
