import { useEffect, useState } from 'react';

/** Only edited fields override a refreshed settings object. Undoing a change
 * or receiving the edited value from the server releases that field. */
export function useFieldEdits<T extends Record<string, string | number>>(saved: T) {
  const [edits, setEdits] = useState<Partial<T>>({});
  useEffect(() => {
    const matched = Object.keys(edits).filter((key) => edits[key] === saved[key]);
    if (!matched.length) return;
    const next = { ...edits };
    for (const key of matched) delete next[key];
    setEdits(next);
  }, [edits, saved]);

  return {
    values: { ...saved, ...edits },
    dirty: Object.keys(edits).length > 0,
    set<K extends keyof T>(key: K, value: T[K]) {
      setEdits((previous) => {
        const next = { ...previous };
        if (value === saved[key]) delete next[key];
        else next[key] = value;
        return next;
      });
    },
    reset: () => setEdits({}),
  };
}
