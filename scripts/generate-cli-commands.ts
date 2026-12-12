/** Refresh derived help metadata after changing a command's declaration. */
import { writeFileSync } from 'node:fs';
import { commandMetadata } from '../packages/cli/scripts/command-metadata.js';
import { commandRoot } from '../packages/cli/src/command-root.js';
import { registrations } from '../packages/cli/src/registrations.js';

const { commands } = await commandMetadata(commandRoot, registrations);
writeFileSync(
  new URL('../packages/cli/src/command-tree.json', import.meta.url),
  `${JSON.stringify(commands, null, 2)}\n`,
);
