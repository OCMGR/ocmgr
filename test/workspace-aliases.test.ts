import { expect, it } from 'vitest';
import {
  generatedConfigs,
  workspaceAliases,
  workspacePaths,
} from '../scripts/workspace-aliases.mjs';
import { read } from './workspace.js';

it('keeps generated TypeScript aliases in agreement with workspace exports', () => {
  for (const file of generatedConfigs) {
    const config = JSON.parse(read(file));
    expect(config.compilerOptions.paths, file).toEqual(workspacePaths(file));
  }
});
it('gives Vitest the same aliases, with subpaths before package roots', async () => {
  const expected = workspaceAliases();
  for (const module of [
    await import('../packages/engine/vitest.config.js'),
    await import('../apps/api/vitest.config.js'),
    await import('../packages/mcp/vitest.config.js'),
    await import('../packages/cli/vitest.config.js'),
  ])
    expect(module.default.resolve?.alias).toEqual(expected);
  const keys = Object.keys(expected);
  expect(keys.indexOf('@ocmgr/db/system')).toBeLessThan(keys.indexOf('@ocmgr/db'));
});
