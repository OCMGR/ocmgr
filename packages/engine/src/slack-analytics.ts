/**
 * Readers from Slack's member analytics export.
 *
 * Slack shows who *read* without posting only in its analytics: Admin →
 * Analytics → Members → Export on a workspace that is not Enterprise Grid. The
 * file is one row per member for a date range, with a user id, a days-active
 * count and a last-active date. This turns it into presence (ADR 0030) for the
 * accounts the Slack connection already holds:
 *
 * - a range of exactly one day: one `daily_active` day per active member;
 * - a longer range: one date-only `last_seen` on the member's last-active day,
 *   when that day is inside the range, and **nothing for the other days** —
 *   the export does not say which they were, and presence never invents an
 *   intermediate visit (`https://ocmgr.com/docs/activity/presence-imports`).
 *
 * Three columns are read and every other one is ignored: an allowlist, so an
 * email, a name or a column Slack adds next year never reaches a variable that
 * could store it. Headers are matched by alias (`SLACK_ANALYTICS_COLUMNS`, the
 * CSV connector's approach), the file is streamed with a bounded record size,
 * and a missing required header fails naming it. No identity, member or
 * matcher evidence is created: unknown user ids are counted, never made.
 */
import { createReadStream } from 'node:fs';
import { CalendarDay, filterInstant, type ImportedPresenceSignal } from '@ocmgr/core';
import { schema, type TenantTx } from '@ocmgr/db';
import { parse } from 'csv-parse';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { resolveImportPath } from './connections.js';
import { ConnectionNotFoundError, PathOutsideImportRootError, PresenceError } from './errors.js';
import { recordPresence } from './presence.js';

/**
 * The export's columns this reads, and every header each may arrive under.
 * Matched after lower-casing and dropping everything but letters and digits,
 * so `Last active (UTC)` and `last_active_utc` are one header, while
 * `Days active (Desktop)` stays a different column from `Days active`.
 *
 * Built from Slack's documented member analytics columns. A missing required
 * column fails with its name. `required` is `always`, or `range` for a column
 * only a multi-day export needs.
 */
export const SLACK_ANALYTICS_COLUMNS = {
  userId: {
    required: 'always',
    aliases: ['User ID', 'UserID', 'User Id', 'Member ID', 'Slack user ID', 'user_id'],
  },
  daysActive: {
    required: 'always',
    aliases: ['Days active', 'Days Active', 'Active days', 'days_active'],
  },
  lastActive: {
    required: 'range',
    aliases: [
      'Last active (UTC)',
      'Last active',
      'Last Active (UTC)',
      'Last active date',
      'last_active',
    ],
  },
} as const;
export type SlackAnalyticsField = keyof typeof SLACK_ANALYTICS_COLUMNS;

/** One member per row; a workspace this size is far beyond any community's. */
export const MAX_SLACK_ANALYTICS_ROWS = 200_000;
const MAX_RECORD_BYTES = 64 * 1024;
/** A range longer than ten years is not a member analytics export. */
const MAX_RANGE_DAYS = 3660;

export const ImportSlackAnalyticsInput = z
  .strictObject({
    connectionId: z.uuid(),
    /**
     * The exported CSV. Over REST and hosted MCP it must already be inside
     * `OCMGR_IMPORT_DIR/<workspaceId>`, as CSV imports are; a terminal may name any path.
     */
    file: z.string().min(1).max(4096),
    /** The first and last UTC day the export covers, as chosen in Slack. */
    from: CalendarDay,
    to: CalendarDay,
    /** Report what would be recorded and write nothing. */
    dry_run: z.boolean().default(false),
  })
  .superRefine((v, c) => {
    if (v.from > v.to) c.addIssue({ code: 'custom', message: 'from must precede to' });
    else if (rangeDays(v.from, v.to) > MAX_RANGE_DAYS)
      c.addIssue({ code: 'custom', message: `the range may not exceed ${MAX_RANGE_DAYS} days` });
  });
export type ImportSlackAnalyticsInput = z.input<typeof ImportSlackAnalyticsInput>;

