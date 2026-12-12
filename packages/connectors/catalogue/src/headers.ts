/**
 * Header matching: turning the row of strings at the top of a file into the
 * column ids a mapping talks about.
 *
 * Vendors are not consistent with themselves. The same field appears as
 * `Primary Email`, `primary_email`, `primaryEmail` and `Primary email` across a
 * UI export, an API response and a support-team script, and a mapping that
 * pinned one of them would break on the other three. So a header is compared on
 * a *folded* form: case dropped, camelCase split, and every run of anything but
 * a letter or digit collapsed to a single space. `Primary Email`,
 * `primary_email` and `primaryEmail` all fold to `primary email`.
 *
 * Folding is not fuzzy matching. `Email` and `Work Email` stay different
 * columns, because they are: guessing between them is how an importer puts a
 * personal address in the company slot.
 */

/** The comparison form of a header. */
export function foldHeader(raw: string): string {
  return (
    raw
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      // camelCase and PascalCase are word boundaries: `primaryEmail` → `primary Email`.
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim()
  );
}

export interface ColumnLike {
  aliases: readonly string[];
}

export interface HeaderMatch {
  /** Position in the header row. */
  index: number;
  /** The header exactly as the file wrote it. */
  header: string;
  /** The mapping's column id, or `null` when no alias claimed it. */
  columnId: string | null;
}

export interface HeaderPlan {
  matches: HeaderMatch[];
  /** Column id → header index. Preferred alias wins. */
  byColumnId: Map<string, number>;
  /** Headers no alias claimed, in file order. */
  unknown: string[];
  /** Column ids the mapping declares that this file does not carry. */
  missing: string[];
  /**
   * Headers claimed by a column id another header already took. A file with
   * both `Email` and `primary_email` is ambiguous, and quietly using the first
   * would make the import depend on column order.
   *
   * The first entry of `headers` is the one that was read.
   */
  duplicates: Array<{ columnId: string; headers: string[] }>;
}

/**
 * Match a file's header row against a stream's columns.
 *
 * Nothing here throws. A header row that matches nothing is a real thing to
 * report — it is what a wrong `--mapping` looks like — and the caller decides
 * whether that is a failed `verify` or an empty page.
 */
export function planHeaders(
  headers: readonly string[],
  columns: Readonly<Record<string, ColumnLike>>,
): HeaderPlan {
  /** Folded alias → the column that claims it, and how far down its list it sat. */
  const aliasToColumn = new Map<string, { columnId: string; rank: number }>();
  for (const [columnId, column] of Object.entries(columns)) {
    // The column id itself is always an alias: a mapping that names a column
    // `primary_email` should not also have to list `primary_email`.
    [columnId, ...column.aliases].forEach((alias, rank) => {
      const folded = foldHeader(alias);
      if (folded.length === 0) return;
      if (!aliasToColumn.has(folded)) aliasToColumn.set(folded, { columnId, rank });
    });
  }

  const matches: HeaderMatch[] = [];
  const byColumnId = new Map<string, number>();
  /** Column id → every header that claimed it, best alias first. */
  const seen = new Map<string, Array<{ header: string; index: number; rank: number }>>();
  const unknown: string[] = [];

  headers.forEach((header, index) => {
    const claim = aliasToColumn.get(foldHeader(header));
    const columnId = claim?.columnId ?? null;
    matches.push({ index, header, columnId });
    if (columnId === null || claim === undefined) {
      if (header.trim().length > 0) unknown.push(header);
      return;
    }
    const already = seen.get(columnId);
    if (already === undefined) seen.set(columnId, [{ header, index, rank: claim.rank }]);
    else already.push({ header, index, rank: claim.rank });
  });

  // Which header a column reads when two claim it.
  //
  // `aliases` is documented as being *in preference order*, so that is what
  // decides — not the order the file happened to put its columns in. A Common
  // Room export carrying both `primary_email` and `Email` reads `primary_email`
  // whichever comes first, which is what makes a re-import of the same data
  // produce the same graph after somebody has reordered a spreadsheet. Headers
  // with equal alias rank fall back to file order.
  for (const [columnId, claims] of seen) {
    claims.sort((a, b) => a.rank - b.rank || a.index - b.index);
    byColumnId.set(columnId, claims[0]?.index as number);
  }

  return {
    matches,
    byColumnId,
    unknown,
    missing: Object.keys(columns).filter((id) => !byColumnId.has(id)),
    duplicates: [...seen.entries()]
      .filter(([, cs]) => cs.length > 1)
      .map(([columnId, cs]) => ({ columnId, headers: cs.map((c) => c.header) })),
  };
}
