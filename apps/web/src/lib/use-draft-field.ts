import { useEffect, useState } from 'react';

/** Follow refreshed values until the first edit. Undo and successful saves release the draft. */
export function useDraftField<T extends string | boolean>(saved: T) {
  const [draft, setDraft] = useState<{ base: T; value: T }>();
  const dirty = draft !== undefined && draft.value !== saved;
  useEffect(() => {
    if (draft && draft.value === saved) setDraft(undefined);
  }, [draft, saved]);
  return {
    value: draft?.value ?? saved,
    dirty,
    conflict: dirty && draft.base !== saved,
    setValue: (value: T) =>
      setDraft(value === saved ? undefined : { base: draft?.base ?? saved, value }),
    reset: () => setDraft(undefined),
  };
}
