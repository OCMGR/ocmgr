/** Connection config and cursor for the export-ZIP importer. */
import { z } from 'zod';

export const SlackExportConfig = z
  .object({
    path: z.string().min(1).optional(),
    /** Browser imports send bounded batches; no server path is needed. */
    browserUpload: z.boolean().optional(),
    /**
     * The Slack workspace this archive is an export *of* (`T…`), as
     * `connection verify` reads it off `users.json` and reports in
     * `details.teamId`.
     *
     * It is what makes this connection and the `slack` Web API connection of the
     * same workspace **one population** for the matcher (ADR 0006's amendment).
     * The export brings the history, the API brings the addresses, and they
     * are one place
     * read twice, so two people who share a name across them are the homonym the
     * same-source penalty exists to suppress, not a person with an account in
     * each.
     *
     * Unset, the two connections stay two populations and a same-name pair takes
     * the cross-population waiver. An archive whose `users.json` names no team
     * needs an operator to supply the workspace id; it cannot verify the pin.
     */
    teamId: z.string().min(1).optional(),
    /**
     * Accepted for stored-config compatibility; message text is never stored,
     * whatever this says (ADR 0038; ADR 0007's amendment).
     */
    storeMessageText: z.boolean().default(false),
    /** Export files per backfill page (users.json and channels.json count as one each). */
    filesPerPage: z.number().int().min(1).max(500).default(25),
    /** Deactivated accounts are still people; keep them by default. */
    includeDeleted: z.boolean().default(true),
    /**
     * Read the DM and group-DM folders that Business+/Enterprise exports carry.
     * Off: private correspondence is not community activity, and ADR 0007's
     * posture is that we take from messages only what matching needs.
     */
    includeDms: z.boolean().default(false),
  })
  .refine((c) => c.browserUpload || Boolean(c.path), {
    message: 'Set browserUpload: true for a ZIP upload, or provide a server path',
    path: ['path'],
  });
export type SlackExportConfig = z.infer<typeof SlackExportConfig>;

/** Position in the archive's sorted file list. */
export const SlackExportCursor = z.object({
  fileIndex: z.number().int().nonnegative(),
  /** Archive and interpretation binding. Positioned legacy cursors must restart. */
  scope: z.string().optional(),
  /**
   * How many files the archive held when the cursor was minted. The cursor is
   * an index into a list derived from the archive. Retained for old checkpoints;
   * scope also distinguishes replacements having the same count.
   */
  total: z.number().int().nonnegative().optional(),
});
export type SlackExportCursor = z.infer<typeof SlackExportCursor>;
