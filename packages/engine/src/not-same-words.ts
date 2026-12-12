/**
 * The sentence a refused merge says about the "not the same" in its way:
 * who said it, when, and why — not the assertion group's
 * uuid, which a reviewer cannot use. The group ids stay machine-readable in
 * the error's details and in `explain_link`.
 */
export interface NotSameRow {
  authorType: string;
  authorId?: string | null;
  reason: string | null;
  createdAt: Date;
}

const WHO: Record<string, string> = {
  user: 'a person',
  api_key: 'an API client',
  system: 'Datum',
  import: 'an import',
};

export function notSameSentence(rows: readonly NotSameRow[]): string {
  const latest = [...rows].sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime())[0];
  if (latest === undefined) return 'somebody has said these two are not the same person';
  const who =
    latest.authorType === 'operator'
      ? `${latest.authorId ?? 'An operator'} (terminal)`
      : (WHO[latest.authorType] ?? 'somebody');
  const when = latest.createdAt.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
  const why = latest.reason?.trim() ? `, with the reason “${latest.reason.trim()}”` : '';
  return `${who} said on ${when} that these two are not the same person${why}`;
}
