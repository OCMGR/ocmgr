/**
 * Compare a replacement field with the value shown when editing started.
 * Background refreshes can change untouched fields. Only divergent edits
 * to the same field need the user's attention.
 */
export function compareFieldEdit(
  initial: string | undefined,
  draft: string,
  latest: string | undefined,
) {
  const changed = draft !== initial;
  return { changed, conflict: changed && latest !== initial && latest !== draft };
}
