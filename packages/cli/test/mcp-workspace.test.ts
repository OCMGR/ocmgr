import { startStdioServer } from '@ocmgr/mcp';
import { Command } from 'commander';
import { afterEach, expect, it, vi } from 'vitest';
import { registerMcp } from '../src/commands/mcp.js';
import { noteMentionsFor } from '../src/note-mentions.js';

vi.mock('@ocmgr/mcp', async (original) => ({
  ...(await original<typeof import('@ocmgr/mcp')>()),
  startStdioServer: vi.fn(),
}));
vi.mock('../src/note-mentions.js', () => ({ noteMentionsFor: vi.fn() }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each([true, false])(
  'resolves one workspace for MCP and mentions (explicit flag: %s)',
  async (flag) => {
    const environmentWorkspace = '00000000-0000-4000-8000-000000000001';
    const flagWorkspace = '00000000-0000-4000-8000-000000000002';
    vi.stubEnv('OCMGR_WORKSPACE', environmentWorkspace);
    const close = vi.fn(async () => {});
    vi.mocked(noteMentionsFor).mockReturnValue({
      close,
      detect: async () => [],
      validate: async () => true,
      notify: async () => {},
    });
    vi.mocked(startStdioServer).mockResolvedValue({
      workspaceId: flag ? flagWorkspace : environmentWorkspace,
      writeEnabled: false,
      closed: Promise.resolve(),
      close: async () => {},
    });
    const program = new Command().option('--workspace <id>');
    registerMcp(program);
    await program.parseAsync(flag ? ['--workspace', flagWorkspace, 'mcp'] : ['mcp'], {
      from: 'user',
    });
    const expected = flag ? flagWorkspace : environmentWorkspace;
    expect(noteMentionsFor).toHaveBeenLastCalledWith(expected);
    expect(startStdioServer).toHaveBeenLastCalledWith(
      expect.objectContaining({ env: expect.objectContaining({ OCMGR_WORKSPACE: expected }) }),
    );
    expect(close).toHaveBeenCalledOnce();
    expect(process.env.OCMGR_WORKSPACE).toBe(environmentWorkspace);
  },
);
