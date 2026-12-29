import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { TenantTx } from '@ocmgr/db';
import {
  AddNoteInput,
  addNote,
  addNoteWithMentions,
  DeleteNoteInput,
  deleteNote,
  ERROR_CODES,
  type ErrorCode,
  GetSegmentMemberStatusInput,
  getSegmentMemberStatus,
  ListNotesInput,
  listNotes,
  SegmentMemberStatusInput,
  setSegmentMemberStatus,
  UpdateNoteInput,
  updateNoteWithMentions,
  validateNoteMentions,
} from '@ocmgr/engine';
import type { Command } from 'commander';
import { terminalActor } from '../actor.js';
import { openHandles, requireWorkspace } from '../context.js';
import { CliError } from '../errors.js';
import { noteMentionsFor } from '../note-mentions.js';
import { withResources } from '../resources.js';
import { DryRunRollback, type GlobalOptions, isDryRunRollback, withOutput } from './shared.js';

async function execute<T extends object>(
  opts: GlobalOptions,
  write: boolean,
  fn: (tx: TenantTx) => Promise<T>,
) {
  const h = openHandles();
  try {
    return await h.db.tenant(requireWorkspace(opts.workspace), async (tx) => {
      const result = await fn(tx);
      if (write && opts.dryRun) throw new DryRunRollback(result);
      return result;
    });
  } catch (error) {
    if (isDryRunRollback<T>(error)) return { ...error.result, dryRun: true };
    throw error;
  } finally {
    await h.close();
  }
}
export function registerNotes(program: Command) {
  const notes = program
    .command('notes')
    .description('Notes on a member, a segment or an organisation');
  notes
    .command('add <targetType> <targetId>')
    .option('--event-id <id>', 'Event data.event_id; derives a retry key for 30 days')
    .option(
      '--idempotency-key <key>',
      'Optional retry key or workflow discriminator with --event-id (1–200 characters; 30 days)',
    )
    .description(
      'Attach a note to a member, a segment or an organisation (targetType is member, segment or organisation)',
    )
    .option('--mention <userId...>', 'Mention workspace users and email each one once')
    .requiredOption('--body <text>')
    .option(
      '--request-id <id>',
      'Stable retry ID (generated when omitted); event/idempotency keys are for workflow retries',
    )
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { body: string; requestId?: string; mention?: string[] },
          targetType: string,
          targetId: string,
        ) => {
          const input = AddNoteInput.parse({
            ...(opts.eventId === undefined ? {} : { event_id: opts.eventId }),
            ...(opts.idempotencyKey === undefined ? {} : { idempotency_key: opts.idempotencyKey }),
            targetType,
            targetId,
            body: opts.body,
            mentions: opts.mention,
            requestId:
              opts.requestId ?? (opts.eventId || opts.idempotencyKey ? undefined : randomUUID()),
          });
          if (opts.dryRun) {
            // The mention check reads the sign-in tables and writes nothing,
            // so a dry run makes it rather than promising what the real call
            // refuses. No mail: that is the part it skips.
            if (input.mentions === undefined || input.mentions.length > 0) {
              const service = noteMentionsFor(requireWorkspace(opts.workspace));
              try {
                input.mentions ??= await service.detect(input.body);
                await validateNoteMentions(input.mentions, service);
              } finally {
                await service.close();
              }
            }
            out.result(await execute(opts, true, (tx) => addNote(tx, input, terminalActor())));
            return;
          }
          const ws = requireWorkspace(opts.workspace);
          await withResources(async (defer) => {
            const h = openHandles();
            defer(() => h.close());
            const service = noteMentionsFor(ws);
            defer(() => service.close());
            out.result(
              await addNoteWithMentions(
                (fn) => h.db.tenant(ws, fn),
                input,
                terminalActor(),
                service,
              ),
            );
          });
        },
      ),
    );
  notes
    .command('list <targetType> <targetId>')
    .description('Notes on a member, a segment or an organisation, newest first')
    .option('--limit <n>', 'Maximum notes', '25')
    .option('--cursor <id>', 'Next page cursor from the previous response')
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { limit: string; cursor?: string },
          targetType: string,
          targetId: string,
        ) => {
          out.result(
            await execute(opts, false, (tx) =>
              listNotes(
                tx,
                ListNotesInput.parse({
                  targetType,
                  targetId,
                  limit: Number(opts.limit),
                  cursor: opts.cursor,
                }),
              ),
            ),
          );
        },
      ),
    );
  // Local operators and signed-in users remain separate author namespaces.
  for (const operation of ['update', 'delete'] as const) {
    const command = notes
      .command(`${operation} <noteId>`)
      .description(
        `${operation === 'update' ? 'Edit' : 'Soft-delete'} your own note as the same --actor (or with a signed-in session)`,
      )
      .option('--url <url>', 'Instance URL (HTTPS or loopback)')
      .option(
        '--session-cookie-file <path>',
        'File containing the signed-in session Cookie header; never printed',
      );
    if (operation === 'update')
      command
        .option('--expected <json>', 'Require these fields to still match before saving')
        .requiredOption('--body <text>');
    command.action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { url?: string; sessionCookieFile?: string; body?: string },
          noteId: string,
        ) => {
          if (opts.url === undefined && opts.sessionCookieFile === undefined) {
            if (operation === 'delete') {
              out.result(
                await execute(opts, true, (tx) =>
                  deleteNote(
                    tx,
                    DeleteNoteInput.parse({ note_id: noteId, dry_run: opts.dryRun }),
                    terminalActor(),
                  ),
                ),
              );
            } else {
              await withResources(async (defer) => {
                const h = openHandles();
                defer(() => h.close());
                const ws = requireWorkspace(opts.workspace);
                const service = noteMentionsFor(ws);
                defer(() => service.close());
                out.result(
                  await updateNoteWithMentions(
                    (fn) => h.db.tenant(ws, fn),
                    UpdateNoteInput.parse({
                      expected: opts.expectedFields,
                      note_id: noteId,
                      body: opts.body,
                      dry_run: opts.dryRun,
                    }),
                    terminalActor(),
                    service,
                  ),
                );
              });
            }
            return;
          }
          if (!opts.url || !opts.sessionCookieFile)
            throw new CliError(
              'USAGE',
              'Use --url and --session-cookie-file together, or omit both to edit as the terminal operator.',
            );
          let base: URL;
          try {
            base = new URL(opts.url);
          } catch {
            throw new CliError('USAGE', '--url must be a valid instance URL.');
          }
          if (
            base.username ||
            base.password ||
            (base.protocol !== 'https:' &&
              !(
                base.protocol === 'http:' &&
                ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)
              ))
          )
            throw new CliError('CONFIG', 'Use HTTPS or a loopback instance URL.');
          const input =
            operation === 'update'
              ? UpdateNoteInput.parse({
                  expected: opts.expectedFields,
                  note_id: noteId,
                  body: opts.body,
                  dry_run: opts.dryRun,
                })
              : DeleteNoteInput.parse({ note_id: noteId, dry_run: opts.dryRun });
          const cookie = (await readFile(opts.sessionCookieFile, 'utf8')).trim();
          if (!cookie || /[\r\n]/.test(cookie))
            throw new CliError(
              'CONFIG',
              'Session cookie file must contain one non-empty Cookie header value.',
            );
          const endpoint = new URL(`/v1/notes/${input.note_id}`, base);
          if (operation === 'delete' && input.dry_run) endpoint.searchParams.set('dry_run', 'true');
          let response: Response;
          try {
            response = await fetch(endpoint, {
              method: operation === 'update' ? 'PATCH' : 'DELETE',
              signal: AbortSignal.timeout(15000),
              redirect: 'error',
              headers: {
                cookie,
                origin: base.origin,
                'content-type': 'application/json',
                'x-ocmgr-workspace': requireWorkspace(opts.workspace),
              },
              ...(operation === 'update'
                ? {
                    body: JSON.stringify({
                      body: opts.body,
                      dry_run: input.dry_run,
                      expected: opts.expectedFields,
                    }),
                  }
                : {}),
            });
          } catch (err) {
            // Unreachable, refused or timed out: the instance's to answer, not a bug here.
            throw new CliError(
              'CONNECTOR',
              `could not reach ${base.origin}: ${err instanceof Error ? err.message : String(err)}`,
              'Check --url and that the instance is up, then retry.',
            );
          }
          let text: string;
          try {
            text = await response.text();
          } catch {
            // Headers remain authoritative when an optional error body drops.
            // A successful status without its result is an interrupted request,
            // not an internal CLI failure (and the mutation may have completed).
            if (!response.ok) throw noteResponseError(response.status, '');
            throw new CliError(
              'CONNECTOR',
              `the response from ${base.origin} was interrupted`,
              'Check that the instance is reachable and inspect the note before retrying.',
            );
          }
          if (!response.ok) throw noteResponseError(response.status, text);
          let result: unknown;
          try {
            result = JSON.parse(text);
          } catch {
            throw new CliError(
              'CONNECTOR',
              `${base.origin} answered ${response.status} with a body that is not JSON`,
              'Check --url names an ocmgr instance, not a proxy or a sign-in page.',
            );
          }
          out.result(result);
        },
      ),
    );
  }
  const segments = program.commands.find((command) => command.name() === 'segments');
  if (!segments) throw new Error('Register segment commands first');
  segments
    .command('set-status <segment> <memberId> [status]')
    .option(
      '--snooze-until <instant>',
      'Hide until a date such as 2026-12-01 (midnight UTC) or an ISO timestamp; null clears it',
    )
    .description(
      'Set or clear a status in a segment (omitted clears it); a filter member keeps it without being pinned in, anybody else is added explicitly',
    )
    .option(
      '--also <memberId...>',
      'More members to set the same status on, in one call (at most 500 in all)',
    )
    .action(
      withOutput(
        async (
          out,
          opts: GlobalOptions & { also?: string[]; snoozeUntil?: string },
          segment: string,
          memberId: string,
          status?: string,
        ) => {
          const fields = {
            ...(status !== undefined || opts.snoozeUntil === undefined
              ? { status: status ?? null }
              : {}),
            ...(opts.snoozeUntil !== undefined
              ? {
                  snooze_until:
                    opts.snoozeUntil === 'null' ? null : snoozeInstant(opts.snoozeUntil),
                }
              : {}),
          };
          const input =
            opts.also === undefined
              ? { segment, memberId, ...fields }
              : { segment, memberIds: [memberId, ...opts.also], ...fields };
          out.result(
            await execute(opts, true, (tx) =>
              setSegmentMemberStatus(tx, SegmentMemberStatusInput.parse(input), terminalActor()),
            ),
          );
        },
      ),
    );
  segments
    .command('member-status <segment> <memberId>')
    .description('Whether one member is in a segment now, and how they got there')
    .action(
      withOutput(async (out, opts: GlobalOptions, segment: string, memberId: string) => {
        out.result(
          await execute(opts, false, (tx) =>
            getSegmentMemberStatus(tx, GetSegmentMemberStatusInput.parse({ segment, memberId })),
          ),
        );
      }),
    );
}

