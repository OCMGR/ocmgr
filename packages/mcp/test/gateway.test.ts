import { classifyError } from '@ocmgr/engine';
import { describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '../src/context.js';
import { EXPLORE_ALLOWLIST, EXPLORE_EXCLUSIONS } from '../src/explore/allowlist.js';
import { TOOLS } from '../src/tools/index.js';

const gateway = TOOLS.filter((t) => t.cli.startsWith('ocmgr gateway '));
describe('gateway tool authorization', () => {
  it('registers all thirteen parity entries and classifies every output and read', () => {
    expect(gateway).toHaveLength(13);
    for (const tool of gateway) {
      expect(tool.privacy).toBeDefined();
      expect(tool.route).toMatch(/^(GET|POST|PATCH|DELETE|PUT) \/v1\//);
      if (tool.name === 'list_resolutions') expect(EXPLORE_ALLOWLIST).toContain(tool.name);
      else if (!tool.write || (tool.adminOnly && tool.name !== 'decide_gateway_request'))
        expect(EXPLORE_EXCLUSIONS[tool.name]).toBeTruthy();
    }
  });
  it.each(['create_gateway_server', 'update_gateway_server', 'set_gateway_policy'])(
    '%s accepts the embed policy through input hint decoration',
    (name) => {
      const tool = gateway.find((t) => t.name === name);
      const parsed = tool?.input.safeParse({
        ...(name === 'create_gateway_server'
          ? { slug: 'vendor', display_name: 'Vendor', url: 'https://vendor.example/mcp' }
          : { id: '11111111-1111-4111-8111-111111111111' }),
        policy: { fields: [], embed: true },
      });
      expect(parsed?.success).toBe(true);
    },
  );
  it('keeps typo guidance for other unknown policy keys', () => {
    const parsed = gateway
      .find((t) => t.name === 'set_gateway_policy')
      ?.input.safeParse({
        id: '11111111-1111-4111-8111-111111111111',
        policy: { feilds: [] },
      });
    expect(parsed?.success).toBe(false);
    if (!parsed || parsed.success) throw new Error('Expected unknown-key refusal');
    expect(classifyError(parsed.error).message).toMatch(/Valid keys: .*fields/);
  });
  it('refuses every admin handler before touching the database, including reads and preview', async () => {
    const run = vi.fn();
    const ctx = {
      workspaceId: 'w',
      actor: { type: 'system' },
      writeEnabled: true,
      adminEnabled: false,
      run,
    } as ToolContext;
    for (const tool of gateway.filter(
      (t) =>
        ![
          'list_resolutions',
          'list_gateway_actions',
          'propose_gateway_policy',
          'get_gateway_request',
        ].includes(t.name),
    )) {
      expect(tool.adminOnly).toBe(true);
      await expect(async () => tool.handler(ctx, {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(run).not.toHaveBeenCalled();
  });
});
