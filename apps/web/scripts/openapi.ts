/**
 * Write `/openapi.json` to disk and turn it into `src/api/schema.d.ts`.
 *
 * The SPA's types come from the same document a stranger's client would fetch
 * from a running instance, which is itself generated from the Zod schemas the
 * tools and the CLI share (AGENTS.md ground rule 4). Running this is how a new
 * route reaches the UI's type checker: `pnpm --filter @ocmgr/web gen:api`.
 * The output is committed, so a build needs neither a server nor this script.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openApiDocument } from '@ocmgr/api';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
// --check generates into a disposable directory so CI never edits the checkout.
const check = process.argv.includes('--check');
const output = check ? mkdtempSync(join(tmpdir(), 'ocmgr-api-artifacts-')) : root;
const documentPath = join(output, 'openapi.json');
const typesPath = join(output, 'src/api/schema.d.ts');

try {
  // The checked-in schema is stable across commits; the served document uses
  // the artifact's package version plus revision stamped during the build.
  const { version } = JSON.parse(
    readFileSync(new URL('../../api/package.json', import.meta.url), 'utf8'),
  );
  writeFileSync(documentPath, `${JSON.stringify(openApiDocument({ version }), null, 2)}\n`);
  mkdirSync(dirname(typesPath), { recursive: true });
  const types = execFileSync(
    join(root, 'node_modules/.bin/openapi-typescript'),
    [documentPath, '--root-types'],
    { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
  );
  // Format with the committed file's configuration even in --check's temp
  // directory. openapi.json is excluded from Biome and keeps JSON.stringify's
  // formatting; the client types must pass the repository's lint unchanged.
  const formatted = execFileSync(
    join(root, '../../node_modules/.bin/biome'),
    ['format', '--stdin-file-path', join(root, 'src/api/schema.d.ts')],
    { input: types, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
  );
  writeFileSync(typesPath, formatted);
  if (check) {
    for (const path of ['openapi.json', 'src/api/schema.d.ts']) {
      if (readFileSync(join(output, path), 'utf8') !== readFileSync(join(root, path), 'utf8')) {
        throw new Error(`${path} is stale; run pnpm --filter @ocmgr/web gen:api`);
      }
    }
  }
  console.log(check ? 'API artifacts are current' : `wrote ${typesPath}`);
} finally {
  if (check) rmSync(output, { recursive: true, force: true });
}