export const ImportSlackAnalyticsOutput = z.strictObject({
  connectionId: z.uuid(),
  from: z.iso.date(),
  to: z.iso.date(),
  /** Days the export covers, inclusive. */
  rangeDays: z.number().int().positive(),
  /** What an active row became: `daily_active` for one day, `last_seen` for a longer range. */
  basis: z.enum(['daily_active', 'last_seen']),
  /** Which header each read field was matched to. Nothing else is read. */
  columns: z.strictObject({
    userId: z.string(),
    daysActive: z.string(),
    lastActive: z.string().nullable(),
  }),
  /** Data rows in the file. */
  rows: z.number().int().nonnegative(),
  /** Rows with at least one active day: the presence records sent. */
  active: z.number().int().nonnegative(),
  /** Rows with zero days active: nothing is recorded for them. */
  inactive: z.number().int().nonnegative(),
  /** Active rows whose last-active day falls outside the range: nothing is recorded. */
  outsideRange: z.number().int().nonnegative(),
  /** Rows with no user id, or a count or date that does not parse. */
  invalid: z.number().int().nonnegative(),
  /** As `push_presence` counts them. */
  received: z.number().int().nonnegative(),
  changed: z.number().int().nonnegative(),
  unknown: z.number().int().nonnegative(),
  erased: z.number().int().nonnegative(),
  dryRun: z.boolean(),
  /**
   * What the counts mean for the visitor numbers, in words, when a count says
   * they are short: active members whose last-active day fell outside the range
   * or ids the connection does not hold.
   * Empty when nothing is short.
   */
  warnings: z.array(z.string()),
});
export type ImportSlackAnalyticsOutput = z.infer<typeof ImportSlackAnalyticsOutput>;

function rangeDays(from: string, to: string): number {
  return (
    Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1
  );
}

function normaliseHeader(header: string): string {
  return header.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** The header row's column index for each field, or a `USAGE` naming what is missing. */
export function mapSlackAnalyticsHeaders(
  headers: readonly string[],
  multiDay: boolean,
): {
  index: Record<SlackAnalyticsField, number | null>;
  columns: Record<SlackAnalyticsField, string | null>;
} {
  const normalised = headers.map(normaliseHeader);
  const index = {} as Record<SlackAnalyticsField, number | null>;
  const columns = {} as Record<SlackAnalyticsField, string | null>;
  const missing: string[] = [];
  for (const [field, spec] of Object.entries(SLACK_ANALYTICS_COLUMNS) as [
    SlackAnalyticsField,
    (typeof SLACK_ANALYTICS_COLUMNS)[SlackAnalyticsField],
  ][]) {
    const wanted = new Set(spec.aliases.map(normaliseHeader));
    const hits = normalised.flatMap((h, i) => (wanted.has(h) ? [i] : []));
    if (hits.length > 1)
      throw new PresenceError(
        'USAGE',
        `The export has ${hits.length} columns for ${spec.aliases[0]} (${hits
          .map((i) => JSON.stringify(headers[i]))
          .join(', ')}); keep one.`,
      );
    const hit = hits[0];
    index[field] = hit ?? null;
    columns[field] = hit === undefined ? null : (headers[hit] ?? null);
    if (hit === undefined && (spec.required === 'always' || multiDay))
      missing.push(`"${spec.aliases[0]}"`);
  }
  if (missing.length > 0)
    throw new PresenceError(
      'USAGE',
      `The Slack analytics export is missing the ${missing.join(' and ')} column${
        missing.length > 1 ? 's' : ''
      }. Export Admin → Analytics → Members as CSV; accepted headers are listed in https://ocmgr.com/docs/activity/presence-imports.`,
    );
  return { index, columns };
}

const MONTHS = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
];

/**
 * The UTC day a last-active cell names: an ISO date (with or without a time,
 * which is dropped) or Slack's `Sep 28, 2026`. Anything else — a numeric
 * `09/10/2026`, which could be either day first — is refused as unreadable
 * rather than guessed.
 */
export function slackAnalyticsDay(cell: string): string | null {
  const value = cell.trim();
  const named = /^([a-z]+)\.? (\d{1,2}),? (\d{4})$/i.exec(value);
  if (named) {
    const name = named[1]?.toLowerCase();
    const month =
      MONTHS.findIndex(
        (m) => m === name || m.slice(0, 3) === name || (m === 'september' && name === 'sept'),
      ) + 1;
    const date = `${named[3]}-${String(month).padStart(2, '0')}-${named[2]?.padStart(2, '0')}`;
    return CalendarDay.safeParse(date).data ?? null;
  }
  // The whole cell must name an instant, in any spelling a spreadsheet re-saves
  // (`10:00 PM`, `10:00:00 UTC`). The day kept is the one printed in the report.
  if (!/^\d{4}-\d{2}-\d{2}(?:$|[T ])/i.test(value) || !filterInstant(value)) return null;
  return CalendarDay.safeParse(value.slice(0, 10)).data ?? null;
}

