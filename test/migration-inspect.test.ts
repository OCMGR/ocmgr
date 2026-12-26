import { expect, it, vi } from 'vitest';
import { STATUS } from '../apps/api/src/errors.js';
import {
  classifyError,
  MigrationSourceError,
  OtherSourceWorkspaceError,
} from '../packages/engine/src/errors.js';
import { commonRoomSourceForConnection } from '../packages/engine/src/migration/oauth.js';
import { migrationRuntime } from '../packages/engine/src/migration/operations.js';
import { otherMigrationWorkspace } from '../packages/engine/src/migration/state.js';

vi.mock('../packages/engine/src/migration/oauth.js', () => ({
  commonRoomSourceForConnection: vi.fn(),
}));

const connectionId = '00000000-0000-4000-8000-000000000001';
const db = {
  tenant: async () => ({
    id: connectionId,
    config: { connector: 'commonroom', sourceWorkspace: 'room' },
  }),
} as unknown as Parameters<typeof migrationRuntime>[0];
const runtime = migrationRuntime(db, 'workspace', 'https://example.org');

it.each(['rest', 'mcp'] as const)(
  'reports a %s workspace mismatch like a bundle mismatch',
  async (transport) => {
    const close = vi.fn();
    const page = vi.fn();
    const open = vi.mocked(commonRoomSourceForConnection);
    if (transport === 'mcp') open.mockRejectedValueOnce(new OtherSourceWorkspaceError());
    else open.mockResolvedValueOnce({ transport, workspace: async () => 'other', page, close });

    const error = await runtime.inspect({ connectionId, transport }).catch((e) => e);
    const result = classifyError(error);
    expect(result).toEqual(classifyError(otherMigrationWorkspace()));
    expect(STATUS[result.code]).toBe(400);
    expect(page).not.toHaveBeenCalled();
    if (transport === 'rest') expect(close).toHaveBeenCalledOnce();
  },
);

it('does not call an unnamed workspace another one', async () => {
  vi.mocked(commonRoomSourceForConnection).mockRejectedValueOnce(
    new MigrationSourceError('workspace'),
  );
  const error = await runtime.inspect({ connectionId, transport: 'mcp' }).catch((e) => e);
  expect(classifyError(error).code).toBe('CONNECTOR');
});

it('keeps a provider failure during workspace inspection a 502', async () => {
  vi.mocked(commonRoomSourceForConnection).mockResolvedValueOnce({
    transport: 'rest',
    workspace: vi.fn().mockRejectedValue(new MigrationSourceError('network')),
    page: vi.fn(),
  });
  const error = await runtime.inspect({ connectionId, transport: 'rest' }).catch((e) => e);
  const { code } = classifyError(error);
  expect(code).toBe('CONNECTOR');
  expect(STATUS[code]).toBe(502);
});
