/** Bounded export pages. Each tenant transaction commits before yielding output. */
import { randomUUID } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { lstat, mkdir, open, readdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { TenantTx } from '@ocmgr/db';
import { sql } from 'drizzle-orm';
import { needsBoundedMemberLookup } from './member-plan-estimate.js';
import { type ListMembersOptions, memberListExtras, memberListFilters } from './members-list.js';
import { memberFilterRecovery } from './membership-filter.js';
import {
  type ListOrganisationsOptions,
  listOrganisationsForExport,
  ORGANISATION_EXPORT_PAGE,
} from './organisations.js';
import { exportMembers } from './stats.js';
import { getWorkspaceSettings } from './team-state.js';

export type ExportRun = <T>(fn: (tx: TenantTx) => Promise<T>) => Promise<T>;
export const DEFAULT_EXPORT_TTL_HOURS = 24;
export const defaultExportDir = () => join(tmpdir(), 'ocmgr-exports');

/** The predictable name under the shared system temp directory may already exist. */
async function checkDefaultExportDirectory(dir: string) {
  if (resolve(dir) !== resolve(defaultExportDir())) return;
  const info = await lstat(dir);
  const uid = process.geteuid?.();
  if (!info.isDirectory() || (uid !== undefined && (info.uid !== uid || (info.mode & 0o077) !== 0)))
    throw new Error(
      'The default export directory must be a private directory owned by the service account. Configure OCMGR_EXPORT_DIR to use a dedicated location.',
    );
}

export async function* exportMemberPages(run: ExportRun, options: ListMembersOptions = {}) {
  let after: { id: string; created: string } | undefined;
  for (;;) {
    const result = await run(async (tx) => {
      const settings = await getWorkspaceSettings(tx);
      const bounded =
        Boolean(options.query?.trim() || options.company || options.filter) &&
        (await needsBoundedMemberLookup(tx));
      const profiles = bounded
        ? sql`left join lateral (select p.* from member_profiles p
            where p.workspace_id = m.workspace_id and p.member_id = m.id offset 0) p on true`
        : sql`left join member_profiles p on p.member_id = m.id`;
      const rows = (
        await tx.execute<{ id: string; created: string }>(sql`
        select m.id, m.created_at::text as created from members m
        ${profiles}
        where ${memberListFilters(options, settings, await memberListExtras(tx, options), await memberFilterRecovery(tx, options))}
          ${after ? sql`and (m.created_at, m.id) > (${after.created}::timestamptz, ${after.id}::uuid)` : sql``}
        order by m.created_at, m.id limit 500
      `)
      ).rows;
      if (!rows.length) return { rows, members: [] };
      const hydrated = new Map(
        (await exportMembers(tx, { memberIds: rows.map((r) => r.id) })).map((m) => [m.memberId, m]),
      );
      // Keep the database's microsecond ordering, not a Date-rounded sort.
      return {
        rows,
        members: rows.flatMap((r) => {
          const m = hydrated.get(r.id);
          return m ? [m] : [];
        }),
      };
    });
    if (!result.rows.length) return;
    yield result.members;
    if (result.rows.length < 500) return;
    after = result.rows.at(-1);
  }
}

export async function* exportOrganisationPages(
  run: ExportRun,
  options: ListOrganisationsOptions = {},
  pageSize = ORGANISATION_EXPORT_PAGE,
) {
  // Preserve the organisation surface's existing selectable sort semantics.
  let cursor: string | undefined;
  for (;;) {
    const page = await run((tx) =>
      listOrganisationsForExport(
        tx,
        { ...options, ...(cursor === undefined ? {} : { cursor }) },
        pageSize,
      ),
    );
    if (page.organisations.length) yield page.organisations;
    if (!page.nextCursor) return;
    cursor = page.nextCursor;
  }
}

export type ExportSubject = 'members' | 'organisations' | 'activity' | 'presence' | 'attendance';

export interface ExportChunk {
  text: string;
  rows: number;
}

/** A remote envelope reached its inline ceiling and is not allowed to create a retained file. */
export class ExportInlineLimitError extends Error {
  constructor(readonly inlineBytes: number) {
    super(`Export exceeds the ${inlineBytes}-byte inline limit`);
    this.name = 'ExportInlineLimitError';
  }
}

export async function* renderExport<T>(
  pages: AsyncIterable<readonly T[]>,
  options: {
    format: 'csv' | 'json';
    workspaceId: string;
    subject: ExportSubject;
    /** The JSON array's key, when it is not the subject (activity exports say `events`). */
    key?: string;
    csv: (rows: readonly T[]) => string;
  },
): AsyncGenerator<ExportChunk> {
  if (options.format === 'csv') {
    yield { text: options.csv([]), rows: 0 };
    for await (const page of pages) {
      const text = options.csv(page);
      yield { text: text.slice(text.indexOf('\n') + 1), rows: page.length };
    }
    return;
  }
  yield {
    text: `{\n  "workspaceId": ${JSON.stringify(options.workspaceId)},\n  "${options.key ?? options.subject}": [`,
    rows: 0,
  };
  let first = true;
  for await (const page of pages)
    for (const row of page) {
      const text = JSON.stringify(row, null, 2)
        .split('\n')
        .map((line) => `    ${line}`)
        .join('\n');
      yield { text: `${first ? '\n' : ',\n'}${text}`, rows: 1 };
      first = false;
    }
  yield { text: first ? ']\n}\n' : '\n  ]\n}\n', rows: 0 };
}

/** Keep at most inlineBytes in the retained buffer, spilling to a private file. */
export async function collectExport(
  chunks: AsyncIterable<ExportChunk>,
  options: {
    subject: ExportSubject;
    format: 'csv' | 'json';
    dir?: string;
    inlineBytes: number;
    /** False for remote envelopes, whose callers cannot consume a server-local path. */
    spill?: boolean;
  },
) {
  let bytes = 0,
    rows = 0;
  let buffered: string[] = [];
  let file: Awaited<ReturnType<typeof open>> | undefined;
  let path: string | undefined;
  try {
    for await (const chunk of chunks) {
      bytes += Buffer.byteLength(chunk.text);
      rows += chunk.rows;
      if (!file && bytes > options.inlineBytes) {
        if (options.spill === false) throw new ExportInlineLimitError(options.inlineBytes);
        const dir = options.dir ?? defaultExportDir();
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await checkDefaultExportDirectory(dir);
        const candidate = join(dir, `ocmgr-${options.subject}-${randomUUID()}.${options.format}`);
        file = await open(candidate, 'wx', 0o600);
        path = candidate; // Only a successful exclusive create is ours to clean up.
        for (const text of buffered) await file.writeFile(text);
        buffered = [];
      }
      if (file) await file.writeFile(chunk.text);
      else buffered.push(chunk.text);
    }
    await file?.close();
    file = undefined;
    return path === undefined
      ? { rows, bytes, content: buffered.join(''), truncated: false as const }
      : { rows, bytes, path, truncated: true as const };
  } catch (error) {
    await file?.close().catch(() => {});
    if (path) await unlink(path).catch(() => {});
    throw error;
  }
}

/** Hourly local-file retention; receipts and database history are unaffected. */
export async function sweepExportFiles(
  dir = defaultExportDir(),
  ttlHours = DEFAULT_EXPORT_TTL_HOURS,
  now = new Date(),
) {
  if (!Number.isFinite(ttlHours) || ttlHours <= 0) throw new Error('Export TTL must be positive');
  let entries: Dirent[];
  try {
    await checkDefaultExportDirectory(dir);
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  let removed = 0;
  for (const entry of entries) {
    // Include legacy timestamped names as well as UUID names. Never follow symlinks.
    if (
      !entry.isFile() ||
      !/^ocmgr-(members|organisations|activity|presence|attendance)-(?:[0-9a-f-]{36}|[0-9a-f]{8}-\d+)\.(csv|json)$/.test(
        entry.name,
      )
    )
      continue;
    const path = join(dir, entry.name);
    try {
      const info = await lstat(path);
      if (!info.isFile() || info.mtimeMs >= now.getTime() - ttlHours * 3600000) continue;
      await unlink(path);
      removed++;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return removed;
}