/** The export file itself could not be read, as opposed to its contents. */
class UnreadableExport extends Error {
  readonly reason: string;
  constructor(cause: Error) {
    super('Slack analytics export unreadable');
    const code = (cause as NodeJS.ErrnoException).code;
    this.reason = typeof code === 'string' ? code : 'read failed';
  }
}

interface Parsed {
  records: ImportedPresenceSignal[];
  columns: Record<SlackAnalyticsField, string | null>;
  rows: number;
  inactive: number;
  outsideRange: number;
  beforeRange: number;
  invalid: number;
}

/** Stream the file once and keep only the three allowlisted cells of each row. */
export async function readSlackAnalytics(
  file: string,
  range: { from: string; to: string },
): Promise<Parsed> {
  const multiDay = range.from !== range.to;
  const source = createReadStream(file);
  const parser = source.pipe(
    parse({
      bom: true,
      max_record_size: MAX_RECORD_BYTES,
      relax_column_count: true,
      relax_quotes: true,
      skip_empty_lines: true,
    }),
  );
  /*
   * `pipe` does not forward the file's errors. A served path is checked only
   * to resolve inside the import directory, and a missing tail resolves, so a
   * file that does not exist, a directory or an unreadable one would raise an
   * unhandled 'error' while this loop waited forever on the parser. Forwarding
   * the error to the parser rejects the loop below instead.
   */
  source.on('error', (error) => parser.destroy(new UnreadableExport(error)));
  const out: Parsed = {
    records: [],
    columns: { userId: null, daysActive: null, lastActive: null },
    rows: 0,
    inactive: 0,
    outsideRange: 0,
    beforeRange: 0,
    invalid: 0,
  };
  let index: Record<SlackAnalyticsField, number | null> | null = null;
  try {
    for await (const raw of parser) {
      const row = raw as string[];
      if (index === null) {
        const mapped = mapSlackAnalyticsHeaders(row, multiDay);
        index = mapped.index;
        out.columns = mapped.columns;
        continue;
      }
      out.rows += 1;
      if (out.rows > MAX_SLACK_ANALYTICS_ROWS)
        throw new PresenceError(
          'USAGE',
          `The export has more than ${MAX_SLACK_ANALYTICS_ROWS} rows; export a narrower range.`,
        );
      const cell = (field: SlackAnalyticsField) => {
        const i = index?.[field];
        return i === null || i === undefined ? '' : (row[i] ?? '').trim();
      };
      const userId = cell('userId');
      const daysText = cell('daysActive');
      if (!/^[A-Z0-9]{2,64}$/i.test(userId) || !/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(daysText)) {
        out.invalid += 1;
        continue;
      }
      if (!/[1-9]/.test(daysText)) {
        out.inactive += 1;
        continue;
      }
      if (!multiDay) {
        out.records.push({ externalId: userId, day: range.from, basis: 'daily_active' });
        continue;
      }
      const day = slackAnalyticsDay(cell('lastActive'));
      if (day === null) {
        out.invalid += 1;
        continue;
      }
      if (day < range.from || day > range.to) {
        out.outsideRange += 1;
        if (day < range.from) out.beforeRange += 1;
        continue;
      }
      out.records.push({ externalId: userId, day, basis: 'last_seen' });
    }
  } catch (err) {
    if (err instanceof PresenceError) throw err;
    // The filesystem's message names the resolved path; a served caller is
    // told only the error's code, as `resolveImportPath` names only the root.
    if (err instanceof UnreadableExport)
      throw new PresenceError(
        'USAGE',
        `The Slack analytics export could not be opened (${err.reason}).`,
      );
    throw new PresenceError(
      'USAGE',
      `The Slack analytics export could not be read as CSV: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  } finally {
    source.destroy();
  }
  if (index === null)
    throw new PresenceError('USAGE', 'The Slack analytics export is empty: it has no header row.');
  return out;
}

const SLACK_KINDS = new Set(['slack', 'slack-export']);

/**
 * Read the export, then record it in one transaction (`run` rolls back a dry
 * run). `importRoot` is the served-path boundary: set for REST and hosted MCP,
 * absent at a terminal.
 */
export async function importSlackAnalytics(
  run: <T>(fn: (tx: TenantTx) => Promise<T>) => Promise<T>,
  raw: ImportSlackAnalyticsInput,
  options: { importRoot?: string; now?: () => Date } = {},
): Promise<ImportSlackAnalyticsOutput> {
  const input = ImportSlackAnalyticsInput.parse(raw);
  const today = (options.now?.() ?? new Date()).toISOString().slice(0, 10);
  if (input.to > today)
    throw new PresenceError('USAGE', 'The export range must not end in the future.');
  const connection = await run(async (tx) => {
    const [row] = await tx
      .select({
        id: schema.connections.id,
        kind: schema.connections.kind,
        workspaceId: schema.connections.workspaceId,
      })
      .from(schema.connections)
      .where(eq(schema.connections.id, input.connectionId))
      .limit(1);
    return row;
  });
  if (!connection) throw new ConnectionNotFoundError(input.connectionId);
  if (!SLACK_KINDS.has(connection.kind))
    throw new PresenceError(
      'USAGE',
      `A Slack analytics export is imported into a Slack connection; ${input.connectionId} is ${connection.kind}.`,
    );
  let file: string;
  try {
    file = await resolveImportPath(input.file, options.importRoot, connection.workspaceId);
  } catch (error) {
    if (error instanceof PathOutsideImportRootError)
      throw new PresenceError(
        'USAGE',
        'This hosted connection cannot upload a Slack analytics CSV. Ask the instance operator to stage the export in the workspace import directory (OCMGR_IMPORT_DIR/<workspaceId>) and supply its server path. A CSV member source does not import Slack analytics.',
      );
    throw error;
  }
  const parsed = await readSlackAnalytics(file, input);
  const multiDay = input.from !== input.to;
  const record = async (tx: TenantTx) => {
    const totals = { received: 0, changed: 0, unknown: 0, erased: 0 };
    if (parsed.records.length === 0) {
      // Nothing to record; still refuse a connection presence is off for.
      await recordPresence(tx, input.connectionId, [], { required: true, unknownReported: true });
      return totals;
    }
    for (let offset = 0; offset < parsed.records.length; offset += 5000) {
      const r = await recordPresence(
        tx,
        input.connectionId,
        parsed.records.slice(offset, offset + 5000),
        // Unknown ids are this import's `warnings`, not the source's error.
        { required: true, dateOnlySnapshots: true, unknownReported: true },
      );
      totals.received += r.received;
      totals.changed += r.changed;
      totals.unknown += r.unknown;
      totals.erased += r.erased;
    }
    return totals;
  };
  let totals: Awaited<ReturnType<typeof record>>;
  try {
    totals = await run(async (tx) => {
      const result = await record(tx);
      if (input.dry_run) throw new DryRun(result);
      return result;
    });
  } catch (err) {
    if (!(err instanceof DryRun)) throw err;
    totals = err.result;
  }
  const warnings: string[] = [];
  const before = parsed.beforeRange;
  const after = parsed.outsideRange - before;
  if (before > 0)
    warnings.push(
      `${before} active ${before === 1 ? 'member was' : 'members were'} last active before ${input.from}. No visits were recorded for them. Check that the selected dates match the Slack export.`,
    );
  if (after > 0)
    warnings.push(
      `${after} active ${after === 1 ? "member's last-active day falls" : 'members were last active'} after ${input.to}. No visits were recorded for them, so visitors in this range may be undercounted. Export straight after the period closes, while each member's last-active day is still inside it.`,
    );
  if (totals.unknown > 0)
    warnings.push(
      `${totals.unknown} user id${totals.unknown === 1 ? ' is' : 's are'} not an account of this connection and recorded nothing. Ingest the Slack connection first, then import again.`,
    );
  return ImportSlackAnalyticsOutput.parse({
    connectionId: input.connectionId,
    from: input.from,
    to: input.to,
    rangeDays: rangeDays(input.from, input.to),
    basis: multiDay ? 'last_seen' : 'daily_active',
    columns: parsed.columns,
    rows: parsed.rows,
    active: parsed.records.length,
    inactive: parsed.inactive,
    outsideRange: parsed.outsideRange,
    invalid: parsed.invalid,
    ...totals,
    dryRun: input.dry_run,
    warnings,
  });
}

class DryRun extends Error {
  constructor(
    readonly result: { received: number; changed: number; unknown: number; erased: number },
  ) {
    super('dry run: rolled back');
  }
}
