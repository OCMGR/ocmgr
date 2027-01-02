/**
 * Connections are opened in one place (`packages/db/src/connection.ts`), which
 * asks for ISO dates and UTC. One opened with node-postgres directly reads
 * every time as null on a server with another `DateStyle`, in silence.
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ROOT, read, workspacePackages } from './workspace.js';

const HOME = 'packages/db/src/connection.ts';

it('opens every database connection through @ocmgr/db', () => {
  const files = workspacePackages().flatMap((pkg) => {
    try {
      return readdirSync(join(ROOT, pkg, 'src'), { recursive: true, encoding: 'utf8' })
        .filter((file) => file.endsWith('.ts'))
        .map((file) => `${pkg}/src/${file}`);
    } catch {
      return [];
    }
  });
  expect(files).toContain(HOME);
  const direct =
    /\bnew\s+pg\.(?:Pool|Client)\b|^import \{(?:[^}]*,)?\s*(?:Pool|Client)\b[^}]*\} from 'pg'/m;
  expect(
    files.filter((file) => file !== HOME && direct.test(read(file))),
    'use databasePool or databaseClient from @ocmgr/db',
  ).toEqual([]);
});
