/** Run after changing a workspace export; test/workspace-aliases.test.ts guards the result. */
import { readFileSync, writeFileSync } from 'node:fs';
import { generatedConfigs, workspacePaths } from './workspace-aliases.mjs';

for (const file of generatedConfigs) {
  const config = JSON.parse(readFileSync(file, 'utf8'));
  config.compilerOptions.paths = workspacePaths(file);
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
}
