import { expect, it, vi } from 'vitest';
import { commandRoot } from '../packages/cli/src/command-root.js';
import { registerNotes } from '../packages/cli/src/commands/notes.js';
import { DryRunRollback } from '../packages/cli/src/commands/shared.js';
import { processIo } from '../packages/cli/src/output.js';

const id = '00000000-0000-4000-8000-000000000001';
const tenant = vi.fn();
vi.mock('../packages/cli/src/context.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../packages/cli/src/context.js')>()),
  openHandles: () => ({ db: { tenant }, close: async () => {} }),
}));
vi.mock('../packages/cli/src/note-mentions.js', () => ({
  noteMentionsFor: () => ({ detect: async () => [], close: async () => {} }),
}));

it.each([
  { command: ['notes', 'add', 'member', id, '--body', 'Hello'], result: { id, body: 'Hello' } },
  {
    command: ['segments', 'set-status', 'Review', id, 'done'],
    result: { memberId: id, status: 'done' },
  },
])('marks a rolled-back $command as a preview in JSON', async ({ command, result }) => {
  const program = commandRoot();
  program.command('segments');
  registerNotes(program);
  tenant.mockRejectedValueOnce(new DryRunRollback(result));
  const stdout = vi.spyOn(processIo, 'stdout').mockImplementation(() => {});
  try {
    await program.parseAsync([...command, '--workspace', id, '--dry-run', '--json'], {
      from: 'user',
    });
    expect(JSON.parse(stdout.mock.calls[0]?.[0] ?? 'null')).toEqual({ ...result, dryRun: true });
  } finally {
    stdout.mockRestore();
  }
});
