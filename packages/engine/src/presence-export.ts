import { maskEmailsIn } from '@ocmgr/core';
import { schema } from '@ocmgr/db';
import { inArray } from 'drizzle-orm';
import { z } from 'zod';
import { collectExport, type ExportRun, renderExport } from './exports.js';
import { listPresence, type PresencePerson, PresenceWindowInput } from './presence.js';
import { csvCell } from './stats.js';

export const ExportPresenceOutput = z.strictObject({
  path: z.string(),
  rows: z.number().int().nonnegative(),
});
type Row = z.infer<typeof PresencePerson> & { community: string };
export async function* exportPresencePages(
  run: ExportRun,
  raw: z.input<typeof PresenceWindowInput>,
) {
  const input = PresenceWindowInput.parse(raw);
  let cursor: string | undefined;
  let window = input;
  do {
    const after = cursor;
    const page = await run(async (tx) => {
      const page = await listPresence(tx, {
        ...window,
        by: 'person',
        limit: 100,
        ...(after ? { cursor: after } : {}),
      });
      const ids = [...new Set(page.people?.map((p) => p.connectionId) ?? [])];
      const names = new Map(
        ids.length
          ? (
              await tx
                .select({ id: schema.connections.id, name: schema.connections.name })
                .from(schema.connections)
                .where(inArray(schema.connections.id, ids))
            ).map((c) => [c.id, maskEmailsIn(c.name)])
          : [],
      );
      return {
        ...page,
        rows: (page.people ?? []).map((p) => ({
          ...p,
          community: names.get(p.connectionId) ?? p.connectionId,
        })),
      };
    });
    // Freeze default UTC bounds across pages, including an export crossing midnight.
    window = { ...input, from: page.from, to: page.to };
    if (page.rows.length) yield page.rows;
    cursor = page.nextCursor;
  } while (cursor);
}
export function presenceToCsv(rows: readonly Row[]) {
  return `${[
    'member_id,name,community,days_visited,contributions,first_day,last_day',
    ...rows.map((r) =>
      [r.memberId, r.name, r.community, r.daysVisited, r.contributions, r.days[0], r.lastDay]
        .map(csvCell)
        .join(','),
    ),
  ].join('\n')}\n`;
}
export function presenceExportChunks(
  run: ExportRun,
  input: z.input<typeof PresenceWindowInput>,
  workspaceId: string,
) {
  return renderExport(exportPresencePages(run, input), {
    format: 'csv',
    workspaceId,
    subject: 'presence',
    csv: presenceToCsv,
  });
}
export async function exportPresence(
  run: ExportRun,
  input: z.input<typeof PresenceWindowInput>,
  workspaceId: string,
  dir?: string,
) {
  const result = await collectExport(presenceExportChunks(run, input, workspaceId), {
    subject: 'presence',
    format: 'csv',
    inlineBytes: 0,
    ...(dir ? { dir } : {}),
  });
  return ExportPresenceOutput.parse({ path: result.path, rows: result.rows });
}