/**
 * The CLI error for a refused note edit, from the status and whatever body the
 * instance sent. A code the server named and this CLI knows wins for a 4xx;
 * otherwise the status decides: 401/403 FORBIDDEN, 404 NOT_FOUND,
 * 409 CONFLICT, 429 and every 5xx CONNECTOR (the instance's failure, worth a
 * retry), anything else USAGE. A body that is not JSON (a proxy's error page)
 * is not itself a failure of this command.
 */
export function noteResponseError(status: number, text: string): CliError {
  let body: { error?: { code?: unknown; message?: unknown; hint?: unknown } } | undefined;
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    body = undefined;
  }
  const named = body?.error?.code;
  const message =
    typeof body?.error?.message === 'string'
      ? body.error.message
      : `note request refused with HTTP ${status}`;
  const hint = typeof body?.error?.hint === 'string' ? body.error.hint : undefined;
  const code: ErrorCode =
    status < 500 && status !== 429 && typeof named === 'string' && isErrorCode(named)
      ? named
      : status === 401 || status === 403
        ? 'FORBIDDEN'
        : status === 404
          ? 'NOT_FOUND'
          : status === 409
            ? 'CONFLICT'
            : status === 429 || status >= 500
              ? 'CONNECTOR'
              : 'USAGE';
  return new CliError(
    code,
    message,
    hint ??
      (status === 401
        ? 'The session in --session-cookie-file has expired or was signed out; copy a fresh one.'
        : code === 'CONNECTOR'
          ? 'The instance failed or is limiting requests; retry shortly.'
          : undefined),
  );
}

function isErrorCode(value: string): value is ErrorCode {
  return (ERROR_CODES as readonly string[]).includes(value);
}

export function snoozeInstant(value: string): string {
  const expanded = /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value;
  const parsed = SegmentMemberStatusInput.safeParse({
    segment: 'date validation',
    memberId: '00000000-0000-4000-8000-000000000000',
    snooze_until: expanded,
  });
  if (!parsed.success)
    throw new CliError(
      'USAGE',
      'Use a date such as 2026-12-01 or an ISO timestamp for --snooze-until.',
    );
  return expanded;
}
