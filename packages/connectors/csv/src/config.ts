/** Connection config and cursor for the CSV / export importer. */
import { ConnectorSetupError, CsvColumnPlan } from '@ocmgr/core';
import { z } from 'zod';

export const CsvConfig = z
  .object({
    /**
     * A delimited file, or a directory of them. An export is usually several
     * files — contacts and activities at least — and asking a customer to create
     * one connection per file, in the right order, is a step they will get wrong.
     */
    path: z.string().min(1).optional(),
    /**
     * Files are uploaded from a browser in bounded batches (`import_csv_batch`)
     * rather than read from a server path: what a hosted workspace, which cannot
     * put a file in the import directory, uses. Nothing is written to disk.
     */
    browserUpload: z.boolean().optional(),
    /**
     * Catalogue mapping id (`commonroom-export`, `commonroom-upload`), or `auto`
     * during create/update to explicitly accept a proposal. Acceptance persists
     * per-file `columns`; the sentinel never reaches an ingest.
     *
     * Optional, but only because one question can be answered without guessing:
     * a mapping may declare an *anchor* header that no other shape of file
     * carries — Common Room's upload template has one, its required
     * `Email or Identifier (Required)` column — and a file that carries it is
     * that file. With no anchor found, nothing is imported and the run says
     * which headers it saw, because guessing at the meaning of somebody's
     * contact list is the failure mode this product exists to fix.
     *
     * Set it when you know: an explicit mapping is never overridden by
     * detection, and it is what makes an import repeatable when a customer's own
     * mapping directory is in play.
     */
    mapping: z.string().min(1).optional(),
    /** Explicitly accepted per-file column plans; ingest never detects these again. */
    columns: z.array(CsvColumnPlan).min(1).optional(),
    /**
     * Force every file to one stream instead of detecting per file. For an
     * export whose files are named nothing useful and whose headers were edited
     * before we saw them.
     */
    stream: z.string().min(1).optional(),
    /** Directory to load mappings from. Defaults to the catalogue shipped with us. */
    catalogueDir: z.string().min(1).optional(),
    /** Field separator. `\t` for a TSV. */
    delimiter: z
      .preprocess(
        // A browser text box cannot hold a typed tab.
        (value) => (value === '\\t' || value === 'tab' ? '\t' : value),
        z.string().min(1).max(1),
      )
      .default(','),
    /**
     * Data rows per backfill page.
     *
     * The page size is what trades wall-clock against peak memory, because
     * resuming re-reads the file from the start (`readRows` explains why there is
     * no byte offset to seek to). Paging is therefore quadratic in the number of
     * pages, and the default has to be set against the largest file the docs
     * accept — Common Room's upload limit is 200,000 rows.
     *
     * Identity imports may also scan earlier rows for first values and look
     * ahead for the profile behind a label. Only keys for this page are kept.
     * The timings below predate that additional scan.
     *
     * Measured on a generated 200,000-row, 33 MB contacts export producing 1.4M
     * fragments (node 22, one file, no database):
     *
     * | rowsPerPage | pages | seconds | peak heap |
     * |---|---|---|---|
     * | 1,000 | 200 | 86.3 | 62 MB |
     * | 5,000 | 40 | 20.5 | 91 MB |
     * | 10,000 | 20 | 13.5 | 116 MB |
     * | 20,000 | 10 | 7.6 | 159 MB |
     * | 50,000 | 4 | 5.2 | 282 MB |
     *
     * 5,000 is the knee: four times faster than 1,000 rows per page for
     * 29 MB more heap, and still bounded — a page holds one window of rows and
     * their fragments, never the file. Memory is linear in this number, so a
     * memory-constrained box lowers it and pays the time; a one-off migration on
     * a big machine raises it.
     *
     * It is also the window in which duplicate rows are detected: a page is
     * resumed by record offset, so the importer does not carry a set of every key
     * it has seen across pages. Identity-level idempotency does not depend on
     * this — two rows with the same `external_id` become one identity however far
     * apart they sit — so the page size only decides how complete the *duplicate
     * count* in the run report is.
     */
    rowsPerPage: z.number().int().min(1).max(50_000).default(5_000),
    /**
     * Accept rows with more or fewer fields than the header row. On by default:
     * a single ragged row in the middle of a 40,000-row export should not end
     * the import, and the mapping reads by header position, so a short row simply
     * has empty cells.
     */
    relaxColumnCount: z.boolean().default(true),
  })
  .refine((c) => c.browserUpload === true || Boolean(c.path), {
    message: 'Set browserUpload: true to upload rows, or provide a server path',
    path: ['path'],
  });
export type CsvConfig = z.infer<typeof CsvConfig>;

/**
 * Position in the import: which file, and how many data rows of it are done.
 *
 * `input` binds the offset to the files and their interpretation. `files` is
 * retained for older cursors and diagnostics; a count alone cannot detect
 * replaced files or changed mappings. Unbound cursors with progress must restart.
 */
export const CsvCursor = z.object({
  fileIndex: z.number().int().nonnegative(),
  row: z.number().int().nonnegative(),
  files: z.number().int().nonnegative().optional(),
  input: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
export type CsvCursor = z.infer<typeof CsvCursor>;

/**
 * The server path a file-reading operation opens. A browser-upload source has
 * none: its rows arrive in batches, so there is nothing on disk to read.
 */
export function serverPath(config: Pick<CsvConfig, 'path' | 'browserUpload'>): string {
  if (config.path) return config.path;
  throw new ConnectorSetupError(
    'This CSV source imports files uploaded in the browser, so there is no server file to read. Upload the file on the source page, or send batches with `ocmgr csv import <connectionId> --file <path>`.',
    true,
  );
}
