/** Check a selected tenant before any command work, including previews and auth-only reads. */
import { schema } from '@ocmgr/db';
import type { Command } from 'commander';
import { eq } from 'drizzle-orm';
import { openHandles, requireWorkspace, WORKSPACE_ENV } from './context.js';
import { CliError } from './errors.js';
import { validateToolFlags } from './tool-flags.js';

// These commands operate on the instance or on local metadata/files, not the
// selected tenant. In particular a stale default must not prevent discovering
// or creating a workspace, fixing configuration, or restoring a database.
const INSTANCE_ROOTS = new Set([
  'doctor',
  'migrate',
  'serve',
  'worker',
  'jobs',
  'backup',
  'restore',
  'restore-test',
  'spike',
  'pieces',
]);
const UNSCOPED = new Set([
  // The remote server validates the session's selected workspace.
  'agents reconnect',
  'admin agent reconnect',
  'workspace create',
  'workspace list',
  'connection kinds',
  'connection setup',
  'keys status',
  'keys rotate-master',
  'segments fields',
  'events destination types',
]);

export async function validateSelectedWorkspace(command: Command): Promise<void> {
  const names: string[] = [];
  for (let current: Command | null = command; current?.parent; current = current.parent)
    names.unshift(current.name());
  const path = names.join(' ');
  if ((INSTANCE_ROOTS.has(names[0] ?? '') && path !== 'jobs status') || UNSCOPED.has(path)) return;
  const opts = command.optsWithGlobals() as { workspace?: string };
  const selected =
    path === 'keys rotate-workspace'
      ? command.args[0]
      : (opts.workspace ?? process.env[WORKSPACE_ENV]);
  if (selected === undefined || selected === '') return; // The command reports a missing required selection.
  const id = requireWorkspace(selected);
  // Invalid input still gets its usage error before a database is opened.
  await validateToolFlags(command, command.optsWithGlobals());
  const h = openHandles();
  try {
    const [workspace] = await h.db.tenant(id, (tx) =>
      tx
        .select({ id: schema.workspaces.id })
        .from(schema.workspaces)
        .where(eq(schema.workspaces.id, id)),
    );
    if (!workspace)
      throw new CliError(
        'NOT_FOUND',
        `no workspace ${id}`,
        'Run `ocmgr workspace list --json`, then set --workspace or OCMGR_WORKSPACE to an existing id.',
      );
  } finally {
    await h.close();
  }
}
